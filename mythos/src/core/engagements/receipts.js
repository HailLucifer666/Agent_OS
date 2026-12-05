'use strict';

// engagements/receipts.js — Wave 1C (2026-12-05).
//
// The action-receipt algebra, pure: no fs, no bus, no clock. Timestamps arrive
// from the caller (`at`), so every function here is a deterministic transform
// of (receipts, meta) -> (receipts, receipt). The executor owns the locks and
// the writes; this module owns WHAT a receipt is and WHEN an action may run
// again. Splitting it out is what lets the policy table be tested without a
// store, and keeps executor.js's per-action flow readable.
//
// THE PROBLEM THIS EXISTS FOR. Before 1C, `runActionStage` started at index 0
// on every entry: a repair re-run, a verification repair and a restart each
// re-dispatched actions that had already landed. Measured on af3fbf01, a
// two-action stage that failed on its second action dispatched the sequence
// first, second, first, second. The fix is a durable record written BEFORE the
// dispatch and settled after it, consulted on every entry.
//
// THE POLICY IS CONSERVATIVE ON PURPOSE. Evidence that an effect did NOT land
// (`notExecuted:true`) is the only failure the ordinary repair policy may
// retry. Everything else that is not a proven success is `uncertain`, and an
// uncertain action is only resumed when its producer declares that it absorbs
// a replay of the same operation key (`dedupesOperation`). Otherwise it parks
// for a human. A false `confirmed` would skip a re-attempt that should have
// happened; the one way this slice could CAUSE a duplicate effect is to retry
// something uncertain, so it does not do that without a producer contract.
//
// 1C invents no second evidence standard: `unverified` is the existing
// dispatch contract's "not proven" marker (dispatch-action.js's evidence
// contract), and `effectMayHaveLanded` is hub.js's timeout marker.

const ATTEMPT_LIMIT = 20;   // newest N attempts per operation; the review of
                            // old attempts survives across revisions instead of
                            // being pruned with them (operations are never removed).
const REASON_LIMIT = 200;   // evidence prose persisted for the operator.
const NOTE_LIMIT = 500;

const RECEIPT_STATES = ['attempted', 'confirmed', 'proven-not-applied', 'uncertain'];

const { reasonText } = require('../util/reason-text');

// Operation identity — "the same side effect", not "the same action slot".
//
// `plan.revision` is the Wave 1B server-minted identity (plan-revision.js),
// not verification-evidence.js's hash: the revision is frozen for the authored
// plan and every material edit mints a new one. Position is safe as an
// identity ONLY because the revision freezes it — any edit or reorder mints a
// new revision and therefore new keys.
//
// When the plan supplies an action id, the id PLUS the position is used:
// a duplicate id must not collapse two different actions into one operation.
// The position still disambiguates under a frozen revision, where order cannot
// change without minting a new revision anyway.
//
// A revised plan therefore treats the current action stage as needing
// reconciliation rather than replaying it: the old receipts are scoped to the
// previous revision, so the executor seeds the stage under the new revision
// and parks instead of re-dispatching an action that may already have landed.
//
// The key is opaque by contract: nothing parses it. The receipt carries
// stageId/actionIndex/actionId for display and for humans reading the record.
function operationIdFor({ engagementId, planRevision, stageId, actionIndex, actionId }) {
  if (!engagementId || !planRevision || !stageId) return null;
  const identity = actionId
    ? 'id:' + actionId + '#' + Number(actionIndex)
    : 'a' + Number(actionIndex);
  return 'op1:' + engagementId + ':' + planRevision + ':' + stageId + ':' + identity;
}

// What the dispatch evidence proves. Table in the Wave 1C brief §5.3.
//   confirmed          — the producer asserts delivery (ok, and not unverified)
//   proven-not-applied — the producer says it never touched the world
//   uncertain          — anything else, INCLUDING ok:true+notExecuted (a
//                        contradictory shape proves nothing) and a timeout
//                        whose effect may already have landed
function classify(result) {
  if (!result || typeof result !== 'object') return 'uncertain';
  if (result.effectMayHaveLanded === true) return 'uncertain';
  if (result.ok === true) {
    if (result.notExecuted === true) return 'uncertain';
    return result.unverified === true ? 'uncertain' : 'confirmed';
  }
  if (result.notExecuted === true) return 'proven-not-applied';
  return 'uncertain';
}

// The honest number of attempts made for this operation. `attempts[]` is
// capped at ATTEMPT_LIMIT (20), so its LENGTH stops growing past the cap and
// must never be compared against a decision's `attemptsAtDecision`; the
// monotonic `attemptCount` is the attempt number. A receipt written before
// attemptCount existed falls back to the array length.
function attemptNumber(receipt) {
  if (!receipt) return 0;
  return Number.isInteger(receipt.attemptCount) ? receipt.attemptCount : (receipt.attempts || []).length;
}

// May this action be dispatched again?
//
// `attempted` and `uncertain` share one branch because a crash after the
// pre-dispatch write but before the settle may have invoked: the honest reading
// of an open attempt is "uncertain". An uncertainty is resumed only when the
// destination documents same-key deduplication AND receives the same persisted
// key; otherwise it parks for reconciliation.
//
// A resolution authorises exactly ONE attempt: the attempt NUMBER must equal
// `resolution.attemptsAtDecision`. Once that attempt has been spent the row
// falls back to the ordinary uncertain rule. The attempt number, never the
// capped array length, is the comparison.
function decide(receipt, dedupesOperation) {
  if (!receipt) return 'attempt';
  if (receipt.resolution && receipt.resolution.decision === 'abandon') return 'skip';
  if (receipt.state === 'confirmed') return 'skip';
  if (receipt.state === 'proven-not-applied') return 'attempt';
  if (receipt.resolution && receipt.resolution.decision === 'retry' &&
      attemptNumber(receipt) === receipt.resolution.attemptsAtDecision) {
    return 'attempt';
  }
  return dedupesOperation === true ? 'attempt' : 'reconcile';
}

function findReceipt(receipts, operationId) {
  if (!Array.isArray(receipts) || !operationId) return null;
  for (let i = 0; i < receipts.length; i++) {
    if (receipts[i] && receipts[i].operationId === operationId) return receipts[i];
  }
  return null;
}

// The evidence a receipt keeps. Deliberately a small, stable shape: the raw
// dispatch result can carry payloads (file contents, row dumps) that must
// not be copied into the engagement record, and `reason` is the one field an
// operator needs to make a reconciliation decision.
function evidenceOf(result) {
  const r = (result && typeof result === 'object') ? result : {};
  const reason = reasonText(r.reason) || reasonText(r.result) || reasonText(r.error);
  return {
    ok: r.ok === true,
    notExecuted: r.notExecuted === true,
    effectMayHaveLanded: r.effectMayHaveLanded === true,
    unverified: r.unverified === true,
    reason: String(reason || '').slice(0, REASON_LIMIT)
  };
}

function boundedNote(note) {
  if (note == null) return null;
  return String(note).slice(0, NOTE_LIMIT);
}

// Begin an attempt: the pre-dispatch write. The returned receipt is what the
// settle call will complete. An existing receipt moves back to `attempted`
// (that is the honest state while the call is open) and gains an attempt.
function beginAttempt(receipts, meta) {
  const list = Array.isArray(receipts) ? receipts.slice() : [];
  const at = meta.at;
  const index = list.findIndex(r => r && r.operationId === meta.operationId);
  if (index === -1) {
    const receipt = {
      operationId: meta.operationId,
      planRevision: meta.planRevision,
      stageId: meta.stageId,
      actionIndex: meta.actionIndex,
      actionId: meta.actionId || null,
      tool: meta.tool,
      state: 'attempted',
      attemptCount: 1,
      attempts: [{ n: 1, at: at, settledAt: null, state: 'attempted', evidence: null }],
      resolution: null,
      createdAt: at,
      updatedAt: at
    };
    list.push(receipt);
    return { receipts: list, receipt: receipt, attemptN: 1 };
  }
  const previous = list[index];
  const attemptN = (previous.attemptCount || (previous.attempts || []).length || 0) + 1;
  const attempts = (previous.attempts || []).slice();
  attempts.push({ n: attemptN, at: at, settledAt: null, state: 'attempted', evidence: null });
  const receipt = Object.assign({}, previous, {
    state: 'attempted',
    attemptCount: attemptN,
    attempts: attempts.slice(-ATTEMPT_LIMIT),
    updatedAt: at
  });
  list[index] = receipt;
  return { receipts: list, receipt: receipt, attemptN: attemptN };
}

// Settle the attempt identified by `attemptN`. Refuses to invent a receipt:
// if the operation is no longer present (or the attempt was capped away by a
// long-running operation) nothing is written and the caller reports the write
// failure rather than pretending the outcome was recorded.
function settleAttempt(receipts, operationId, attemptN, state, evidence, at) {
  const list = Array.isArray(receipts) ? receipts.slice() : [];
  const index = list.findIndex(r => r && r.operationId === operationId);
  if (index === -1) return { receipts: list, receipt: null };
  const previous = list[index];
  let found = false;
  const attempts = (previous.attempts || []).map(attempt => {
    if (!attempt || attempt.n !== attemptN) return attempt;
    found = true;
    return Object.assign({}, attempt, { settledAt: at, state: state, evidence: evidence || null });
  });
  if (!found) return { receipts: list, receipt: null };
  const receipt = Object.assign({}, previous, { state: state, attempts: attempts, updatedAt: at });
  list[index] = receipt;
  return { receipts: list, receipt: receipt };
}

// The one fixed reason a seeded pre-1C receipt carries. Exported so the writer
// and the test assert the same string rather than two copies drifting.
const LEGACY_ATTEMPT_REASON = 'pre-receipt stage attempt; execution unknown';

// Seed the receipt a pre-1C record could not have written.
//
// A stage persisted BEFORE 1C with a failed/repairing result was interrupted
// mid-attempt: an action before the failure may already have landed and there
// is no record saying which. This creates ONE synthetic, already-settled
// uncertain attempt — it is not a dispatch this process made, so it does not
// go through beginAttempt/settleAttempt, and the record must not pretend that
// it did (hence `settledAt` set at the same instant and the explicit
// "execution unknown" evidence). `resolution` stays null: nothing has been
// decided about this operation yet. A real attempt with the same operation
// identity is left untouched, which is what makes the seed idempotent.
//
// `legacySeed:true` marks the receipt as synthetic. The executor uses it to
// keep such an operation conservative: its original attempt carried no
// operation key, so no producer dedupe contract can have a recorded result for
// it. An operator retry still works (decide's resolution rule runs first).
function seedUncertain(receipts, meta) {
  const list = Array.isArray(receipts) ? receipts.slice() : [];
  const at = meta.at;
  const index = list.findIndex(r => r && r.operationId === meta.operationId);
  if (index !== -1) return { receipts: list, receipt: list[index], seeded: false };
  const evidence = {
    ok: false,
    notExecuted: false,
    effectMayHaveLanded: true,
    unverified: true,
    reason: LEGACY_ATTEMPT_REASON
  };
  const receipt = {
    operationId: meta.operationId,
    planRevision: meta.planRevision,
    stageId: meta.stageId,
    actionIndex: meta.actionIndex,
    actionId: meta.actionId || null,
    tool: meta.tool,
    state: 'uncertain',
    attemptCount: 1,
    attempts: [{ n: 1, at: at, settledAt: at, state: 'uncertain', evidence: evidence }],
    resolution: null,
    legacySeed: true,
    createdAt: at,
    updatedAt: at
  };
  list.push(receipt);
  return { receipts: list, receipt: receipt, seeded: true };
}

module.exports = {
  ATTEMPT_LIMIT,
  REASON_LIMIT,
  NOTE_LIMIT,
  RECEIPT_STATES,
  LEGACY_ATTEMPT_REASON,
  operationIdFor,
  classify,
  decide,
  attemptNumber,
  findReceipt,
  evidenceOf,
  beginAttempt,
  settleAttempt,
  seedUncertain,
  boundedNote
};
