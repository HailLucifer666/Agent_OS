'use strict';

// engagements/action-stage.js — Wave 1C (2026-12-05), extracted from executor.js.
//
// The action stage owns: operation identity, the pre-dispatch receipt write,
// the settle, the skip/retry/park decision and the operator reconciliation
// decision. executor.js owns the runner, the leash refusal (shared with every
// stage kind) and the other stage kinds; it delegates one action stage here.
//
// WHY EXTRACTED: executor.js exceeded the house ~800-line ceiling, and this
// block is a behavioural seam, not a cosmetic one — everything here needs the
// engagement store, the dispatch path, the leash gate's verdict and the
// verifier; nothing here needs the stage loop, the repair-budget accounting or
// the state machine. receipts.js stays pure: this module owns the locks and the
// writes, it does not own the policy algebra.
//
// NON-GOALS (Wave 1C brief §8, unchanged by the move): checks-only run_command
// verification is not receipted; the pre-existing confirm-parking
// repair-loop bug stays in the runner; there is no central tool list — dedupe
// is resolved per tool through effectors.get(tool).

const receipts = require('./receipts');

// Stage failure reasons that prove NOTHING was dispatched: a pre-dispatch
// receipt write that failed, a leash refusal, or a confirm-park. They must not
// be seeded as pre-1C attempts — the ordinary repair policy owns them (a
// transient write failure may dispatch once; a deterministic denial exhausts
// the repairs as before). `awaiting-confirm` belongs to BUG-484's path, not to
// legacy attempt recovery.
const PROVEN_ZERO_STAGE_ERROR = /^(receipt-write-failed:|leash-denied:|awaiting-confirm$)/;

function createActionStageRunner(deps) {
  if (!deps) throw new Error('createActionStageRunner requires deps');
  const dispatchAction = deps.dispatchAction;
  const effectors = deps.effectors || null;
  const engagementStore = deps.engagementStore;
  const anomaly = deps.anomaly;
  const verifyStage = deps.verifyStage;
  const makeDispatchCtx = deps.makeDispatchCtx;
  const maxRepairs = deps.maxRepairs || 3;
  // The leash refusal stays in executor.js: it is the pre-dispatch gate for
  // EVERY stage kind, and a source-pinned test asserts its per-call-approval
  // rule in that file. Both action loops call it through this seam, so the
  // gated/ungated paths still share one implementation.
  const leashRefusal = deps.leashRefusal;

  // One anomaly per engagement per process when an operation identity cannot
  // be minted (a store that installs no plan revision — a hand-built record or
  // an in-memory test double). That is the legacy path: pre-1C behaviour with
  // no receipt, and it must not become a log storm once per action.
  // revisionMintFailed remembers the failed mint so the legacy path does not
  // rewrite the record for every action of every stage in the same process.
  const legacyOperationAnomalies = new Set();
  const revisionMintFailed = new Set();

  // Action stage: every {tool,args} goes through a durable receipt, then
  // leash.check, then dispatchAction.
  //
  // Wave 1C (2026-12-05). Before this, every entry into this function started
  // at index 0: a repair re-run, a verification repair and a restart each
  // re-dispatched actions that had already landed. Now an action is keyed by
  // the plan revision + stage + action (receipts.js), the attempt is persisted
  // BEFORE the dispatch, and the outcome is settled after it. Skip confirmed;
  // retry proven-not-applied under the ordinary repair policy; resume an
  // uncertain action only when its producer declares same-key deduplication;
  // otherwise park for a human. The leash stays exactly where it was — before
  // any receipt write — so a refusal invokes nothing and records nothing.
  async function runActionStage(record, stage) {
    var actions = Array.isArray(stage.actions) ? stage.actions : [];
    if (!actions.length) {
      return { ok: false, error: 'action stage has no actions', verified: false };
    }
    // The operation key needs the 1B plan revision. Mint it lazily HERE, for
    // every entry path — boot's init(), the REST approve/unblock resume, a
    // direct runEngagement/runStage — not only in init(): a legacy EXECUTING
    // record can be resumed by any of them. When the store cannot mint one
    // (an in-memory double, a hand-built record) no receipt can be keyed;
    // fall back to the 1B-era behaviour, once, with an anomaly.
    var planRev = await operationRevision(record.id, record);
    if (!planRev) {
      noteLegacyOperation(record.id);
      return await runActionStageLegacy(record, stage, actions);
    }
    // SPEC §1C step 3 — legacy mid-stage records, plus the revision-churn case.
    // A stage with a prior result but NO receipts under the CURRENT revision
    // may have dispatched an action with nothing to prove it; the previous
    // revision's receipts do not describe today's operation identity. Seed one
    // honest uncertain receipt per action so the loop parks instead of
    // replaying them; nothing is dispatched in this pass.
    //
    // Two deliberate widenings (F2): receipts are scoped to `planRev`, so a
    // material plan edit treats the stage as needing reconciliation rather
    // than replaying the old action; and the prior result is NOT restricted to
    // failed/repairing. A fresh stage has no prior result, and the normal loop
    // never re-enters a success/verified stage (runStages skips it) — only
    // verification repair reaches one, and that is exactly the replay this
    // closes.
    //
    // PROVEN-ZERO prior failures (F1) are excluded: a refusal or a receipt
    // write that failed before any dispatch proves nothing ran, so seeding it
    // would park work the ordinary repair policy is allowed to retry.
    var live = engagementStore.read(record.id) || record;
    var liveExec = live.execution || {};
    var hasStageReceipts = (liveExec.actionReceipts || []).some(function (r) {
      return r && r.stageId === stage.id && r.planRevision === planRev;
    });
    var prior = null;
    (liveExec.stageResults || []).forEach(function (r) {
      if (r && r.stageId === stage.id) prior = r;
    });
    var priorProvenZero = !!(prior && typeof prior.error === 'string' &&
      PROVEN_ZERO_STAGE_ERROR.test(prior.error));
    var legacyMidAttempt = !!prior && !hasStageReceipts && !priorProvenZero;
    if (legacyMidAttempt) {
      var seeded = await seedLegacyStage(record, stage, actions, planRev);
      if (!seeded.ok) {
        anomaly('engagement-legacy-receipt-seed-failed', {
          engagementId: record.id, stageId: stage.id, error: seeded.error
        });
        return { ok: false, error: 'receipt-write-failed:legacy', verified: false };
      }
    }
    for (var i = 0; i < actions.length; i++) {
      var action = actions[i] || {};
      var decision = { tool: action.tool, args: action.args || {} };
      var operationId = receipts.operationIdFor({
        engagementId: record.id,
        planRevision: planRev,
        stageId: stage.id,
        actionIndex: i,
        actionId: action.id || null
      });
      // Fresh read per action: the previous action's write is on disk, and the
      // decision must see it (a skip must not depend on this process's memory).
      var fresh = engagementStore.read(record.id) || record;
      var receipt = receipts.findReceipt(fresh.execution && fresh.execution.actionReceipts, operationId);
      // A seeded pre-1C receipt never authorises an automatic replay: its
      // original attempt carried no operation key, so a producer's dedupe
      // contract cannot have a recorded result for it. An operator retry still
      // works — decide's resolution rule runs before the dedupe rule.
      var dedupes = toolDedupesOperation(action.tool) &&
        !(receipt && receipt.legacySeed === true);
      var next = receipts.decide(receipt, dedupes);
      if (next === 'skip') continue;
      if (next === 'reconcile') {
        return await parkReconciliation(record, stage, decision, operationId, i, receipt);
      }
      // 1. Leash check (mandatory, fail-closed — cortex pattern). A refusal or
      // confirm-park returns as before: zero receipt writes, zero invokes.
      var refused = await leashRefusal(record, stage, decision);
      if (refused) return refused;
      // 2. Persist `attempted` BEFORE the dispatch. If this write fails, the
      // effector is never called (the caller sees receipt-write-failed).
      var opened = await recordAttempt(record.id, {
        operationId: operationId, planRevision: planRev, stageId: stage.id,
        actionIndex: i, actionId: action.id || null, tool: action.tool
      });
      if (!opened.ok) {
        noteReceiptWriteFailure(record, stage, action.tool, 'attempt', opened.error);
        return { ok: false, error: 'receipt-write-failed:' + action.tool, verified: false };
      }
      // 3. Dispatch via the SHARED sequence (breaker→invoke→episodic→budget→emit).
      var result;
      try {
        result = await dispatchAction(decision, makeDispatchCtx(record, operationId));
      } catch (err) {
        // A throw proves nothing about the world. Settle it as uncertain (the
        // honest reading) instead of letting runStage's catch turn it into a
        // generic stage failure that hides what the receipt knows.
        var thrownSettle = await settleReceipt(record.id, operationId, opened.attemptN, 'uncertain',
          receipts.evidenceOf({ ok: false, result: (err && err.message) || String(err) }));
        if (!thrownSettle.ok) {
          noteReceiptWriteFailure(record, stage, action.tool, 'settle', thrownSettle.error);
          return { ok: false, error: 'receipt-settle-write-failed:' + action.tool, verified: false };
        }
        return { ok: false, error: 'action-threw:' + action.tool, verified: false };
      }
      // 4. Settle the receipt from the producer's evidence.
      var state = receipts.classify(result);
      var settled = await settleReceipt(record.id, operationId, opened.attemptN, state,
        receipts.evidenceOf(result));
      if (!settled.ok) {
        // Disk still says `attempted`; the next entry re-decides from that and
        // treats it as uncertain. Never report the outcome the settle failed
        // to write as if it were recorded.
        noteReceiptWriteFailure(record, stage, action.tool, 'settle', settled.error);
        return { ok: false, error: 'receipt-settle-write-failed:' + action.tool, verified: false };
      }
      if (state === 'confirmed') continue;
      if (state === 'proven-not-applied') {
        // The only ordinary-retryable failure (today's wording).
        return { ok: false, error: 'action-failed:' + action.tool, verified: false };
      }
      // uncertain — resume only under a producer dedupe contract, else park.
      if (dedupes) {
        return { ok: false, error: 'action-uncertain:' + action.tool, verified: false };
      }
      return await parkReconciliation(record, stage, decision, operationId, i, settled.receipt);
    }
    // All actions succeeded — verify.
    var v = await verifyStage(record, stage);
    return { ok: true, verified: v === 'passed', skipped: v === 'skipped-optional', artifacts: [] };
  }

  // The pre-1C action loop, unchanged, used only when no operation identity can
  // be minted (no plan revision in the store). Today's behaviour on purpose:
  // FakeStore/hand-built records stay honest, and no receipt is invented.
  async function runActionStageLegacy(record, stage, actions) {
    var ctx = makeDispatchCtx(record);
    for (var i = 0; i < actions.length; i++) {
      var decision = { tool: actions[i].tool, args: actions[i].args || {} };
      var refused = await leashRefusal(record, stage, decision, ctx);
      if (refused) return refused;
      var result = await dispatchAction(decision, ctx);
      if (!result || !result.ok) {
        return { ok: false, error: 'action-failed:' + actions[i].tool, verified: false };
      }
    }
    var v = await verifyStage(record, stage);
    return { ok: true, verified: v === 'passed', skipped: v === 'skipped-optional', artifacts: [] };
  }

  // ---- action receipts (Wave 1C) ----

  function noteLegacyOperation(engagementId) {
    if (legacyOperationAnomalies.has(engagementId)) return;
    legacyOperationAnomalies.add(engagementId);
    anomaly('engagement-operation-id-unavailable', { engagementId: engagementId });
  }

  // The stage's error string is the brief's contract (receipt-write-failed /
  // receipt-settle-write-failed, so a caller can key on it). The store's own
  // message — the only thing that makes the failure diagnosable — rides in an
  // anomaly rather than being dropped between the transaction and the caller.
  function noteReceiptWriteFailure(record, stage, tool, phase, error) {
    anomaly('engagement-receipt-write-failed', {
      engagementId: record.id, stageId: stage.id, tool: tool, phase: phase,
      error: error || 'unknown'
    });
  }

  // The plan revision an operation key is scoped to. Returns null when none
  // can be obtained: the caller then takes the legacy path.
  async function operationRevision(engagementId, record) {
    if (record && record.plan && record.plan.revision) return record.plan.revision;
    if (!record || !record.plan) return null;
    if (revisionMintFailed.has(engagementId)) return null;
    var release = await engagementStore.acquireMutex(engagementId);
    var revision = null;
    try {
      var rec = engagementStore.read(engagementId);
      if (rec && rec.plan && rec.plan.revision) {
        revision = rec.plan.revision;
      } else if (rec && rec.plan) {
        // 1B's installPlanRevision mints when the persisted plan has no
        // revision; one write + re-read is the only route to one. The write
        // changes no plan content, so an existing revision could only be
        // carried forward — never replaced under a live approval.
        engagementStore.write(rec);
        var after = engagementStore.read(engagementId);
        revision = (after && after.plan && after.plan.revision) || null;
      }
    } catch (err) {
      anomaly('engagement-plan-revision-mint-failed', {
        engagementId: engagementId, error: (err && err.message) || String(err)
      });
    } finally {
      release();
    }
    if (!revision) revisionMintFailed.add(engagementId);
    return revision;
  }

  // The producer's deduplication contract, resolved per tool — never a central
  // list of tool names. A hub without get() (old fakes, phase-1 harness) has no
  // capabilities to consult, so nothing is resumable: the conservative default.
  function toolDedupesOperation(tool) {
    if (!effectors || typeof effectors.get !== 'function') return false;
    try {
      var effector = effectors.get(tool);
      return !!(effector && effector.dedupesOperation === true);
    } catch (_) { return false; }
  }

  // The receipt transaction: lock, read, mutate the receipts, write, release.
  //
  // Deliberately NO version bump and NO updatedAt bump. A receipt is progress,
  // not a new record version: 1A's verification snapshot is (version, plan
  // revision), so bumping version here would let a receipt write invalidate a
  // snapshot taken before the action even though the plan never changed.
  async function withReceipts(engagementId, mutate) {
    var release = await engagementStore.acquireMutex(engagementId);
    try {
      var rec = engagementStore.read(engagementId);
      if (!rec) return { ok: false, error: 'engagement-not-found' };
      var exec = Object.assign({}, rec.execution || {
        stageResults: [], currentStageId: null, repairBudget: { used: 0, max: maxRepairs }
      });
      var out = mutate(exec);
      if (!out || !out.receipt) return { ok: false, error: 'receipt-mutation-failed' };
      exec.actionReceipts = out.receipts;
      engagementStore.write(Object.assign({}, rec, { execution: exec }));
      return { ok: true, receipt: out.receipt, attemptN: out.attemptN };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'receipt-write-failed' };
    } finally {
      release();
    }
  }

  function recordAttempt(engagementId, meta) {
    return withReceipts(engagementId, function (exec) {
      return receipts.beginAttempt(exec.actionReceipts, Object.assign({ at: Date.now() }, meta));
    });
  }

  function settleReceipt(engagementId, operationId, attemptN, state, evidence) {
    return withReceipts(engagementId, function (exec) {
      return receipts.settleAttempt(exec.actionReceipts, operationId, attemptN, state, evidence, Date.now());
    });
  }

  // One locked transaction seeds every action of a pre-1C interrupted stage
  // that has no receipt yet. The synthetic attempt is written by
  // receipts.seedUncertain, never by beginAttempt/settleAttempt: the record
  // must not claim a dispatch this process did not make.
  function seedLegacyStage(record, stage, actions, planRevision) {
    return withReceipts(record.id, function (exec) {
      var list = exec.actionReceipts;
      var last = null;
      for (var i = 0; i < actions.length; i++) {
        var action = actions[i] || {};
        var operationId = receipts.operationIdFor({
          engagementId: record.id, planRevision: planRevision, stageId: stage.id,
          actionIndex: i, actionId: action.id || null
        });
        // No identity means no receipt can be keyed; the caller reports the
        // seed as unwritable rather than inventing an unkeyed receipt.
        if (!operationId) continue;
        var out = receipts.seedUncertain(list, {
          operationId: operationId,
          planRevision: planRevision, stageId: stage.id, actionIndex: i,
          actionId: action.id || null, tool: action.tool, at: Date.now()
        });
        list = out.receipts;
        if (out.receipt) last = out.receipt;
      }
      return { receipts: list, receipt: last };
    });
  }

  // Park the stage for a human decision. The visible reason is the receipt's
  // last settled evidence, bounded — the operator reads this on the record.
  async function parkReconciliation(record, stage, decision, operationId, actionIndex, receipt) {
    var at = Date.now();
    var reason = parkReason(receipt);
    var release = await engagementStore.acquireMutex(record.id);
    try {
      var rec = engagementStore.read(record.id);
      if (rec) {
        var exec = Object.assign({}, rec.execution || {
          stageResults: [], currentStageId: null, repairBudget: { used: 0, max: maxRepairs }
        });
        exec.reconciliation = {
          state: 'pending',
          operationId: operationId,
          stageId: stage.id,
          actionIndex: actionIndex,
          tool: decision.tool,
          reason: reason,
          at: at
        };
        engagementStore.write(Object.assign({}, rec, { execution: exec }));
      }
    } catch (err) {
      // The park could not be persisted. Still stop the stage: an uncertain
      // action must never be followed by more dispatch on the assumption it
      // failed. The next entry re-parks from the receipt.
      anomaly('engagement-reconciliation-write-failed', {
        engagementId: record.id, stageId: stage.id, operationId: operationId,
        error: (err && err.message) || String(err)
      });
    } finally {
      release();
    }
    anomaly('engagement-action-reconciliation-required', {
      engagementId: record.id, stageId: stage.id, operationId: operationId,
      actionIndex: actionIndex, tool: decision.tool, reason: reason
    });
    return {
      ok: false, verified: false, parked: true, reconciliationRequired: true,
      error: 'reconcile-required:' + decision.tool
    };
  }

  function parkReason(receipt) {
    var attempts = (receipt && receipt.attempts) || [];
    var last = attempts[attempts.length - 1];
    var evidence = last && last.evidence;
    var detail = evidence && evidence.reason ? String(evidence.reason) : 'no settled evidence';
    return ('uncertain: ' + detail).slice(0, receipts.REASON_LIMIT);
  }

  // The operator's decision, called by POST /api/engagements/:id/reconcile.
  // Writes the resolution under the lock, then resumes the runner for BOTH
  // decisions: retry re-attempts with the same key, abandon skips the action
  // and lets the verification sweep judge the postcondition (blocking forever
  // on abandon would have no exit).
  async function resolveReconciliation(engagementId, operationId, decision, note, resumeRunner) {
    if (!engagementId || !operationId) return { ok: false, code: 'invalid' };
    if (decision !== 'retry' && decision !== 'abandon') return { ok: false, code: 'invalid' };
    var release = await engagementStore.acquireMutex(engagementId);
    var resume = false;
    var resolved = null;
    try {
      var rec = engagementStore.read(engagementId);
      if (!rec) return { ok: false, code: 'not-found' };
      var exec = Object.assign({}, rec.execution || {});
      var list = Array.isArray(exec.actionReceipts) ? exec.actionReceipts.slice() : [];
      var index = list.findIndex(function (r) { return r && r.operationId === operationId; });
      if (index === -1) return { ok: false, code: 'not-found' };
      var receipt = list[index];
      // Only an unclear receipt carries a decision. A confirmed or
      // proven-not-applied one is already settled and must stay settled.
      if (receipt.state !== 'attempted' && receipt.state !== 'uncertain') {
        return { ok: false, code: 'not-reconcilable' };
      }
      // A receipt that ALREADY carries a decision may be decided again only
      // when a new attempt was begun after that decision AND that attempt is
      // no longer in flight. "No longer in flight" is either a settled
      // attempt, or — after a crash between the pre-write and the settle — a
      // re-parked reconciliation naming this operation: the restart's runner
      // sees the open attempt as uncertain and parks it, which is the disk
      // evidence that the attempt stopped running. Refused cases:
      //   - a true duplicate (no new attempt since the decision) is a 409;
      //   - a decision while the authorised retry is still running (attempt
      //     open on disk, park still 'resolved') is a 409.
      // Without the crash case, a retry that died mid-attempt would be
      // stranded exactly like the duplicate bug this rule replaced.
      var attempts = receipt.attempts || [];
      if (receipt.resolution) {
        var lastAttempt = attempts[attempts.length - 1];
        // The monotonic attempt NUMBER, not the capped array length (F3):
        // past ATTEMPT_LIMIT the array stops growing, and comparing its length
        // would make a spent retry look unspent forever.
        var newAttemptStarted = receipts.attemptNumber(receipt) > receipt.resolution.attemptsAtDecision;
        var reparkedAfterCrash = !!(exec.reconciliation &&
          exec.reconciliation.state === 'pending' &&
          exec.reconciliation.operationId === operationId);
        var attemptDecidable = newAttemptStarted &&
          (!!(lastAttempt && lastAttempt.settledAt) || reparkedAfterCrash);
        if (!attemptDecidable) return { ok: false, code: 'not-reconcilable' };
      } else {
        // A FIRST decision must answer a visible prompt (F6): the park must be
        // pending and name this operation. Without it a POST could decide an
        // `attempted` dispatch that is still running.
        var parkedForThisOperation = !!(exec.reconciliation &&
          exec.reconciliation.state === 'pending' &&
          exec.reconciliation.operationId === operationId);
        if (!parkedForThisOperation) return { ok: false, code: 'not-reconcilable' };
      }
      var at = Date.now();
      var previousResolution = receipt.resolution || null;
      var next = Object.assign({}, receipt, {
        resolution: {
          decision: decision,
          at: at,
          note: receipts.boundedNote(note),
          // The current attempt NUMBER, so `decide` authorises exactly ONE more
          // attempt for this decision (receipts.js's spent/fresh rule).
          attemptsAtDecision: receipts.attemptNumber(receipt)
        },
        updatedAt: at
      });
      // The earlier decision is preserved for audit, and the uncertainty it
      // was made on remains untouched in attempts[] — a resolution never
      // erases the evidence it was decided against.
      if (previousResolution) {
        next.resolutionHistory = (receipt.resolutionHistory || []).concat([previousResolution]);
      }
      resolved = next;
      list[index] = resolved;
      exec.actionReceipts = list;
      // Keep operationId and the decision on the park for audit; moving `state`
      // off 'pending' is what allows the stage to run again. The receipt's own
      // `state` is never rewritten by a resolution.
      if (exec.reconciliation && exec.reconciliation.operationId === operationId &&
          exec.reconciliation.state === 'pending') {
        exec.reconciliation = Object.assign({}, exec.reconciliation, {
          state: 'resolved', decision: decision, resolvedAt: at
        });
      }
      engagementStore.write(Object.assign({}, rec, { execution: exec }));
      resume = rec.status === 'EXECUTING';
    } catch (err) {
      return { ok: false, code: 'write-failed', error: (err && err.message) || String(err) };
    } finally {
      release();
    }
    if (resume && typeof resumeRunner === 'function') {
      var resumed = resumeRunner(engagementId);
      if (resumed && typeof resumed.catch === 'function') resumed.catch(function () {});
    }
    return { ok: true, receipt: resolved };
  }

  return {
    runActionStage: runActionStage,
    runActionStageLegacy: runActionStageLegacy,
    leashRefusal: leashRefusal,
    resolveReconciliation: resolveReconciliation
  };
}

module.exports = { createActionStageRunner };
