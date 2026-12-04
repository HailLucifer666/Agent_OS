'use strict';

// Wave 1C — the reconciliation side of action receipts: operator decisions,
// parking discipline, provenance, the pre-1C mid-stage rule, the reconcile
// route and the leash gate.
//
// Split from wave1c-action-receipts.test.js so each file stays under the house
// 800-line limit (test/file-size-ratchet.test.js counts new test files). File
// placement and imports are the only changes: every test name, precondition
// and assertion below is verbatim, and the staged four plus T5/T8/T9 stay in
// the other file. The shared fixtures live in wave1c-helpers.js.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mountEngagementsRoutes } = require('../../server/routes/engagements');
const {
  fixture, seedActionStage, restart, waitFor, receiptOf, hubFixture
} = require('./wave1c-helpers');

test('T10 — a resolved retry completes with the same key, and a later restart replays nothing', async t => {
  const h = fixture(t, (tool, call, calls) => {
    if (tool !== 'send') return { ok: true, result: { ok: true } };
    const attempt = calls.filter(c => c.tool === 'send').length;
    return attempt === 1
      ? { ok: false, result: 'tool-timeout', effectMayHaveLanded: true }
      : { ok: true, result: { delivered: true } };
  });
  seedActionStage(h, [{ tool: 'send', args: {} }]);

  await h.manager.executor.runEngagement(h.id);
  const parked = h.store.read(h.id).execution.reconciliation;
  assert.equal(parked.state, 'pending');

  const resolved = await h.manager.executor.resolveReconciliation(
    h.id, parked.operationId, 'retry', 'operator: retry it');
  assert.equal(resolved.ok, true, 'the first resolution is accepted');
  await waitFor(() => {
    const receipt = receiptOf(h.store.read(h.id), 'send');
    return receipt && receipt.state === 'confirmed';
  }, 'the resolved retry to settle confirmed');

  const receipt = receiptOf(h.store.read(h.id), 'send');
  assert.equal(receipt.resolution.decision, 'retry');
  assert.equal(receipt.resolution.attemptsAtDecision, 1, 'the resolution authorised exactly one attempt');
  assert.equal(h.calls.filter(c => c.tool === 'send').length, 2, 'the retry used the same operation once');

  // A second resolve of the same operation is a conflict (route: 409), never
  // another authorisation — the receipt already carries a decision.
  const twice = await h.manager.executor.resolveReconciliation(
    h.id, parked.operationId, 'retry', 'again');
  assert.equal(twice.ok, false);
  assert.equal(twice.code, 'not-reconcilable');

  h.calls.length = 0;
  const executor = restart(h);
  await executor.runEngagement(h.id);
  assert.deepEqual(h.calls.map(c => c.tool), [], 'a confirmed action is not replayed after a restart');
  assert.equal(receiptOf(h.store.read(h.id), 'send').resolution.decision, 'retry',
    'the resolution stays on the record for audit');
});

test('T11 — a resolved abandon skips the uncertain action and lets the rest of the stage run', async t => {
  const h = fixture(t, tool => {
    if (tool === 'send') return { ok: false, result: 'tool-timeout', effectMayHaveLanded: true };
    return { ok: true, result: { ok: true } };
  });
  seedActionStage(h, [{ tool: 'send', args: {} }, { tool: 'after', args: {} }]);

  await h.manager.executor.runEngagement(h.id);
  const parked = h.store.read(h.id).execution.reconciliation;
  assert.equal(parked.state, 'pending');

  const resolved = await h.manager.executor.resolveReconciliation(
    h.id, parked.operationId, 'abandon', 'operator: do not send it again');
  assert.equal(resolved.ok, true);
  await waitFor(() => h.calls.some(c => c.tool === 'after'), 'the stage to continue past the abandoned action');

  assert.deepEqual(h.calls.map(c => c.tool), ['send', 'after'],
    'the abandoned action is skipped, not re-dispatched');
  const receipt = receiptOf(h.store.read(h.id), 'send');
  assert.equal(receipt.state, 'uncertain', 'an abandon never rewrites the uncertainty it was decided on');
  assert.equal(receipt.resolution.decision, 'abandon');
  assert.equal(h.store.read(h.id).execution.reconciliation.state, 'resolved');
});

test('T12 — a park keeps EXECUTING, burns no repair budget and does not re-run a completed sibling stage', async t => {
  const h = fixture(t, tool => {
    if (tool === 'park-me') return { ok: false, result: 'ambiguous-transport-error' };
    return { ok: true, result: { ok: true } };
  });
  const record = h.store.read(h.id);
  record.status = 'EXECUTING';
  record.plan = {
    currentStageIndex: 0,
    stages: [
      {
        id: 'first-stage', kind: 'action', name: 'First stage',
        actions: [{ tool: 'first', args: {} }],
        verification: { type: 'research', claims: ['The fixture ran'] }
      },
      {
        id: 'second-stage', kind: 'action', name: 'Second stage',
        actions: [{ tool: 'park-me', args: {} }],
        verification: { type: 'research', claims: ['The fixture ran'] }
      }
    ]
  };
  record.execution = { stageResults: [], currentStageId: null, repairBudget: { used: 0, max: 2 } };
  h.store.write(record);

  await h.manager.executor.runEngagement(h.id);

  const afterPark = h.store.read(h.id);
  assert.equal(afterPark.status, 'EXECUTING',
    'a park is resolvable, so it must not become REPAIRING or BLOCKED');
  assert.equal(afterPark.execution.repairBudget.used, 0, 'a park burns no repair budget');
  assert.equal(afterPark.execution.reconciliation.stageId, 'second-stage');
  assert.deepEqual(h.calls.map(c => c.tool), ['first', 'park-me']);
  assert.equal(h.bus._emitted().filter(e => e.type === 'engagement.stage_failed').length, 0,
    'a park is not a stage failure');

  h.calls.length = 0;
  const executor = restart(h);
  await executor.runEngagement(h.id);
  assert.deepEqual(h.calls.map(c => c.tool), [],
    'the completed sibling stays done and the parked stage makes no call');
});

test('T12b — a pending park for one stage does not block a different stage', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  const record = h.store.read(h.id);
  record.status = 'EXECUTING';
  record.plan = {
    currentStageIndex: 0,
    stages: [
      {
        id: 'first-stage', kind: 'action', name: 'First stage',
        actions: [{ tool: 'first', args: {} }],
        verification: { type: 'research', claims: ['The fixture ran'] }
      },
      {
        id: 'later-stage', kind: 'action', name: 'Later stage',
        actions: [{ tool: 'later', args: {} }],
        verification: { type: 'research', claims: ['The fixture ran'] }
      }
    ]
  };
  record.execution = {
    stageResults: [],
    currentStageId: null,
    repairBudget: { used: 0, max: 2 },
    // A park that names a LATER stage than the one about to run. It must
    // gate that stage only: the gate's job is "do not re-enter the operation
    // a human is deciding", not "freeze the plan".
    reconciliation: {
      state: 'pending',
      operationId: 'op1:eng-1:plan-a:later-stage:a0',
      stageId: 'later-stage',
      actionIndex: 0,
      tool: 'later',
      reason: 'uncertain: earlier attempt',
      at: Date.now()
    }
  };
  h.store.write(record);

  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['first'],
    'an unrelated stage still runs while another stage is parked');
  assert.equal(h.store.read(h.id).execution.reconciliation.stageId, 'later-stage');
});

test('T13 — a receipt write leaves the record version and plan revision untouched', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  const record = seedActionStage(h, [{ tool: 'ok_tool', args: {} }]);
  const before = h.store.read(h.id);

  // runStage directly: the only writes between the two reads are the receipt
  // attempt and its settle.
  await h.manager.executor.runStage(h.store.read(h.id), before.plan.stages[0]);

  const after = h.store.read(h.id);
  assert.equal(after.version, before.version,
    'a receipt is progress, not a record version — a bump would invalidate 1A\'s verification snapshot');
  assert.equal(after.plan.revision, before.plan.revision,
    'the operation key stays scoped to the same plan revision');
  assert.equal(after.updatedAt, before.updatedAt,
    'receipt progress writes do not bump updatedAt either');
  assert.equal(receiptOf(after, 'ok_tool').state, 'confirmed');
});

test('T14 — a refusal through the real hub never invokes and settles proven-not-applied', async t => {
  // Unknown tool: hub.invoke's own refusal.
  const unknown = hubFixture(t, 'definitely_not_registered');
  await unknown.manager.executor.runEngagement(unknown.id);
  assert.equal(unknown.invoked(), 0, 'an unknown tool cannot have been invoked');
  assert.equal(receiptOf(unknown.store.read(unknown.id), 'definitely_not_registered').state,
    'proven-not-applied');

  // Breaker-refused tool: dispatchAction's first check, on a REAL registered
  // effector — the counter proves the body never ran.
  const refused = hubFixture(t, 'guarded_tool');
  refused.hub.breakers.set('guarded_tool', { allow: () => false });
  await refused.manager.executor.runEngagement(refused.id);
  assert.equal(refused.invoked(), 0, 'a breaker refusal is proof the effector was not invoked');
  assert.equal(receiptOf(refused.store.read(refused.id), 'guarded_tool').state,
    'proven-not-applied');
});

test('the reconcile route maps invalid input to 400, unknown to 404 and a re-resolve to 409', async t => {
  const h = fixture(t, () => ({ ok: false, result: 'tool-timeout', effectMayHaveLanded: true }));
  seedActionStage(h, [{ tool: 'send', args: {} }]);
  await h.manager.executor.runEngagement(h.id);
  const parked = h.store.read(h.id).execution.reconciliation;
  assert.equal(parked.state, 'pending');

  const post = new Map();
  mountEngagementsRoutes({
    get() {},
    post(path, handler) { post.set(path, handler); }
  }, { engagementManager: h.manager, auditRest() {} });
  const handler = post.get('/api/engagements/:id/reconcile');
  assert.equal(typeof handler, 'function', 'the reconcile route must be mounted');

  async function call(id, body) {
    let statusCode = 200;
    let payload = null;
    await handler({ params: { id }, body }, {
      status(code) { statusCode = code; return this; },
      json(value) { payload = value; }
    });
    return { statusCode, payload };
  }

  assert.equal((await call(h.id, { decision: 'retry' })).statusCode, 400, 'operationId is required');
  assert.equal((await call(h.id, { operationId: parked.operationId, decision: 'maybe' })).statusCode,
    400, 'decision is validated at the boundary');
  assert.equal((await call('eng-does-not-exist', { operationId: parked.operationId, decision: 'retry' })).statusCode,
    404, 'an unknown engagement is a 404');
  assert.equal((await call(h.id, { operationId: 'op1:no:such:operation', decision: 'retry' })).statusCode,
    404, 'an unknown operation is a 404');

  const ok = await call(h.id, { operationId: parked.operationId, decision: 'abandon', note: 'drop it' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.payload.ok, true);
  await waitFor(() => h.store.read(h.id).execution.reconciliation.state === 'resolved',
    'the park to be marked resolved');

  const twice = await call(h.id, { operationId: parked.operationId, decision: 'retry' });
  assert.equal(twice.statusCode, 409, 'a second resolve is a conflict, not another authorisation');
});

test('a confirm-required leash with no confirm registry denies without dispatching or recording', async t => {
  // The pre-1C executor denied this shape honestly (parkActionForConfirm's
  // "no confirm registry — deny rather than auto-approve"). The receipt flow
  // restructured that block, so this pins that a refusal still falls through
  // to leash-denied, never to a dispatch, and writes no receipt. ONE entry:
  // a failed stage with no receipts is, by definition, the legacy mid-attempt
  // state T18 covers, and the repair loop would honestly seed it.
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }), null, {
    check: () => ({ allow: false, requireConfirm: true, perCallApproval: false, reason: 'tier-3' })
  });
  const record = seedActionStage(h, [{ tool: 'guarded', args: {} }]);

  const outcome = await h.manager.executor.runStage(record, record.plan.stages[0]);

  assert.equal(outcome.ok, false);
  assert.match(String(outcome.error), /leash-denied/);
  assert.equal(h.calls.length, 0, 'a leash refusal never reaches the effector');
  assert.equal(receiptOf(h.store.read(h.id), 'guarded'), null,
    'a refusal is not an attempt, so no receipt is invented');
});

test('T16 — a retry that comes back uncertain can be resolved again, with the prior decision preserved', async t => {
  // Finding 1: before the fix, the first retry resolution made the receipt
  // permanently non-reconcilable. A retry that settled uncertain again left
  // the engagement stranded — it could be neither retried nor abandoned.
  const alwaysUncertain = tool => {
    if (tool !== 'flaky') return { ok: true, result: { ok: true } };
    return { ok: false, result: 'tool-timeout', effectMayHaveLanded: true };
  };
  const h = fixture(t, alwaysUncertain);
  seedActionStage(h, [{ tool: 'flaky', args: {} }]);

  await h.manager.executor.runEngagement(h.id);
  const firstPark = h.store.read(h.id).execution.reconciliation;
  assert.equal(firstPark.state, 'pending');
  assert.equal(h.calls.length, 1, 'the initial attempt ran once');

  const first = await h.manager.executor.resolveReconciliation(
    h.id, firstPark.operationId, 'retry', 'first try');
  assert.equal(first.ok, true, 'the first retry decision is accepted');
  await waitFor(() => {
    const reconciliation = h.store.read(h.id).execution.reconciliation;
    return h.calls.length === 2 && reconciliation && reconciliation.state === 'pending';
  }, 'the first authorised retry to run and park again');

  const secondPark = h.store.read(h.id).execution.reconciliation;
  assert.equal(secondPark.operationId, firstPark.operationId, 'a retry keeps the same operation key');
  assert.equal(receiptOf(h.store.read(h.id), 'flaky').attemptCount, 2);

  const second = await h.manager.executor.resolveReconciliation(
    h.id, firstPark.operationId, 'retry', 'second try');
  assert.equal(second.ok, true, 'a new settled attempt may be decided again — the old rule stranded the engagement');
  assert.equal(second.receipt.resolution.decision, 'retry');
  assert.equal(second.receipt.resolution.attemptsAtDecision, 2,
    'the new decision authorises exactly one more attempt');
  assert.equal(second.receipt.resolutionHistory.length, 1, 'the prior decision is preserved');
  assert.equal(second.receipt.resolutionHistory[0].decision, 'retry');
  assert.equal(second.receipt.resolutionHistory[0].note, 'first try');

  await waitFor(() => {
    const reconciliation = h.store.read(h.id).execution.reconciliation;
    return h.calls.length === 3 && reconciliation && reconciliation.state === 'pending';
  }, 'the second authorised retry to run and park again');
  const final = h.store.read(h.id);
  assert.equal(final.status, 'EXECUTING', 'the engagement stays resolvable, never stranded');
  assert.ok(final.execution.reconciliation.state === 'pending', 'the second retry parked again');
  assert.equal(final.execution.actionReceipts.length, 1, 'one operation, one receipt');
  assert.equal(final.execution.actionReceipts[0].resolutionHistory.length, 1);
  assert.equal(final.execution.actionReceipts[0].resolution.decision, 'retry');

  // The duplicate rule, deterministically: an ABANDON decision authorises no
  // attempt, so nothing new has happened since it and another decision must
  // stay a conflict. (T10 covers the confirmed-receipt case.)
  const idle = fixture(t, alwaysUncertain);
  seedActionStage(idle, [{ tool: 'flaky', args: {} }]);
  await idle.manager.executor.runEngagement(idle.id);
  const idlePark = idle.store.read(idle.id).execution.reconciliation;
  const abandoned = await idle.manager.executor.resolveReconciliation(
    idle.id, idlePark.operationId, 'abandon', 'drop it');
  assert.equal(abandoned.ok, true);
  const duplicate = await idle.manager.executor.resolveReconciliation(
    idle.id, idlePark.operationId, 'retry', 'no attempt happened');
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'not-reconcilable', 'no new attempt after the decision stays a 409');
  assert.equal(idle.calls.length, 1, 'the abandon authorised no attempt');
  assert.equal(receiptOf(idle.store.read(idle.id), 'flaky').attempts.length, 1,
    'the refused duplicate changed nothing');
});

test('T17 — a crash inside an authorised retry is decidable again once the runner has re-parked it', async t => {
  // 1C exists for crash durability, so a death between the retry's pre-write
  // and its settle must not strand the receipt. The disk distinguishes the two
  // unsettled cases: an in-flight retry leaves the park 'resolved'; a restart
  // that has re-parked the open attempt leaves it 'pending'.
  const alwaysUncertain = tool => {
    if (tool !== 'flaky') return { ok: true, result: { ok: true } };
    return { ok: false, result: 'tool-timeout', effectMayHaveLanded: true };
  };
  const h = fixture(t, alwaysUncertain);
  seedActionStage(h, [{ tool: 'flaky', args: {} }]);

  // Fail exactly the SECOND settle write — the first authorised retry's. The
  // first attempt settles normally; from then on the fault is spent.
  const realWrite = h.store.write.bind(h.store);
  const settledSeen = new Set();
  let settles = 0;
  h.store.write = function (rec) {
    const list = rec && rec.execution && rec.execution.actionReceipts;
    if (Array.isArray(list)) {
      list.forEach(receipt => {
        const last = receipt && receipt.attempts && receipt.attempts[receipt.attempts.length - 1];
        if (!last || !last.settledAt) return;
        const key = receipt.operationId + '#' + last.n;
        if (settledSeen.has(key)) return;
        settledSeen.add(key);
        settles += 1;
        if (settles === 2) throw new Error('process-died-before-settle');
      });
    }
    return realWrite(rec);
  };
  t.after(() => { h.store.write = realWrite; });

  await h.manager.executor.runEngagement(h.id);
  const firstPark = h.store.read(h.id).execution.reconciliation;
  assert.equal(firstPark.state, 'pending');
  assert.equal(h.calls.length, 1);

  const first = await h.manager.executor.resolveReconciliation(
    h.id, firstPark.operationId, 'retry', 'first try');
  assert.equal(first.ok, true);

  // The retry's settle dies; the runner's own re-entry sees the open attempt
  // as uncertain and re-parks it under the same operation.
  await waitFor(() => {
    const rec = h.store.read(h.id);
    const receipt = receiptOf(rec, 'flaky');
    const park = rec.execution.reconciliation;
    return receipt && receipt.state === 'attempted' && receipt.attemptCount === 2 &&
      park && park.state === 'pending' && park.operationId === firstPark.operationId;
  }, 'the crashed retry to be re-parked');
  assert.equal(h.calls.length, 2, 'the retry ran once; the re-entry parked without dispatching');

  const second = await h.manager.executor.resolveReconciliation(
    h.id, firstPark.operationId, 'retry', 'after the crash');
  assert.equal(second.ok, true, 'an attempt the runner re-parked is decidable again');
  assert.equal(second.receipt.resolution.attemptsAtDecision, 2);
  assert.equal(second.receipt.resolutionHistory.length, 1);
  assert.equal(second.receipt.resolutionHistory[0].note, 'first try');

  await waitFor(() => {
    const park = h.store.read(h.id).execution.reconciliation;
    return h.calls.length === 3 && park && park.state === 'pending';
  }, 'the second decision to authorise exactly one attempt');
  const final = h.store.read(h.id);
  const receipt = receiptOf(final, 'flaky');
  assert.equal(receipt.attemptCount, 3, 'exactly one new attempt was authorised by the second decision');
  assert.equal(receipt.attempts.length, 3);
  assert.equal(receipt.resolutionHistory.length, 1);
  assert.equal(final.status, 'EXECUTING');
  assert.ok(final.execution.reconciliation.state === 'pending');

  // Negative control: an attempt that is genuinely still running leaves the
  // park 'resolved', and a decision then must stay a 409.
  const inFlight = fixture(t, (tool, call, calls) => {
    if (tool !== 'flaky') return { ok: true, result: { ok: true } };
    if (calls.filter(c => c.tool === 'flaky').length === 1) {
      return { ok: false, result: 'tool-timeout', effectMayHaveLanded: true };
    }
    return new Promise(function () {}); // never settles: the retry is in flight
  });
  seedActionStage(inFlight, [{ tool: 'flaky', args: {} }]);
  await inFlight.manager.executor.runEngagement(inFlight.id);
  const flightPark = inFlight.store.read(inFlight.id).execution.reconciliation;
  const accepted = await inFlight.manager.executor.resolveReconciliation(
    inFlight.id, flightPark.operationId, 'retry', 'go');
  assert.equal(accepted.ok, true);
  await waitFor(() => {
    const rec = inFlight.store.read(inFlight.id);
    const running = receiptOf(rec, 'flaky');
    return running && running.attemptCount === 2 && running.attempts[1].settledAt === null &&
      rec.execution.reconciliation.state === 'resolved';
  }, 'the retry to be in flight');
  const refused = await inFlight.manager.executor.resolveReconciliation(
    inFlight.id, flightPark.operationId, 'retry', 'too early');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'not-reconcilable', 'an in-flight retry is not decidable yet');
  const stillFirst = receiptOf(inFlight.store.read(inFlight.id), 'flaky');
  assert.equal(stillFirst.resolution.attemptsAtDecision, 1, 'the refused decision changed nothing');
  assert.equal(stillFirst.resolutionHistory, undefined);
});

test('T18 — a pre-receipt interrupted stage is reconciled, never replayed', async t => {
  // SPEC §1C step 3. A record persisted BEFORE 1C whose stage already carries a
  // failed/repairing result was interrupted mid-attempt: an action before the
  // failure may have landed with no receipt. The rule seeds one honest
  // uncertain receipt per action and lets the normal loop park on the first —
  // it must never dispatch in that pass.
  const okScript = tool => ({ ok: true, result: { ok: true } });
  const twoActions = [{ tool: 'one', args: {} }, { tool: 'two', args: {} }];
  const legacyExecution = {
    execution: { stageResults: [{ stageId: 'action-stage', status: 'failed' }] }
  };

  // (a) no dispatch, one honest receipt per action, and init() replays nothing.
  const a = fixture(t, okScript);
  seedActionStage(a, twoActions, legacyExecution);
  await a.manager.executor.runEngagement(a.id);

  assert.equal(a.calls.length, 0, 'a pre-receipt interrupted stage dispatches nothing');
  const seededRecord = a.store.read(a.id);
  assert.equal(seededRecord.status, 'EXECUTING');
  assert.equal(seededRecord.execution.actionReceipts.length, 2);
  seededRecord.execution.actionReceipts.forEach(receipt => {
    assert.equal(receipt.state, 'uncertain');
    assert.equal(receipt.attemptCount, 1);
    assert.equal(receipt.attempts.length, 1);
    assert.ok(receipt.attempts[0].settledAt, 'the synthetic attempt is settled, not open');
    assert.equal(receipt.attempts[0].state, 'uncertain');
    assert.deepEqual(receipt.attempts[0].evidence, {
      ok: false,
      notExecuted: false,
      effectMayHaveLanded: true,
      unverified: true,
      reason: 'pre-receipt stage attempt; execution unknown'
    });
    assert.equal(receipt.resolution, null);
    assert.equal(receipt.legacySeed, true, 'the receipt says it is synthetic');
  });
  const firstPark = seededRecord.execution.reconciliation;
  assert.equal(firstPark.state, 'pending');
  assert.equal(firstPark.operationId, seededRecord.execution.actionReceipts[0].operationId);
  assert.match(String(firstPark.reason), /pre-receipt stage attempt; execution unknown/);

  const freshExecutor = restart(a);
  const initResult = freshExecutor.init();
  assert.equal(initResult.retried, 1, 'init() saw the EXECUTING record');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(a.calls.length, 0, 'init() on a fresh executor replays nothing');
  assert.equal(a.store.read(a.id).execution.actionReceipts.length, 2,
    'a restart does not seed a second set of receipts');

  // (b) the operator path: abandon skips one seeded action, the next parks, and
  // abandoning both completes the stage with zero dispatches and no rewind.
  const b = fixture(t, okScript);
  seedActionStage(b, twoActions, legacyExecution);
  await b.manager.executor.runEngagement(b.id);
  const seeded = b.store.read(b.id).execution.actionReceipts;
  const [op0, op1] = seeded.map(receipt => receipt.operationId);

  const abandoned0 = await b.manager.executor.resolveReconciliation(b.id, op0, 'abandon', 'drop the first');
  assert.equal(abandoned0.ok, true);
  await waitFor(() => {
    const park = b.store.read(b.id).execution.reconciliation;
    return park && park.state === 'pending' && park.operationId === op1;
  }, 'the next seeded action to park in turn');

  const abandoned1 = await b.manager.executor.resolveReconciliation(b.id, op1, 'abandon', 'drop the second');
  assert.equal(abandoned1.ok, true);
  await waitFor(() => b.store.read(b.id).status === 'VERIFYING',
    'the stage to complete without dispatching');
  assert.equal(b.calls.length, 0, 'zero dispatches throughout the abandon path');
  const abandonedRecord = b.store.read(b.id);
  assert.equal(abandonedRecord.plan.currentStageIndex, 1, 'advanced once, never rewound');
  assert.equal(abandonedRecord.execution.actionReceipts.length, 2);
  assert.equal(abandonedRecord.execution.actionReceipts[0].state, 'uncertain');
  assert.equal(abandonedRecord.execution.actionReceipts[1].state, 'uncertain');

  // (c) negative control: a stage with NO prior result is fresh and dispatches
  // normally, so the legacy rule is not park-everything.
  const c = fixture(t, okScript);
  seedActionStage(c, twoActions);
  await c.manager.executor.runEngagement(c.id);
  assert.deepEqual(c.calls.map(call => call.tool), ['one', 'two'],
    'a fresh stage still dispatches one call per action');
  const freshReceipts = c.store.read(c.id).execution.actionReceipts;
  assert.equal(freshReceipts.length, 2);
  assert.equal(freshReceipts[0].legacySeed, undefined);
  assert.equal(freshReceipts[0].state, 'confirmed');
  assert.equal(freshReceipts[1].state, 'confirmed');

  // (d) rule 5's retry clause: one dispatch under the seeded operation's real
  // key — the same key a post-1C attempt would have received.
  const d = fixture(t, okScript);
  seedActionStage(d, [{ tool: 'one', args: {} }], legacyExecution);
  await d.manager.executor.runEngagement(d.id);
  assert.equal(d.calls.length, 0);
  const seededOnly = d.store.read(d.id).execution.actionReceipts[0];
  const retried = await d.manager.executor.resolveReconciliation(
    d.id, seededOnly.operationId, 'retry', 'operator says run it');
  assert.equal(retried.ok, true);
  await waitFor(() => d.calls.length === 1, 'the authorised retry to dispatch once');
  assert.equal(d.calls[0].tool, 'one');
  assert.equal(d.calls[0].ctx.operationId, seededOnly.operationId,
    'the retry receives the seeded operation key');
  await waitFor(() => {
    const receipt = receiptOf(d.store.read(d.id), 'one');
    return receipt && receipt.state === 'confirmed';
  }, 'the authorised retry to settle');
  assert.equal(d.calls.length, 1, 'exactly one dispatch, never a replay');

  // (e) even a producer that declares deduplication must not auto-resume a
  // synthetic receipt: the pre-receipt attempt carried no operation key, so
  // there is no recorded result for it to dedupe against. Only the operator's
  // retry may authorise that dispatch.
  const e = fixture(t, okScript, { one: { dedupesOperation: true } });
  seedActionStage(e, twoActions, legacyExecution);
  await e.manager.executor.runEngagement(e.id);
  assert.equal(e.calls.length, 0, 'a dedupe contract cannot authorise a pre-receipt replay');
  assert.equal(e.store.read(e.id).execution.reconciliation.state, 'pending');
});

// Minimal mount for the route's 500 paths: the route is thin, so a stub
// executor plus an injected sanitizer isolates exactly what the route owns.
function mountReconcile(executor, sanitizeErrorForClient) {
  const post = new Map();
  mountEngagementsRoutes({
    get() {},
    post(path, handler) { post.set(path, handler); }
  }, {
    engagementManager: { executor },
    auditRest() {},
    sanitizeErrorForClient
  });
  return post.get('/api/engagements/:id/reconcile');
}

async function postReconcile(handler, body) {
  let statusCode = 200;
  let payload = null;
  await handler({ params: { id: 'eng-stub' }, body }, {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; }
  });
  return { statusCode, payload };
}

test('the default REST sanitizer keeps a safe persistence cause instead of answering Unknown error', async () => {
  // Measured 2026-12-05: the route passed result.error (a STRING) straight to
  // sanitize(), whose policy reads `.message`; a production write failure
  // therefore answered "Unknown error" and dropped the only diagnosable part.
  // No sanitizer is injected here on purpose — this is the shipped default.
  const handler = mountReconcile({
    resolveReconciliation: async () => ({ ok: false, code: 'write-failed', error: 'disk-full' })
  });

  const result = await postReconcile(handler, {
    operationId: 'op1:eng:plan:stage:a0', decision: 'retry'
  });

  assert.equal(result.statusCode, 500);
  assert.equal(result.payload.error, 'disk-full', 'a safe cause survives the default policy');
  assert.doesNotMatch(String(result.payload.error), /Unknown error/);

  // The wrap must not become a leak: the same default policy still replaces a
  // path-shaped cause with the generic answer.
  const leaky = mountReconcile({
    resolveReconciliation: async () => ({
      ok: false, code: 'write-failed', error: 'C:\\Users\\operator\\vault\\Engagements\\eng.json'
    })
  });
  const leaked = await postReconcile(leaky, {
    operationId: 'op1:eng:plan:stage:a0', decision: 'retry'
  });
  assert.equal(leaked.statusCode, 500);
  assert.doesNotMatch(String(leaked.payload.error), /operator|Engagements|C:\\/,
    'a path-shaped cause is still sanitized away');
});

test('the reconcile route maps a failed resolution write to a sanitized 500', async () => {
  let handed = null;
  const handler = mountReconcile({
    resolveReconciliation: async () => ({ ok: false, code: 'write-failed', error: 'disk-full' })
  }, err => { handed = err; return 'redacted'; });

  const result = await postReconcile(handler, {
    operationId: 'op1:eng:plan:stage:a0', decision: 'retry'
  });

  assert.equal(result.statusCode, 500, 'a persistence failure is a server error, not a client error');
  assert.equal(result.payload.error, 'redacted', 'the body is the sanitizer output, not the raw cause');
  assert.equal(handed && handed.message, 'disk-full',
    'the cause reaches the sanitizer as an Error-like message, not a bare string it reads as undefined');
});

test('the reconcile route maps a thrown executor to a sanitized 500', async () => {
  let handed = null;
  const handler = mountReconcile({
    resolveReconciliation: async () => { throw new Error('EACCES: open C:\\secret\\vault.json'); }
  }, err => { handed = err; return 'redacted'; });

  const result = await postReconcile(handler, {
    operationId: 'op1:eng:plan:stage:a0', decision: 'abandon'
  });

  assert.equal(result.statusCode, 500);
  assert.equal(result.payload.error, 'redacted');
  assert.ok(handed instanceof Error, 'the thrown error is handed to the sanitizer');
  assert.match(handed.message, /EACCES/);
  assert.doesNotMatch(String(result.payload.error), /EACCES|secret|vault/,
    'the raw failure is never echoed to the client');
});

test('a legacy seed that cannot be written fails the stage with receipt-write-failed:legacy and dispatches nothing', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [{ tool: 'one', args: {} }, { tool: 'two', args: {} }], {
    execution: { stageResults: [{ stageId: 'action-stage', status: 'failed' }] }
  });
  const realWrite = h.store.write.bind(h.store);
  // Any write that would gain receipts fails: the seed cannot persist.
  h.store.write = function (rec) {
    const list = rec && rec.execution && rec.execution.actionReceipts;
    if (Array.isArray(list) && list.length) throw new Error('disk-full');
    return realWrite(rec);
  };
  t.after(() => { h.store.write = realWrite; });

  await h.manager.executor.runEngagement(h.id);

  assert.equal(h.calls.length, 0, 'an unwritable seed must not dispatch anything');
  const failed = h.bus._emitted().filter(e => e.type === 'engagement.stage_failed');
  assert.ok(failed.some(e => /receipt-write-failed:legacy/.test(String(e.payload.error))),
    'the stage failure names the unwritable legacy seed');
  assert.equal(receiptOf(h.store.read(h.id), 'one'), null, 'no receipt was invented when the seed could not be written');
  const anomalies = h.bus._emitted().filter(e => e.type === 'health.anomaly');
  assert.ok(anomalies.some(e => e.payload.kind === 'engagement-legacy-receipt-seed-failed'),
    'the seed failure is visible as an anomaly');
});

test('a resolve that cannot be written returns write-failed and leaves the receipt and park unchanged', async t => {
  const h = fixture(t, () => ({ ok: false, result: 'tool-timeout', effectMayHaveLanded: true }));
  seedActionStage(h, [{ tool: 'send', args: {} }]);
  await h.manager.executor.runEngagement(h.id);
  const parked = h.store.read(h.id).execution.reconciliation;
  assert.equal(parked.state, 'pending');

  const realWrite = h.store.write.bind(h.store);
  // Fail only the write that would persist a decision; every other write lands.
  h.store.write = function (rec) {
    const list = rec && rec.execution && rec.execution.actionReceipts;
    if (Array.isArray(list) && list.some(r => r && r.resolution)) throw new Error('resolve-disk-full');
    return realWrite(rec);
  };
  t.after(() => { h.store.write = realWrite; });

  const resolved = await h.manager.executor.resolveReconciliation(
    h.id, parked.operationId, 'retry', 'operator: retry it');

  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'write-failed');
  assert.match(String(resolved.error), /resolve-disk-full/, 'the write failure keeps its cause');

  const after = h.store.read(h.id);
  assert.equal(receiptOf(after, 'send').resolution, null, 'a failed write leaves no decision on disk');
  assert.equal(after.execution.reconciliation.state, 'pending');
  assert.equal(h.calls.length, 1, 'a failed resolve never resumes the runner');
});
