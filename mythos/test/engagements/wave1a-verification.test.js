'use strict';

// 2026-12-04, origin/main at 2b89c0ea: the real file store committed
// COMPLETED with zero verifier calls, and the ordinary transition did the same.
// On the fixed revision, isolated mutations each failed their named tests:
// accepting an unavailable command or an exit-less success flag, allowing
// generic completion, ignoring the plan comparison, emitting twice or before
// the write, and letting explicit retry enter repair. The runnable command
// case is adjacent so a guard that blocks every completion cannot pass.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { tempVaultDir, cleanupVaultDir, fakeBus } = require('../helpers');
const { createFsStore } = require('../../src/core/memory/fs-store');
const { createEngagementStore } = require('../../src/core/engagements/store');
const { createEngagementManager } = require('../../src/core/engagements');
const { mountEngagementsRoutes } = require('../../server/routes/engagements');

function fixture(t, runnerEnabled, {
  status = 'EXECUTING', optional = false, verify, breakers, verification, leash, budget, actionGate,
  plan, stages
} = {}) {
  const inheritedAllowlist = process.env.RUN_COMMAND_ALLOWLIST;
  delete process.env.RUN_COMMAND_ALLOWLIST;
  t.after(() => {
    if (inheritedAllowlist !== undefined) process.env.RUN_COMMAND_ALLOWLIST = inheritedAllowlist;
  });
  const dir = tempVaultDir();
  t.after(() => cleanupVaultDir(dir));
  const fs = createFsStore(() => dir, null);
  const bus = fakeBus();
  const config = {
    ENGAGEMENT_TTL_MS: 604800000,
    ENGAGEMENT_MAX_REPAIRS: 3,
    ENGAGEMENT_STAGE_TIMEOUT_MS: 10000,
    RUN_COMMAND_ALLOWLIST: runnerEnabled ? 'node:--version' : ''
  };
  const store = createEngagementStore({ fs, config });
  const calls = { action: 0, verification: 0 };
  const deps = {
    bus, config, memory: { fs }, engagementStore: store,
    leash: leash || { check: () => ({ allow: true }) },
    effectors: {
      breakers,
      async invoke(tool) {
        if (tool === 'run_command') {
          calls.verification += 1;
          return verify ? verify(calls.verification) : { ok: true, result: { exitCode: 0 } };
        }
        if (tool !== 'fixture_action') throw new Error('Unexpected effector ' + tool);
        calls.action += 1;
        if (actionGate) await actionGate;
        return { ok: true, result: {} };
      }
    }
  };
  const manager = createEngagementManager(deps);
  const { id } = manager.engagement.create({ initialIntent: 'Wave 1A fixture' });
  const record = store.read(id);
  record.status = status;
  record.plan = plan || {
    currentStageIndex: status === 'VERIFYING' ? (stages ? stages.length : 1) : 0,
    approvedAt: Date.now(),
    stages: stages || [{
      id: 'action', kind: 'action', name: 'Run fixture action',
      actions: [{ tool: 'fixture_action', args: {} }],
      verification: verification ||
        { type: 'command', cmd: 'node --version', ...(optional && { required: false }) }
    }]
  };
  if (budget) record.execution = { ...record.execution, repairBudget: budget };
  store.write(record);
  const diskAtCompletion = [];
  bus.subscribe('engagement.completed', () => diskAtCompletion.push(store.read(id).status));
  return { id, manager, config, deps, calls, store, fs, bus, diskAtCompletion };
}

function observation(h) {
  const events = h.bus._emitted().filter(event =>
    event.type.startsWith('engagement.verification_') ||
    event.type === 'engagement.completed' || event.type === 'health.anomaly'
  ).map(event => event.payload.kind || event.type);
  return {
    persisted: h.store.read(h.id).status, ...h.calls, events,
    diskAtCompletion: h.diskAtCompletion
  };
}

test('an unavailable required verifier leaves the engagement on disk in VERIFYING', async t => {
  const h = fixture(t, false);
  await h.manager.executor.runEngagement(h.id);
  const actual = observation(h);
  t.diagnostic(JSON.stringify(actual));
  assert.equal(actual.action, 1);
  assert.equal(actual.verification, 0);
  assert.equal(actual.persisted, 'VERIFYING');
  assert.equal(actual.events.includes('engagement.verification_passed'), false);
  assert.ok(actual.events.includes('engagement.verification_failed'),
    'an unavailable required check is reported as not-passed, not left silent');
  assert.deepEqual(actual.diskAtCompletion, []);
});

test('a runnable required verifier can still complete the engagement', async t => {
  const h = fixture(t, true);
  await h.manager.executor.runEngagement(h.id);
  const actual = observation(h);
  t.diagnostic(JSON.stringify(actual));
  assert.equal(actual.action, 1);
  assert.ok(actual.verification > 0);
  assert.equal(actual.persisted, 'COMPLETED');
  assert.ok(actual.events.includes('engagement.verification_passed'));
  assert.ok(actual.diskAtCompletion.includes('COMPLETED'));
});

test('an open command breaker leaves verification unavailable and preserves the repair budget', async t => {
  const h = fixture(t, true, { breakers: { allow: tool => tool !== 'run_command' } });
  await h.manager.executor.runEngagement(h.id);
  const record = h.store.read(h.id);
  assert.deepEqual(h.calls, { action: 1, verification: 0 });
  assert.equal(record.status, 'VERIFYING');
  assert.equal(record.execution.verification.checks[0].outcome, 'unavailable');
  assert.equal(record.execution.repairBudget.used, 0);
});

test('a runner that reports no exit code leaves the required check unavailable', async t => {
  const h = fixture(t, true, { verify: () => ({ ok: false, result: { error: 'runner unavailable' } }) });
  await h.manager.executor.runEngagement(h.id);
  const record = h.store.read(h.id);
  assert.equal(h.calls.action, 1);
  assert.equal(record.status, 'VERIFYING');
  assert.equal(record.execution.verification.checks[0].outcome, 'unavailable');
});

test('a runner success flag without an exit code is not verification evidence', async t => {
  const h = fixture(t, true, { verify: () => ({ ok: true, result: {} }) });
  await h.manager.executor.runEngagement(h.id);
  const record = h.store.read(h.id);
  assert.equal(record.status, 'VERIFYING');
  assert.equal(record.execution.verification.checks[0].outcome, 'unavailable');
  assert.deepEqual(h.diskAtCompletion, []);
});

test('a completion event is published once and its subscriber sees the committed state', async t => {
  const h = fixture(t, true);
  await h.manager.executor.runEngagement(h.id);
  assert.deepEqual(h.diskAtCompletion, ['COMPLETED']);
});

async function postTransition(h, event) {
  const post = new Map();
  mountEngagementsRoutes({
    get() {},
    post(path, handler) { post.set(path, handler); }
  }, { engagementManager: h.manager, auditRest() {} });
  let statusCode = 200;
  await post.get('/api/engagements/:id/transition')({
    params: { id: h.id },
    body: { event }
  }, {
    status(code) { statusCode = code; return this; },
    json() {}
  });
  return statusCode;
}

test('the ordinary transition route requires stored verification evidence', async t => {
  const h = fixture(t, false, { status: 'VERIFYING' });
  const statusCode = await postTransition(h, 'allVerified');
  const actual = observation(h);
  t.diagnostic(JSON.stringify({ statusCode, ...actual }));
  assert.equal(actual.persisted, 'VERIFYING');
  assert.equal(statusCode, 400);
  assert.deepEqual(actual.diskAtCompletion, []);
});

test('an explicitly optional unavailable verifier records an optional skip', async t => {
  const h = fixture(t, false, { optional: true });
  await h.manager.executor.runEngagement(h.id);
  const actual = observation(h);
  assert.equal(actual.persisted, 'COMPLETED');
  assert.equal(actual.verification, 0);
  assert.equal(actual.events.includes('engagement.verification_passed'), false);
  const done = h.store.read(h.id);
  assert.equal(done.execution.verification.checks[0].outcome, 'skipped-optional');
  assert.equal(done.completion.verificationSummary.skipped, 1, 'a skip is counted, not silently dropped');
  assert.match(done.completion.summary, /1 skipped/);
});

test('a failed terminal write leaves VERIFYING without completion fields or events', async t => {
  const h = fixture(t, true);
  const writeJSON = h.fs.writeJSON;
  let failedWrites = 0;
  t.mock.method(h.fs, 'writeJSON', (path, data) => {
    if (data.status === 'COMPLETED') {
      failedWrites += 1;
      throw Object.assign(new Error('fixture write failure'), { code: 'EBUSY' });
    }
    return writeJSON(path, data);
  });
  await h.manager.executor.runEngagement(h.id);
  const actual = observation(h);
  assert.equal(failedWrites, 1);
  assert.equal(actual.persisted, 'VERIFYING');
  assert.equal(h.store.read(h.id).completion.completedAt, null);
  assert.deepEqual(actual.diskAtCompletion, []);
});

test('explicit retry after restart runs checks only, even when the check fails', async t => {
  let passes = false;
  const h = fixture(t, false, {
    verify: () => ({ ok: passes, result: { exitCode: passes ? 0 : 1 } })
  });
  await h.manager.executor.runEngagement(h.id);
  const freshManager = createEngagementManager(h.deps);
  assert.deepEqual(freshManager.executor.init(), { rearmed: 0, retried: 0 });
  h.manager = freshManager;
  h.config.RUN_COMMAND_ALLOWLIST = 'node:--version';
  assert.equal(await postTransition(h, 'retryVerification'), 200);
  assert.equal(h.store.read(h.id).status, 'VERIFYING');
  assert.equal(h.store.read(h.id).execution.verification.checks[0].outcome, 'failed');
  assert.deepEqual(h.calls, { action: 1, verification: 1 });

  passes = true;
  assert.equal(await postTransition(h, 'retryVerification'), 200);
  assert.equal(h.store.read(h.id).status, 'COMPLETED');
  assert.deepEqual(h.calls, { action: 1, verification: 2 });
  assert.deepEqual(h.diskAtCompletion, ['COMPLETED']);
});

test('an overlapping retry cannot apply results to a changed plan', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = fixture(t, true, {
    status: 'VERIFYING',
    async verify() {
      entered.resolve();
      await release.promise;
      return { ok: true, result: { exitCode: 0 } };
    }
  });
  let retry;
  let staleStatus;
  try {
    retry = postTransition(h, 'retryVerification');
    const first = await Promise.race([retry, entered.promise]);
    assert.equal(first, undefined, 'retry starts the verifier');
    // Bounded wait: without the re-entry guard the second sweep waits on the
    // same in-flight verifier, and an unbounded await would hang the whole file
    // instead of failing (measured 2026-12-04 while mutating the guard).
    const second = await Promise.race([
      postTransition(h, 'retryVerification'),
      new Promise((resolve) => setTimeout(() => resolve('never-refused'), 2000))
    ]);
    assert.equal(second, 400, 'a second retry is refused, not left waiting on the first');
    const record = h.store.read(h.id);
    record.plan.stages[0].verification.cmd = 'node -v';
    // Direct write deliberately keeps version unchanged to exercise the plan comparison.
    h.store.write(record);
  } finally {
    release.resolve();
    staleStatus = await retry;
  }
  assert.equal(staleStatus, 400,
    'a sweep whose snapshot went stale is refused by name, not answered 200 with a null body');
  assert.equal(h.store.read(h.id).status, 'VERIFYING');
  assert.equal(h.store.read(h.id).execution.verification, undefined);
  assert.equal(h.calls.verification, 1);
  assert.equal(h.calls.action, 0);
  assert.deepEqual(h.diskAtCompletion, []);
});

test('a file check passes only when the file is actually in the vault', async t => {
  const present = fixture(t, true, {
    status: 'VERIFYING',
    verification: { type: 'file', path: 'builds/out.txt', required: true }
  });
  present.fs.writeText('builds/out.txt', 'built');
  assert.equal(await postTransition(present, 'retryVerification'), 200);
  assert.equal(present.store.read(present.id).execution.verification.checks[0].outcome, 'passed');
  assert.equal(present.store.read(present.id).status, 'COMPLETED');

  const missing = fixture(t, true, {
    status: 'VERIFYING',
    verification: { type: 'file', path: 'builds/missing.txt', required: true }
  });
  assert.equal(await postTransition(missing, 'retryVerification'), 200);
  assert.equal(missing.store.read(missing.id).execution.verification.checks[0].outcome, 'failed');
  assert.equal(missing.store.read(missing.id).status, 'VERIFYING');
});

test('a vault that cannot answer makes the file check unavailable, not failed', async t => {
  const h = fixture(t, true, {
    status: 'VERIFYING',
    verification: { type: 'file', path: 'builds/out.txt', required: true }
  });
  t.mock.method(h.fs, 'exists', () => { throw new Error('EBUSY'); });
  assert.equal(await postTransition(h, 'retryVerification'), 200);
  assert.equal(h.store.read(h.id).execution.verification.checks[0].outcome, 'unavailable');
  assert.equal(h.store.read(h.id).status, 'VERIFYING');
});

test('two concurrent runs dispatch the stage once', async t => {
  const gate = Promise.withResolvers();
  const h = fixture(t, false, { actionGate: gate.promise });
  const first = h.manager.executor.runEngagement(h.id);
  const second = h.manager.executor.runEngagement(h.id);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(h.calls.action, 1, 'the second run must join the first, not dispatch the stage again');
});

test('a write between the sweep and its commit discards the result', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = fixture(t, true, {
    status: 'VERIFYING',
    async verify() {
      entered.resolve();
      await release.promise;
      return { ok: true, result: { exitCode: 0 } };
    }
  });
  let retry;
  try {
    retry = postTransition(h, 'retryVerification');
    // Bounded: a mutation that stops the verifier from starting leaves the
    // handshake unresolved, and an unbounded await hangs the whole file instead
    // of failing (measured 2026-12-04 while mutating the command evaluator).
    const started = await Promise.race([
      entered.promise,
      new Promise((resolve) => setTimeout(() => resolve('verifier-never-started'), 2000))
    ]);
    assert.equal(started, undefined, 'the sweep reached the verifier');
    // A concurrent writer bumps the version the sweep snapshotted.
    await h.store.update(h.id, { note: 'concurrent write' });
  } finally {
    release.resolve();
    await retry;
  }
  const record = h.store.read(h.id);
  assert.equal(record.status, 'VERIFYING');
  assert.equal(record.execution.verification, undefined, 'a stale sweep commits nothing');
});

test('a failed check with no repair budget blocks instead of re-running the stage', async t => {
  const h = fixture(t, true, {
    status: 'VERIFYING',
    budget: { used: 3, max: 3 },
    verify: () => ({ ok: false, result: { exitCode: 1 } })
  });
  await h.manager.executor.runVerificationSweep(h.id, false);
  const record = h.store.read(h.id);
  assert.equal(record.status, 'BLOCKED');
  assert.equal(record.execution.repairBudget.used, 3, 'an exhausted budget is not bumped again');
  assert.equal(h.calls.action, 0, 'the stage is not re-run when there is nothing left to spend');
  const blocked = h.bus._emitted().filter(e => e.type === 'engagement.blocked');
  assert.equal(blocked.length, 1, 'one block, one committed event');
  assert.equal(blocked[0].payload.reason, 'no repairs remaining',
    'the direct VERIFYING->BLOCKED path is the one that ran');
});

test('a confirm-required command check does not run without approval, and retry does not park it', async t => {
  let confirms = 0;
  const h = fixture(t, true, {
    status: 'VERIFYING',
    leash: {
      check: () => ({ allow: false, requireConfirm: true, tier: 3 }),
      confirm: { create: () => { confirms += 1; return 'cf-fixture'; } }
    }
  });
  await h.manager.executor.runVerificationSweep(h.id, false);
  assert.equal(confirms, 1, 'the gated check parks on a confirm prompt');
  assert.equal(h.calls.verification, 0, 'the command never ran without approval');
  assert.equal(h.store.read(h.id).execution.verification.checks[0].outcome, 'unavailable');
  assert.equal(h.bus._emitted().filter(e => e.payload && e.payload.kind === 'engagement-command-verification-denied').length, 0,
    'a parked check is not also reported as denied');

  await h.manager.executor.runVerificationSweep(h.id, true);
  assert.equal(confirms, 1, 'an explicit retry checks the environment instead of parking again');
  assert.equal(h.calls.verification, 0);
  assert.equal(h.store.read(h.id).status, 'VERIFYING');
});


test('a plan stage that states no verification blocks visibly instead of bricking in VERIFYING', async t => {
  // Reviewer finding 1 (2026-12-04): a required research check with no claims
  // can never pass, cannot be retried into passing, and re-running the stage
  // cannot invent claims. Before this test the engagement sat in VERIFYING
  // forever with zero events; now it blocks with a reason the operator can act on.
  const { createPlanBuilder } = require('../../src/core/engagements/plan-builder');
  const plan = await createPlanBuilder({ config: {} }).build(
    { markdown: '# x' },
    { buildEngine: { generate: async () => ({ content: JSON.stringify([
      { id: 'nv', kind: 'build', name: 'no verification', prompt: 'x' }
    ]) }) } }
  );
  assert.deepEqual(plan.stages[0].verification, { type: 'research', claims: [], required: true });

  const h = fixture(t, true, { status: 'VERIFYING', plan: { ...plan, currentStageIndex: 1 } });
  await h.manager.executor.runVerificationSweep(h.id, false);
  const record = h.store.read(h.id);
  assert.equal(record.status, 'BLOCKED', 'an unsatisfiable required check must end visibly, not sit in VERIFYING');
  assert.equal(h.calls.action, 0, 'repair must not re-run the stage for a plan defect');
  const blocked = h.bus._emitted().filter(e => e.type === 'engagement.blocked');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].payload.reason, 'stage has no satisfiable verification');
  assert.ok(h.bus._emitted().some(e => e.type === 'health.anomaly' &&
    e.payload.kind === 'engagement-verification-unverifiable'), 'the cause is named in the health ledger');
});

test('a failed check is repaired even when another stage\'s check is unavailable', async t => {
  // Reviewer finding 2 (2026-12-04): the old whole-sweep `some(unavailable)`
  // return shelved a failed check that still had budget. Per-check repair.
  const h = fixture(t, true, {
    status: 'VERIFYING',
    stages: [
      {
        id: 'a', kind: 'action', name: 'a', actions: [{ tool: 'fixture_action', args: {} }],
        verification: { type: 'command', cmd: 'node --version' }
      },
      {
        id: 'b', kind: 'action', name: 'b', actions: [{ tool: 'fixture_action', args: {} }],
        verification: { type: 'research', claims: ['a claim'], required: true }
      }
    ],
    verify: (call) => ({ ok: call > 1, result: { exitCode: call > 1 ? 0 : 1 } })
  });
  await h.manager.executor.runVerificationSweep(h.id, false);
  const record = h.store.read(h.id);
  assert.deepEqual(record.execution.verification.checks.map(c => c.outcome), ['passed', 'unavailable']);
  assert.equal(record.status, 'VERIFYING', 'the unavailable stage still needs the environment fixed');
  assert.equal(h.calls.action, 1, 'the failed stage was re-run once by repair (it had not run before the sweep)');
  assert.equal(record.execution.repairBudget.used, 1);
  const failedEvent = h.bus._emitted().find(e =>
    e.type === 'engagement.verification_failed' && e.payload.stageId === 'a');
  assert.equal(failedEvent.payload.repairable, true,
    'a failure with budget left is repairable even though another stage is unavailable');
});

test('a zero-stage VERIFYING record blocks instead of offering a retry that can never pass', async t => {
  // canComplete() requires at least one stage, so this record can never
  // complete and has no check to re-evaluate. Retry used to be a no-op forever
  // (reviewer finding, 2026-12-04).
  const h = fixture(t, true, { status: 'VERIFYING', stages: [] });
  await h.manager.executor.runVerificationSweep(h.id, false);
  const record = h.store.read(h.id);
  assert.equal(record.status, 'BLOCKED');
  assert.ok(h.bus._emitted().some(e => e.type === 'health.anomaly' &&
    e.payload.kind === 'engagement-verification-empty-plan'), 'the cause is named');
  assert.equal(h.bus._emitted().filter(e => e.type === 'engagement.blocked').length, 1);
});

test('a refused terminal transition still publishes an uncommitted signal', async t => {
  const h = fixture(t, true, {
    status: 'VERIFYING',
    budget: { used: 3, max: 3 },
    verify: () => ({ ok: false, result: { exitCode: 1 } })
  });
  const original = h.manager.engagement.transition;
  h.manager.engagement.transition = async function (id, event, payload) {
    if (event === 'noRepairsRemaining') throw new Error('refused by fixture');
    return original.call(this, id, event, payload);
  };
  await h.manager.executor.runVerificationSweep(h.id, false);

  const record = h.store.read(h.id);
  assert.equal(record.status, 'VERIFYING', 'the refusal leaves the record where it was');
  const blocked = h.bus._emitted().filter(e => e.type === 'engagement.blocked');
  assert.equal(blocked.length, 1, 'the operator still gets a terminal signal');
  assert.equal(blocked[0].payload.committed, false);
  assert.equal(blocked[0].payload.recordStatus, 'VERIFYING');
  assert.ok(h.bus._emitted().some(e => e.type === 'health.anomaly' &&
    e.payload.kind === 'engagement-block-transition-failed'), 'the refusal is named with the stuck status');
});

test('a refused re-completion blocks instead of stranding the record in EXECUTING', async t => {
  const h = fixture(t, true, {
    status: 'VERIFYING',
    verify: (call) => ({ ok: call > 1, result: { exitCode: call > 1 ? 0 : 1 } })
  });
  const original = h.manager.engagement.transition;
  h.manager.engagement.transition = async function (id, event, payload) {
    if (event === 'stageComplete') throw new Error('refused by fixture');
    return original.call(this, id, event, payload);
  };
  await h.manager.executor.runVerificationSweep(h.id, false);

  const record = h.store.read(h.id);
  assert.equal(record.status, 'BLOCKED', 'a refused re-completion must end visibly, not as stranded EXECUTING');
  const blocked = h.bus._emitted().filter(e => e.type === 'engagement.blocked');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].payload.committed, true);
  assert.equal(blocked[0].payload.reason, 'verification re-completion was refused');
});

test('an unparseable verification command is unavailable, not guessed', async t => {
  const h = fixture(t, true, {
    status: 'VERIFYING',
    verification: { type: 'command', cmd: 'node "unterminated', required: true }
  });
  assert.equal(await postTransition(h, 'retryVerification'), 200);
  const record = h.store.read(h.id);
  assert.equal(record.status, 'VERIFYING');
  assert.equal(record.execution.verification.checks[0].outcome, 'unavailable');
  assert.ok(h.bus._emitted().some(e => e.payload &&
    e.payload.kind === 'engagement-command-verification-skipped' && e.payload.reason === 'unparseable'));
});

test('a verifier that throws is unavailable, not a crash', async t => {
  const h = fixture(t, true, {
    status: 'VERIFYING',
    verify: () => { throw new Error('boom'); }
  });
  assert.equal(await postTransition(h, 'retryVerification'), 200);
  const record = h.store.read(h.id);
  assert.equal(record.status, 'VERIFYING');
  assert.equal(record.execution.verification.checks[0].outcome, 'unavailable');
  assert.ok(h.bus._emitted().some(e => e.payload &&
    e.payload.kind === 'engagement-command-verification-threw'), 'a thrown verifier is named, not swallowed');
});
