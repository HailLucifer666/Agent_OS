'use strict';

// Wave 1.5A completion (2026-12-20): durable GOAL-LEVEL operation identity.
//
// Wave 1.5A recorded an aborted-in-flight dispatch on a persisted plan step.
// A brain single-step decision has no persisted plan step, so after a deadline
// fires while the work may already have landed (effectMayHaveLanded), the next
// tick can re-plan the SAME action and dispatch it again — the duplicate-effect
// hazard BUG-398 measured on whatsapp_send.
//
// The contract under test (goals/goal-operations.js + dispatch-action boundary):
//   * an autonomous goal dispatch writes a durable operation receipt
//     (gop1:<goalId>:<tool>:<hash(args)>) as `attempted` BEFORE invoke and
//     settles it with Wave 1C's classify() evidence policy;
//   * a still-open or uncertain receipt blocks the same action at the execution
//     boundary; an `uncertain` outcome pauses the goal (reason
//     'operation-uncertain') so the state is visible;
//   * the operator's resume is the retry decision — exactly ONE more attempt;
//   * a receipt left `attempted` by a crash becomes `uncertain` on load;
//   * confirmed and proven-not-applied outcomes resolve the receipt, and a
//     later legitimate repeat of the same action is allowed.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { tempVaultDir, cleanupVaultDir } = require('./helpers');
const { createBus } = require('../src/core/bus');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createEffectorHub } = require('../src/core/effectors/hub');
const { dispatchAction } = require('../src/core/effectors/dispatch-action');
const { createGoalSystem } = require('../src/core/goals');
const { operationIdFor, mayAttempt } = require('../src/core/goals/goal-operations');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const BUDGET_MS = 60;
const WORK_MS = 220;

function harness(dir) {
  const fs = createFsStore(() => dir, null);
  const bus = createBus({ historySize: 300 });
  const config = {};
  const goals = createGoalSystem({ fs, config, bus, memory: null, brain: null });
  const hub = createEffectorHub({ bus, config });
  const goal = goals.create({ title: 'send once', drive: 'user-service', status: 'active', budget: { tokens: 100000, actions: 50 } });
  return { fs, bus, goals, hub, goal };
}

function ctxFor(h, budgetMs) {
  return {
    effectors: h.hub, bus: h.bus, goals: h.goals, memory: null,
    config: { ACTION_TIMEOUT_MS: budgetMs || BUDGET_MS },
    goalId: h.goal.id, tier: 0, channel: 'cortex', origin: 'autonomous',
  };
}

function diskGoal(h) {
  return JSON.parse(h.fs.readText('Goals/' + h.goal.id + '.json', '{}'));
}

describe('goal operation identity — the pure policy', () => {
  it('keys the logical operation by goal + tool + canonical args; key order does not matter', () => {
    const a = operationIdFor('g1', { tool: 'whatsapp_send', args: { to: 'bob', text: 'hi' } });
    const b = operationIdFor('g1', { tool: 'whatsapp_send', args: { text: 'hi', to: 'bob' } });
    assert.equal(a, b, 'the same action in a different key order is the same logical operation');
    assert.match(a, /^gop1:g1:whatsapp_send:[0-9a-f]{16}$/);
    assert.notEqual(a, operationIdFor('g1', { tool: 'whatsapp_send', args: { to: 'bob', text: 'bye' } }));
    assert.notEqual(a, operationIdFor('g1', { tool: 'gmail_send', args: { to: 'bob', text: 'hi' } }));
    assert.notEqual(a, operationIdFor('g2', { tool: 'whatsapp_send', args: { to: 'bob', text: 'hi' } }));
  });

  it('blocks only unresolved receipts; a retry resolution authorises exactly one attempt', () => {
    assert.equal(mayAttempt(null), true);
    assert.equal(mayAttempt({ state: 'confirmed' }), true, 'resolved history does not block a later repeat');
    assert.equal(mayAttempt({ state: 'proven-not-applied' }), true);
    assert.equal(mayAttempt({ state: 'uncertain', attemptCount: 1 }), false);
    assert.equal(mayAttempt({ state: 'attempted', attemptCount: 1 }), false);
    const retry = { state: 'uncertain', attemptCount: 1, resolution: { decision: 'retry', attemptsAtDecision: 1 } };
    assert.equal(mayAttempt(retry), true, 'the resume-issued retry allows the next attempt');
    retry.attemptCount = 2;
    assert.equal(mayAttempt(retry), false, 'once the authorised attempt is spent, the retry is gone');
  });
});

describe('goal operation identity — the execution boundary', () => {
  it('an interrupted autonomous action is persisted uncertain, pauses the goal, and is observable on disk', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      h.hub.register({ id: 'slow_effect', invoke: async () => { await wait(WORK_MS); return { ok: true, result: 'landed' }; } });

      const res = await dispatchAction({ tool: 'slow_effect', args: { target: 'x' } }, ctxFor(h));

      assert.equal(res.ok, false);
      assert.equal(res.result, 'tool-timeout');
      assert.equal(res.effectMayHaveLanded, true, 'the hub says the effect may already have landed');

      // Durable: the operation identity and the uncertain result are on disk.
      const onDisk = diskGoal(h);
      assert.equal(onDisk.status, 'paused', 'an unknown outcome pauses the goal instead of stalling it silently');
      assert.equal(onDisk.reason, 'operation-uncertain');
      const receipt = onDisk.operations.find((r) => r.tool === 'slow_effect');
      assert.ok(receipt, 'the operation receipt is durable');
      assert.equal(receipt.state, 'uncertain');
      assert.equal(receipt.operationId, operationIdFor(h.goal.id, { tool: 'slow_effect', args: { target: 'x' } }));
      assert.equal(receipt.attemptCount, 1);

      const uncertainEvents = h.bus.history().filter((e) => e.type === 'goal.operation-uncertain');
      assert.equal(uncertainEvents.length, 1);
      assert.equal(uncertainEvents[0].payload.id, h.goal.id);
    } finally { cleanupVaultDir(dir); }
  });

  it('an overlapping tick cannot dispatch the same action while the first attempt is still open', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      const invoked = [];
      h.hub.register({
        id: 'slow_effect',
        invoke: async () => { invoked.push(Date.now()); await wait(WORK_MS); return { ok: true, result: 'landed' }; },
      });

      const first = dispatchAction({ tool: 'slow_effect', args: { to: 'bob' } }, ctxFor(h));
      await wait(15); // the first receipt is durable as `attempted`; goal still active

      const overlap = await dispatchAction({ tool: 'slow_effect', args: { to: 'bob' } }, ctxFor(h));
      assert.equal(overlap.ok, false);
      assert.equal(overlap.result, 'goal-operation-uncertain');
      assert.equal(overlap.notExecuted, true, 'the refusal proves nothing ran');
      assert.equal(invoked.length, 1, 'the overlapping dispatch never reached the effector');

      const blocked = h.bus.history().filter((e) => e.type === 'action.blocked' && e.payload.reason === 'goal-operation-uncertain');
      assert.equal(blocked.length, 1);

      const res = await first;
      assert.equal(res.effectMayHaveLanded, true);
      assert.equal(h.goals.get(h.goal.id).status, 'paused');
    } finally { cleanupVaultDir(dir); }
  });

  it('the operator resume is the retry: one more attempt is allowed and settles the receipt', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      let calls = 0;
      h.hub.register({
        id: 'flaky_send',
        invoke: async () => {
          calls += 1;
          if (calls === 1) { await wait(WORK_MS); return { ok: true, result: 'landed-late' }; }
          return { ok: true, result: 'delivered' };
        },
      });

      await dispatchAction({ tool: 'flaky_send', args: { to: 'bob' } }, ctxFor(h));
      assert.equal(h.goals.get(h.goal.id).status, 'paused');

      // The operator resumes through the goal store (what the resume route does).
      h.goals.update(h.goal.id, { status: 'active', reason: null });
      assert.equal(h.goals.get(h.goal.id).status, 'active');

      const retry = await dispatchAction({ tool: 'flaky_send', args: { to: 'bob' } }, ctxFor(h));
      assert.equal(retry.ok, true, 'the operator-authorized retry runs');
      assert.equal(calls, 2);
      assert.equal(h.goals.get(h.goal.id).status, 'active', 'a confirmed outcome does not pause the goal');
      const receipt = h.goals.get(h.goal.id).operations.find((r) => r.tool === 'flaky_send');
      assert.equal(receipt.state, 'confirmed');
      assert.equal(receipt.attemptCount, 2);
      assert.equal(receipt.resolution, null, 'the retry is spent');
    } finally { cleanupVaultDir(dir); }
  });

  it('a retry that is abandoned again pauses the goal again; no further dispatch without a new resume', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      let calls = 0;
      h.hub.register({ id: 'slow_effect', invoke: async () => { calls += 1; await wait(WORK_MS); return { ok: true, result: 'late' }; } });

      await dispatchAction({ tool: 'slow_effect', args: {} }, ctxFor(h));
      h.goals.update(h.goal.id, { status: 'active', reason: null });
      const retry = await dispatchAction({ tool: 'slow_effect', args: {} }, ctxFor(h));
      assert.equal(retry.effectMayHaveLanded, true);
      assert.equal(calls, 2, 'exactly one more attempt');
      assert.equal(h.goals.get(h.goal.id).status, 'paused');
      const receipt = h.goals.get(h.goal.id).operations.find((r) => r.tool === 'slow_effect');
      assert.equal(receipt.state, 'uncertain');
      assert.equal(receipt.attemptCount, 2);
      assert.equal(receipt.resolution, null, 'the retry was consumed by attempt 2');

      // Without another resume the goal is paused: no dispatch reaches the effector.
      const after = await dispatchAction({ tool: 'slow_effect', args: {} }, ctxFor(h));
      assert.equal(after.ok, false);
      assert.equal(calls, 2, 'the effector is not invoked while the outcome is unresolved');
    } finally { cleanupVaultDir(dir); }
  });

  it('a receipt left attempted by a crash is recovered as uncertain on load, and an active goal is paused', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      // A process that died after the pre-dispatch write and before the settle.
      h.goals.beginGoalOperation(h.goal.id, { tool: 'send_mail', args: { to: 'a' } });
      assert.equal(h.goals.get(h.goal.id).operations[0].state, 'attempted');
      assert.equal(h.goals.get(h.goal.id).status, 'active');

      const fresh = createGoalSystem({ fs: createFsStore(() => dir, null), config: {}, bus: createBus({ historySize: 50 }), memory: null, brain: null });
      await fresh.init();
      const loaded = fresh.get(h.goal.id);
      assert.equal(loaded.operations[0].state, 'uncertain', 'an open attempt across a crash is an unknown outcome');
      assert.equal(loaded.status, 'paused');
      assert.equal(loaded.reason, 'operation-uncertain');
      assert.equal(diskGoal(h).status, 'paused', 'the recovered state is saved back to disk');
    } finally { cleanupVaultDir(dir); }
  });

  it('proven-not-applied and confirmed outcomes resolve the receipt and leave the goal running', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      let n = 0;
      h.hub.register({
        id: 'maybe_send',
        invoke: async () => {
          n += 1;
          if (n === 1) return { ok: false, result: 'not attempted', notExecuted: true };
          return { ok: true, result: 'delivered' };
        },
      });

      const refused = await dispatchAction({ tool: 'maybe_send', args: { to: 'bob' } }, ctxFor(h));
      assert.equal(refused.ok, false);
      assert.equal(h.goals.get(h.goal.id).status, 'active', 'a proven refusal is not uncertain');
      assert.equal(h.goals.get(h.goal.id).operations.find((r) => r.tool === 'maybe_send').state, 'proven-not-applied');

      const ok = await dispatchAction({ tool: 'maybe_send', args: { to: 'bob' } }, ctxFor(h));
      assert.equal(ok.ok, true);
      assert.equal(h.goals.get(h.goal.id).operations.find((r) => r.tool === 'maybe_send').state, 'confirmed');

      const again = await dispatchAction({ tool: 'maybe_send', args: { to: 'bob' } }, ctxFor(h));
      assert.equal(again.ok, true, 'a confirmed receipt does not block a later legitimate repeat');
      assert.equal(n, 3);
    } finally { cleanupVaultDir(dir); }
  });

  it('a proven failure (no abort marker) and an unverified success do not pause the goal', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      // An effector that throws is reported by the hub as ok:false with no
      // effectMayHaveLanded: a proven failure, not an unknown outcome.
      h.hub.register({ id: 'boom', invoke: async () => { throw new Error('kaboom'); } });
      const failed = await dispatchAction({ tool: 'boom', args: {} }, ctxFor(h));
      assert.equal(failed.ok, false);
      assert.equal(h.goals.get(h.goal.id).status, 'active', 'a proven failure must not pause the goal as uncertain');
      assert.equal(h.goals.get(h.goal.id).operations.find((r) => r.tool === 'boom').state, 'failed');

      // BUG-137: an unverified success is its own lane — safe to retry, never
      // an aborted-in-flight dispatch (review finding 1).
      h.hub.register({ id: 'unproven', invoke: async () => ({ ok: true, unverified: true, reason: 'not confirmed' }) });
      const unverified = await dispatchAction({ tool: 'unproven', args: {} }, ctxFor(h));
      assert.equal(unverified.ok, true);
      assert.equal(h.goals.get(h.goal.id).status, 'active', 'an unverified success must not pause the goal');
      assert.equal(h.goals.get(h.goal.id).operations.find((r) => r.tool === 'unproven').state, 'unverified');
      const again = await dispatchAction({ tool: 'unproven', args: {} }, ctxFor(h));
      assert.equal(again.ok, true, 'an unverified action is not blocked by its own receipt');
    } finally { cleanupVaultDir(dir); }
  });

  it('a resume cannot retry an open (attempted) receipt; crash-recovery auto-resume grants no retry', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      const decision = { tool: 'slow_effect', args: { a: 1 } };
      const first = h.goals.beginGoalOperation(h.goal.id, decision);
      assert.equal(first.blocked, false);
      // A pause + operator resume while the attempt is still in flight.
      h.goals.update(h.goal.id, { status: 'paused', reason: 'operation-uncertain' });
      h.goals.update(h.goal.id, { status: 'active', reason: null });
      const during = h.goals.beginGoalOperation(h.goal.id, decision);
      assert.equal(during.blocked, true, 'an in-flight attempt is never retried by a resume');

      // Settle it as uncertain (paused), then auto-resume via crash recovery.
      h.goals.settleGoalOperation(h.goal.id, first.operationId, { ok: false, result: 'tool-timeout', effectMayHaveLanded: true });
      assert.equal(h.goals.get(h.goal.id).status, 'paused');
      h.goals.update(h.goal.id, { status: 'active', reason: 'crash-recovery-resumed' });
      const auto = h.goals.beginGoalOperation(h.goal.id, decision);
      assert.equal(auto.blocked, true, 'crash recovery is not the operator asking for a retry');

      // The operator resume (reason cleared) is the retry decision.
      h.goals.update(h.goal.id, { status: 'paused', reason: 'operation-uncertain' });
      h.goals.update(h.goal.id, { status: 'active', reason: null });
      const retry = h.goals.beginGoalOperation(h.goal.id, decision);
      assert.equal(retry.blocked, false, 'the operator resume authorises the retry');
    } finally { cleanupVaultDir(dir); }
  });

  it('a receipt check that throws fails closed: the effector is not invoked', async () => {
    const dir = tempVaultDir();
    try {
      const h = harness(dir);
      let invoked = 0;
      h.hub.register({ id: 'circular_tool', invoke: async () => { invoked += 1; return { ok: true, result: 'x' }; } });
      const args = {};
      args.self = args; // non-serializable: the operation identity cannot be computed
      const res = await dispatchAction({ tool: 'circular_tool', args }, ctxFor(h));
      assert.equal(res.ok, false);
      assert.equal(res.notExecuted, true);
      assert.equal(res.result, 'goal-operation-check-failed');
      assert.equal(invoked, 0, 'the guard could not be consulted, so nothing was invoked');
      const blocked = h.bus.history().filter((e) => e.type === 'action.blocked' && e.payload.reason === 'goal-operation-check-failed');
      assert.equal(blocked.length, 1);
    } finally { cleanupVaultDir(dir); }
  });
});
