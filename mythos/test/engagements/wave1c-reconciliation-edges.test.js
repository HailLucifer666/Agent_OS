'use strict';

// Wave 1C — revision churn, the attempt cap and the decision-guard edges.
//
// Split out of wave1c-reconciliation.test.js to keep every test file under the
// house 800-line limit (test/file-size-ratchet.test.js). The tests are
// unchanged: T18(f) is the revision-less completed-stage case, F5 is the
// material-plan-edit case, F3 is the 20-attempt cap, F6 is the first-decision
// park requirement. The shared fixtures live in wave1c-helpers.js.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { operationIdFor } = require('../../src/core/engagements/receipts');
const { fixture, seedActionStage, waitFor, receiptOf } = require('./wave1c-helpers');

test('T18(f) — verification repair of a completed pre-1C stage seeds and parks instead of replaying', async t => {
  const h = fixture(t, tool => {
    if (tool === 'run_command') return { ok: false, result: { error: 'check-failed', exitCode: 1 } };
    return { ok: true, result: { ok: true } };
  }, null, null, { RUN_COMMAND_ALLOWLIST: 'node:--version' });
  const record = h.store.read(h.id);
  record.status = 'VERIFYING';
  record.plan = {
    currentStageIndex: 0,
    stages: [{
      id: 'action-stage', kind: 'action', name: 'Action stage',
      actions: [{ tool: 'one', args: {} }, { tool: 'two', args: {} }],
      verification: { type: 'command', cmd: 'node --version' }
    }]
  };
  record.execution = {
    stageResults: [{ stageId: 'action-stage', status: 'success' }],
    currentStageId: 'action-stage',
    repairBudget: { used: 0, max: 2 }
  };
  h.store.write(record);

  await h.manager.executor.runVerificationSweep(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['run_command'],
    'the failing check runs, but no action from the completed stage is replayed');
  const final = h.store.read(h.id);
  assert.equal(final.execution.reconciliation.state, 'pending');
  assert.equal(final.execution.reconciliation.stageId, 'action-stage');
  const seeded = final.execution.actionReceipts.filter(receipt => receipt.legacySeed);
  assert.equal(seeded.length, 2, 'both actions are seeded under the current revision');
  assert.equal(final.status, 'EXECUTING', 'a park is not a failure and does not block');
});

test('F5 — a material plan edit treats the stage as needing reconciliation, never a replay', async t => {
  const h = fixture(t, tool => {
    if (tool === 'run_command') return { ok: false, result: { error: 'check-failed', exitCode: 1 } };
    return { ok: true, result: { ok: true } };
  }, null, null, { RUN_COMMAND_ALLOWLIST: 'node:--version' });
  const record = h.store.read(h.id);
  record.status = 'EXECUTING';
  record.plan = {
    currentStageIndex: 0,
    stages: [{
      id: 'action-stage', kind: 'action', name: 'Action stage',
      actions: [{ tool: 'one', args: {} }],
      verification: { type: 'research', claims: ['The fixture ran'] }
    }]
  };
  record.execution = { stageResults: [], currentStageId: null, repairBudget: { used: 0, max: 2 } };
  h.store.write(record);

  // First run: the action is confirmed under revision R1 and the stage completes.
  await h.manager.executor.runEngagement(h.id);
  const afterRun = h.store.read(h.id);
  const r1 = afterRun.plan.revision;
  const r1Receipt = receiptOf(afterRun, 'one');
  assert.equal(r1Receipt.state, 'confirmed');
  assert.equal(r1Receipt.planRevision, r1);
  assert.equal(afterRun.status, 'VERIFYING');

  // A material plan edit mints R2 (and makes the check fail so the verification
  // repair reaches the completed stage).
  afterRun.plan = Object.assign({}, afterRun.plan, {
    stages: [Object.assign({}, afterRun.plan.stages[0], {
      name: 'Action stage (revised)',
      verification: { type: 'command', cmd: 'node --version' }
    })]
  });
  h.store.write(afterRun);
  const revised = h.store.read(h.id);
  assert.notEqual(revised.plan.revision, r1, 'the material edit minted a new revision');
  const r2 = revised.plan.revision;

  h.calls.length = 0;
  await h.manager.executor.runVerificationSweep(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['run_command'], 'the R1 action is never replayed');
  const final = h.store.read(h.id);
  assert.equal(final.execution.reconciliation.state, 'pending');
  const seeded = final.execution.actionReceipts.filter(receipt => receipt.legacySeed);
  assert.equal(seeded.length, 1, 'the stage is seeded under the new revision');
  assert.equal(seeded[0].planRevision, r2);
  const old = final.execution.actionReceipts.find(receipt => receipt.planRevision === r1);
  assert.equal(old.state, 'confirmed', 'the old receipt is preserved for review');
});

test('F3 — a capped receipt is resolved again by attempt number, not array length', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [{ tool: 'flaky', args: {} }]);
  const record = h.store.read(h.id);
  const revision = record.plan.revision;
  const operationId = operationIdFor({
    engagementId: h.id, planRevision: revision, stageId: 'action-stage', actionIndex: 0, actionId: null
  });
  const attempts = [];
  for (let n = 1; n <= 20; n++) {
    attempts.push({
      n, at: 1, settledAt: 2, state: 'uncertain',
      evidence: { ok: false, notExecuted: false, effectMayHaveLanded: true, unverified: true, reason: 'earlier' }
    });
  }
  // Attempt 21 was made but the array is capped at 20; the previous decision
  // was made at attempt 20, so the retry is spent.
  record.execution = {
    stageResults: [],
    currentStageId: 'action-stage',
    repairBudget: { used: 0, max: 2 },
    actionReceipts: [{
      operationId: operationId, planRevision: revision, stageId: 'action-stage', actionIndex: 0,
      actionId: null, tool: 'flaky', state: 'uncertain', attemptCount: 21,
      attempts: attempts.slice(0, 20),
      resolution: { decision: 'retry', at: 1, note: 'earlier', attemptsAtDecision: 20 },
      createdAt: 1, updatedAt: 2
    }],
    reconciliation: {
      state: 'pending', operationId: operationId, stageId: 'action-stage', actionIndex: 0,
      tool: 'flaky', reason: 'uncertain: earlier', at: 2
    }
  };
  h.store.write(record);

  const resolved = await h.manager.executor.resolveReconciliation(
    h.id, operationId, 'retry', 'again after the cap');
  assert.equal(resolved.ok, true, 'a capped retry with a settled attempt is decidable again');
  assert.equal(resolved.receipt.resolution.attemptsAtDecision, 21, 'the decision records the attempt number');
  assert.equal(resolved.receipt.resolutionHistory.length, 1);

  await waitFor(() => {
    const receipt = receiptOf(h.store.read(h.id), 'flaky');
    return receipt && receipt.state === 'confirmed';
  }, 'the authorised attempt to run and settle');
  const final = receiptOf(h.store.read(h.id), 'flaky');
  assert.equal(final.attemptCount, 22, 'exactly one new attempt was authorised');
  assert.equal(h.calls.length, 1, 'one dispatch for the new decision');
});

test('F6 — a first decision requires a pending park, so a live attempt cannot be decided', async t => {
  const h = fixture(t, () => { throw new Error('socket-reset'); });
  const record = seedActionStage(h, [{ tool: 'boom', args: {} }]);
  const realWrite = h.store.write.bind(h.store);
  h.store.write = function (rec) {
    const list = rec && rec.execution && rec.execution.actionReceipts;
    if (Array.isArray(list) && list.some(r => r && r.state !== 'attempted')) {
      throw new Error('process-died-before-settle');
    }
    return realWrite(rec);
  };
  await h.manager.executor.runStage(record, record.plan.stages[0]);
  h.store.write = realWrite;

  const crashed = receiptOf(h.store.read(h.id), 'boom');
  assert.equal(crashed.state, 'attempted');
  assert.equal(h.store.read(h.id).execution.reconciliation, undefined, 'precondition: no park exists');

  const decided = await h.manager.executor.resolveReconciliation(
    h.id, crashed.operationId, 'retry', 'too early');
  assert.equal(decided.ok, false);
  assert.equal(decided.code, 'not-reconcilable',
    'a live attempt with no visible park cannot be decided');
});
