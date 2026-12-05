'use strict';

// test/goal-operation-uncertainty.test.js — Wave 1.5A (2026-12-05).
//
// THE DEFECT. `hub.raceSignal` stops WAITING for an effector; it does not cancel
// it. On that path the hub returns
//   { ok:false, result:'tool-timeout', effectMayHaveLanded:true, reason:… }
// and its own comment (BUG-398 R5a) records a MEASURED case where the effect had
// landed: `whatsapp_send` timed out twice while the operator watched the message
// arrive, the model was told "failed", and it offered to send again — a duplicate
// outward message to a third party.
//
// Wave 1C already classifies this as 'uncertain' for engagements
// (`receipts.classify` maps effectMayHaveLanded -> uncertain). The goal path
// never did — and BUG-398's own test header forbids the cheap fix: an aborted
// send is deliberately NOT 'unverified', because the claim is the same ("no
// proof either way") while the permitted next move is not. An unverified
// launch_app is safe to retry; an aborted whatsapp_send is not. So the goal path
// gets its own step status, 'aborted-in-flight', which resolves the step (so a
// later tick cannot re-dispatch it) without charging failCount or inventing a
// lesson from a non-failure.
//
// WHY THIS IS NOT HYPOTHETICAL. `cortex/index.js:511` passes
// `signal: AbortSignal.timeout(ACTION_TIMEOUT_MS)` on EVERY autonomous dispatch,
// and an explicit caller signal defeats `dispatch-action`'s SELF_TIMED_TOOLS
// exemption (pinned by dispatch-self-timed-tools.test.js, whose contract is
// literally "an explicit caller signal still applies"). So the tools carrying
// their own 10–30 minute budgets are abandoned at 30 s on the autonomous path
// while the work continues. Reproduced on the real hub before this change.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { dispatchAction } = require('../src/core/effectors/dispatch-action');
const { createEffectorHub } = require('../src/core/effectors/hub');
const { tempVaultDir, cleanupVaultDir, fakeBus } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createGoalSystem } = require('../src/core/goals');

const BUDGET_MS = 80;
const WORK_MS = 250; // comfortably past the budget, so the deadline always fires

function recordingBus() {
  const seen = [];
  return {
    emit(type, payload) { seen.push({ type: type, payload: payload }); },
    _last(type) {
      for (let i = seen.length - 1; i >= 0; i -= 1) if (seen[i].type === type) return seen[i].payload;
      return null;
    },
  };
}

function recordingMemory() {
  const audit = [];
  const episodic = [];
  return {
    audit: { write(e) { audit.push(e); return { ok: true }; } },
    episodic: { write(e) { episodic.push(e); return Promise.resolve(); } },
    _audit: audit,
    _episodic: episodic,
  };
}

function recordingGoals() {
  const planStepCalls = [];
  return {
    markPlanStepDone(goalId, success, unverified, abortedInFlight) {
      planStepCalls.push({
        goalId: goalId, success: success,
        unverified: unverified, abortedInFlight: abortedInFlight,
      });
    },
    debitBudget() {},
    _planStepCalls: planStepCalls,
  };
}

// The REAL hub, as dispatch-self-timed-tools.test.js insists: mocking effectors
// bypasses the raceSignal code under test and passes green while testing nothing.
function makeCtx(tools) {
  const bus = recordingBus();
  const hub = createEffectorHub({ bus: bus, config: {} });
  for (const entry of tools) hub.register({ id: entry[0], invoke: entry[1] });
  return {
    effectors: hub,
    bus: bus,
    memory: recordingMemory(),
    goals: recordingGoals(),
    config: { ACTION_TIMEOUT_MS: BUDGET_MS },
    goalId: 'goal-1',
    tier: 0,
    // No channel: INTERNAL_CHANNELS must not swallow the episodic record, and an
    // omitted channel keeps `isInternal` false while still exercising the path.
  };
}

function slowSuccess() {
  return async function () {
    await new Promise((r) => setTimeout(r, WORK_MS));
    return { ok: true, result: 'landed' };
  };
}

describe('a deadline that fires after delivery is uncertain, not a failure', () => {
  it('an ordinary tool that blows its budget resolves its step as aborted-in-flight', async () => {
    const ctx = makeCtx([['ordinary_slow', slowSuccess()]]);
    const res = await dispatchAction({ tool: 'ordinary_slow', args: {} }, ctx);

    assert.equal(res.ok, false);
    assert.equal(res.result, 'tool-timeout');
    assert.equal(res.effectMayHaveLanded, true, 'the hub says the effect may already have landed');

    assert.deepEqual(ctx.goals._planStepCalls,
      [{ goalId: 'goal-1', success: false, unverified: false, abortedInFlight: true }],
      'the step must resolve as aborted-in-flight — not failed (charges failCount, can '
      + 'distill a lesson from a non-failure) and not unverified (BUG-398 keeps them distinct)');
    assert.equal(ctx.bus._last('action.completed').abortedInFlight, true,
      'the completion event must carry the third truth');
    assert.equal(ctx.memory._audit[0].abortedInFlight, true,
      'the audit line is what an operator greps a year later');
    assert.equal(ctx.memory._audit[0].outcome, 'fail',
      'the reliability truth is unchanged — outcome vocabulary is ok|fail by contract');
    assert.equal(ctx.memory._audit[0].unverified, undefined,
      'and it must not masquerade as the unverified lane');
    assert.equal(ctx.memory._episodic[0].abortedInFlight, true,
      'episodic feeds reflection and the lesson loop, so it must not read as a clean failure');
  });

  it('a caller signal that shortens a self-timed tool gets the same treatment', async () => {
    // Exactly what cortex/index.js:511 does on every autonomous dispatch, which
    // defeats the SELF_TIMED_TOOLS exemption.
    const ctx = makeCtx([['build_project', slowSuccess()]]);
    ctx.signal = AbortSignal.timeout(BUDGET_MS);
    const res = await dispatchAction({ tool: 'build_project', args: {} }, ctx);

    assert.equal(res.result, 'tool-timeout');
    assert.equal(res.effectMayHaveLanded, true);
    assert.equal(ctx.goals._planStepCalls[0].abortedInFlight, true,
      'a long build abandoned by the caller budget is not a failed build');
  });

  it('a proven failure is still scored as a failure', async () => {
    // The negative control: the fix must not launder every failure into
    // "unknown", or failCount stops meaning anything.
    const ctx = makeCtx([['ordinary_boom', async function () { throw new Error('boom'); }]]);
    const res = await dispatchAction({ tool: 'ordinary_boom', args: {} }, ctx);

    assert.equal(res.ok, false);
    assert.equal(res.effectMayHaveLanded, undefined, 'a throw carries no uncertainty marker');
    assert.deepEqual(ctx.goals._planStepCalls,
      [{ goalId: 'goal-1', success: false, unverified: false, abortedInFlight: false }],
      'a throw is a failure and must be charged as one');
    assert.equal(ctx.memory._audit[0].abortedInFlight, undefined);
    assert.equal(ctx.memory._audit[0].unverified, undefined);
  });

  it('a genuine unverified success keeps its existing lane', async () => {
    const ctx = makeCtx([['ordinary_unverified', async function () {
      return { ok: true, unverified: true, reason: 'not confirmed' };
    }]]);
    const res = await dispatchAction({ tool: 'ordinary_unverified', args: {} }, ctx);

    assert.equal(res.ok, true);
    assert.equal(ctx.goals._planStepCalls[0].unverified, true);
    assert.equal(ctx.goals._planStepCalls[0].abortedInFlight, false,
      'an unverified success is not an aborted dispatch');
    assert.equal(ctx.memory._audit[0].outcome, 'ok');
    assert.equal(ctx.memory._audit[0].unverified, true);
  });

  it('an aborted dispatch does not drag a procedural skill’s success rate down', async () => {
    // recordUse feeds the EMA plan() consults to decide whether to replay a
    // procedure. A 0 recorded for an action that may have landed teaches the
    // planner to stop using a working skill — the same "invented failure"
    // problem one layer over.
    const ctx = makeCtx([['ordinary_slow', slowSuccess()]]);
    const observed = [];
    ctx.memory.skills = { recordUse(skillRef, ok) { observed.push({ skillRef: skillRef, ok: ok }); return Promise.resolve(); } };
    await dispatchAction({ tool: 'ordinary_slow', args: {}, skillRef: 'skill-7' }, ctx);
    assert.deepEqual(observed, [],
      'an EMA has no "unknown" slot, so the only honest thing is to not move it');
  });
});

// ---------------------------------------------------------------------------
// The goal store's half: the step status, failCount, and queue clearing.
//
// Deliberately NOT covered by the fake-goals tests above — a fake that records
// the call cannot show that 'aborted-in-flight' fails to charge failCount or
// that it still clears the queue. Those two guards are the difference between
// "don't re-send it" and "never plan again".
// ---------------------------------------------------------------------------

describe('a step abandoned in flight resolves without charging a failure', () => {
  // TWO pending steps on purpose. With one, resolving it clears the queue and
  // the status is unobservable; the second step keeps the queue alive so the
  // status, the failCount and the queue-clearing rule can each be asserted.
  async function goalWithTwoPendingSteps() {
    const dir = tempVaultDir();
    const fs = createFsStore(() => dir, null);
    const goalSystem = createGoalSystem({ fs: fs, config: {}, bus: fakeBus() });
    await goalSystem.init();
    const goal = goalSystem.create({
      title: 'multi-step plan', drive: 'user-service', status: 'active',
    });
    goalSystem.update(goal.id, {
      plan: [
        { tool: 'ui_click', args: {}, rationale: 'step-1', status: 'pending' },
        { tool: 'ui_type', args: {}, rationale: 'step-2', status: 'pending' },
      ],
    });
    return { dir: dir, goalSystem: goalSystem, id: goal.id };
  }

  it('resolves the step as aborted-in-flight, not failed, and does not charge failCount', async () => {
    const h = await goalWithTwoPendingSteps();
    try {
      h.goalSystem.markPlanStepDone(h.id, false, false, true);
      const goal = h.goalSystem.get(h.id);
      assert.equal(goal.plan[0].status, 'aborted-in-flight',
        'the fourth resolution must be recorded under its own name — not "failed", '
        + 'which is what charged failCount and could distil a lesson from a non-failure');
      assert.notEqual(goal.plan[0].status, 'pending',
        'and never left pending: plan() returns the first pending step every tick');
      assert.equal(goal.plan[1].status, 'pending', 'the next step is untouched');
      assert.equal(goal.failCount || 0, 0,
        'an operation that may have landed must not be charged as a proven failure');
    } finally { cleanupVaultDir(h.dir); }
  });

  it('the queue still clears once every step has resolved', async () => {
    const h = await goalWithTwoPendingSteps();
    try {
      h.goalSystem.markPlanStepDone(h.id, false, false, true);
      h.goalSystem.markPlanStepDone(h.id, true, false, false);
      assert.equal(h.goalSystem.get(h.id).plan.length, 0,
        'the resolved-status list must include aborted-in-flight, or the queue never clears');
    } finally { cleanupVaultDir(h.dir); }
  });

  it('a proven failure still marks the step failed and charges failCount', async () => {
    const h = await goalWithTwoPendingSteps();
    try {
      h.goalSystem.markPlanStepDone(h.id, false, false, false);
      const goal = h.goalSystem.get(h.id);
      assert.equal(goal.plan[0].status, 'failed');
      assert.equal(goal.failCount, 1, 'a real failure must still be charged');
    } finally { cleanupVaultDir(h.dir); }
  });
});
