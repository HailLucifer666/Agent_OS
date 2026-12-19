'use strict';

// Issue #200 (H3 — red-team audit 2026-12-17): Cortex minted every confirmation
// with connection scope 'system' (cortex/index.js act()), while the server's
// confirm-reply handler falls back to the 'system' scope only for tier <= 2
// (A3 fix, server/index.js). A tier-3/4 autonomous action therefore created a
// confirmation NO surface could accept — the operator's approval was a silent
// no-op and the action waited forever.
//
// Wave 1.5B (codex/autonomous-confirmation-denial) fix, per the handoff: use
// the existing deliberate denial when an autonomous turn cannot receive a
// generic tier-3 response — zero checkpoint, zero dispatch, with guidance to
// request the action directly — while a goal-scoped build grant (from plan
// approval) and an operator-driven answerable confirmation keep working.
//
// Uses the REAL GoalSystem, the REAL leash and the REAL effector hub: the
// contract is what leash.check() actually returns, not a mock's opinion.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createBus } = require('../src/core/bus');
const { createEffectorHub } = require('../src/core/effectors/hub');
const { createGoalSystem } = require('../src/core/goals');
const { createLeash } = require('../src/core/leash');
const { createCortex } = require('../src/core/cortex');
const { dispatchAction } = require('../src/core/effectors/dispatch-action');

function fakeFs() {
  const store = {};
  return {
    ensureDir() {},
    writeJSON(rel, data) { store[rel] = JSON.stringify(data); },
    readJSON(rel, fallback) { try { return JSON.parse(store[rel]); } catch (_) { return fallback; } },
    readText(rel, fallback) { return store[rel] === undefined ? fallback : store[rel]; },
    writeText(rel, text) { store[rel] = text; },
    removeFile(rel) { delete store[rel]; },
    listFiles() { return []; },
  };
}

function harness({ plan, toolId, toolTier }) {
  const bus = createBus({ historySize: 200 });
  const config = {
    AUTONOMOUS_MAX_TIER: 2,
    MYTHOS_DRY_RUN: false,
    LEASH_CONFIRM_TTL_MS: 30000,
    CHECKPOINT_TTL_MS: 1800000,
    TRUSTED_TOOLS: '',
  };
  const goals = createGoalSystem({ fs: fakeFs(), config, bus, memory: null, brain: null });
  const goal = goals.create({
    title: 'autonomy check', drive: 'user-service', status: 'active',
    budget: { tokens: 100000, actions: 50 },
  });
  const hub = createEffectorHub({ bus, config });
  const calls = [];
  hub.register({
    id: toolId, tier: toolTier,
    describe: () => toolId,
    validate: () => ({ ok: true }),
    invoke: async (params) => { calls.push({ tool: toolId, args: params }); return { ok: true, result: 'done' }; },
  });
  const leash = createLeash({
    bus, config,
    identity: { checkBoundary: () => null, getMaxAutonomousTier: () => 4 },
    auditWriter: { write: () => ({ ok: true }) },
    goals, effectors: hub,
  });
  goals.plan = async () => plan;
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
  const cortex = createCortex({
    bus, memory, goals, brain: null, leash, effectors: hub,
    config: { MYTHOS_TICK_MS: 1000, ACTION_TIMEOUT_MS: 30000 },
  });
  return { bus, config, cortex, calls, goals, goal, leash, hub };
}

async function oneTick(cortex) {
  cortex.start();
  await cortex.tickOnce();
  cortex.stop();
}

const events = (bus, type) => bus.history().filter((e) => e.type === type).map((e) => e.payload);

describe('issue #200 — an unanswerable tier-3/4 autonomous confirmation is refused up front', () => {
  it('tier 3: zero confirm minted, zero dispatch, and guidance to request the action directly', async () => {
    const h = harness({ plan: { tool: 'browser_click', args: { ref: 'e12' } }, toolId: 'browser_click', toolTier: 3 });
    await oneTick(h.cortex);

    assert.equal(events(h.bus, 'confirm-request').length, 0, 'no dead confirm prompt is emitted');
    assert.equal(h.leash.confirm.stats().pending, 0, 'no confirm/checkpoint entry was minted');
    assert.equal(h.calls.length, 0, 'zero dispatch');
    assert.equal(events(h.bus, 'action.completed').length, 0, 'nothing completed');

    const denied = events(h.bus, 'action.denied');
    assert.equal(denied.length, 1);
    assert.equal(denied[0].tool, 'browser_click');
    assert.equal(denied[0].reason, 'autonomous-confirm-unanswerable');
    assert.equal(denied[0].tier, 3);
    assert.match(denied[0].message, /cannot ask for this/i);
    assert.match(denied[0].message, /request the action directly/i);
  });

  it('tier 4: the same deliberate denial', async () => {
    const h = harness({ plan: { tool: 'kill_session', args: { sessionId: 's' } }, toolId: 'kill_session', toolTier: 4 });
    await oneTick(h.cortex);

    assert.equal(events(h.bus, 'confirm-request').length, 0);
    assert.equal(h.leash.confirm.stats().pending, 0);
    assert.equal(h.calls.length, 0);
    const denied = events(h.bus, 'action.denied');
    assert.equal(denied.length, 1);
    assert.equal(denied[0].reason, 'autonomous-confirm-unanswerable');
    assert.equal(denied[0].tier, 4);
  });

  it('a repeated unanswerable proposal is reported once per window, not every tick', async () => {
    const h = harness({ plan: { tool: 'browser_click', args: { ref: 'e12' } }, toolId: 'browser_click', toolTier: 3 });
    const denials = () => events(h.bus, 'action.denied').filter((d) => d.reason === 'autonomous-confirm-unanswerable');
    h.cortex.start();
    for (let i = 0; i < 3; i += 1) await h.cortex.tickOnce();
    h.cortex.stop();
    assert.equal(denials().length, 1, 'the same dead-end action is reported once, not every tick');
    assert.equal(events(h.bus, 'confirm-request').length, 0);
    assert.equal(h.calls.length, 0);

    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 61000;
      h.cortex.start();
      await h.cortex.tickOnce();
      h.cortex.stop();
    } finally { Date.now = realNow; }
    assert.equal(denials().length, 2, 'the window is a throttle, not a permanent silence');
  });

  it('a goal-scoped build grant (plan approval) still lets the autonomous build proceed', async () => {
    const h = harness({ plan: { tool: 'build_project', args: { spec: 'a site' } }, toolId: 'build_project', toolTier: 3 });
    // The grant a Forge plan-approval checkpoint writes (PLAN_APPROVAL_GRANT_TOOLS)
    h.goals.grantTier(h.goal.id, 3, ['build_project']);
    await oneTick(h.cortex);

    assert.equal(h.calls.length, 1, 'the granted tool is dispatched');
    assert.equal(h.calls[0].tool, 'build_project');
    assert.equal(events(h.bus, 'confirm-request').length, 0, 'no confirmation needed for a granted tool');
    assert.equal(events(h.bus, 'action.denied').length, 0);
    const completed = events(h.bus, 'action.completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].ok, true);
  });

  it('an operator-driven confirmation is still minted for its connection and answerable there', async () => {
    const h = harness({ plan: null, toolId: 'gmail_send', toolTier: 3 });
    const decision = { tool: 'gmail_send', args: { to: 'someone@example.com', body: 'hi' } };

    // A human-driven turn: the leash is reached with the operator's own
    // connection, so the same T3 tool still asks for confirmation (gmail_send is
    // never-trustable, so operator-present trust cannot auto-allow it).
    const verdict = h.leash.check(decision, { connectionId: 'conn-1', goalId: null });
    assert.equal(verdict.allow, false);
    assert.equal(verdict.requireConfirm, true);
    assert.equal(verdict.tier, 3, 'a human-driven tier-3 action still confirms');

    const id = h.leash.confirm.create('gmail_send (to: someone@example.com)', { decision, goalId: null, tier: 3 }, 'conn-1');
    assert.equal(h.leash.confirm.accept(id, 'system'), null,
      'the system scope cannot accept a tier-3 confirm (the server A3 rule)');
    const action = h.leash.confirm.accept(id, 'conn-1');
    assert.ok(action, 'the originating operator connection resolves its own confirm');

    // …and the accepted action runs through the shared dispatcher, not the cortex.
    const res = await dispatchAction(action.decision, {
      effectors: h.hub, bus: h.bus, goals: h.goals, memory: null, config: h.config,
      goalId: action.goalId, tier: 3, channel: 'confirm-accept', origin: action.origin,
    });
    assert.equal(res.ok, true);
    assert.equal(h.calls.length, 1);
  });
});
