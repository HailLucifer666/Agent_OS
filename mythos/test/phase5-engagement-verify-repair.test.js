'use strict';

// Phase 5 — the verification sweep's repair path must leave the record in
// VERIFYING before it re-sweeps, and must persist BLOCKED when the repair
// re-run fails.
//
// THE DEFECT (measured on origin/main@abd86c5d):
//   runVerificationSweep fails a stage, runRepair moves REPAIRING→EXECUTING,
//   the stage is re-run, and on retry.ok the sweep recurses without an
//   EXECUTING→VERIFYING transition. state-machine.js allows only stageComplete,
//   stageFailed and fatalError from EXECUTING, so allVerified is rejected;
//   completeEngagement's catch swallows it and the on-disk status stays
//   EXECUTING. blockEngagement likewise transitions only from REPAIRING, so a
//   failed re-run persists nothing from EXECUTING.
//
// NEGATIVE CONTROL: phase1-engagement-executor.test.js:234-250 ("a succeeding
// repair advances the stage") covers the *action*-failure loop, which burns the
// repair budget inside runStages and blocks from REPAIRING. That path is why
// this gap survived; it stays green and is not modified here.
//
// Mutation probes, run 2026-10-30 against the final shape (the terminal paths
// live in verify-repair.js; executor.js only calls them):
//  (a) delete the `stageComplete` transition between upsertStageResult and the
//      recursion → tests 1 and 4 fail on status (EXECUTING, not COMPLETED).
//  (b) delete the EXECUTING branch in blockEngagement → test 2 fails on status
//      (EXECUTING, not BLOCKED).
//  (d) delete the stages[currentStageIndex] guard in transitionEngagement →
//      tests 1 and 4 fail on currentStageIndex (2 and 3 respectively, not 1).
//  (e) make the read guard in blockEngagement rethrow → test 5 rejects with
//      EBUSY instead of emitting the blocked signal.
//
// Blocked-signal reconciliation, probes run 2026-12-04 on 1c0ffa04, all green
// BEFORE the change: one failed repair published TWO identical
// engagement.blocked events (the BLOCKED transition's and blockEngagement's),
// and a refused transition published one claiming a block the record did not
// have (EXECUTING on disk). (f) restore the unconditional emit → test 2 fails on
// count 2. (g) drop the committed:false fallback → tests 5 and 6 fail on count
// 0. (h) force committed:true → tests 5 and 6 fail on the flag. (i) delete the
// already-BLOCKED early return → test 7 fails on count 0.
//
// The store here is the real fs-store over a temp vault, not an in-memory
// double, because the assertion that matters is the persisted status. The
// phase-1 harness is in-memory; phase3-executor-verify-stage.test.js:29-72 is
// the fs-store setup this file follows.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { tempVaultDir, cleanupVaultDir, fakeBus } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createEngagementStore } = require('../src/core/engagements/store');
const { createStateMachine } = require('../src/core/engagements/state-machine');
const { createInterview } = require('../src/core/engagements/interview');
const { createEngagement } = require('../src/core/engagements');
const { createEngagementExecutor } = require('../src/core/engagements/executor');
const { createVerifyRepair } = require('../src/core/engagements/verify-repair');
const events = require('../src/core/engagements/events');

function setup(opts) {
  opts = opts || {};
  const dir = tempVaultDir();
  const fs = createFsStore(() => dir, null);
  const bus = fakeBus();
  const config = {
    ENGAGEMENT_TTL_MS: 604800000,
    ENGAGEMENT_MAX_REPAIRS: opts.maxRepairs || 3,
    ENGAGEMENT_STAGE_TIMEOUT_MS: 10000,
    RUN_COMMAND_ALLOWLIST: 'node:--version',
    RUN_COMMAND_TIMEOUT_MS: 10000
  };
  const store = createEngagementStore({ fs, config });
  const stateMachine = createStateMachine({ config });
  const interview = createInterview({ config });
  const engagement = createEngagement({ bus, config, store, stateMachine, interview });

  const executor = createEngagementExecutor({
    bus,
    config,
    dispatchAction: opts.dispatchAction || (async function () { return { ok: true, result: { ok: true } }; }),
    leash: {
      check: function () { return { allow: true, requireConfirm: false, tier: 0 }; },
      confirm: { create: function () { return 'cf-fake'; } }
    },
    effectors: null,
    brain: null,
    buildEngine: { generate: async function () { return { offline: true, engine: 'fake', error: 'stub' }; } },
    checkpoints: null,
    store: engagement,
    engagementStore: store,
    vault: fs,
    logger: null
  });

  return { dir, bus, store, engagement, executor };
}

// Seed an engagement directly into EXECUTING with a populated plan. The real
// create() writes the record; the direct write is the same shape phase1 uses.
function seed(h, stages, opts) {
  opts = opts || {};
  const created = h.engagement.create({ initialIntent: 'verify-repair probe' });
  const rec = h.store.read(created.id);
  rec.status = 'EXECUTING';
  rec.plan = { stages: stages, currentStageIndex: 0, approvedAt: Date.now() };
  rec.execution = {
    stageResults: [],
    currentStageId: null,
    repairBudget: { used: 0, max: opts.maxRepairs || 3 }
  };
  h.store.write(rec);
  return rec.id;
}

function buildStage(id) {
  return {
    id: id,
    name: id,
    kind: 'build',
    verification: { type: 'command', cmd: 'node --version' }
  };
}

function actionStage(id) {
  return {
    id: id,
    name: id,
    kind: 'action',
    actions: [{ tool: 'flaky_action', args: {} }],
    verification: { type: 'command', cmd: 'node --version' }
  };
}

// Fail the first `failures` command verifications, then succeed. Every other
// tool succeeds, so a build stage's own work is never the reason for a retry.
function verifyScript(failures) {
  let calls = 0;
  return async function (decision) {
    if (decision.tool === 'run_command') {
      calls += 1;
      if (calls <= failures) return { ok: false, result: { error: 'verify-failed-' + calls, exitCode: 1 } };
      return { ok: true, result: { exitCode: 0, stdout: 'v24' } };
    }
    return { ok: true, result: { ok: true } };
  };
}

function anomalies(h) {
  return h.bus._emitted()
    .filter(function (e) { return e.type === 'health.anomaly'; })
    .map(function (e) { return e.payload; });
}

describe('phase5/engagement verification repair', () => {

  it('a repaired verification completes the engagement and persists COMPLETED', async () => {
    const h = setup({ dispatchAction: verifyScript(2) });
    try {
      const id = seed(h, [buildStage('s1')]);
      await h.executor.runEngagement(id);

      const final = h.store.read(id);
      assert.equal(final.status, 'COMPLETED', 'on-disk status after one verify-fail-repair cycle');
      assert.ok(final.completion && final.completion.completedAt, 'completion fields were written');
      assert.equal(final.plan.currentStageIndex, 1, 'index is stages.length, not past it');
      // FALSE-POSITIVE CONTROLS for tests 2 and 3: a legitimate completion is
      // neither a swallowed transition nor a blocked engagement.
      assert.equal(anomalies(h).filter(function (a) {
        return a.kind === 'engagement-completion-transition-failed';
      }).length, 0, 'a legitimate completion is not reported as a swallowed transition');
      assert.equal(h.bus._emitted().filter(function (e) {
        return e.type === 'engagement.blocked';
      }).length, 0, 'a successful repair does not signal blocked');
    } finally {
      cleanupVaultDir(h.dir);
    }
  });

  it('a verification repair that keeps failing blocks at the repair cap without replaying the landed action', async () => {
    let actionCalls = 0;
    const dispatch = async function (decision) {
      if (decision.tool === 'flaky_action') {
        actionCalls += 1;
        return actionCalls === 1
          ? { ok: true, result: { ok: true } }
          : { ok: false, error: 'retry-action-failed' };
      }
      if (decision.tool === 'run_command') return { ok: false, result: { error: 'verify-failed', exitCode: 1 } };
      return { ok: true, result: { ok: true } };
    };
    const h = setup({ dispatchAction: dispatch, maxRepairs: 2 });
    try {
      const id = seed(h, [actionStage('s1')], { maxRepairs: 2 });
      await h.executor.runEngagement(id);

      const final = h.store.read(id);
      assert.equal(final.status, 'BLOCKED', 'on-disk status after the repair budget is spent');

      // Wave 1C: the action that already landed is skipped on the repair re-run
      // (its receipt is confirmed), so the re-run fails on verification again
      // until the repair budget is spent. The block comes from the repair cap.
      assert.equal(actionCalls, 1, 'a confirmed action is not replayed by a verification repair');
      const blocked = h.bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
      assert.equal(blocked.length, 1,
        'one block, one event: the BLOCKED transition publishes it, blockEngagement must not publish a second');
      assert.equal(blocked[0].payload.committed, true, 'the committed record holds the block');
      assert.equal(blocked[0].payload.reason, 'no repairs remaining');
    } finally {
      cleanupVaultDir(h.dir);
    }
  });

  it('a failed verification repair re-run blocks with "verification could not be repaired" (legacy store: no plan revisions)', async () => {
    // Wave 1C needs a plan revision to key receipts; a store that mints none
    // (the pre-1B in-memory shape) keeps the legacy loop, which re-dispatches
    // the action. This is the path where the repair re-run itself fails
    // (retry.ok false) and blockEngagement must move the EXECUTING record to
    // BLOCKED through stageFailed -> repairExhausted.
    const records = new Map();
    const memStore = {
      write: function (r) { records.set(r.id, JSON.parse(JSON.stringify(r))); },
      read: function (id) { return records.has(id) ? JSON.parse(JSON.stringify(records.get(id))) : null; },
      list: function () { return Array.from(records.keys()); },
      remove: function (id) { records.delete(id); },
      acquireMutex: async function () { return function release() {}; }
    };
    const bus = fakeBus();
    const config = {
      ENGAGEMENT_TTL_MS: 604800000,
      ENGAGEMENT_MAX_REPAIRS: 2,
      ENGAGEMENT_STAGE_TIMEOUT_MS: 10000,
      RUN_COMMAND_ALLOWLIST: 'node:--version',
      RUN_COMMAND_TIMEOUT_MS: 10000
    };
    const stateMachine = createStateMachine({ config });
    const interview = createInterview({ config });
    const engagement = createEngagement({ bus, config, store: memStore, stateMachine, interview });
    let actionCalls = 0;
    const dispatch = async function (decision) {
      if (decision.tool === 'flaky_action') {
        actionCalls += 1;
        return actionCalls === 1
          ? { ok: true, result: { ok: true } }
          : { ok: false, error: 'retry-action-failed' };
      }
      if (decision.tool === 'run_command') return { ok: false, result: { error: 'verify-failed', exitCode: 1 } };
      return { ok: true, result: { ok: true } };
    };
    const executor = createEngagementExecutor({
      bus,
      config,
      dispatchAction: dispatch,
      leash: {
        check: function () { return { allow: true, requireConfirm: false, tier: 0 }; },
        confirm: { create: function () { return 'cf-fake'; } }
      },
      effectors: null,
      brain: null,
      checkpoints: null,
      store: engagement,
      engagementStore: memStore,
      vault: null,
      logger: null
    });
    const created = engagement.create({ initialIntent: 'legacy verification repair' });
    const rec = memStore.read(created.id);
    rec.status = 'EXECUTING';
    rec.plan = { stages: [actionStage('s1')], currentStageIndex: 0, approvedAt: Date.now() };
    rec.execution = { stageResults: [], currentStageId: null, repairBudget: { used: 0, max: 2 } };
    memStore.write(rec);

    await executor.runEngagement(created.id);

    const final = memStore.read(created.id);
    assert.equal(final.status, 'BLOCKED', 'on-disk status after the repair re-run itself failed');
    assert.equal(actionCalls, 2, 'the legacy loop re-dispatched the action, and the second dispatch failed');
    const blocked = bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
    assert.equal(blocked.length, 1,
      'one block, one event: the BLOCKED transition publishes it, blockEngagement must not publish a second');
    assert.equal(blocked[0].payload.committed, true, 'the committed record holds the block');
    assert.equal(blocked[0].payload.reason, 'verification could not be repaired');
  });

  it('a second completion attempt leaves the committed report and events alone', async () => {
    const h = setup();
    try {
      const created = h.engagement.create({ initialIntent: 'double completion probe' });
      const rec = h.store.read(created.id);
      rec.status = 'COMPLETED';
      rec.plan = {
        stages: [{ id: 's1', name: 's1', kind: 'build', verification: { type: 'research', claims: [] } }],
        currentStageIndex: 1
      };
      rec.completion = {
        reportMarkdown: 'first completion',
        artifactRefs: [],
        verificationSummary: { passed: 1, failed: 0, repaired: 0 },
        completedAt: Date.now()
      };
      h.store.write(rec);

      await assert.rejects(h.executor.runVerificationSweep(rec.id), /not awaiting verification/);

      const final = h.store.read(rec.id);
      assert.equal(final.status, 'COMPLETED', 'no status regression on a double completion');

      assert.equal(final.completion.reportMarkdown, 'first completion');
      assert.equal(h.bus._emitted().filter(event => event.type === 'engagement.completed').length, 0);
    } finally {
      cleanupVaultDir(h.dir);
    }
  });

  it('two verify-fail-repair cycles keep currentStageIndex at stages.length', async () => {
    const h = setup({ dispatchAction: verifyScript(4), maxRepairs: 3 });
    try {
      const id = seed(h, [buildStage('s1')], { maxRepairs: 3 });
      await h.executor.runEngagement(id);

      const final = h.store.read(id);
      assert.equal(final.status, 'COMPLETED', 'two cycles still complete');
      assert.equal(final.plan.currentStageIndex, 1,
        'one bump for the final stage; each re-complete must be a no-op for the index');
    } finally {
      cleanupVaultDir(h.dir);
    }
  });

  it('a store read failure still emits the blocked signal', async () => {
    // The original blockEngagement wrapped the read and the transition in one
    // best-effort try/catch, so the UI always got a terminal signal. Moving the
    // function must not trade that away: readText rethrows EBUSY/EPERM.
    const bus = fakeBus();
    const repair = createVerifyRepair({
      store: { transition: async function () { throw new Error('unreachable'); } },
      engagementStore: { read: function () { throw new Error('EBUSY'); } },
      events: events,
      bus: bus,
      anomaly: function () {}
    });
    await repair.blockEngagement('eng-x', 's1', 'read failed');

    const blocked = bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
    assert.equal(blocked.length, 1, 'the UI still gets a terminal signal when the record cannot be read');
    // ...but it no longer claims a block nobody confirmed. The state is unknown.
    assert.equal(blocked[0].payload.committed, false,
      'an unreadable record cannot confirm BLOCKED, so the payload must say so');
    assert.equal('recordStatus' in blocked[0].payload, false, 'no status is invented for an unreadable record');
  });

  it('a refused block transition publishes an uncommitted signal, not a claimed block', async () => {
    // Measured 2026-12-04 on 1c0ffa04: with the record readable in EXECUTING and
    // every transition refused, blockEngagement still published
    // engagement.blocked with no way to tell it from a real block. The anomaly
    // carries the record's actual status; the event must not contradict it.
    const bus = fakeBus();
    const anomalies = [];
    const repair = createVerifyRepair({
      store: { transition: async function () { throw new Error('transition refused'); } },
      engagementStore: { read: function () { return { id: 'eng-x', status: 'EXECUTING' }; } },
      events: events,
      bus: bus,
      anomaly: function (kind, payload) { anomalies.push({ kind: kind, payload: payload }); }
    });
    await repair.blockEngagement('eng-x', 's1', 'repair budget exhausted');

    const blocked = bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
    assert.equal(blocked.length, 1, 'a terminal signal still reaches the UI');
    assert.equal(blocked[0].payload.committed, false, 'nothing reached BLOCKED');
    assert.equal(blocked[0].payload.recordStatus, 'EXECUTING', 'the payload names the status the record still has');
    assert.ok(anomalies.some(function (a) {
      return a.kind === 'engagement-block-transition-failed' && a.payload.status === 'EXECUTING';
    }), 'the refused transition is reported with the status the record is stuck in');
  });

  it('blocking the same engagement twice publishes one event', async () => {
    // Reviewer finding 3 (2026-12-04): the early return for an already-BLOCKED
    // record used to publish the block again. Every transition INTO BLOCKED
    // already emits, so a second blockEngagement call must be silent. This is
    // the real sequence; the old test fabricated a BLOCKED record that had no
    // publisher, which production cannot produce.
    const h = setup();
    try {
      const id = seed(h, [actionStage('s1')], { maxRepairs: 2 });
      await h.engagement.transition(id, 'stageFailed', { stageId: 's1' });
      const repair = createVerifyRepair({
        store: h.engagement, engagementStore: h.store, events: events, bus: h.bus, anomaly: function () {}
      });
      await repair.blockEngagement(id, 's1', 'first block');
      await repair.blockEngagement(id, 's1', 'second block');

      const blocked = h.bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
      assert.equal(h.store.read(id).status, 'BLOCKED');
      assert.equal(blocked.length, 1, 'one block, one event, even when blockEngagement runs twice');
      assert.equal(blocked[0].payload.committed, true);
      assert.equal(blocked[0].payload.reason, 'first block');
    } finally {
      cleanupVaultDir(h.dir);
    }
  });

  it('a read failure after a committed block does not publish a second copy', async () => {
    // The committed guard returns on the transition's own verdict, not a re-read.
    // Without it, a read that fails right after the write emits an "uncommitted"
    // copy of a block the manager already published — the duplicate again, just
    // through a narrower door.
    const bus = fakeBus();
    let reads = 0;
    const repair = createVerifyRepair({
      store: { transition: async function () { return { ok: true, status: 'BLOCKED' }; } },
      engagementStore: {
        read: function () {
          reads += 1;
          if (reads > 1) throw new Error('EBUSY');
          return { id: 'eng-x', status: 'REPAIRING' };
        }
      },
      events: events,
      bus: bus,
      anomaly: function () {}
    });
    await repair.blockEngagement('eng-x', 's1', 'repair budget exhausted');

    const blocked = bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
    assert.equal(blocked.length, 0,
      'the committed transition is the only publisher; a failed re-read must not add a copy');
  });

  it('a block committed by another caller between read and attempt is not re-published', async () => {
    const bus = fakeBus();
    let reads = 0;
    const repair = createVerifyRepair({
      store: { transition: async function () { throw new Error('transition refused'); } },
      engagementStore: {
        read: function () {
          reads += 1;
          return reads === 1 ? { id: 'eng-x', status: 'EXECUTING' } : { id: 'eng-x', status: 'BLOCKED' };
        }
      },
      events: events,
      bus: bus,
      anomaly: function () {}
    });
    await repair.blockEngagement('eng-x', 's1', 'repair budget exhausted');

    const blocked = bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
    assert.equal(blocked.length, 0,
      'the other caller\'s committed transition published the block; this call must stay silent');
  });

  it('an unreadable record after a refused block still emits one uncommitted signal', async () => {
    const bus = fakeBus();
    let reads = 0;
    const repair = createVerifyRepair({
      store: { transition: async function () { throw new Error('transition refused'); } },
      engagementStore: {
        read: function () {
          reads += 1;
          if (reads > 1) throw new Error('EBUSY');
          return { id: 'eng-x', status: 'EXECUTING' };
        }
      },
      events: events,
      bus: bus,
      anomaly: function () {}
    });
    await repair.blockEngagement('eng-x', 's1', 'repair budget exhausted');

    const blocked = bus._emitted().filter(function (e) { return e.type === 'engagement.blocked'; });
    assert.equal(blocked.length, 1, 'the UI still gets one terminal signal');
    assert.equal(blocked[0].payload.committed, false);
    assert.equal('recordStatus' in blocked[0].payload, false, 'no status is invented when the re-read fails');
  });
});
