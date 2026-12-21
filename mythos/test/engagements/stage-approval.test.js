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
// the same call the HUD and the voice path make. The ONLY `EXECUTING` write here
// is the fixture's setup, before the gate — the approval path never writes it;
// the transition must come from the server. (The first version of this header
// said "nothing here writes EXECUTING", which was false about its own fixture:
// review finding 9, 2026-12-04.)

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

function fixture(t, opts) {
  opts = opts || {};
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
    CHECKPOINT_TTL_MS: opts.checkpointTtlMs || 1800000,
    RUN_COMMAND_ALLOWLIST: 'node:--version'
  };
  const checkpoints = opts.noRegistry ? null : buildRegistry({ fs: fs, bus: bus, config: config });
  const engagementStore = createEngagementStore({ fs: fs, config: config });

  const h = {
    dir, fs, bus, config, checkpoints, engagementStore,
    actionCalls: 0, statusAtAction: [], id: null,
    seedPlan: opts.seedPlan || null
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
  record.plan = h.seedPlan || stagePlan();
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
  assert.equal(checkpoint.expiresAt, h.engagementStore.read(h.id).execution.pendingStageApproval.expiresAt,
    'the registry enforces the same instant the proof commits against');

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
  const checkpoint = await park(h);
  const reject = (payload) => assert.rejects(
    () => h.manager.engagement.transition(h.id, 'approve', payload),
    /Stage approval requires the pending checkpoint/
  );

  await reject(undefined);
  await reject({});
  await reject({ checkpointId: 'checkpoint-not-this-one' });
  assert.equal(h.engagementStore.read(h.id).status, 'AWAITING_STAGE_APPROVAL');
  assert.equal(h.actionCalls, 0);

  // Negative control: the same route WITH the pending proof commits and the
  // runner applies the durable approval instead of re-parking. Without this,
  // the refusals above could be a dead route rather than a guard.
  const accepted = await h.manager.engagement.transition(h.id, 'approve', { checkpointId: checkpoint.id });
  assert.equal(accepted.status, 'EXECUTING');
  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');
  assert.equal(h.actionCalls, 1);
  assert.equal(h.engagementStore.read(h.id).execution.pendingStageApproval, null);
});

test('a generic approval with no persisted proof is refused', async t => {
  const h = fixture(t);
  const checkpoint = await park(h);
  const record = h.engagementStore.read(h.id);
  delete record.execution.pendingStageApproval;
  h.engagementStore.write(record);

  await assert.rejects(
    () => h.manager.engagement.transition(h.id, 'approve', { checkpointId: checkpoint.id }),
    /Stage approval requires the pending checkpoint/
  );
  assert.equal(h.actionCalls, 0);
});

test('a restart after the approval committed does not ask the operator again', async t => {
  const h = fixture(t);
  await park(h);

  // Reproduce the crash window the old in-memory Set could not survive: the
  // approval committed and the record is EXECUTING, but the process died
  // before the stage ran. A fresh process must honour the persisted approval.
  const record = h.engagementStore.read(h.id);
  record.status = 'EXECUTING';
  record.execution.pendingStageApproval = null;
  record.execution.stageApproval = {
    checkpointId: 'checkpoint-crashed',
    stageId: 'gated',
    planRevision: record.plan.revision,
    acceptedAt: Date.now()
  };
  h.engagementStore.write(record);
  assert.equal(h.actionCalls, 0);

  const freshManager = createEngagementManager(h.deps);
  assert.deepEqual(freshManager.executor.init(), { rearmed: 0, retried: 1 });
  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');
  assert.equal(h.actionCalls, 1, 'the approved stage ran without a second prompt');
  assert.equal(h.checkpoints.list({ projectId: h.id }).length, 1,
    'no second approval request was created');
});

test('an expired stage approval is refused and starts no work', async t => {
  const h = fixture(t);
  const checkpoint = await park(h);
  const record = h.engagementStore.read(h.id);
  record.execution.pendingStageApproval.expiresAt = Date.now() - 1;
  h.engagementStore.write(record);

  const res = await h.checkpoints.accept(checkpoint.id, 'system');
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stale', 'an expired proof is stale, not approved');
  assert.equal(h.actionCalls, 0);
  assert.equal(h.engagementStore.read(h.id).status, 'AWAITING_STAGE_APPROVAL');
});

test('an approval that arrives after the stage moved on is refused', async t => {
  const h = fixture(t);
  const checkpoint = await park(h);
  const record = h.engagementStore.read(h.id);
  record.status = 'BLOCKED';
  h.engagementStore.write(record);

  const res = await h.checkpoints.accept(checkpoint.id, 'system');
  assert.equal(res.ok, false);
  assert.equal(h.actionCalls, 0);
  assert.equal(h.engagementStore.read(h.id).status, 'BLOCKED');
});

test('an approval for a stage the record no longer points at is refused', async t => {
  const seed = stagePlan();
  seed.stages.push({
    id: 'second', name: 'Second stage', kind: 'action', type: 'action',
    actions: [{ tool: 'fixture_action', args: {} }],
    verification: { type: 'command', cmd: 'node --version' }
  });
  const h = fixture(t, { seedPlan: seed });
  const checkpoint = await park(h);

  const record = h.engagementStore.read(h.id);
  record.plan.currentStageIndex = 1;
  h.engagementStore.write(record);

  const res = await h.checkpoints.accept(checkpoint.id, 'system');
  assert.equal(res.ok, false);
  assert.equal(h.actionCalls, 0);
  assert.equal(h.engagementStore.read(h.id).status, 'AWAITING_STAGE_APPROVAL');
});

test('a gated stage with no checkpoint registry proceeds and records why', async t => {
  // The pre-existing deliberate disposition: with no registry there is nobody
  // to ask, so the stage runs ungated and says so rather than blocking forever
  // on an approver that cannot exist. Pinned so it cannot drift silently.
  const h = fixture(t, { noRegistry: true });
  const { id } = h.manager.engagement.create({ initialIntent: 'no registry fixture' });
  h.id = id;
  const record = h.engagementStore.read(id);
  record.status = 'EXECUTING';
  record.plan = stagePlan();
  h.engagementStore.write(record);

  await h.manager.executor.runEngagement(id);

  assert.equal(h.engagementStore.read(id).status, 'COMPLETED');
  assert.equal(h.actionCalls, 1);
  const skip = h.bus._emitted().find((event) =>
    event.type === 'health.anomaly' && event.payload.kind === 'engagement-stage-approval-skipped');
  assert.ok(skip, 'the ungated run records why it did not park');
  assert.equal(skip.payload.reason, 'no-checkpoints');
});

test('a stage prompt that times out is re-issued, not turned into a rejection', async t => {
  // Review finding 5 (2026-12-04): sweep() used to call onReject on expiry, and
  // rejectWithFeedback moves AWAITING_STAGE_APPROVAL to REPAIRING — a state
  // nothing ever starts a runner from. The engagement was stuck forever with
  // the expired descriptor still on it.
  const h = fixture(t, { checkpointTtlMs: 60 });
  const checkpoint = await park(h);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(h.checkpoints.sweep(), 1);
  await waitFor(() => h.checkpoints.list({ projectId: h.id })
    .some((cp) => cp.status === 'pending' && cp.id !== checkpoint.id));

  const record = h.engagementStore.read(h.id);
  assert.equal(record.status, 'AWAITING_STAGE_APPROVAL',
    'a timeout must not land in REPAIRING, which nothing resumes');
  const pending = h.checkpoints.list({ projectId: h.id }).filter((cp) => cp.status === 'pending');
  assert.equal(pending.length, 1, 'a fresh prompt for the current plan');
  assert.equal(record.execution.pendingStageApproval.checkpointId, pending[0].id,
    'the record commits against the fresh prompt');
  const anomalies = h.bus._emitted()
    .filter((event) => event.type === 'health.anomaly')
    .map((event) => event.payload.kind);
  assert.equal(anomalies.includes('engagement-transition-invalid'), false,
    'expiry is not a rejection');
  assert.equal(anomalies.includes('checkpoint-expiry-continuation-failed'), false,
    'the re-prompt completed without a contained failure');
});

test('expiring the leftover prompt of an approved stage neither rejects nor crashes', async t => {
  // Review finding 1, reproduced 2026-12-04: the generic approve route commits
  // the record but leaves the registry's checkpoint pending. On expiry the old
  // sweep called onReject with an invalid transition, the promise was never
  // awaited, and crash-handlers.js exits(1) on an unhandled rejection.
  // A 60 ms TTL raced the approve call itself under full-suite load (the
  // proof's expiresAt is minted when parked): the transition was refused with
  // "Stage approval requires the pending checkpoint" before the sweep ever ran
  // (hook failure 2026-12-20). A 1 s TTL leaves the approve call ample room and
  // the wait below runs to the persisted expiry instant rather than a guess.
  const h = fixture(t, { checkpointTtlMs: 1000 });
  const checkpoint = await park(h);
  const accepted = await h.manager.engagement.transition(h.id, 'approve', { checkpointId: checkpoint.id });
  assert.equal(accepted.status, 'EXECUTING');
  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');

  await new Promise((resolve) => setTimeout(resolve, Math.max(0, checkpoint.expiresAt - Date.now() + 20)));
  assert.equal(h.checkpoints.sweep(), 1);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const anomalies = h.bus._emitted()
    .filter((event) => event.type === 'health.anomaly')
    .map((event) => event.payload.kind);
  assert.equal(anomalies.includes('engagement-transition-invalid'), false,
    'nothing tried to reject a completed engagement');
  assert.equal(anomalies.includes('checkpoint-expiry-continuation-failed'), false,
    'the continuation was handled, not left as an unhandled rejection');
  assert.equal(h.engagementStore.read(h.id).status, 'COMPLETED');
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

  // Capture the persisted identity BEFORE the re-arm: a re-arm that mints a
  // fresh checkpoint overwrites the descriptor, so reading it afterwards would
  // compare the new identity with itself and pass. (Found by mutation S4.)
  const persisted = h.engagementStore.read(h.id).execution.pendingStageApproval;
  const result = manager.executor.init();
  assert.deepEqual(result, { rearmed: 1, retried: 0 });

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
