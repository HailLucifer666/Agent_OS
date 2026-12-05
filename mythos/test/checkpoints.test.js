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

  // ---- Wave 1D (2026-12-05): checkpoint expiry containment -----------------
  //
  // 1B contained a continuation that rejects when the SWEEP timer expires a
  // checkpoint, and its tests inject a fake bus, so they cannot see the other
  // half: `bus.publish()` runs middleware with no try/catch of its own, so a
  // throwing middleware escapes emit(), escapes sweep(), and lands in the
  // setInterval callback in src/main.js — which crash-handlers.js turns into
  // process.exit(1). Only the continuation was contained, not the settle block.
  //
  // 1B also left a second expiry path unwatched. `resolve()` discovers expiry on
  // the accept itself and that branch settled the checkpoint and returned
  // WITHOUT scheduling any continuation. `repark()` is the stage prompt's only
  // re-arm and its only caller is `onStale`, so an accept that arrived a moment
  // too late audited 'expired', removed the record from `pending`, and left the
  // engagement parked on a dead descriptor that no later sweep could reach.
  // Stranded permanently.

  it('an accept that discovers expiry still runs the owner continuation', async () => {
    const r = reg();
    let reprompted = 0;
    let rejected = 0;
    const v = r.create({
      kind: 'stage-approval', expiresAt: Date.now() - 1,
      onReject: () => { rejected += 1; },
      onStale: () => { reprompted += 1; }
    });
    const res = await r.accept(v.id, 'system');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'expired');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(reprompted, 1, 'the same continuation the sweep timer would have run');
    assert.equal(rejected, 0, 'a timeout is not a rejection');
  });

  it('an accept that discovers expiry of a non-stage kind runs onReject', async () => {
    const r = reg();
    let rejectedWith = null;
    const v = r.create({
      kind: 'final-review', expiresAt: Date.now() - 1,
      onReject: (rec, why) => { rejectedWith = why; }
    });
    const res = await r.accept(v.id, 'system');
    assert.equal(res.reason, 'expired');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rejectedWith, 'expired');
  });

  it('an accept never approves a checkpoint that has already expired', async () => {
    const r = reg();
    let approvals = 0;
    let commits = 0;
    const v = r.create({
      kind: 'stage-approval', expiresAt: Date.now() - 1,
      commit: () => { commits += 1; return { ok: true }; },
      onApprove: () => { approvals += 1; }
    });
    const res = await r.accept(v.id, 'system');
    assert.equal(res.ok, false);
    assert.notEqual(res.reason, 'approved');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(commits, 0, 'no domain write for an expired request');
    assert.equal(approvals, 0);
    assert.equal(r.get(v.id).status, 'expired');
  });

  // The terminal path is reached through the claim, so exactly one caller
  // settles: one audit record, one publication, one continuation.
  it('an expiry settled by an accept is not settled again by a later sweep', async () => {
    const r = reg();
    let reprompted = 0;
    const v = r.create({
      kind: 'stage-approval', expiresAt: Date.now() - 1,
      onStale: () => { reprompted += 1; }
    });
    await r.accept(v.id, 'system');
    assert.equal(r.sweep(), 0, 'the record is already claimed and finalized');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(reprompted, 1, 'once, not twice');
    assert.equal(audit._writes.length, 1);
    assert.equal(bus._emitted().filter((e) => e.type === 'checkpoint.resolved').length, 1);
  });

  it('repeated sweeps expire each checkpoint exactly once', async () => {
    const r = reg();
    let rejected = 0;
    r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => { rejected += 1; } });
    assert.equal(r.sweep(), 1);
    assert.equal(r.sweep(), 0);
    assert.equal(r.sweep(), 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rejected, 1);
    assert.equal(audit._writes.length, 1);
  });

  it('a sweep cannot expire a checkpoint an accept is mid-commit for', async () => {
    // The record has to expire BETWEEN the claim and the end of the commit, or
    // the sweep skips it on `isExpired` whether or not it was claimed and this
    // passes for nothing (review finding 1: the first version created a 30-minute
    // TTL and asserted a count that was 0 either way).
    const r = reg();
    let releaseCommit;
    const committing = new Promise((resolve) => { releaseCommit = resolve; });
    const v = r.create({
      kind: 'stage-approval', expiresAt: Date.now() + 400,
      commit: () => committing.then(() => ({ ok: true })),
      onApprove: () => {}
    });
    const accepted = r.accept(v.id, 'system');
    // The claim happened synchronously, before the commit awaited.
    assert.equal(r.get(v.id), null, 'the claim removed it from pending before the await');
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(r.sweep(), 0, 'a claimed, now-expired record is invisible to the sweep');
    releaseCommit();
    const res = await accepted;
    assert.equal(res.ok, true, 'a late accept must not expire a checkpoint being accepted');
    assert.equal(res.status, 'approved');
  });

  it('a sweep quarantines a synchronous throw from its settle path', async () => {
    // The exact escape: publish() has no try/catch around middleware.
    bus.use((e) => { if (e.type === 'checkpoint.resolved') throw new Error('middleware boom'); return e; });
    const r = reg();
    const a = r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => {} });
    const b = r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => {} });
    let n;
    assert.doesNotThrow(() => { n = r.sweep(); });
    assert.equal(n, 2, 'one bad publish must not abandon the rest of the sweep');
    assert.equal(audit._writes.length, 2, 'both were audited before the publish threw');
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The SETTLE kind, not the continuation one: a settle that could not publish
    // is a different event from a continuation that rejects, and 1B pinned the
    // continuation name for the latter (review finding 2).
    const anomalies = bus._emitted()
      .filter((e) => e.payload && e.payload.kind === 'checkpoint-expiry-settle-failed');
    assert.equal(anomalies.length, 2, 'one sanitized anomaly per record, not a storm');
    assert.equal(bus._emitted()
      .filter((e) => e.payload && e.payload.kind === 'checkpoint-expiry-continuation-failed').length, 0,
    'no continuation ran here, so the continuation kind must not appear');
    const ids = anomalies.map((e) => e.payload.checkpointId).sort();
    assert.deepEqual(ids, [a.id, b.id].sort(), 'each anomaly names its checkpoint');
    for (const e of anomalies) {
      assert.equal(e.payload.checkpointKind, 'final-review');
      assert.equal(e.payload.state, 'expired');
      assert.equal(e.payload.phase, 'settle');
      assert.match(e.payload.error, /middleware boom/);
      assert.ok(!('body' in e.payload) && !('feedback' in e.payload), 'sanitized');
    }
  });

  it('the containment boundary cannot itself throw', async () => {
    // reportExpiryFailure emits through the same unguarded middleware chain that
    // threw in the first place. If that emit were bare, a middleware that throws
    // on EVERY event would escape the catch block that exists to contain it, and
    // the sweep would still take the process down — with no anomaly possible.
    const r = reg();
    r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => {} });
    // Installed after create(): `create` publishes checkpoint.created through the
    // same chain, so this must cover the sweep only.
    bus.use(() => { throw new Error('every event'); });
    let n;
    assert.doesNotThrow(() => { n = r.sweep(); });
    assert.equal(n, 1, 'the count survives even when nothing can be published');
    assert.equal(audit._writes.length, 1);
  });

  it('a re-entrant sweep from an event subscriber cannot settle a checkpoint twice', () => {
    // A `checkpoint.resolved` subscriber that touches the registry is the one way
    // `expire()` is reachable for a record another call already claimed: the
    // outer sweep holds a snapshot taken before the inner one settled it. The
    // claim is what makes "audits and publishes once" structural rather than a
    // property of the loop.
    const r = reg();
    const a = r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => {} });
    const b = r.create({ kind: 'final-review', expiresAt: Date.now() - 1, onReject: () => {} });
    bus.subscribe('checkpoint.resolved', () => { r.sweep(); });
    const n = r.sweep();
    assert.equal(n, 1, 'the outer sweep settles only the record it claimed');
    assert.equal(audit._writes.length, 2, 'each checkpoint audited exactly once');
    const settled = bus._emitted().filter((e) => e.type === 'checkpoint.resolved');
    assert.equal(settled.length, 2, 'each checkpoint published exactly once');
    assert.deepEqual(settled.map((e) => e.payload.id).sort(), [a.id, b.id].sort());
  });

  it('two accepts claim a checkpoint once — one audit, one publication', async () => {
    // The delete in resolve() is a CLAIM, not a check: without it both accepts
    // pass the `pending.get()` above, both settle, and the registry audits and
    // publishes the same checkpoint twice. (The domain commit's revision check
    // would still refuse the second approval, which is why the engagements test
    // can pass while the registry double-publishes.)
    const r = reg();
    let approvals = 0;
    const v = r.create({ kind: 'final-review', onApprove: () => { approvals += 1; } });
    const results = await Promise.all([r.accept(v.id, 'system'), r.accept(v.id, 'system')]);
    assert.equal(results.filter((x) => x.ok).length, 1, 'exactly one accept may win the claim');
    assert.equal(audit._writes.length, 1, 'the loser must not audit');
    assert.equal(bus._emitted().filter((e) => e.type === 'checkpoint.resolved').length, 1,
      'the loser must not publish a second resolution');
    assert.equal(approvals, 1, 'the continuation runs once');
  });

  it('a reject that discovers expiry takes the same terminal path', async () => {
    // resolve() backs BOTH accept and reject, so unifying its expiry branch
    // widened to reject as well: an expired record now runs its continuation on a
    // reject too. The old silence stranded the workflow, and this pins the new
    // behaviour instead of leaving the blast radius untested (review finding 7).
    const r = reg();
    let rejectedWith = null;
    let rejectedCalls = 0;
    const v = r.create({
      kind: 'final-review', expiresAt: Date.now() - 1,
      onReject: (rec, why) => { rejectedCalls += 1; rejectedWith = why; }
    });
    const res = await r.reject(v.id, 'system', 'not yet');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'expired');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rejectedCalls, 1);
    assert.equal(rejectedWith, 'expired', 'the timeout, not the operator feedback');
    assert.equal(audit._writes.length, 1);
    assert.equal(audit._writes[0].decision, 'deny');
    assert.equal(r.get(v.id).status, 'expired');
  });

  it('the registry expires at exactly the instant the domain proof refuses', () => {
    // isExpired was `>` while the domain's proof is `now >= pending.expiresAt`, so
    // at the shared instant the registry said valid, the accept proceeded into the
    // commit, and the commit refused it as stale. A fixed clock makes the
    // comparison testable instead of race-dependent (review finding 5).
    const realNow = Date.now;
    const fixed = 1800000000000;
    Date.now = () => fixed;
    try {
      const r = reg();
      r.create({ kind: 'final-review', expiresAt: fixed, onReject: () => {} });
      assert.equal(r.sweep(), 1, 'expiry is inclusive at the instant both sides share');
    } finally {
      Date.now = realNow;
    }
  });
});
