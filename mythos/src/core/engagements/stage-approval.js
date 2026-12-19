'use strict';

// engagements/stage-approval.js — Wave 1B (2026-12-04).
//
// THE DEFECT THIS MODULE OWNS. A `requiresApproval` stage parked by writing
// status AWAITING_STAGE_APPROVAL and publishing a checkpoint whose continuation
// only called the runner. `runStages` returns immediately unless the status is
// ALREADY EXECUTING, and nothing performed that transition — so acceptance
// could never advance the engagement, while the registry published "approved"
// and the operator saw their click succeed. The phase-1 test could not see it
// because its fixture wrote EXECUTING into the store by hand first.
//
// The rule now: an approval is a durable transition against the exact plan
// revision, stage and pending checkpoint the operator was shown. That proof is
// persisted BEFORE the request is published (so no client can accept something
// the domain cannot yet validate), the registry commits before it settles, and
// the runner starts only after both.

const crypto = require('node:crypto');
const { installPlanRevision } = require('./plan-revision');

// Minted here rather than inside the registry so the descriptor can name the
// checkpoint before it exists. A client cannot accept an id it has not been
// told about yet.
function mintCheckpointId() {
  return 'checkpoint-' + crypto.randomUUID();
}

function pendingStageApproval(record) {
  const pending = record && record.execution && record.execution.pendingStageApproval;
  return pending && typeof pending === 'object' ? pending : null;
}

function currentStage(record) {
  const stages = (record && record.plan && record.plan.stages) || [];
  return stages[(record.plan && record.plan.currentStageIndex) || 0] || null;
}

// The durable form of "this stage is already approved". `approvedStages` is an
// in-process cache; a restart loses it, and a crash after the approval write
// but before the stage finished would then re-prompt the operator for a stage
// they had already approved. The persisted stageApproval record is the source
// of truth, and it is scoped to the same stage id AND the same plan revision
// as the pending proof — a revised plan must ask again.
function stageApprovalGranted(record, stage) {
  const approval = record && record.execution && record.execution.stageApproval;
  return !!approval && typeof approval === 'object' &&
    approval.stageId === stage.id &&
    approval.planRevision === record.plan.revision;
}

function createStageApprovalGate(deps) {
  const {
    checkpoints, engagementStore, store, events, bus, anomaly,
    approvedStages, runEngagement, ttlMs, onRejected
  } = deps;

  function available() {
    return !!checkpoints && typeof checkpoints.create === 'function';
  }

  function publish(record, stage, descriptor, remainingTtlMs, emitRequest) {
    checkpoints.create({
      id: descriptor.checkpointId,
      kind: 'stage-approval',
      title: 'Approve stage: ' + stage.name,
      body: stage.prompt || stage.name || '',
      goalId: record.goalId,
      projectId: record.id,
      connectionId: 'system',
      ttlMs: remainingTtlMs,
      // The SAME absolute instant the descriptor commits against. Without this
      // the registry derived its own from a `createdAt` sampled a few ms later,
      // so a click in that window passed the registry and was refused as stale
      // by the commit (review finding 10, 2026-12-04).
      expiresAt: descriptor.expiresAt,
      commit: function () {
        return store.commitStageApproval(record.id, descriptor);
      },
      onApprove: function () {
        // Only reached after the commit is on disk and the registry settled.
        approvedStages.add(record.id + ':' + stage.id);
        return runEngagement(record.id);
      },
      onStale: function () {
        return repark(record.id);
      },
      // Review finding 4 (2026-12-20): the reject transition is the registry's
      // `commitReject` seam (the mirror of `commit` above), so a refused
      // transition returns ok:false to the operator and the prompt stays
      // pending instead of reporting a rejection that never happened.
      commitReject: function (rec, feedback) {
        return store.transition(record.id, 'rejectWithFeedback', { feedback: feedback }).then(
          function () { return { ok: true }; },
          function (err) { return { ok: false, reason: 'transition-refused', error: (err && err.message) || String(err) }; }
        );
      },
      onReject: function (rec, feedback) {
        // Rejected = not approved. rejectWithFeedback landed in REPAIRING;
        // onRejected (the executor's repair continuation) spends a repair unit,
        // moves REPAIRING->EXECUTING and re-enters the stage loop, which
        // re-prompts at this gate; an exhausted budget blocks. Before this
        // continuation nothing ever left REPAIRING (2026-12-20).
        if (typeof onRejected === 'function') return onRejected(record, stage, feedback);
      }
    });
    if (emitRequest) {
      events.createEngagementApprovalRequested({
        engagementId: record.id, plan: record.plan, bus: bus
      });
    }
  }

  function park(record, stage) {
    if (!available()) {
      anomaly('engagement-stage-approval-skipped', {
        engagementId: record.id, stageId: stage.id, reason: 'no-checkpoints'
      });
      return false;
    }
    const now = Date.now();
    // Install the revision locally BEFORE minting the descriptor: the store
    // persists exactly this plan, so the proof must name the revision that ends
    // up on disk. This is also the upgrade path for a legacy record that was
    // authored before plans carried a revision at all.
    const plan = installPlanRevision(record.plan, record.plan);
    const descriptor = {
      checkpointId: mintCheckpointId(),
      stageId: stage.id,
      planRevision: plan.revision,
      expiresAt: now + ttlMs
    };
    const next = Object.assign({}, record, {
      plan: plan,
      status: 'AWAITING_STAGE_APPROVAL',
      // Review finding 7: a durable state change bumps version like every other
      // transition (transitionEngagement does); optimistic checks key on it.
      version: (record.version || 0) + 1,
      execution: Object.assign({}, record.execution || {}, { pendingStageApproval: descriptor }),
      updatedAt: Math.max(now, (record.updatedAt || 0) + 1)
    });
    // Persist the proof FIRST. If this throws, no checkpoint exists and nothing
    // is parked — the honest outcome, and the opposite of a prompt the domain
    // cannot validate.
    engagementStore.write(next);
    publish(next, stage, descriptor, ttlMs, true);
    return true;
  }

  function rearm(record) {
    const stage = currentStage(record);
    if (!available() || !stage) return false;
    const pending = pendingStageApproval(record);
    const now = Date.now();
    if (pending && pending.stageId === stage.id &&
        pending.planRevision === record.plan.revision &&
        now < pending.expiresAt) {
      // Same proof, same expiry: a restart applies the rule the operator was
      // already shown. It must not silently extend a deadline nobody renewed.
      publish(record, stage, pending, pending.expiresAt - now, false);
      return true;
    }
    // Nothing usable survived (legacy record, expired proof, changed plan).
    // Prompt afresh against the current plan rather than resuming a claim
    // nobody can settle.
    return park(record, stage);
  }

  // A stale approval means the plan changed while the prompt was open. If the
  // stage still requires approval, re-prompt against the CURRENT revision —
  // otherwise the engagement sits parked against a plan nobody can approve.
  async function repark(engagementId) {
    const record = engagementStore.read(engagementId);
    if (!record || record.status !== 'AWAITING_STAGE_APPROVAL') return { ok: false };
    const stage = currentStage(record);
    if (!stage || !stage.requiresApproval) return { ok: false };
    const pending = pendingStageApproval(record);
    if (pending && pending.planRevision === record.plan.revision &&
        pending.stageId === stage.id && Date.now() < pending.expiresAt) {
      return { ok: true, reason: 'already-pending' };
    }
    return { ok: park(record, stage) };
  }

  return { park: park, rearm: rearm, repark: repark };
}

module.exports = { createStageApprovalGate, pendingStageApproval, stageApprovalGranted, mintCheckpointId };
