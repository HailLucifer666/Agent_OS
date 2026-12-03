'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { tempVaultDir, cleanupVaultDir, fakeBus } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createCheckpointRegistry } = require('../src/core/leash/checkpoints');

function fakeAudit() {
  const writes = [];
  return { write: (e) => { writes.push(e); return { ok: true }; }, _writes: writes };
}
// Captures the third argument too: grantTier(id, tier, tools) is tool-scoped as
// of the 2026-07-31 security fix, and a fake that silently dropped `tools` would
// hide a regression back to the tier-wide grant.
function fakeGoals() {
  const grants = [];
  return { grantTier: (id, tier, tools) => grants.push([id, tier, tools]), _grants: grants };
}

describe('checkpoints — workflow approval gates', () => {
  let dir, bus, fs, audit, goals;
  beforeEach(() => {
    dir = tempVaultDir();
    bus = fakeBus();
    fs = createFsStore(() => dir, bus);
    audit = fakeAudit();
    goals = fakeGoals();
  });
  afterEach(() => cleanupVaultDir(dir));

  function reg(config) {
    return createCheckpointRegistry({ config: config || { CHECKPOINT_TTL_MS: 1800000 }, bus, auditWriter: audit, goals, fs });
  }

  it('throws without bus or auditWriter', () => {
    assert.throws(() => createCheckpointRegistry({ config: {}, auditWriter: audit }));
    assert.throws(() => createCheckpointRegistry({ config: {}, bus }));
  });

  it('create emits checkpoint.created and returns a public view (id, not checkpointId)', () => {
    const r = reg();
    const view = r.create({ kind: 'plan-approval', title: 'Build X', goalId: 'g1', projectId: 'p1' });
    assert.ok(view.id.startsWith('checkpoint-'));
    assert.equal(view.status, 'pending');
    const evt = bus._lastEvent('checkpoint.created');
    assert.equal(evt.payload.id, view.id);
    assert.equal(evt.payload.checkpointId, undefined);
  });

  it('accept resolves, runs onApprove, audits, and grants T3 on plan-approval', async () => {
    const r = reg();
    let approved = false;
    const view = r.create({ kind: 'plan-approval', goalId: 'g1', onApprove: () => { approved = true; } });
    const res = await r.accept(view.id, 'system');
    assert.equal(res.ok, true);
    assert.equal(res.status, 'approved');
    assert.equal(approved, true);
    // Tool-scoped as of the 2026-07-31 security fix: a plan approval grants the
    // build tools it disclosed, never all of T3.
    assert.deepEqual(goals._grants, [['g1', 3, ['build_project', 'revise_project']]]);
    assert.equal(audit._writes.length, 1);
    assert.equal(audit._writes[0].decision, 'allow');
    assert.equal(bus._lastEvent('checkpoint.resolved').payload.status, 'approved');
  });

  it('does NOT grant T3 for non-plan-approval kinds', async () => {
    const r = reg();
    const v = r.create({ kind: 'final-review', goalId: 'g1' });
    await r.accept(v.id, 'system');
    assert.deepEqual(goals._grants, []);
  });

  it('reject runs onReject with feedback', async () => {
    const r = reg();
    let fb = null;
    const v = r.create({ kind: 'final-review', onReject: (rec, f) => { fb = f; } });
    await r.reject(v.id, 'system', 'make the header bigger');
    assert.equal(fb, 'make the header bigger');
    assert.equal(audit._writes[0].decision, 'deny');
  });

  it('wrong connection cannot resolve a connection-scoped checkpoint (and does not consume it)', async () => {
    const r = reg();
    const v = r.create({ kind: 'final-review', connectionId: 'conn-A' });
    const bad = await r.accept(v.id, 'conn-B');
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'wrong-connection');
    const good = await r.accept(v.id, 'conn-A');
    assert.equal(good.ok, true);
  });

  it('expired checkpoint (ttl exceeded) resolves as expired on accept', async () => {
    const r = reg();
    const v = r.create({ kind: 'final-review', ttlMs: -1 }); // already past TTL
    const res = await r.accept(v.id, 'system');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'expired');
    assert.equal(bus._lastEvent('checkpoint.resolved').payload.status, 'expired');
  });

  it('sweep expires stale checkpoints and audits them', async () => {
    const r = reg();
    let rejected = false;
    r.create({ kind: 'final-review', ttlMs: -1, onReject: () => { rejected = true; } });
    const n = r.sweep();
    assert.equal(n, 1);
    // The continuation is scheduled, not run inline, so that a rejected promise
    // can be contained (review finding 1). The synchronous count above is the
    // part callers depend on.
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(rejected, true);
    assert.equal(audit._writes.length, 1);
  });

  it('init reloads resolved history only — never a pending checkpoint', async () => {
    const r1 = reg();
    const v = r1.create({ kind: 'plan-approval', goalId: 'g1' });
    await r1.accept(v.id, 'system'); // now in history
    r1.create({ kind: 'final-review' }); // still pending, NOT persisted

    const r2 = reg();
    r2.init();
    const all = r2.list();
    assert.equal(all.length, 1, 'only the resolved one survives restart');
    assert.equal(all[0].status, 'approved');
  });

  // Wave 1B (2026-12-04): a checkpoint whose approval changes durable domain
  // state passes a `commit`. Before this seam the registry settled and published
  // 'approved' FIRST and ran the continuation afterwards, so a continuation that
  // could not save left every HUD reporting an approval that never happened.
  it('create accepts a server-minted id so a proof can name it before publication', () => {
    const r = reg();
    const v = r.create({ id: 'checkpoint-fixed', kind: 'stage-approval' });
    assert.equal(v.id, 'checkpoint-fixed');
    assert.equal(r.get('checkpoint-fixed').status, 'pending');
  });

  it('an approval is published only after its commit succeeded', async () => {
    const r = reg();
    const order = [];
    let statusAtContinuation = null;
    const v = r.create({
      kind: 'stage-approval',
      commit: () => { order.push('commit'); return { ok: true }; },
      onApprove: () => {
        order.push('continuation');
        statusAtContinuation = bus._lastEvent('checkpoint.resolved').payload.status;
      }
    });
    const res = await r.accept(v.id, 'system');
    assert.equal(res.ok, true);
    assert.deepEqual(order, ['commit', 'continuation']);
    assert.equal(statusAtContinuation, 'approved',
      'the continuation runs after the approval is on the record');
    assert.equal(audit._writes[0].decision, 'allow');
  });

  it('an approval whose commit refuses is not published and stays retryable', async () => {
    const r = reg();
    let commits = 0;
    const v = r.create({
      kind: 'stage-approval',
      commit: () => { commits += 1; return { ok: false, reason: 'write-failed' }; }
    });
    const res = await r.accept(v.id, 'system');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'write-failed');
    assert.equal(commits, 1);
    assert.equal(bus._lastEvent('checkpoint.resolved'), null, 'no outcome published');
    assert.equal(r.get(v.id).status, 'pending', 'the operator can click again');
    assert.equal(audit._writes.length, 0, 'nothing was decided');
    assert.equal(bus._lastEvent('health.anomaly').payload.kind, 'checkpoint-commit-refused');
  });

  it('a commit that throws is a retryable refusal, not an approval', async () => {
    const r = reg();
    const v = r.create({
      kind: 'stage-approval',
      commit: () => { throw new Error('disk full'); }
    });
    const res = await r.accept(v.id, 'system');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'commit-failed');
    assert.equal(r.get(v.id).status, 'pending');
  });

  it('a stale approval settles as stale and asks its owner to re-prompt', async () => {
    const r = reg();
    let staleCalls = 0;
    const v = r.create({
      kind: 'stage-approval',
      commit: () => ({ ok: false, reason: 'stale' }),
      onApprove: () => { throw new Error('onApprove must not run for a stale approval'); },
      onStale: () => { staleCalls += 1; }
    });
    const res = await r.accept(v.id, 'system');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'stale');
    assert.equal(staleCalls, 1);
    assert.equal(bus._lastEvent('checkpoint.resolved').payload.status, 'stale');
    assert.equal(r.get(v.id).status, 'stale');
    assert.equal(audit._writes[0].decision, 'deny',
      'a stale request never granted anything');
  });

  // Wave 1B follow-up (2026-12-04, review findings 1 and 5): sweep() runs from
  // a timer, and its continuation could return a rejected promise. The old
  // `try { rec.onReject(...) } catch {}` could not see one, and
  // crash-handlers.js turns an unhandled rejection into process exit(1).
  it('a sweep continuation that rejects is contained and reported', async () => {
    const r = reg();
    r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => Promise.reject(new Error('boom')) });
    assert.equal(r.sweep(), 1, 'the synchronous count is preserved');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const anomaly = bus._lastEvent('health.anomaly');
    assert.equal(anomaly.payload.kind, 'checkpoint-expiry-continuation-failed');
    assert.equal(anomaly.payload.checkpointKind, 'final-review');
    assert.match(anomaly.payload.error, /boom/);
  });

  it('a sweep continuation that throws synchronously is contained too', async () => {
    const r = reg();
    r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => { throw new Error('sync boom'); } });
    assert.equal(r.sweep(), 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(bus._lastEvent('health.anomaly').payload.kind,
      'checkpoint-expiry-continuation-failed');
  });

  it('an expired stage prompt re-prompts instead of calling onReject', async () => {
    const r = reg();
    let rejected = false;
    let reprompted = 0;
    r.create({
      kind: 'stage-approval', expiresAt: Date.now() - 1,
      onReject: () => { rejected = true; },
      onStale: () => { reprompted += 1; }
    });
    r.sweep();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rejected, false, 'a timeout is not a rejection');
    assert.equal(reprompted, 1);
  });

  it('a caller-supplied expiry is the instant the registry enforces', async () => {
    const r = reg();
    const expiresAt = Date.now() + 60000;
    const v = r.create({ kind: 'stage-approval', expiresAt });
    assert.equal(v.expiresAt, expiresAt);
    assert.equal(bus._lastEvent('checkpoint.created').payload.expiresAt, expiresAt,
      'the published request carries the same instant');

    const past = r.create({ kind: 'stage-approval', expiresAt: Date.now() - 1 });
    const res = await r.accept(past.id, 'system');
    assert.equal(res.reason, 'expired');
  });
});
