'use strict';

// test/engagements/receipts.test.js — Wave 1C (2026-12-05).
//
// Pure policy tests for engagements/receipts.js. No store, no bus: the
// classifier and the decision table are the two places a mistake would be
// invisible in an integration test (a wrong row either retries an effect that
// may have landed, or parks an action that certainly did not run), so they are
// pinned cell by cell.
//
// Negative controls: the `ok + verified` cell must stay `confirmed` (the policy
// is not park-everything), the `plain ok:false` cell must stay `uncertain` (a
// generic transport error is not proof of non-execution), and `decide` must
// skip a confirmed receipt even when a resolution says retry (a resolution
// cannot resurrect an action that already landed).

const assert = require('node:assert/strict');
const { test } = require('node:test');
const receipts = require('../../src/core/engagements/receipts');
const { createEngagementRecord, validateEngagement } = require('../../src/core/engagements/schema');

function receipt(state, extra) {
  return Object.assign({
    operationId: 'op1:eng-1:plan-a:stage-1:a0',
    state: state,
    attempts: [],
    resolution: null
  }, extra || {});
}

test('T6 — the classifier table: only proven delivery is confirmed and only notExecuted is proven-not-applied', () => {
  const cases = [
    ['no result at all', undefined, 'uncertain'],
    ['a null result', null, 'uncertain'],
    ['a non-object result', 'done', 'uncertain'],
    ['notExecuted (pre-invoke refusal)', { ok: false, result: 'circuit-open', notExecuted: true }, 'proven-not-applied'],
    ['a timeout whose effect may have landed', { ok: false, result: 'tool-timeout', effectMayHaveLanded: true }, 'uncertain'],
    ['success without delivery evidence', { ok: true, unverified: true, reason: 'not confirmed' }, 'uncertain'],
    ['success with delivery evidence', { ok: true, result: { delivered: true } }, 'confirmed'],
    ['a plain failure with no provenance', { ok: false, result: 'transport-reset' }, 'uncertain'],
    ['the contradictory ok:true+notExecuted shape', { ok: true, notExecuted: true }, 'uncertain'],
    ['effectMayHaveLanded even alongside ok:true', { ok: true, effectMayHaveLanded: true }, 'uncertain']
  ];
  for (const [name, result, expected] of cases) {
    assert.equal(receipts.classify(result), expected, name);
  }
});

test('T7 — the decision table: confirmed skipped, proven-not-applied retried, uncertain only under a dedupe contract', () => {
  const retryUnspent = { decision: 'retry', attemptsAtDecision: 1 };
  const retrySpent = { decision: 'retry', attemptsAtDecision: 1 };
  const cases = [
    ['no receipt, no dedupe', null, false, 'attempt'],
    ['no receipt, dedupe declared', null, true, 'attempt'],
    ['confirmed, no dedupe', receipt('confirmed'), false, 'skip'],
    ['confirmed, dedupe declared', receipt('confirmed'), true, 'skip'],
    ['proven-not-applied', receipt('proven-not-applied'), false, 'attempt'],
    ['attempted (crash before settle), no dedupe', receipt('attempted', { attempts: [{}] }), false, 'reconcile'],
    ['attempted (crash before settle), dedupe declared', receipt('attempted', { attempts: [{}] }), true, 'attempt'],
    ['uncertain, no dedupe', receipt('uncertain', { attempts: [{}] }), false, 'reconcile'],
    ['uncertain, dedupe declared', receipt('uncertain', { attempts: [{}] }), true, 'attempt'],
    ['uncertain + resolution retry, attempt unspent',
      receipt('uncertain', { attempts: [{}], resolution: retryUnspent }), false, 'attempt'],
    ['uncertain + resolution retry, attempt spent',
      receipt('uncertain', { attempts: [{}, {}], resolution: retrySpent }), false, 'reconcile'],
    ['uncertain + resolution retry spent, dedupe declared',
      receipt('uncertain', { attempts: [{}, {}], resolution: retrySpent }), true, 'attempt'],
    ['attempted + resolution retry unspent',
      receipt('attempted', { attempts: [{}], resolution: retryUnspent }), false, 'attempt'],
    ['uncertain + resolution abandon, even with dedupe',
      receipt('uncertain', { attempts: [{}], resolution: { decision: 'abandon', attemptsAtDecision: 1 } }), true, 'skip'],
    ['a resolution cannot resurrect a confirmed action',
      receipt('confirmed', { attempts: [{}], resolution: { decision: 'retry', attemptsAtDecision: 1 } }), false, 'skip']
  ];
  for (const [name, value, dedupes, expected] of cases) {
    assert.equal(receipts.decide(value, dedupes), expected, name);
  }
});

test('T15 — the operation identity is stable within a revision, unique per action, and revision-scoped', () => {
  const base = {
    engagementId: 'eng-1', planRevision: 'plan-a', stageId: 'stage-1',
    actionIndex: 0, actionId: null
  };
  const id = receipts.operationIdFor(base);
  assert.equal(typeof id, 'string');

  // Stable across a receipt write: the key is derived only from the frozen
  // plan identity, never from receipt state.
  const begun = receipts.beginAttempt([], Object.assign({ at: 1 }, base, {
    operationId: id, tool: 'send'
  }));
  receipts.settleAttempt(begun.receipts, id, 1, 'confirmed', receipts.evidenceOf({ ok: true }), 2);
  assert.equal(receipts.operationIdFor(base), id);

  // A new revision is a new operation — a revised plan cannot inherit the old
  // receipt's "already confirmed".
  assert.notEqual(receipts.operationIdFor(Object.assign({}, base, { planRevision: 'plan-b' })), id);

  // Two identical actions in one stage are distinct effects by position.
  assert.notEqual(receipts.operationIdFor(Object.assign({}, base, { actionIndex: 1 })), id);

  // A plan-supplied action id wins over position.
  const byActionId = receipts.operationIdFor(Object.assign({}, base, { actionIndex: 5, actionId: 'act-9' }));
  assert.match(byActionId, /:id:act-9#5$/);
  assert.notEqual(byActionId, receipts.operationIdFor(Object.assign({}, base, { actionIndex: 5 })));

  // No revision means no operation identity, and the caller takes the legacy path.
  assert.equal(receipts.operationIdFor(Object.assign({}, base, { planRevision: null })), null);
});

test('receipt history and evidence prose are bounded', () => {
  let list = [];
  let operationId = null;
  for (let n = 1; n <= 25; n++) {
    if (!operationId) operationId = receipts.operationIdFor({
      engagementId: 'eng-1', planRevision: 'plan-a', stageId: 'stage-1', actionIndex: 0
    });
    const begun = receipts.beginAttempt(list, {
      operationId: operationId, planRevision: 'plan-a', stageId: 'stage-1',
      actionIndex: 0, actionId: null, tool: 'send', at: n
    });
    list = begun.receipts;
    // Leave every attempt open: this is the "capped at 20" contract, not a
    // claim about any particular outcome.
  }
  const stored = receipts.findReceipt(list, operationId);
  assert.equal(stored.attemptCount, 25, 'attemptCount stays honest when attempts is capped');
  assert.equal(stored.attempts.length, receipts.ATTEMPT_LIMIT);
  assert.equal(stored.attempts[stored.attempts.length - 1].n, 25, 'the newest attempts are kept');
  assert.equal(stored.attempts[0].n, 6, 'the oldest attempts are the ones dropped');

  const long = receipts.evidenceOf({ ok: false, result: 'x'.repeat(1000) });
  assert.equal(long.reason.length, receipts.REASON_LIMIT);
});

test('seedUncertain writes one honest synthetic attempt and never overwrites a real receipt', () => {
  const base = {
    operationId: 'op1:eng-1:plan-a:stage-1:a0',
    planRevision: 'plan-a', stageId: 'stage-1', actionIndex: 0,
    actionId: null, tool: 'send', at: 7
  };

  const first = receipts.seedUncertain([], base);
  assert.equal(first.seeded, true);
  assert.equal(first.receipts.length, 1);
  const receipt = first.receipt;
  assert.equal(receipt.state, 'uncertain');
  assert.equal(receipt.attemptCount, 1);
  assert.equal(receipt.resolution, null, 'nothing has been decided about it');
  assert.equal(receipt.legacySeed, true, 'synthetic, and it says so');
  assert.deepEqual(receipt.attempts, [{
    n: 1, at: 7, settledAt: 7, state: 'uncertain',
    evidence: {
      ok: false, notExecuted: false, effectMayHaveLanded: true, unverified: true,
      reason: receipts.LEGACY_ATTEMPT_REASON
    }
  }]);

  // The seed is idempotent: a real attempt for the same operation identity is
  // left exactly as it is.
  const real = receipts.beginAttempt([], Object.assign({}, base, { at: 10 }));
  const again = receipts.seedUncertain(real.receipts, Object.assign({}, base, { at: 11 }));
  assert.equal(again.seeded, false);
  assert.equal(again.receipt.operationId, base.operationId);
  assert.equal(again.receipt.state, 'attempted');
  assert.equal(again.receipt.attempts.length, 1);
  assert.equal(again.receipts.length, 1);
});

test('boundedNote leaves a missing note alone and caps a long one at NOTE_LIMIT', () => {
  assert.equal(receipts.boundedNote(null), null);
  assert.equal(receipts.boundedNote(undefined), null);
  assert.equal(receipts.boundedNote('short note'), 'short note');
  const long = 'x'.repeat(receipts.NOTE_LIMIT + 100);
  const bounded = receipts.boundedNote(long);
  assert.equal(bounded.length, receipts.NOTE_LIMIT, 'a pathological note is cut to the limit, not stored whole');
  assert.equal(bounded, long.slice(0, receipts.NOTE_LIMIT));
});

test('schema validation accepts only well-formed action receipts', () => {
  const withReceipts = value => {
    const record = createEngagementRecord({ initialIntent: 'receipt schema' });
    if (value !== undefined) {
      record.execution = Object.assign({}, record.execution, { actionReceipts: value });
    }
    return record;
  };

  const notArray = validateEngagement(withReceipts({}));
  assert.equal(notArray.ok, false);
  assert.ok(notArray.errors.some(error => error.includes('execution.actionReceipts must be an array')),
    'a non-array receipts value must be rejected, not treated as an empty history');

  const missingId = validateEngagement(withReceipts([{ state: 'confirmed' }]));
  assert.equal(missingId.ok, false);
  assert.ok(missingId.errors.some(error => error.includes('operationId')),
    'a receipt without an operation identity must be rejected');

  const badState = validateEngagement(withReceipts([{ operationId: 'op', state: 'weird' }]));
  assert.equal(badState.ok, false);
  assert.ok(badState.errors.some(error => error.includes('state must be')),
    'a receipt state outside the enum must be rejected');

  assert.equal(validateEngagement(withReceipts([{
    operationId: 'op',
    state: 'confirmed',
    attempts: [{ n: 1, at: 1, settledAt: 2, state: 'confirmed', evidence: { ok: true } }]
  }])).ok, true, 'a well-formed receipt validates');
  assert.equal(validateEngagement(withReceipts([])).ok, true, 'an empty receipts array is ordinary');
  assert.equal(validateEngagement(withReceipts(undefined)).ok, true, 'a legacy record with no receipts is ordinary');
});

test('F3 — the attempt cap is judged by attemptCount, never by the capped array length', () => {
  const attempts = [];
  for (let n = 1; n <= receipts.ATTEMPT_LIMIT; n++) {
    attempts.push({ n, at: 1, settledAt: 2, state: 'uncertain', evidence: null });
  }
  // A retry decided at attempt 20, then one more attempt made it 21: the array
  // is still 20 long, so an array-length comparison would authorise forever.
  const capped = {
    operationId: 'op', state: 'uncertain', attemptCount: 21,
    attempts: attempts,
    resolution: { decision: 'retry', attemptsAtDecision: 20 }
  };
  assert.equal(receipts.attemptNumber(capped), 21);
  assert.equal(receipts.decide(capped, false), 'reconcile',
    'a spent retry at the cap parks, it is not authorised again');
  assert.equal(receipts.decide(capped, true), 'attempt',
    'the producer dedupe rule is separate from the spent-retry rule');

  // A genuinely unspent retry (the attempt number still equals the decision)
  // still authorises exactly one attempt.
  const unspent = Object.assign({}, capped, { attemptCount: 20 });
  assert.equal(receipts.decide(unspent, false), 'attempt');

  // A receipt written before attemptCount existed falls back to the array.
  assert.equal(receipts.attemptNumber({ attempts: [{}, {}] }), 2);
  assert.equal(receipts.attemptNumber(null), 0);
});

test('F7 — a receipt history must be an array and terminal states need settled evidence', () => {
  const withReceipts = value => {
    const record = createEngagementRecord({ initialIntent: 'receipt schema' });
    record.execution = Object.assign({}, record.execution, { actionReceipts: value });
    return record;
  };

  const noAttempts = validateEngagement(withReceipts([{ operationId: 'op', state: 'confirmed' }]));
  assert.equal(noAttempts.ok, false);
  assert.ok(noAttempts.errors.some(error => error.includes('attempts must be an array')),
    'a confirmed receipt with no history is unauditable');

  const corruptConfirmed = validateEngagement(withReceipts([{
    operationId: 'op',
    state: 'confirmed',
    attempts: [{ n: 1, at: 1, settledAt: null, state: 'attempted', evidence: null }]
  }]));
  assert.equal(corruptConfirmed.ok, false);
  assert.ok(corruptConfirmed.errors.some(error => error.includes('settled attempt with the same state')),
    'a confirmed receipt needs a settled attempt that says confirmed');

  const mismatched = validateEngagement(withReceipts([{
    operationId: 'op',
    state: 'confirmed',
    attempts: [{ n: 1, at: 1, settledAt: 2, state: 'uncertain', evidence: null }]
  }]));
  assert.equal(mismatched.ok, false, 'the settled attempt must record the terminal state');

  const validProven = validateEngagement(withReceipts([{
    operationId: 'op',
    state: 'proven-not-applied',
    attempts: [{ n: 1, at: 1, settledAt: 2, state: 'proven-not-applied', evidence: { notExecuted: true } }]
  }]));
  assert.equal(validProven.ok, true, 'a well-formed terminal receipt still validates');

  const validOpen = validateEngagement(withReceipts([{
    operationId: 'op', state: 'attempted', attempts: [{ n: 1, at: 1, settledAt: null, state: 'attempted', evidence: null }]
  }]));
  assert.equal(validOpen.ok, true, 'an open attempt needs no settled evidence yet');
});
