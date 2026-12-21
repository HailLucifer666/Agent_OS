'use strict';

// test/phase3-state-machine-contract.test.js — the Phase 3 exit-gate checklist
// (tracker: "Required state-machine tests"). Each item maps to the test that
// holds it; the two items without direct coverage — a REJECTED stage approval,
// and the recovery that follows it — are pinned here.
//
//   approval accepted ........ engagements/stage-approval.test.js
//                              "accepting a stage checkpoint moves the record to EXECUTING before the runner starts"
//   approval rejected ........ THIS FILE — "a rejected stage approval repairs, re-prompts and blocks at the repair cap"
//   approval expired ......... engagements/stage-approval.test.js
//                              "a stage prompt that times out is re-issued, not turned into a rejection"
//                              + checkpoint-expiry-containment.test.js (containment of the sweep)
//   restart before approval .. engagements/stage-approval.test.js "a restarted process re-arms the same approval rule"
//   restart after approval ... engagements/stage-approval.test.js
//                              "a restart after the approval committed does not ask the operator again"
//   receipt recording fails .. engagements/wave1c-action-receipts.test.js "a receipt that cannot be written ..."
//                              + wave1c-reconciliation.test.js (settle-write failure)
//   interrupted, unknown ..... goal-operation-identity.test.js
//                              "an interrupted autonomous action is persisted uncertain, pauses the goal..."
//                              + goal-operation-uncertainty.test.js (aborted-in-flight plan step)
//   verification unavailable/skipped .. engagements/wave1a-verification.test.js
//                              ("an unavailable required verifier leaves the engagement on disk in VERIFYING",
//                               "an explicitly optional unavailable verifier records an optional skip")
//   retry after partial success ........ engagements/wave1c-action-receipts.test.js
//                              ("the confirmed prep action is skipped and only the uncertain send is resumed")
//   long-running build beyond 30 s ..... issue-210-cortex-operation-deadline.test.js
//                              ("a self-timed build longer than ACTION_TIMEOUT_MS completes instead of being abandoned")
//
// THE DEFECT THIS FILE CLOSES (2026-12-20): rejecting a stage-approval prompt
// called store.transition('rejectWithFeedback') — AWAITING_STAGE_APPROVAL ->
// REPAIRING — and stopped. Nothing ever left REPAIRING: init() does not resume
// it, the state machine only allows retryReady/repairExhausted out of it, and
// there was no worker. The record was stranded after the operator's click.
// The fix (stage-approval.js onRejected -> executor onRejected) spends one
// repair unit through the existing runRepair, moves REPAIRING->EXECUTING, and
// re-enters the stage loop — which re-prompts at the gate; an exhausted
// budget blocks (repairExhausted -> BLOCKED).

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { tempVaultDir, cleanupVaultDir, fakeBus } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createEngagementStore } = require('../src/core/engagements/store');
const { createEngagementManager } = require('../src/core/engagements');
const { createCheckpointRegistry } = require('../src/core/leash/checkpoints');

function stagePlan() {
  return {
    approvedAt: Date.now(),
    currentStageIndex: 0,
    stages: [{
      id: 'gated', name: 'Gated stage', kind: 'action', type: 'action',
      actions: [{ tool: 'fixture_action', args: {} }],
      verification: { type: 'command', cmd: 'node --version' },
      requiresApproval: true,
    }],
  };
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
    RUN_COMMAND_ALLOWLIST: 'node:--version',
  };
  const checkpoints = createCheckpointRegistry({ config, bus, auditWriter: { write: () => true }, goals: null, fs });
  const engagementStore = createEngagementStore({ fs, config });
  const h = { dir, fs, bus, config, checkpoints, engagementStore, actionCalls: 0, id: null };
  const deps = {
    bus, config, memory: { fs }, goals: null,
    leash: { check: () => ({ allow: true }) },
    effectors: {
      async invoke(tool) {
        if (tool === 'run_command') return { ok: true, result: { exitCode: 0 } };
        if (tool !== 'fixture_action') throw new Error('Unexpected effector ' + tool);
        h.actionCalls += 1;
        return { ok: true, result: {} };
      },
    },
    engagementStore, brain: null, checkpoints, buildEngine: null,
  };
  h.manager = createEngagementManager(deps);
  return h;
}

async function park(h) {
  const { id } = h.manager.engagement.create({ initialIntent: 'Phase 3 state-machine contract' });
  h.id = id;
  const record = h.engagementStore.read(id);
  record.status = 'EXECUTING';
  record.plan = stagePlan();
  h.engagementStore.write(record);
  const versionBeforePark = record.version;
  await h.manager.executor.runEngagement(id);
  assert.equal(h.engagementStore.read(id).status, 'AWAITING_STAGE_APPROVAL');
  assert.equal(h.engagementStore.read(id).version, versionBeforePark + 1,
    'parking is a durable state change and bumps the record version (review finding 7)');
  assert.equal(h.actionCalls, 0, 'the gated stage must not run before approval');
  return h.checkpoints.list({ projectId: id }).find((cp) => cp.kind === 'stage-approval' && cp.status === 'pending');
}

async function waitFor(predicate, ms) {
  const deadline = Date.now() + (ms || 5000);
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition not met within ' + (ms || 5000) + 'ms');
}

const pendingStage = (h, exceptId) => h.checkpoints.list({ projectId: h.id })
  .find((cp) => cp.kind === 'stage-approval' && cp.status === 'pending' && cp.id !== exceptId);

test('a rejected stage approval repairs, re-prompts and blocks at the repair cap — never stranded in REPAIRING', async (t) => {
  const h = fixture(t);
  const checkpoint = await park(h);

  const rejected = await h.checkpoints.reject(checkpoint.id, 'system', 'not this plan yet');
  assert.equal(rejected.ok, true);
  assert.equal(rejected.status, 'rejected');
  assert.equal(h.checkpoints.get(checkpoint.id).feedback, 'not this plan yet');
  assert.equal(h.actionCalls, 0, 'nothing was dispatched for the rejected stage');

  // The continuation re-enters the stage loop, which re-prompts at the gate:
  // the record is parked again on a FRESH prompt, with one repair spent.
  await waitFor(() => pendingStage(h, checkpoint.id));
  const after = h.engagementStore.read(h.id);
  assert.equal(after.status, 'AWAITING_STAGE_APPROVAL', 'a rejected stage is re-prompted, not stranded in REPAIRING');
  assert.equal(after.execution.repairBudget.used, 1, 'the rejection spent one repair unit');
  assert.equal(h.actionCalls, 0);

  // Rejections are bounded by the existing repair budget: each fresh prompt
  // costs one unit; the one past the cap blocks (repairExhausted -> BLOCKED).
  let previous = checkpoint.id;
  for (let i = 0; i < 3; i += 1) {
    const next = pendingStage(h, previous);
    assert.ok(next, 'a fresh stage prompt is pending');
    const r = await h.checkpoints.reject(next.id, 'system', 'still no ' + i);
    assert.equal(r.ok, true);
    previous = next.id;
    if (i < 2) await waitFor(() => pendingStage(h, previous));
  }
  await waitFor(() => h.engagementStore.read(h.id).status === 'BLOCKED');
  const final = h.engagementStore.read(h.id);
  assert.equal(final.execution.repairBudget.used, 3, 'the repair cap stopped the loop');
  assert.equal(h.actionCalls, 0, 'the rejected stage never ran');
});

test('a rejection the domain refuses is reported ok:false and leaves the prompt pending', async (t) => {
  const h = fixture(t);
  const checkpoint = await park(h);
  // Another surface moved the record on: rejectWithFeedback is no longer valid.
  const moved = h.engagementStore.read(h.id);
  moved.status = 'EXECUTING';
  h.engagementStore.write(moved);

  const res = await h.checkpoints.reject(checkpoint.id, 'system', 'too late');
  assert.equal(res.ok, false, 'a refused transition is not reported as a successful rejection');
  assert.equal(res.reason, 'transition-refused');
  assert.equal(h.checkpoints.get(checkpoint.id).status, 'pending', 'the prompt stays pending');
  assert.equal(h.engagementStore.read(h.id).status, 'EXECUTING', 'the domain state is untouched');
});

test('a record left REPAIRING by a crash resumes on init (repair -> re-prompt) instead of stranding', async (t) => {
  const h = fixture(t);
  const first = await park(h);
  // Crash window: rejectWithFeedback committed REPAIRING, the continuation never ran.
  const rec = h.engagementStore.read(h.id);
  rec.status = 'REPAIRING';
  if (rec.execution && rec.execution.pendingStageApproval) delete rec.execution.pendingStageApproval;
  h.engagementStore.write(rec);

  h.manager.executor.init();
  await waitFor(() => h.engagementStore.read(h.id).status === 'AWAITING_STAGE_APPROVAL');
  const after = h.engagementStore.read(h.id);
  assert.equal(after.execution.repairBudget.used, 1, 'recovery spent one repair unit through runRepair');
  assert.ok(pendingStage(h, first.id), 'a fresh prompt is pending after recovery');
  assert.equal(h.actionCalls, 0, 'nothing was dispatched during recovery');
});

test('approval rejected then approved: the re-prompted stage completes normally', async (t) => {
  const h = fixture(t);
  const first = await park(h);

  await h.checkpoints.reject(first.id, 'system', 'tweak the wording first');
  await waitFor(() => pendingStage(h, first.id));
  const second = pendingStage(h, first.id);

  const accepted = await h.checkpoints.accept(second.id, 'system');
  assert.equal(accepted.ok, true);
  await waitFor(() => h.engagementStore.read(h.id).status === 'COMPLETED');
  assert.equal(h.actionCalls, 1, 'the approved stage ran exactly once');
});
