'use strict';

// Wave 1C test helpers — shared by wave1c-action-receipts.test.js and
// wave1c-reconciliation.test.js.
//
// Split out so neither test file approaches the 800-line house limit
// (test/file-size-ratchet.test.js includes new test files, and it blocked the
// commit at 887 lines before this move). Nothing here is a test; the file is
// deliberately NOT named *.test.js so the suite and the ratchet treat it as a
// plain module.
//
// The fixtures use the REAL manager + REAL file store with fake effectors,
// because the defects these tests pin are dispatch-count and persisted-state
// defects. `restart()` gives a fresh executor over the same vault: new
// in-memory state, which is what a process restart is.

const assert = require('node:assert/strict');
const { tempVaultDir, cleanupVaultDir, fakeBus } = require('../helpers');
const { createFsStore } = require('../../src/core/memory/fs-store');
const { createEngagementStore } = require('../../src/core/engagements/store');
const { createEngagementManager } = require('../../src/core/engagements');
const { createEffectorHub } = require('../../src/core/effectors/hub');
const { effectorFromTool } = require('../../src/core/effectors/adapter');

// Real manager + real file store, fake effectors. `script(tool, call)` decides
// each dispatch's result; `calls` is the literal sequence the executor sends.
// `leash` is optional; the default allows everything (the staged tests assume it).
// `configOverrides` is optional; the command-verification scenarios need a
// non-empty RUN_COMMAND_ALLOWLIST to reach the runner.
function fixture(t, script, capabilities, leash, configOverrides) {
  const dir = tempVaultDir();
  t.after(() => cleanupVaultDir(dir));
  const fs = createFsStore(() => dir, null);
  const bus = fakeBus();
  const config = Object.assign({
    ENGAGEMENT_TTL_MS: 604800000,
    ENGAGEMENT_MAX_REPAIRS: 2,
    ENGAGEMENT_STAGE_TIMEOUT_MS: 10000,
    RUN_COMMAND_ALLOWLIST: ''
  }, configOverrides || {});
  const store = createEngagementStore({ fs, config });
  const calls = [];
  const caps = capabilities || {};
  const effectors = {
    breakers: { allow: () => true },
    // The capability lookup the receipt policy uses to decide whether an
    // uncertain action may be resumed with the same key.
    get(tool) { return caps[tool] || null; },
    async invoke(tool, args, ctx) {
      const call = { tool, args, ctx };
      calls.push(call);
      return script(tool, call, calls);
    }
  };
  const manager = createEngagementManager({
    bus,
    config,
    memory: { fs },
    engagementStore: store,
    leash: leash || { check: () => ({ allow: true }) },
    effectors
  });
  const { id } = manager.engagement.create({ initialIntent: 'Wave 1C fixture' });
  // The extra handles let the restart/provenance tests rebuild an executor over
  // the SAME store without recreating the vault, and let T14 drive the real hub
  // through the manager.
  return { id, manager, store, calls, bus, config, dir, fs, effectors };
}

function seedActionStage(h, actions, opts) {
  opts = opts || {};
  const record = h.store.read(h.id);
  record.status = 'EXECUTING';
  record.plan = {
    currentStageIndex: 0,
    approvedAt: Date.now(),
    stages: [{
      id: 'action-stage',
      kind: 'action',
      name: 'Action stage',
      actions,
      verification: { type: 'research', claims: ['The fixture ran'] }
    }]
  };
  record.execution = Object.assign(
    { stageResults: [], currentStageId: null, repairBudget: { used: 0, max: opts.maxRepairs || 2 } },
    opts.execution || {}
  );
  h.store.write(record);
  return h.store.read(h.id);
}

// A fresh executor over the same vault and the same effectors. New in-memory
// state (inFlight, approval cache, the once-per-engagement legacy memo) — the
// same thing a process restart gives you, with no state carried across.
function restart(h) {
  const manager = createEngagementManager({
    bus: h.bus,
    config: h.config,
    memory: { fs: h.fs },
    engagementStore: h.store,
    leash: { check: () => ({ allow: true }) },
    effectors: h.effectors
  });
  return manager.executor;
}

// Bounded poll of a disk predicate: a regression fails the test instead of
// hanging it. Everything it waits on is a synchronous store read.
async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for ' + (label || 'condition'));
}

function receiptOf(record, tool) {
  const list = (record.execution && record.execution.actionReceipts) || [];
  return list.find(r => r && r.tool === tool) || null;
}

// T14: the REAL dispatch path — real hub, real adapter, real dispatchAction —
// so refusal provenance is measured where production has it, not in a fake.
function hubFixture(t, tool) {
  const dir = tempVaultDir();
  t.after(() => cleanupVaultDir(dir));
  const fs = createFsStore(() => dir, null);
  const bus = fakeBus();
  const config = {
    ENGAGEMENT_TTL_MS: 604800000,
    ENGAGEMENT_MAX_REPAIRS: 1,
    ENGAGEMENT_STAGE_TIMEOUT_MS: 10000,
    RUN_COMMAND_ALLOWLIST: ''
  };
  const store = createEngagementStore({ fs, config });
  const hub = createEffectorHub({ bus, config });
  let invoked = 0;
  hub.register(effectorFromTool({
    name: 'guarded_tool', description: 'T14 counter', params: {}, danger: false,
    fn: async () => { invoked += 1; return { ok: true, result: {} }; }
  }));
  const manager = createEngagementManager({
    bus, config, memory: { fs }, engagementStore: store,
    leash: { check: () => ({ allow: true }) }, effectors: hub
  });
  const { id } = manager.engagement.create({ initialIntent: 'T14 provenance fixture' });
  const record = store.read(id);
  record.status = 'EXECUTING';
  record.plan = {
    currentStageIndex: 0,
    stages: [{
      id: 'stage', kind: 'action', name: 'Action stage',
      actions: [{ tool, args: {} }],
      verification: { type: 'research', claims: ['The fixture ran'] }
    }]
  };
  record.execution = { stageResults: [], currentStageId: null, repairBudget: { used: 0, max: 1 } };
  store.write(record);
  return { id, manager, store, hub, invoked: () => invoked };
}

// A real-hub manager whose tools the caller registers. Used where the point is
// that a contract crosses adapter.js -> hub.js -> dispatch-action.js (the
// dedupe key), not that the executor handles a fake.
function realHubFixture(t, registerTools) {
  const dir = tempVaultDir();
  t.after(() => cleanupVaultDir(dir));
  const fs = createFsStore(() => dir, null);
  const bus = fakeBus();
  const config = {
    ENGAGEMENT_TTL_MS: 604800000,
    ENGAGEMENT_MAX_REPAIRS: 2,
    ENGAGEMENT_STAGE_TIMEOUT_MS: 10000,
    RUN_COMMAND_ALLOWLIST: ''
  };
  const store = createEngagementStore({ fs, config });
  const hub = createEffectorHub({ bus, config });
  if (typeof registerTools === 'function') registerTools(hub);
  const manager = createEngagementManager({
    bus, config, memory: { fs }, engagementStore: store,
    leash: { check: () => ({ allow: true }) }, effectors: hub
  });
  const { id } = manager.engagement.create({ initialIntent: 'real hub fixture' });
  return { id, manager, store, hub, bus, config };
}

module.exports = {
  fixture, seedActionStage, restart, waitFor, receiptOf, hubFixture, realHubFixture
};
