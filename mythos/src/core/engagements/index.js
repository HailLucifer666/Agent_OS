'use strict';

// Main entry point - creates and manages engagement instances
// ENGAGEMENT-SPEC section 1.1 index.js interface
//
// Phase 1 (agentic-execution): the manager now constructs an executor and fires
// it on approve→EXECUTING. emitTransitionEvent() uses the real events.js
// builders (events.js was previously dead code); the orphan engagement.executing
// placeholder is retired in favor of engagement.approved + the executor's
// granular stage_started/stage_completed events.

var crypto = require('crypto');
var events = require('./events');
var dispatchActionFn = require('../effectors/dispatch-action').dispatchAction;
const { planRevision, canComplete, verificationSummary } = require('./verification-evidence');

function createEngagement({ bus, config, store, stateMachine, interview, specBuilder, planBuilder, recommendations, progress, onExecute }) {
  if (!bus) throw new Error('bus required');
  if (!config) throw new Error('config required');
  if (!store) throw new Error('store required');
  if (!stateMachine) throw new Error('stateMachine required');

  // Lazy-load optional dependencies to avoid circular references
  interview = interview || require('./interview').createInterview({ config: config });

  // onExecute(engagementId) — Phase 1 hook the manager installs so transition()
  // can fire-and-forget the executor on approve→EXECUTING without creating a
  // circular dep (executor needs this module's transition fn). Optional: when
  // unset, approve→EXECUTING simply sets the status (legacy behavior).
  function fireExecutor(engagementId) {
    if (typeof onExecute === 'function') {
      try { onExecute(engagementId); } catch (_) { /* executor is fire-and-forget */ }
    }
  }
  function setOnExecute(fn) { onExecute = fn; }

  // Create new engagement
  function create(opts) {
    if (!opts || !opts.initialIntent) {
      throw new Error('initialIntent required');
    }

    var now = Date.now();
    var record = {
      id: 'eng-' + crypto.randomUUID(),
      version: 1,
      status: 'DRAFT',
      createdAt: now,
      updatedAt: now,
      ttlMs: (config.ENGAGEMENT_TTL_MS || 604800000),
      goalId: opts.goalId || null,
      interview: {
        questions: []
      },
      spec: {
        markdown: '',
        schema: {},
        recommendations: [],
        selectedRecommendation: null
      },
      plan: {
        stages: [],
        currentStageIndex: 0
      },
      execution: {
        stageResults: [],
        currentStageId: null,
        repairBudget: {
          used: 0,
          max: (config.ENGAGEMENT_MAX_REPAIRS || 3)
        }
      },
      completion: {
        reportMarkdown: '',
        artifactRefs: [],
        verificationSummary: { passed: 0, failed: 0, repaired: 0 },
        completedAt: null
      }
    };

    // Save initial record
    store.write(record);

    // Emit draft event
    events.createEngagementDrafted({
      engagementId: record.id,
      intent: opts.initialIntent,
      goalId: opts.goalId || undefined,
      bus: bus
    });

    return record;
  }

  // Find engagement by id
  function findById(id) {
    if (!id) {
      return Promise.resolve(null);
    }
    var record = store.read(id);
    if (!record) {
      return Promise.resolve(null);
    }
    // Validate record
    var validation = require('./schema').validateEngagement(record);
    if (!validation.ok) {
      bus.emit('health.anomaly', {
        kind: 'engagement-corrupt',
        engagementId: id,
        errors: validation.errors
      });
      return Promise.resolve(null);
    }
    return Promise.resolve(record);
  }

  // List engagements with optional filter
  function list(options) {
    options = options || {};
    var ids = store.list();
    var records = [];

    for (var i = 0; i < ids.length; i++) {
      var record = store.read(ids[i]);
      if (record) {
        if (!options.status || record.status === options.status) {
          records.push(record);
        }
      }
    }

    // Sort by updatedAt descending
    records.sort(function(a, b) { return b.updatedAt - a.updatedAt; });

    if (options.limit) {
      records = records.slice(0, options.limit);
    }

    return Promise.resolve(records);
  }

  // Wave 1B (2026-12-04): the proof a stage approval must present.
  //
  // Before this, `AWAITING_STAGE_APPROVAL --approve--> EXECUTING` was accepted
  // from any caller holding the engagement id: no checkpoint, no plan
  // comparison, no record of what the operator was shown.
  //
  // WHAT THIS PROVES, AND WHAT IT DOES NOT (review finding 7, 2026-12-04): it
  // proves FRESHNESS, INTEGRITY and PLAN-BINDING — the request is unexpired and
  // belongs to this engagement, stage and revision. It is NOT an authentication
  // boundary: the id lives in `execution.pendingStageApproval` on the record
  // returned by `GET /api/engagements/:id`, which is the same trust boundary as
  // the `POST .../transition` that consumes it, and these checkpoints are
  // `connectionId:'system'` so the registry's connection check is vacuous. An
  // attacker who can read the engagement can already call this route. Do not
  // widen the gate by adding callers; if this ever needs to prove a human, that
  // is a separate capability, not a bigger comparison here.
  function validStageApprovalProof(record, suppliedCheckpointId, now) {
    const pending = record.execution && record.execution.pendingStageApproval;
    if (!pending || typeof pending !== 'object') return null;
    if (!suppliedCheckpointId || pending.checkpointId !== suppliedCheckpointId) return null;
    const stage = (record.plan && record.plan.stages || [])[record.plan.currentStageIndex || 0];
    if (!stage || stage.id !== pending.stageId) return null;
    if (record.plan.revision !== pending.planRevision) return null;
    if (now >= pending.expiresAt) return null;
    return { pending, stage };
  }

  // Transition engagement state
  function transition(id, event, payload) {
    if (!id) {
      return Promise.reject(new Error('engagement id required'));
    }
    if (event === 'allVerified') {
      return Promise.reject(new Error('Completion requires server verification'));
    }

    var record = store.read(id);
    if (!record) {
      return Promise.reject(new Error('Engagement not found: ' + id));
    }

    // Stage approval is a durable claim, not a status flip. Reject a generic
    // approve that cannot present the pending proof. See helper above.
    var approvalProof = null;
    if (event === 'approve' && record.status === 'AWAITING_STAGE_APPROVAL') {
      approvalProof = validStageApprovalProof(record, payload && payload.checkpointId, Date.now());
      if (!approvalProof) {
        bus.emit('health.anomaly', {
          kind: 'engagement-stage-approval-unproven',
          engagementId: id,
          checkpointId: (payload && payload.checkpointId) || null
        });
        return Promise.reject(new Error('Stage approval requires the pending checkpoint'));
      }
    }

    // Prepare context for transition validation
    var context = buildTransitionContext(record);
    if (payload) {
      context = Object.assign(context, payload);
    }

    // Validate transition
    var result = stateMachine.validateTransition(record.status, event, context);
    if (!result.ok) {
      bus.emit('health.anomaly', {
        kind: 'engagement-transition-invalid',
        engagementId: id,
        error: result.errors.join(', ')
      });
      return Promise.reject(new Error('Invalid transition: ' + result.errors.join(', ')));
    }

    // Perform transition
    var now = Date.now();
    var updated = transitionEngagement(record, event, payload, result.state);
    if (approvalProof) {
      // Consume the proof in the same write that moves to EXECUTING, so the
      // generic path cannot be replayed for a second approval.
      updated.execution = Object.assign({}, record.execution, {
        pendingStageApproval: null,
        stageApproval: {
          checkpointId: approvalProof.pending.checkpointId,
          stageId: approvalProof.pending.stageId,
          planRevision: approvalProof.pending.planRevision,
          acceptedAt: now
        }
      });
    }

    // Save updated record
    store.write(updated);

    // Emit appropriate events
    emitTransitionEvent(record.status, result.state, id, payload, updated);

    // Phase 1: on approve→EXECUTING (from AWAITING_APPROVAL or
    // AWAITING_STAGE_APPROVAL) fire-and-forget the executor. The executor drives
    // the stage loop and emits its own granular progress events.
    if (event === 'approve' && result.state === 'EXECUTING') {
      fireExecutor(id);
    }

    return Promise.resolve({
      ok: true,
      previousStatus: record.status,
      status: result.state,
      record: updated
    });
  }

  // The verifier runs outside the lock. A late result can only commit against
  // the same version and plan that the sweep read before dispatching checks.
  async function recordVerification(id, snapshot, checks, reportMarkdown, checksOnly) {
    const release = await store.acquireMutex(id);
    let updated;
    try {
      const record = store.read(id);
      if (record?.status !== 'VERIFYING' || record.version !== snapshot.version ||
          planRevision(record) !== snapshot.planRevision) return null;
      const result = canComplete(record.plan.stages, checks)
        ? stateMachine.validateTransition(record.status, 'allVerified', buildTransitionContext(record))
        : null;
      if (result && !result.ok) throw new Error('Invalid verification completion');
      updated = transitionEngagement(record, 'allVerified', null, result?.state || record.status);
      updated.execution = {
        ...record.execution,
        verification: { planRevision: snapshot.planRevision, checks }
      };
      if (result) {
        const summary = verificationSummary(record, checks);
        updated.completion = {
          reportMarkdown, artifactRefs: record.completion?.artifactRefs || [],
          verificationSummary: summary, completedAt: updated.updatedAt,
          summary: summary.passed + ' passed, ' + summary.failed + ' failed, ' +
            summary.skipped + ' skipped, ' + summary.repaired + ' repaired'
        };
      }
      store.write(updated);
    } finally {
      release();
    }
    emitVerificationEvents(updated, checksOnly);
    return updated;
  }

  // Wave 1B (2026-12-04): the checkpoint registry's commit, run BEFORE it
  // settles and publishes. The approval is real only when this returns ok, so
  // 'approved' can no longer be published for a transition that was never
  // written.
  //
  // Returns one of:
  //   { ok: true, record }                   committed to EXECUTING
  //   { ok: false, reason: 'stale' }         the request no longer matches the
  //                                          committed plan, stage or proof
  //   { ok: false, reason: 'write-failed' }  persistence threw; nothing changed
  //                                          and the request stays retryable
  async function commitStageApproval(id, descriptor) {
    const release = await store.acquireMutex(id);
    let updated;
    try {
      const record = store.read(id);
      const acceptedAt = Date.now();
      if (!record || record.status !== 'AWAITING_STAGE_APPROVAL') {
        return { ok: false, reason: 'stale' };
      }
      const pending = record.execution && record.execution.pendingStageApproval;
      // ONE proof rule for both writers — this commit and the generic approve
      // transition above. Written out twice, the two copies could drift and a
      // mutation in one would leave the other green (GATES D's failure mode).
      // What is left here binds THIS closure's descriptor to the proof that is
      // actually on disk: a checkpoint re-armed for a later revision must not
      // commit on the strength of the descriptor it was created with.
      const proof = validStageApprovalProof(record, descriptor.checkpointId, acceptedAt);
      const matches = !!proof &&
        pending.stageId === descriptor.stageId &&
        pending.planRevision === descriptor.planRevision;
      if (!matches) return { ok: false, reason: 'stale' };

      const result = stateMachine.validateTransition(
        record.status, 'approve', buildTransitionContext(record)
      );
      if (!result.ok) return { ok: false, reason: 'stale' };

      updated = transitionEngagement(record, 'approve', null, result.state);
      updated.execution = Object.assign({}, record.execution, {
        pendingStageApproval: null,
        stageApproval: {
          checkpointId: proof.pending.checkpointId,
          stageId: proof.pending.stageId,
          planRevision: proof.pending.planRevision,
          acceptedAt: acceptedAt
        }
      });
      // Monotonic, like store.update(): a newer version must never carry an
      // equal-or-older timestamp than the version it replaces.
      updated.updatedAt = Math.max(acceptedAt, (record.updatedAt || 0) + 1);
      store.write(updated);
    } catch (err) {
      // Nothing was committed. Distinguishing this from 'stale' is what lets
      // the registry restore the request instead of stranding a plan the human
      // already approved.
      return { ok: false, reason: 'write-failed', error: err.message };
    } finally {
      release();
    }
    return { ok: true, record: updated };
  }

  function emitVerificationEvents(record, checksOnly) {
    const checks = record.execution.verification.checks;
    // Repair is decided per check: a failed check is repairable while budget
    // remains even if ANOTHER stage's check is unavailable. The old whole-sweep
    // `some(unavailable)` test told the UI "no repair possible" for a failure
    // that the sweep would now actually repair (reviewer finding, 2026-12-04).
    const repairable = !checksOnly &&
      (record.execution.repairBudget?.used || 0) < (config.ENGAGEMENT_MAX_REPAIRS || 3);
    checks.forEach((check, index) => {
      const verification = record.plan.stages[index].verification;
      if (check.outcome === 'passed') {
        events.createEngagementVerificationPassed({
          engagementId: record.id, stageId: check.stageId, checks: [verification], bus
        });
      } else if (check.outcome === 'failed' || check.outcome === 'unavailable') {
        events.createEngagementVerificationFailed({
          engagementId: record.id, stageId: check.stageId, failedCheck: verification,
          repairable: check.outcome === 'failed' && repairable, bus
        });
      }
    });
    if (record.status === 'COMPLETED') {
      events.createEngagementCompleted({ engagementId: record.id, completion: record.completion, bus });
    }
  }

  // Delete engagement
  function remove(id) {
    if (!id) {
      return Promise.reject(new Error('engagement id required'));
    }
    store.remove(id);
    bus.emit('engagement.deleted', { engagementId: id, timestamp: Date.now() });
    return Promise.resolve();
  }

  // Build context for transition validation
  function buildTransitionContext(record) {
    return {
      questions: record.interview && record.interview.questions ? record.interview.questions : [],
      spec: record.spec,
      plan: record.plan,
      feedback: null
    };
  }

  // Apply transition to record
  function transitionEngagement(record, event, payload, newState) {
    var now = Date.now();
    var updated = Object.assign({}, record, {
      status: newState,
      version: record.version + 1,
      updatedAt: now
    });

    // Handle event-specific updates
    switch (event) {
      case 'completeInterview':
        updated.interview.completedAt = now;
        break;
      case 'buildPlan':
        updated.plan.currentStageIndex = 0;
        updated.plan.approvedAt = null;
        break;
      case 'approve':
        if (record.status === 'AWAITING_APPROVAL') {
          updated.plan.approvedAt = now;
        }
        break;
      case 'stageComplete':
        if (record.plan && record.plan.stages && record.plan.stages[record.plan.currentStageIndex]) {
          updated.plan.currentStageIndex = (record.plan.currentStageIndex || 0) + 1;
        }
        break;
      case 'requestApproval':
        // For stage-level approval
        break;
      case 'rejectWithFeedback':
        // Review finding 3 (2026-12-20): a rejected stage approval leaves the
        // approval gate behind — clear the stale pending proof so a REPAIRING /
        // EXECUTING record does not carry a descriptor for a rejected prompt.
        if (record.status === 'AWAITING_STAGE_APPROVAL' && updated.execution && updated.execution.pendingStageApproval) {
          updated.execution = Object.assign({}, updated.execution);
          delete updated.execution.pendingStageApproval;
        }
        break;
    }

    return updated;
  }

  // Emit events for transition. Phase 1: uses the real events.js builders with
  // the LIVE record's data (replaces the hardcoded placeholder payloads that
  // previously shipped here — {spec:{markdown:'Spec generated'}}, etc.). The
  // executor emits the granular stage_* events during execution; this function
  // emits the transition-level ones.
  function emitTransitionEvent(fromState, toState, engagementId, payload, record) {
    var rec = record || store.read(engagementId) || {};
    switch (toState) {
      case 'INTERVIEWING':
        var int = interview.start({ id: engagementId });
        events.createEngagementInterviewing({
          engagementId: engagementId,
          question: interview.getNextQuestion(int),
          bus: bus
        });
        break;
      case 'SPEC_READY':
        events.createEngagementSpecReady({
          engagementId: engagementId,
          spec: (rec.spec && rec.spec.markdown) ? rec.spec : { markdown: '', schema: {} },
          bus: bus
        });
        break;
      case 'PLAN_READY':
        events.createEngagementPlanReady({
          engagementId: engagementId,
          plan: rec.plan || { stages: [] },
          bus: bus
        });
        break;
      case 'AWAITING_APPROVAL':
        events.createEngagementApprovalRequested({
          engagementId: engagementId,
          plan: rec.plan || { stages: [] },
          bus: bus
        });
        break;
      case 'EXECUTING':
        // Retired the orphan 'engagement.executing' placeholder. Entering
        // EXECUTING from AWAITING_APPROVAL emits the real approved event; the
        // executor emits stage_started/completed as it runs. (Entering from
        // AWAITING_STAGE_APPROVAL is a stage-level resume — no approved event.)
        if (fromState === 'AWAITING_APPROVAL') {
          events.createEngagementApproved({
            engagementId: engagementId,
            stageIndex: (rec.plan && rec.plan.currentStageIndex) || 0,
            bus: bus
          });
        }
        break;
      case 'BLOCKED':
        events.createEngagementBlocked({
          engagementId: engagementId,
          reason: (payload && payload.reason) || 'No reason provided',
          stageId: (payload && payload.stageId) || undefined,
          bus: bus
        });
        break;
      case 'FAILED':
        events.createEngagementFailed({
          engagementId: engagementId,
          error: (payload && payload.error) || 'Unknown error',
          bus: bus
        });
        break;
    }
  }

  return {
    create: create,
    findById: findById,
    list: list,
    transition: transition,
    recordVerification: recordVerification,
    commitStageApproval: commitStageApproval,
    delete: remove,
    setOnExecute: setOnExecute
  };
}

function createEngagementManager({ bus, config, memory, goals, leash, effectors, engagementStore, brain, checkpoints, buildEngine }) {
  // Create sub-components. V6 (Phase 4): thread `brain` into interview +
  // specBuilder + planBuilder so they can use brain-driven methods with
  // template fallback when the brain is offline. The transition handler
  // stays synchronous (calls the canned paths); the brain-driven methods
  // are available for cortex / gateway / future orchestrator consumption.
  var stateMachine = require('./state-machine').createStateMachine({ config: config });
  // Phase B: thread buildEngine alongside brain so the three sub-builders'
  // brain-driven methods (generateQuestionsBrain, buildBrain, plan's
  // buildViaBrain) prefer the single build engine, same as the executor.
  var interview = require('./interview').createInterview({ config: config, brain: brain, buildEngine: buildEngine });
  var specBuilder = require('./spec-builder').createSpecBuilder({ config: config, brain: brain, buildEngine: buildEngine });
  var planBuilder = require('./plan-builder').createPlanBuilder({ config: config, brain: brain, buildEngine: buildEngine });
  var recommendations = require('./recommendations').createRecommendations({ config: config });
  var progress = require('./progress').createProgress({ bus: bus, config: config });

  // Create the main engagement system
  var engagement = createEngagement({
    bus: bus,
    config: config,
    store: engagementStore,
    stateMachine: stateMachine,
    interview: interview,
    specBuilder: specBuilder,
    planBuilder: planBuilder,
    recommendations: recommendations,
    progress: progress
  });

  // Phase 1: construct the stage-execution engine. The executor receives the
  // shared dispatchAction fn (every action routes through it after a leash
  // check — never raw effectors.invoke) and the engagement module's transition
  // fn so it can drive the state machine. brain/checkpoints/vault are optional
  // (build/research stages + stage-approval gates degrade gracefully without).
  var executor = require('./executor').createEngagementExecutor({
    bus: bus,
    config: config,
    dispatchAction: dispatchActionFn,
    leash: leash,
    effectors: effectors,         // Phase 3: thread the hub so action-stage dispatch works (was missing → NPE)
    brain: brain,
    buildEngine: buildEngine,     // Hermes — the single build-content generator
    checkpoints: checkpoints,
    store: engagement,
    engagementStore: engagementStore,
    goals: goals,                 // BUG-446: an engagement stops when its goal is no longer active
    vault: memory && memory.fs,
    logger: null
  });

  // Wire the executor into the engagement module's approve→EXECUTING hook.
  // runEngagement is fire-and-forget and never throws (it surfaces failures as
  // health.anomaly internally), so this is safe to call from transition().
  engagement.setOnExecute(function (engagementId) {
    executor.runEngagement(engagementId);
  });

  // Wire engagement manager to external systems
  function handleEngagementAction(event, payload) {
    // Route engagement actions to appropriate handlers
    bus.emit('engagement.action.' + event, payload);
  }

  // Expose public API
  return {
    engagement: engagement,
    interview: interview,
    specBuilder: specBuilder,
    planBuilder: planBuilder,
    recommendations: recommendations,
    progress: progress,
    stateMachine: stateMachine,
    handleEngagementAction: handleEngagementAction,
    executor: executor
  };
}

module.exports = { createEngagement, createEngagementManager };
