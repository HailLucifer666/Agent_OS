'use strict';

// engagements/plan-revision.test.js — Wave 1B (2026-12-04).
//
// The stage-approval proof names a plan revision, so the revision has to mean
// exactly one thing: "this is the plan the operator was shown". Two failures
// follow if it means anything weaker.
//   - If a cursor move mints a new revision, an approval is refused while the
//     human is still looking at the prompt.
//   - If a change-and-change-back keeps the old revision, an approval granted
//     against discarded content silently validates the restored content.
// Both cases are pinned below, plus the store's role as the single minter.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { tempVaultDir, cleanupVaultDir } = require('../helpers');
const { createFsStore } = require('../../src/core/memory/fs-store');
const { createEngagementStore } = require('../../src/core/engagements/store');
const { installPlanRevision, planContent } = require('../../src/core/engagements/plan-revision');

function plan(extra) {
  return Object.assign({
    approvedAt: 1,
    currentStageIndex: 0,
    stages: [{
      id: 's1', name: 'Stage one', type: 'action',
      actions: [{ tool: 't', args: {} }],
      verification: { type: 'research', claims: ['x'], required: true }
    }]
  }, extra || {});
}

test('an unchanged plan carries its persisted revision forward', () => {
  const previous = plan({ revision: 'plan-a' });
  const next = installPlanRevision(plan(), previous);
  assert.equal(next.revision, 'plan-a');
});

test('a cursor move is progress, not a plan change', () => {
  const previous = plan({ revision: 'plan-a' });
  const next = installPlanRevision(plan({ currentStageIndex: 3 }), previous);
  assert.equal(next.revision, 'plan-a');
});

test('key order does not make a different plan', () => {
  const previous = plan({ revision: 'plan-a' });
  const reordered = {
    revision: 'plan-a',
    stages: previous.stages,
    currentStageIndex: 0,
    approvedAt: 1
  };
  assert.equal(planContent(reordered), planContent(previous));
  assert.equal(installPlanRevision(reordered, previous).revision, 'plan-a');
});

test('a material change mints a new revision', () => {
  const previous = plan({ revision: 'plan-a' });
  const changed = plan();
  changed.stages[0].name = 'Stage one, revised';
  const next = installPlanRevision(changed, previous);
  assert.notEqual(next.revision, 'plan-a');
  assert.equal(typeof next.revision, 'string');
});

test('changing a plan and changing it back mints a third revision', () => {
  // This is why the revision is an identity and not a content hash: a hash of
  // restored content equals the hash of the original, so an approval granted
  // against the discarded revision would silently validate the restored one.
  const original = plan();
  const first = installPlanRevision(original, null);
  const changed = plan();
  changed.stages[0].name = 'something else';
  const second = installPlanRevision(changed, first);
  const restored = installPlanRevision(plan(), second);
  assert.notEqual(first.revision, second.revision);
  assert.notEqual(restored.revision, first.revision,
    'restored content must not re-adopt the revision it was discarded under');
  assert.notEqual(restored.revision, second.revision);
});

test('a legacy plan with no revision gets one', () => {
  const legacy = plan();
  const next = installPlanRevision(legacy, legacy);
  assert.equal(typeof next.revision, 'string');
});

test('a caller-minted revision survives the store write of a legacy plan', async t => {
  const dir = tempVaultDir();
  t.after(() => cleanupVaultDir(dir));
  const fs = createFsStore(() => dir, null);
  const store = createEngagementStore({ fs: fs, config: { ENGAGEMENT_TTL_MS: 604800000 } });
  const record = {
    id: 'eng-legacy', version: 1, status: 'EXECUTING',
    createdAt: 1, updatedAt: 1, plan: plan()
  };
  // The park path mints the revision itself so its descriptor can name it
  // before the write. The store must persist exactly that value.
  const minted = installPlanRevision(record.plan, record.plan);
  store.write(Object.assign({}, record, { plan: minted }));
  assert.equal(store.read('eng-legacy').plan.revision, minted.revision);
});

test('the store mints on change, carries on progress, and never on a re-read', async t => {
  const dir = tempVaultDir();
  t.after(() => cleanupVaultDir(dir));
  const fs = createFsStore(() => dir, null);
  const store = createEngagementStore({ fs: fs, config: { ENGAGEMENT_TTL_MS: 604800000 } });
  store.write({ id: 'eng-1', version: 1, status: 'EXECUTING', createdAt: 1, updatedAt: 1, plan: plan() });

  const seeded = store.read('eng-1');
  assert.equal(typeof seeded.plan.revision, 'string', 'first write mints');

  store.write(Object.assign({}, seeded, { version: 2, updatedAt: 2 }));
  assert.equal(store.read('eng-1').plan.revision, seeded.plan.revision, 'progress keeps it');

  const progressed = store.read('eng-1');
  progressed.plan.currentStageIndex = 1;
  store.write(Object.assign({}, progressed, { version: 3, updatedAt: 3 }));
  assert.equal(store.read('eng-1').plan.revision, seeded.plan.revision, 'the cursor keeps it');

  const edited = store.read('eng-1');
  edited.plan.stages[0].name = 'renamed';
  store.write(Object.assign({}, edited, { version: 4, updatedAt: 4 }));
  assert.notEqual(store.read('eng-1').plan.revision, seeded.plan.revision, 'a change mints');
});
