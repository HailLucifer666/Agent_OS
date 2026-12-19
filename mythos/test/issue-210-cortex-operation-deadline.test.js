'use strict';

// Issue #210 (M3 — red-team audit 2026-12-17): Cortex passed
// `signal: AbortSignal.timeout(ACTION_TIMEOUT_MS)` on EVERY autonomous
// dispatch. dispatch-action's SELF_TIMED_TOOLS exemption applies only when the
// caller passes no signal, so every cortex-initiated build/project was
// abandoned at 30 s while the underlying engine kept running (orphaned work,
// its result discarded). And a timeout never cancelled the worker.
//
// Wave 1.5A / #210 fix:
//   * operationSignal(tool, budgetMs, cancelSignal) — a self-timed tool gets NO
//     dispatcher deadline (its own 10-minute budget governs); an ordinary tool
//     gets the deadline; BOTH get the session's cancellation signal;
//   * cortex owns a cancellation controller per started session; stop() aborts
//     it, so an in-flight dispatch is cancelled separately from its deadline.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createBus } = require('../src/core/bus');
const { createEffectorHub } = require('../src/core/effectors/hub');
const { createConfirmRegistry } = require('../src/core/leash/confirm');
const { createCortex } = require('../src/core/cortex');
const { operationSignal, isSelfTimedTool } = require('../src/core/effectors/dispatch-action');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Real bus + real effector hub + real confirm registry; only the leash,
// memory and goals are doubles (same shape as bug-282-cortex-confirm-spin).
function cortexHarness({ plan, tool, budgetMs = 60 }) {
  const bus = createBus({ historySize: 200 });
  const hub = createEffectorHub({ bus, config: {} });
  const calls = [];
  hub.register({
    id: tool.id, tier: 1,
    describe: () => tool.id,
    validate: () => ({ ok: true }),
    invoke: async (params, runCtx) => {
      calls.push({ tool: tool.id, signal: runCtx && runCtx.signal });
      return tool.invoke(params, runCtx);
    },
  });
  const leash = {
    confirm: createConfirmRegistry({ config: { LEASH_CONFIRM_TTL_MS: 60000 } }),
    check: () => ({ allow: true, requireConfirm: false, tier: 1, reason: 'test' }),
  };
  const memory = {
    working: {
      tick: 0, activeGoalId: null, spendThisTick: 0,
      drainPerceptions: () => [{ summary: 'x', channel: 'test', salience: 0.9 }],
      resetTickState() { this.spendThisTick = 0; }, pushPerception() {}, addSpend() {},
    },
    episodic: { write: async () => ({ ref: 'ep-1' }) },
    audit: { write: () => {} },
    consolidate: async () => {},
  };
  const activeGoal = () => ({ id: 'goal-1', status: 'active', budget: { tokens: 1000000, actions: 1000 }, spent: { tokens: 0, actions: 0 } });
  const goals = {
    getActive: () => activeGoal(), hasActive: () => true,
    arbitrate: () => ({ id: 'goal-1' }),
    plan: async () => plan,
    debitBudget: () => {}, markPlanStepDone: () => {},
    get: () => activeGoal(),
  };
  const cortex = createCortex({
    bus, memory, goals, brain: null, leash, effectors: hub,
    config: { MYTHOS_TICK_MS: 1000, ACTION_TIMEOUT_MS: budgetMs },
  });
  return { bus, cortex, calls };
}

function completed(bus) {
  return bus.history().filter((e) => e.type === 'action.completed').map((e) => e.payload);
}

describe('issue #210 — operationSignal composes the deadline and cancellation separately', () => {
  it('classifies self-timed tools and gives them no dispatcher deadline', () => {
    assert.equal(isSelfTimedTool('build_project'), true);
    assert.equal(isSelfTimedTool('get_time'), false);
    assert.equal(operationSignal('build_project', 30, undefined), undefined,
      'a self-timed tool must get NO dispatcher deadline — its own budget governs');
    assert.ok(operationSignal('get_time', 30, undefined), 'an ordinary tool still gets its deadline');
  });

  it('an ordinary tool deadline fires; a self-timed tool with only cancellation survives past it', async () => {
    const ordinary = operationSignal('get_time', 25, undefined);
    await wait(60);
    assert.equal(ordinary.aborted, true, 'the ordinary tool deadline fires');

    const cancel = new AbortController();
    const selfTimed = operationSignal('build_project', 25, cancel.signal);
    await wait(60);
    assert.equal(selfTimed.aborted, false, 'a self-timed tool has no dispatcher deadline to fire');
    cancel.abort(new Error('stop'));
    assert.equal(selfTimed.aborted, true, 'session cancellation reaches it immediately');
  });

  it('an ordinary tool with a cancellation signal aborts on either event', () => {
    const cancel = new AbortController();
    const sig = operationSignal('get_time', 60000, cancel.signal);
    assert.equal(sig.aborted, false);
    cancel.abort(new Error('stop'));
    assert.equal(sig.aborted, true, 'cancel aborts the composed signal before its own deadline');
  });
});

describe('issue #210 — the cortex does not cut a long-running build at its 30s budget', () => {
  it('a self-timed build longer than ACTION_TIMEOUT_MS completes instead of being abandoned', async () => {
    const h = cortexHarness({
      plan: { tool: 'build_project', args: { spec: 'x' } }, budgetMs: 60,
      tool: { id: 'build_project', invoke: async () => { await wait(250); return { ok: true, result: 'built' }; } },
    });
    h.cortex.start();
    await h.cortex.tickOnce();
    h.cortex.stop();

    const done = completed(h.bus);
    assert.equal(done.length, 1);
    assert.equal(done[0].ok, true, 'the 250 ms build must NOT be abandoned at the 60 ms cortex budget');
    assert.equal(done[0].abortedInFlight, undefined, 'a completed build is not an aborted dispatch');
    const timeouts = h.bus.history().filter((e) => e.type === 'health.anomaly' && e.payload.kind === 'tool-timeout');
    assert.equal(timeouts.length, 0, 'the hub saw no deadline fire');
  });

  it('NEGATIVE CONTROL: an ordinary tool over the cortex budget is still cut, and reported uncertain', async () => {
    const h = cortexHarness({
      plan: { tool: 'get_time', args: {} }, budgetMs: 60,
      tool: { id: 'get_time', invoke: async () => { await wait(250); return { ok: true, result: 'late' }; } },
    });
    h.cortex.start();
    await h.cortex.tickOnce();
    h.cortex.stop();

    const done = completed(h.bus);
    assert.equal(done.length, 1);
    assert.equal(done[0].ok, false, 'an ordinary tool over budget is still killed');
    assert.equal(done[0].abortedInFlight, true, 'the timeout after delivery is uncertain, not a proven failure');
  });

  it('stop() aborts the in-flight dispatch — session cancellation reaches the worker', async () => {
    let received = null;
    let signalStarted;
    const started = new Promise((r) => { signalStarted = r; });
    const h = cortexHarness({
      plan: { tool: 'build_project', args: {} }, budgetMs: 40,
      tool: {
        id: 'build_project',
        invoke: async (params, runCtx) => {
          received = runCtx.signal;
          signalStarted();
          await new Promise((resolve) => {
            if (runCtx.signal) runCtx.signal.addEventListener('abort', resolve, { once: true });
            setTimeout(resolve, 800); // bounded: a regression is a named red, not a hang
          });
          return { ok: true, result: 'late' };
        },
      },
    });
    h.cortex.start();
    const tick = h.cortex.tickOnce();
    await started;
    assert.ok(received, 'a cancellation signal is passed even to a self-timed tool');
    assert.equal(received.aborted, false, 'it is not aborted while the session runs');
    h.cortex.stop();
    await tick;

    assert.equal(received.aborted, true, 'stop() cancelled the in-flight dispatch');
    const done = completed(h.bus);
    assert.equal(done.length, 1);
    assert.equal(done[0].ok, false, 'a cancelled dispatch does not report success');
    assert.equal(done[0].abortedInFlight, true, 'a cancelled dispatch is uncertain, not a proven failure');
  });
});
