'use strict';

// engagements/stage-approval.test.js — Wave 1B (2026-12-04).
//
// THE DEFECT THIS PINS. On origin/main at 2b89c0ea (with Wave 1A applied), a
// `requiresApproval` stage parks by writing status AWAITING_STAGE_APPROVAL
// directly, and publishes a checkpoint whose continuation only calls the
// runner. The runner's first statement returns unless the status is ALREADY
// EXECUTING, so acceptance could never advance the engagement: the registry
// published "approved" while the record stayed parked until its TTL expired.
// The old phase-1 test could not see this because its fixture wrote EXECUTING
// into the store by hand immediately before calling the continuation — the
// fixture supplied the transition production never performed.
//
// This suite drives the REAL checkpoint registry (createCheckpointRegistry) and
// the REAL file store (createFsStore + createEngagementStore), so `accept()` is
// the same call the HUD and the voice path make. Nothing here writes EXECUTING.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { tempVaultDir, cleanupVaultDir, fakeBus } = require('../helpers');
const { createFsStore } = require('../../src/core/memory/fs-store');
const { createEngagementStore } = require('../../src/core/engagements/store');
const { createEngagementManager } = require('../../src/core/engagements');
const { createCheckpointRegistry } = require('../../src/core/leash/checkpoints');

function stagePlan(extra) {
  return {
    approvedAt: Date.now(),
    currentStageIndex: 0,
    stages: [Object.assign({
      id: 'gated',
      name: 'Gated stage',
      kind: 'action',
      type: 'action',
      actions: [{ tool: 'fixture_action', args: {} }],
      // A RUNNABLE required check, matching Wave 1A's fixture: the point here
      // is the approval transition, so the check must be able to pass and let
      // the engagement reach COMPLETED. A research check with no brain would
      // (correctly) leave it in VERIFYING and hide what this suite measures.
      verification: { type: 'command', cmd: 'node --version' },
      requiresApproval: true
    }, extra || {})]
  };
}

function buildRegistry({ fs, bus, config }) {
  return createCheckpointRegistry({
    config: config,
    bus: bus,
    auditWriter: { write: () => true },
    goals: null,
    fs: fs
  });
}

function fixture(t) {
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
    CHECKPOINT_TTL_MS: 1800000,
    RUN_COMMAND_ALLOWLIST: 'node:--version'
  };
  const checkpoints = buildRegistry({ fs: fs, bus: bus, config: config });
  const engagementStore = createEngagementStore({ fs: fs, config: config });

  const h = {
    dir, fs, bus, config, checkpoints, engagementStore,
    actionCalls: 0, statusAtAction: [], id: null
  };

  const deps = {
    bus: bus,
    config: config,
    memory: { fs: fs },
    goals: null,
    leash: { check: () => ({ allow: true }) },
    effectors: {
      async invoke(tool) {
        if (tool === 'run_command') return { ok: true, result: { exitCode: 0 } };
        if (tool !== 'fixture_action') throw new Error('Unexpected effector ' + tool);
        h.statusAtAction.push(engagementStore.read(h.id).status);
        h.actionCalls += 1;
        return { ok: true, result: {} };
      }
    },
    engagementStore: engagementStore,
    brain: null,
    checkpoints: checkpoints,
    buildEngine: null
  };

  h.deps = deps;
  h.manager = createEngagementManager(deps);
  return h;
}

// Park a real engagement through normal execution — the only allowed way.
async function park(h) {
  const { id } = h.manager.engagement.create({ initialIntent: 'Wave 1B fixture' });
  h.id = id;
  const record = h.engagementStore.read(id);
  record.status = 'EXECUTING';
  record.plan = stagePlan();
  h.engagementStore.write(record);

  await h.manager.executor.runEngagement(id);

  assert.equal(h.engagementStore.read(id).status, 'AWAITING_STAGE_APPROVAL');
  assert.equal(h.actionCalls, 0, 'the gated stage must not run before approval');
  const pending = h.checkpoints.list({ projectId: id });
  assert.equal(pending.length, 1);
  return pending[0];
}

async function waitFor(predicate, ms) {
  const deadline = Date.now() + (ms || 5000);
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition not met within ' + (ms || 5000) + 'ms');
}

test('accepting a stage checkpoint moves the record to EXECUTING before the runner starts', async t => {
  const h = fixture(t);
  const checkpoint = await park(h);
  assert.equal(checkpoint.kind, 'stage-approval');

  const accepted = await h.checkpoints.accept(checkpoint.id, 'system');
  assert.equal(accepted.ok, true);
  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');

  assert.deepEqual(h.statusAtAction, ['EXECUTING'],
    'the runner must observe the committed EXECUTING status, not a hand-written one');
  assert.equal(h.engagementStore.read(h.id).status, 'COMPLETED');
  assert.equal(h.actionCalls, 1);
  assert.equal(h.checkpoints.get(checkpoint.id).status, 'approved');
});

test('a failed approval write leaves the checkpoint retryable and publishes nothing', async t => {
  const h = fixture(t);
  const checkpoint = await park(h);
  const writeJSON = h.fs.writeJSON;
  let failures = 0;
  t.mock.method(h.fs, 'writeJSON', (relPath, data) => {
    if (data && data.status === 'EXECUTING') {
      failures += 1;
      throw Object.assign(new Error('fixture write failure'), { code: 'EBUSY' });
    }
    return writeJSON(relPath, data);
  });

  const refused = await h.checkpoints.accept(checkpoint.id, 'system');
  assert.equal(refused.ok, false);
  assert.equal(failures, 1);
  assert.equal(h.engagementStore.read(h.id).status, 'AWAITING_STAGE_APPROVAL');
  assert.equal(h.actionCalls, 0);
  assert.deepEqual(
    h.bus._emitted().filter((event) => event.type === 'checkpoint.resolved'),
    [],
    'an approval that never committed must not be published as resolved'
  );
  assert.equal(h.checkpoints.get(checkpoint.id).status, 'pending',
    'the request stays eligible for retry while it is still valid');

  t.mock.restoreAll();
  const accepted = await h.checkpoints.accept(checkpoint.id, 'system');
  assert.equal(accepted.ok, true);
  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');
  assert.equal(h.actionCalls, 1);
});

test('two accepts produce one committed transition and one runner start', async t => {
  const h = fixture(t);
  const checkpoint = await park(h);

  const [first, second] = await Promise.all([
    h.checkpoints.accept(checkpoint.id, 'system'),
    h.checkpoints.accept(checkpoint.id, 'system')
  ]);
  assert.equal([first.ok, second.ok].filter(Boolean).length, 1,
    'exactly one accept may win the claim');

  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');
  assert.equal(h.actionCalls, 1, 'the resumed runner must start once');
});

test('a plan changed between prompt and accept earns no approval', async t => {
  const h = fixture(t);
  const checkpoint = await park(h);
  const parkedRevision = h.engagementStore.read(h.id).plan.revision;
  assert.equal(typeof parkedRevision, 'string', 'the plan carries a durable revision');

  const record = h.engagementStore.read(h.id);
  record.plan.stages[0].prompt = 'a materially different plan';
  h.engagementStore.write(record);
  const advancedRevision = h.engagementStore.read(h.id).plan.revision;
  assert.notEqual(advancedRevision, parkedRevision, 'a material plan change mints a new revision');

  const stale = await h.checkpoints.accept(checkpoint.id, 'system');
  assert.equal(stale.ok, false);
  assert.equal(h.actionCalls, 0);
  assert.equal(h.engagementStore.read(h.id).status, 'AWAITING_STAGE_APPROVAL',
    'a stale approval leaves the stage parked');

  const pending = h.checkpoints.list({ projectId: h.id }).filter((cp) => cp.status === 'pending');
  assert.equal(pending.length, 1, 'the current revision is re-parked for a fresh prompt');
  assert.notEqual(pending[0].id, checkpoint.id);
});

test('the generic approve transition cannot bypass the checkpoint', async t => {
  const h = fixture(t);
  await park(h);

  await assert.rejects(() => h.manager.engagement.transition(h.id, 'approve', {}));
  assert.equal(h.engagementStore.read(h.id).status, 'AWAITING_STAGE_APPROVAL');
  assert.equal(h.actionCalls, 0);
});

test('a restarted process re-arms the same approval rule', async t => {
  const h = fixture(t);
  await park(h);

  // A restart loses every pending checkpoint (they hold live closures). The
  // executor re-arms from its own persisted descriptor, so the resumed rule
  // must be the same one a fresh process would apply.
  const restarted = buildRegistry({ fs: h.fs, bus: h.bus, config: h.config });
  restarted.init();
  const deps = Object.assign({}, h.deps, { checkpoints: restarted });
  const manager = createEngagementManager(deps);

  const result = manager.executor.init();
  assert.deepEqual(result, { rearmed: 1, retried: 0 });

  const persisted = h.engagementStore.read(h.id).execution.pendingStageApproval;
  const pending = restarted.list({ projectId: h.id }).filter((cp) => cp.status === 'pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, persisted.checkpointId,
    'the restart re-arms the persisted checkpoint identity, not a new one');
  const accepted = await restarted.accept(pending[0].id, 'system');
  assert.equal(accepted.ok, true);

  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');
  assert.deepEqual(h.statusAtAction, ['EXECUTING']);
  assert.equal(h.actionCalls, 1);
});
