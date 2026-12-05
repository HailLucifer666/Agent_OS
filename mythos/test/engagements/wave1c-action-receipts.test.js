'use strict';

// Wave 1C — action receipts. Written BEFORE the fix, against the real file
// store, because the defect is a dispatch-counter defect: today a repair or a
// restart re-enters runActionStage at index 0, so an already-delivered action
// is dispatched again. The first two tests below are the reproduction; they
// must fail on the pre-fix tree for that reason and pass after the receipt
// policy lands.
//
// Baseline to reproduce (af3fbf01): `node --test test/engagements/wave1c-action-receipts.test.js`
//   repair replay        -> a1,a2,a1,a2   (want a1,a2,a2)
//   restart, no dedupe   -> a1,a2,a1,a2   (want a1,a2 then parked, zero calls)
//   restart, same key    -> effect count 2 (want 1; the second call is a replay
//                           the producer's key is supposed to absorb)
//
// The reconciliation-side cases (T10-T18, the route and the leash gate) live in
// wave1c-reconciliation.test.js; the shared fixtures live in wave1c-helpers.js.
// This split is file placement only — the four staged tests are byte-identical.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture, seedActionStage, restart, waitFor, receiptOf, realHubFixture } = require('./wave1c-helpers');
const { effectorFromTool } = require('../../src/core/effectors/adapter');

test('a repair after a failed sibling action does not re-dispatch the action that already succeeded', async t => {
  const h = fixture(t, (tool, call, calls) => {
    if (tool === 'second') {
      const attempts = calls.filter(c => c.tool === 'second').length;
      // `notExecuted` is the producer's evidence that the first attempt never
      // touched the world — the only failure shape the ordinary repair policy
      // may retry. A plain ok:false is uncertain and parks (see the test below).
      return attempts === 1
        ? { ok: false, result: 'scripted-fail', notExecuted: true }
        : { ok: true, result: { ok: true } };
    }
    return { ok: true, result: { ok: true } };
  });
  seedActionStage(h, [{ tool: 'first', args: {} }, { tool: 'second', args: {} }]);

  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['first', 'second', 'second'],
    'the confirmed first action must not be dispatched again by the repair re-run');
});

test('a plain action failure is uncertain and is not retried without a dedupe contract', async t => {
  const h = fixture(t, (tool, call, calls) => {
    if (tool === 'maybe-landed') return { ok: false, result: 'transport-reset' };
    return { ok: true, result: { ok: true } };
  });
  seedActionStage(h, [{ tool: 'maybe-landed', args: {} }]);

  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['maybe-landed'],
    'a failure with no notExecuted evidence is not retried');
  const parked = h.store.read(h.id).execution.reconciliation;
  assert.ok(parked && parked.state === 'pending', 'the uncertain action is parked for reconciliation');
});

test('a restart after a lost reply does not replay a confirmed action', async t => {
  const h = fixture(t, (tool, call, calls) => {
    if (tool === 'lost') {
      return calls.filter(c => c.tool === 'lost').length === 1
        ? { ok: false, result: 'tool-timeout', effectMayHaveLanded: true }
        : { ok: false, result: 'parked-should-not-redispatch' };
    }
    return { ok: true, result: { ok: true } };
  });
  const record = seedActionStage(h, [{ tool: 'done', args: {} }, { tool: 'lost', args: {} }]);

  // First attempt: `done` is confirmed, `lost` is uncertain. Call runStage
  // directly to model a process that died before the repair loop could act.
  await h.manager.executor.runStage(record, record.plan.stages[0]);
  assert.deepEqual(h.calls.map(c => c.tool), ['done', 'lost']);

  h.calls.length = 0;
  // Restart: the record is still EXECUTING and re-enters the stage.
  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), [],
    'a non-repeatable uncertain action parks; a confirmed action is never replayed');
  const parked = h.store.read(h.id).execution.reconciliation;
  assert.ok(parked && parked.state === 'pending', 'the visible reason is persisted on the record');
  assert.ok(parked.operationId, 'the parked receipt names the operation it cannot settle');
});

test('an uncertain action whose producer deduplicates resumes with the same key and does not repeat the effect', async t => {
  let effects = 0;
  const byKey = new Map();
  const h = fixture(
    t,
    (tool, call) => {
      if (tool !== 'send') return { ok: true, result: { ok: true } };
      const key = call.ctx && call.ctx.operationId;
      if (!key) return { ok: false, result: 'missing-operation-id', notExecuted: true };
      if (byKey.has(key)) return byKey.get(key);
      effects += 1;
      const lost = { ok: false, result: 'tool-timeout', effectMayHaveLanded: true };
      byKey.set(key, { ok: true, result: { delivered: true } });
      return lost;
    },
    { send: { dedupesOperation: true } }
  );
  const record = seedActionStage(h, [{ tool: 'prep', args: {} }, { tool: 'send', args: {} }]);

  await h.manager.executor.runStage(record, record.plan.stages[0]);
  h.calls.length = 0;
  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['send'],
    'the confirmed prep action is skipped and only the uncertain send is resumed');
  assert.equal(effects, 1, 'the producer absorbed the replay via the persisted operation key');
});

test('T5 — an attempt that crashed before its settle is never replayed by a fresh executor', async t => {
  let effects = 0;
  const h = fixture(t, tool => {
    if (tool !== 'crashy') return { ok: true, result: { ok: true } };
    effects += 1;
    throw new Error('adapter-reply-lost');
  });
  const record = seedActionStage(h, [{ tool: 'crashy', args: {} }]);

  // Model the crash window faithfully: the pre-dispatch write landed, the
  // dispatch threw, and the process died before the settle could be written.
  // A store whose write throws exactly when a receipt would leave `attempted`
  // leaves the same disk state that death leaves — nothing else differs.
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

  assert.equal(effects, 1, 'the adapter ran once before the crash');
  const crashed = receiptOf(h.store.read(h.id), 'crashy');
  assert.equal(crashed.state, 'attempted', 'the disk keeps the open attempt, not the outcome the settle never wrote');
  assert.equal(crashed.attemptCount, 1);

  h.calls.length = 0;
  const executor = restart(h);
  executor.init();
  await waitFor(() => {
    const reconciliation = h.store.read(h.id).execution.reconciliation;
    return reconciliation && reconciliation.state === 'pending';
  }, 'the fresh executor to park the open attempt');

  assert.equal(effects, 1, 'a restart must not re-run an action whose effect may already have landed');
  assert.equal(receiptOf(h.store.read(h.id), 'crashy').state, 'attempted',
    'parking does not launder an open attempt into a settled outcome');
});

test('T8 — a failed pre-dispatch receipt write invokes no effector at all', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [{ tool: 'guard_tool', args: {} }]);
  const realWrite = h.store.write.bind(h.store);
  // Every receipt-open write fails; ordinary progress writes still land, so
  // the stage-failure path itself stays observable.
  h.store.write = function (rec) {
    const list = rec && rec.execution && rec.execution.actionReceipts;
    if (Array.isArray(list) && list.length) throw new Error('disk-full');
    return realWrite(rec);
  };
  t.after(() => { h.store.write = realWrite; });

  await h.manager.executor.runEngagement(h.id);

  assert.equal(h.calls.length, 0, 'the effector was never called when its attempt could not be recorded');
  const failed = h.bus._emitted().filter(e => e.type === 'engagement.stage_failed');
  assert.ok(failed.some(e => /receipt-write-failed:guard_tool/.test(String(e.payload.error))),
    'the failure names the receipt write, not the effector');
  assert.equal(receiptOf(h.store.read(h.id), 'guard_tool'), null, 'no receipt exists for a dispatch that never happened');
});

test('T9 — a settle-write failure leaves the open attempt and parks the next entry', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [{ tool: 'maybe-landed', args: {} }]);
  const realWrite = h.store.write.bind(h.store);
  let threw = false;
  h.store.write = function (rec) {
    const list = rec && rec.execution && rec.execution.actionReceipts;
    if (!threw && Array.isArray(list) && list.some(r => r && r.state !== 'attempted')) {
      threw = true;
      throw new Error('settle-disk-full');
    }
    return realWrite(rec);
  };
  t.after(() => { h.store.write = realWrite; });

  await h.manager.executor.runEngagement(h.id);

  const final = h.store.read(h.id);
  assert.equal(receiptOf(final, 'maybe-landed').state, 'attempted',
    'disk keeps the state before the settle, never the outcome it failed to write');
  assert.ok(final.execution.reconciliation && final.execution.reconciliation.state === 'pending',
    'without a dedupe contract the re-entry parks instead of dispatching again');
  assert.equal(h.calls.length, 1, 'the dispatch happened exactly once; the re-entry made no call');
});

test('T19 — a dispatch that throws settles the receipt uncertain and is never replayed', async t => {
  const h = fixture(t, () => { throw new Error('socket-reset'); });
  seedActionStage(h, [{ tool: 'boom', args: {} }]);

  await h.manager.executor.runEngagement(h.id);

  assert.equal(h.calls.length, 1, 'the dispatch was attempted exactly once');
  const receipt = receiptOf(h.store.read(h.id), 'boom');
  assert.equal(receipt.state, 'uncertain', 'a throw proves nothing about the world');
  assert.equal(receipt.attempts.length, 1);
  assert.ok(receipt.attempts[0].settledAt, 'the thrown attempt is settled, not left open');
  assert.match(String(receipt.attempts[0].evidence.reason), /socket-reset/,
    'the thrown reason is kept as evidence');

  // The receipt branch, not runStage's outer catch: if the throw had escaped,
  // the stage error would be the bare 'socket-reset' and no receipt would exist.
  const failure = h.bus._emitted().filter(e => e.type === 'engagement.stage_failed');
  assert.ok(failure.some(e => /action-threw:boom/.test(String(e.payload.error))),
    'the throw is settled inside the action stage as action-threw');

  const park = h.store.read(h.id).execution.reconciliation;
  assert.equal(park.state, 'pending');
  const operationId = park.operationId;

  h.calls.length = 0;
  await h.manager.executor.runEngagement(h.id);
  assert.equal(h.calls.length, 0, 'a thrown dispatch is parked, never replayed');
  const stillParked = h.store.read(h.id).execution.reconciliation;
  assert.equal(stillParked.state, 'pending');
  assert.equal(stillParked.operationId, operationId, 'the park still names the same operation');
});

test('F1a — a one-off pre-dispatch write failure is retried, not seeded as a legacy attempt', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [{ tool: 'recover', args: {} }]);
  const realWrite = h.store.write.bind(h.store);
  let failed = false;
  h.store.write = function (rec) {
    const list = rec && rec.execution && rec.execution.actionReceipts;
    if (!failed && Array.isArray(list) && list.length) {
      failed = true;
      throw new Error('disk-full-once');
    }
    return realWrite(rec);
  };
  t.after(() => { h.store.write = realWrite; });

  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['recover'], 'the repair re-entry dispatched exactly once');
  const final = h.store.read(h.id);
  assert.equal(final.execution.reconciliation, undefined, 'a proven-zero failure does not park');
  const receipt = receiptOf(final, 'recover');
  assert.equal(receipt.state, 'confirmed');
  assert.equal(receipt.legacySeed, undefined, 'no synthetic legacy receipt was created');
  assert.equal(final.execution.stageResults[0].status, 'success');
  assert.equal(final.execution.stageResults[0].error, undefined,
    'the success cleared the failure reason it replaced');
});

test('F1b — a leash denial through runEngagement never becomes a legacy seed', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }), null, {
    check: () => ({ allow: false, requireConfirm: true, perCallApproval: false, reason: 'tier-3' })
  });
  seedActionStage(h, [{ tool: 'guarded', args: {} }]);

  await h.manager.executor.runEngagement(h.id);

  assert.equal(h.calls.length, 0, 'the refusal dispatches nothing');
  const receipts = h.store.read(h.id).execution.actionReceipts || [];
  assert.equal(receipts.some(receipt => receipt && receipt.legacySeed), false,
    'a deterministic denial is proven-zero, not a pre-1C attempt');
  assert.equal(receipts.length, 0, 'no receipt is invented for a refusal');
  const failed = h.bus._emitted().filter(e => e.type === 'engagement.stage_failed');
  assert.ok(failed.length >= 1 && failed.every(e => /leash-denied/.test(String(e.payload.error))),
    'every failure is the denial itself, never a synthetic attempt');
});

test('F4 — duplicate action ids keep distinct operation keys and both dispatch', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [
    { id: 'dup', tool: 'one', args: {} },
    { id: 'dup', tool: 'two', args: {} }
  ]);

  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['one', 'two'], 'both actions dispatch');
  const receipts = h.store.read(h.id).execution.actionReceipts;
  assert.equal(receipts.length, 2);
  assert.notEqual(receipts[0].operationId, receipts[1].operationId,
    'a duplicate action id does not collapse two different actions into one operation');
  assert.match(receipts[0].operationId, /:id:dup#0$/);
  assert.match(receipts[1].operationId, /:id:dup#1$/);
  assert.equal(receipts[0].actionIndex, 0);
  assert.equal(receipts[1].actionIndex, 1);
});

test('F10 — a missing plan revision is minted lazily and the receipt is keyed to it', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [{ tool: 'one', args: {} }]);
  // Strip the revision exactly as a pre-1B record would look on disk.
  const stripped = h.store.read(h.id);
  delete stripped.plan.revision;
  h.fs.writeJSON('Engagements/' + h.id + '.json', stripped);
  assert.equal(h.store.read(h.id).plan.revision, undefined, 'precondition: no revision on disk');

  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['one'], 'the action runs once');
  const final = h.store.read(h.id);
  assert.equal(typeof final.plan.revision, 'string', 'a revision was minted and persisted');
  const receipt = receiptOf(final, 'one');
  assert.equal(receipt.planRevision, final.plan.revision, 'the receipt is keyed to the minted revision');
  assert.equal(receipt.state, 'confirmed');
});

test('F10b — a failed revision mint keeps the legacy loop and logs the anomaly once', async t => {
  const h = fixture(t, () => ({ ok: true, result: { ok: true } }));
  seedActionStage(h, [{ tool: 'one', args: {} }]);
  const stripped = h.store.read(h.id);
  delete stripped.plan.revision;
  h.fs.writeJSON('Engagements/' + h.id + '.json', stripped);

  const realWrite = h.store.write.bind(h.store);
  let threw = false;
  h.store.write = function (rec) {
    if (!threw && rec && rec.plan && !rec.plan.revision) {
      threw = true;
      throw new Error('mint-disk-full');
    }
    return realWrite(rec);
  };
  t.after(() => { h.store.write = realWrite; });

  await h.manager.executor.runEngagement(h.id);

  assert.deepEqual(h.calls.map(c => c.tool), ['one'], 'the legacy loop still runs');
  assert.equal(receiptOf(h.store.read(h.id), 'one'), null, 'no receipt is invented without an identity');
  const unavailable = h.bus._emitted().filter(event =>
    event.type === 'health.anomaly' && event.payload.kind === 'engagement-operation-id-unavailable');
  assert.equal(unavailable.length, 1, 'exactly one legacy anomaly per engagement per process');
});

test('F11 — the persisted operation key crosses the real hub and adapter for a dedupe', async t => {
  const keys = [];
  const recorded = new Map();
  let effects = 0;
  const h = realHubFixture(t, hub => {
    hub.register(effectorFromTool({
      name: 'dedupe_send', description: 'dedupe probe', params: {}, danger: false,
      dedupesOperation: true,
      fn: async (args, ctx) => {
        const key = ctx && ctx.operationId;
        keys.push(key);
        if (recorded.has(key)) return recorded.get(key);
        effects += 1;
        recorded.set(key, { ok: true, result: { delivered: true } });
        return { ok: false, result: 'tool-timeout', effectMayHaveLanded: true };
      }
    }));
  });
  seedActionStage(h, [{ tool: 'dedupe_send', args: {} }]);

  await h.manager.executor.runEngagement(h.id);

  const receipt = receiptOf(h.store.read(h.id), 'dedupe_send');
  assert.equal(effects, 1, 'the producer absorbed the replay');
  assert.equal(keys.length, 2, 'the uncertain action was dispatched once more');
  assert.ok(keys[0], 'the first dispatch carried an operation key');
  assert.equal(keys[0], keys[1], 'both dispatches carried the same persisted key');
  assert.equal(receipt.operationId, keys[0], 'the key on the wire is the receipt identity');
  assert.equal(receipt.state, 'confirmed');
});
