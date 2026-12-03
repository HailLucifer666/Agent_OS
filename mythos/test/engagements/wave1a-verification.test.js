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

function fixture(t, runnerEnabled, { status = 'EXECUTING', optional = false, verify, breakers } = {}) {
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
    leash: { check: () => ({ allow: true }) },
    effectors: {
      breakers,
      async invoke(tool) {
        if (tool === 'run_command') {
          calls.verification += 1;
          return verify ? verify(calls.verification) : { ok: true, result: { exitCode: 0 } };
        }
        if (tool !== 'fixture_action') throw new Error('Unexpected effector ' + tool);
        calls.action += 1;
        return { ok: true, result: {} };
      }
    }
  };
  const manager = createEngagementManager(deps);
  const { id } = manager.engagement.create({ initialIntent: 'Wave 1A fixture' });
  const record = store.read(id);
  record.status = status;
  record.plan = {
    currentStageIndex: status === 'VERIFYING' ? 1 : 0,
    approvedAt: Date.now(),
    stages: [{
      id: 'action', kind: 'action', name: 'Run fixture action',
      actions: [{ tool: 'fixture_action', args: {} }],
      verification: { type: 'command', cmd: 'node --version', ...(optional && { required: false }) }
    }]
  };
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
  assert.equal(h.store.read(h.id).execution.verification.checks[0].outcome, 'skipped-optional');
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
  try {
    retry = postTransition(h, 'retryVerification');
    const first = await Promise.race([retry, entered.promise]);
    assert.equal(first, undefined, 'retry starts the verifier');
    assert.equal(await postTransition(h, 'retryVerification'), 400);
    const record = h.store.read(h.id);
    record.plan.stages[0].verification.cmd = 'node -v';
    // Direct write deliberately keeps version unchanged to exercise the plan comparison.
    h.store.write(record);
  } finally {
    release.resolve();
    await retry;
  }
  assert.equal(h.store.read(h.id).status, 'VERIFYING');
  assert.equal(h.store.read(h.id).execution.verification, undefined);
  assert.equal(h.calls.verification, 1);
  assert.equal(h.calls.action, 0);
  assert.deepEqual(h.diskAtCompletion, []);
});
