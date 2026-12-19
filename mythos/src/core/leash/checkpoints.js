'use strict';

// leash/checkpoints.js — persistent workflow-approval gates. DISTINCT from:
//   - leash/confirm.js: 30s single-action T3/T4 confirm, connection-scoped, no
//     continuation, no goal-grant side effect.
//   - memory/checkpoints.js: an UNRELATED working-memory crash-recovery snapshot
//     (tick/activeGoalId). Same English word, nothing to do with each other.
//
// A "checkpoint" here is a long-lived (default 30 min, CHECKPOINT_TTL_MS) human
// approval gate for a multi-step workflow (Forge: plan-approval, mid-build,
// final-review; Research: scope-approval, report-ready). Pending checkpoints
// hold a live onApprove/onReject closure — this is why they CANNOT survive a
// restart (a function cannot be serialized). This module NEVER pretends
// otherwise: init() only reloads RESOLVED history (for list()/audit browsing).
// Any owner of an in-flight workflow (Forge) is responsible for re-arming its
// own pending checkpoints from ITS OWN persisted state at its own init().

const crypto = require('crypto');

const HISTORY_FILE = 'Checkpoints/checkpoint-history.json';
const MAX_HISTORY = 200;

// The exact T3 tools a 'plan-approval' checkpoint pre-authorises for its goal.
// Deliberately minimal: the human approved a BUILD PLAN, so they authorised
// building and revising that project — nothing else. Adding to this list widens
// what one build approval silently permits for the whole life of the goal, so it
// needs a safety review, and test/leash-grant-scope.test.js asserts that the
// outward-facing/destructive T3 tools stay out of it.
const PLAN_APPROVAL_GRANT_TOOLS = ['build_project', 'revise_project'];

function createCheckpointRegistry({ config, bus, auditWriter, goals, fs }) {
  if (!config) throw new Error('createCheckpointRegistry requires config');
  if (!bus) throw new Error('createCheckpointRegistry requires bus');
  if (!auditWriter || typeof auditWriter.write !== 'function') {
    throw new Error('createCheckpointRegistry requires auditWriter with write()');
  }
  // goals/fs are soft deps: missing goals skips grantTier (logged, never throws);
  // missing fs skips history persistence (in-memory only for that run).

  const TTL_MS = config.CHECKPOINT_TTL_MS;
  const pending = new Map();   // id -> record (incl. onApprove/onReject closures)
  let history = [];            // resolved records, JSON-safe, newest last
  let persistSuspended = false; // B7: set when history couldn't be loaded — see init()

  function persistHistory() {
    if (!fs || persistSuspended) return;
    try { fs.writeJSON(HISTORY_FILE, history.slice(-MAX_HISTORY)); }
    catch (err) { bus.emit('health.anomaly', { kind: 'checkpoint-history-persist-failed', error: err.message }); }
  }

  function init() {
    if (!fs) return { loadedHistory: 0 };
    // B7: readJSON() cannot tell a missing file from a corrupt one, and this
    // is a read-mutate-write store (finalize() below rewrites the whole
    // history on every resolve) — a lenient read on a corrupt file would load
    // as [] and the next finalize() call permanently overwrites real approval
    // history with an empty array. readJSONStrict throws instead of returning
    // that fallback; on a real read failure we report it, load nothing, and
    // suspend persistence so the corrupt file is never overwritten either.
    try {
      history = fs.readJSONStrict(HISTORY_FILE, []);
    } catch (err) {
      bus.emit('health.anomaly', { kind: 'checkpoint-history-read-failed', path: HISTORY_FILE, error: err.message });
      persistSuspended = true;
      return { loadedHistory: 0, degraded: true };
    }
    if (!Array.isArray(history)) history = [];
    return { loadedHistory: history.length };
  }

  function publicView(rec) {
    return {
      id: rec.id, kind: rec.kind, title: rec.title, body: rec.body,
      goalId: rec.goalId, projectId: rec.projectId, connectionId: rec.connectionId,
      status: rec.status, createdAt: rec.createdAt, resolvedAt: rec.resolvedAt || null,
      ttlMs: rec.ttlMs, expiresAt: expiryOf(rec),
    };
  }

  // ONE expiry value. Wave 1B follow-up (2026-12-04, review finding 10): the
  // stage-approval descriptor is persisted with an absolute `expiresAt` before
  // the checkpoint exists, while the registry used to derive its own from
  // `createdAt + ttlMs` sampled a few ms later. A click in that window passed
  // the registry and was then refused as stale by the commit — "same proof,
  // same expiry" was approximate. When a caller supplies `expiresAt`, both
  // sides compare exactly that number.
  function expiryOf(rec) {
    return rec.expiresAt != null ? rec.expiresAt : rec.createdAt + rec.ttlMs;
  }

  // Wave 1B (2026-12-04): `commit` and `onStale` are the stage-approval seam.
  //
  // A checkpoint whose approval must change durable domain state passes a
  // `commit` that performs that change and reports one of:
  //   { ok: true }                     -> the domain committed; settle approved
  //   { ok: false, reason: 'stale' }   -> the request no longer matches the
  //                                       current plan/stage; settle 'stale'
  //                                       and let onStale re-prompt
  //   { ok: false, reason: <other> }   -> nothing committed and the request is
  //                                       still valid; restore it to pending so
  //                                       the operator can retry
  // Checkpoints without `commit` (Forge's plan/mid/final gates) keep their
  // existing order exactly: settle, publish, then run the continuation.
  function create({ id, kind, title, body, goalId, projectId, connectionId, ttlMs, expiresAt, onApprove, onReject, commit, onStale }) {
    if (!kind) throw new Error('checkpoint kind required');
    const rec = {
      id: id || 'checkpoint-' + crypto.randomUUID(), kind, title: title || kind, body: body || '',
      goalId: goalId != null ? goalId : null,
      projectId: projectId != null ? projectId : null,
      connectionId: connectionId || 'system',
      status: 'pending', createdAt: Date.now(), resolvedAt: null,
      ttlMs: ttlMs || TTL_MS,
      expiresAt: expiresAt != null ? expiresAt : null,
      onApprove: typeof onApprove === 'function' ? onApprove : null,
      onReject: typeof onReject === 'function' ? onReject : null,
      commit: typeof commit === 'function' ? commit : null,
      onStale: typeof onStale === 'function' ? onStale : null,
    };
    pending.set(rec.id, rec);
    bus.emit('checkpoint.created', publicView(rec));
    return publicView(rec);
  }

  function isExpired(rec) { return Date.now() > expiryOf(rec); }

  function writeAudit(rec, decision) {
    return auditWriter.write({
      goalId: rec.goalId, tool: 'checkpoint:' + rec.kind,
      args: { projectId: rec.projectId, title: rec.title },
      tier: 3, decision: decision === 'approved' ? 'allow' : 'deny',
      granted: decision === 'approved', outcome: decision, boundaryHit: null,
    });
  }

  function finalize(rec) {
    const clean = publicView(rec);
    if (rec.feedback) clean.feedback = rec.feedback;
    history.push(clean);
    if (history.length > MAX_HISTORY) history.shift();
    persistHistory();
  }

  async function resolve(id, decision, connectionId, feedback) {
    const rec = pending.get(id);
    if (!rec) return { ok: false, reason: 'not-found' };
    if (rec.connectionId !== 'system' && rec.connectionId !== connectionId) {
      return { ok: false, reason: 'wrong-connection' };
    }
    // Claim synchronously, before the first await. Two accepts racing on one
    // checkpoint must not both reach the commit below.
    pending.delete(id);
    if (isExpired(rec)) {
      rec.status = 'expired'; rec.resolvedAt = Date.now();
      writeAudit(rec, 'rejected'); finalize(rec);
      bus.emit('checkpoint.resolved', { id: rec.id, status: 'expired', kind: rec.kind, projectId: rec.projectId });
      return { ok: false, reason: 'expired' };
    }

    // The approval is only real once the domain has committed it. The old order
    // published 'approved' first and ran the continuation afterwards, so a
    // continuation that could not save left this registry — and every HUD
    // watching it — reporting an approval that never happened.
    if (decision === 'approved' && rec.commit) {
      let committed = null;
      try {
        committed = await rec.commit(rec);
      } catch (err) {
        committed = { ok: false, reason: 'commit-failed', error: err.message };
      }
      if (!committed || committed.ok !== true) {
        const reason = (committed && committed.reason) || 'commit-failed';
        if (reason === 'stale') {
          // The plan, stage or pending proof changed between prompt and accept.
          // Nothing was approved; settle honestly and let the owner re-prompt
          // against the current plan.
          rec.status = 'stale'; rec.resolvedAt = Date.now();
          writeAudit(rec, 'rejected'); finalize(rec);
          bus.emit('checkpoint.resolved', { id: rec.id, status: 'stale', kind: rec.kind, projectId: rec.projectId });
          if (rec.onStale) {
            try { await rec.onStale(rec); }
            catch (err) { bus.emit('health.anomaly', { kind: 'checkpoint-stale-continuation-failed', id: rec.id, error: err.message }); }
          }
          return { ok: false, reason: 'stale' };
        }
        // Retryable: the domain wrote nothing, so the operator's next click
        // must find the same request still pending.
        if (!isExpired(rec)) pending.set(id, rec);
        bus.emit('health.anomaly', {
          kind: 'checkpoint-commit-refused', id: rec.id, checkpointKind: rec.kind,
          reason: reason, error: (committed && committed.error) || null
        });
        return { ok: false, reason: reason };
      }
    }

    rec.status = decision; rec.resolvedAt = Date.now();
    rec.feedback = feedback ? String(feedback).slice(0, 2000) : null;

    // Approving a build plan grants the goal a standing T3 pass for the BUILD
    // TOOLS ONLY (PLAN_APPROVAL_GRANT_TOOLS), so a revision on the same goal
    // doesn't re-prompt — and nothing else does.
    //
    // SECURITY (2026-07-31): this used to call grantTier(goalId, 3) with no tool
    // list, which leash.check() honoured tier-wide. Approving one landing-page
    // build therefore also pre-authorised gmail_send, delete_file, run_command,
    // phone_call and every other T3 tool for that goal — silently, for the life
    // of the goal record. The grant now names exactly what the plan-approval
    // modal actually disclosed to the human.
    if (decision === 'approved' && rec.kind === 'plan-approval' && rec.goalId && goals && typeof goals.grantTier === 'function') {
      try { goals.grantTier(rec.goalId, 3, PLAN_APPROVAL_GRANT_TOOLS); }
      catch (err) { bus.emit('health.anomaly', { kind: 'checkpoint-grant-failed', id: rec.id, error: err.message }); }
    }

    writeAudit(rec, decision);
    bus.emit('checkpoint.resolved', { id: rec.id, status: rec.status, kind: rec.kind, projectId: rec.projectId });
    finalize(rec);

    try {
      if (decision === 'approved' && rec.onApprove) await rec.onApprove(rec);
      if (decision === 'rejected' && rec.onReject) await rec.onReject(rec, rec.feedback);
    } catch (err) {
      bus.emit('health.anomaly', { kind: 'checkpoint-continuation-failed', id: rec.id, error: err.message });
    }
    return { ok: true, status: rec.status };
  }

  const accept = (id, connectionId, feedback) => resolve(id, 'approved', connectionId, feedback);
  const reject = (id, connectionId, feedback) => resolve(id, 'rejected', connectionId, feedback);

  function get(id) {
    const rec = pending.get(id);
    if (rec) return publicView(rec);
    return history.find((h) => h.id === id) || null;
  }

  function list(filter) {
    filter = filter || {};
    let all = Array.from(pending.values()).map(publicView).concat(history.map(publicView));
    if (filter.status) all = all.filter((c) => c.status === filter.status);
    if (filter.projectId) all = all.filter((c) => c.projectId === filter.projectId);
    return all;
  }

  // sweep(): call on an interval (main.js wires CHECKPOINT_SWEEP_MS). Every
  // checkpoint reaches a terminal, AUDITED state — none silently vanish.
  //
  // Neither continuation is CALLED inline; both are scheduled through a
  // microtask so a rejection can be contained:
  //   - `onStale`/`onReject` may return a promise, and this runs from a timer.
  //     `crash-handlers.js` turns an unhandled rejection into process exit(1),
  //     and the old `try { rec.onReject(...) } catch {}` could not see one at
  //     all. Reproduced 2026-12-04 (review finding 1): a stage approval
  //     committed through the generic route leaves its checkpoint pending; on
  //     expiry `rejectWithFeedback` is invalid from COMPLETED, the rejection
  //     escaped, and the process would have exited. Both are now awaited
  //     through a microtask and contained, per 1D's contract.
  //   - a stage prompt that TIMES OUT is not a rejection. `rejectWithFeedback`
  //     moves AWAITING_STAGE_APPROVAL to REPAIRING, and nothing ever starts a
  //     runner from REPAIRING, so the engagement was stuck forever with the
  //     expired descriptor still on it (review finding 5). A timeout re-prompts
  //     the current plan instead; Forge's kinds keep their exact behaviour.
  //
  // The synchronous count is preserved: continuations are scheduled, not run.
  function sweep() {
    let expiredCount = 0;
    for (const rec of Array.from(pending.values())) {
      if (!isExpired(rec)) continue;
      pending.delete(rec.id);
      rec.status = 'expired'; rec.resolvedAt = Date.now();
      writeAudit(rec, 'rejected'); finalize(rec);
      bus.emit('checkpoint.resolved', { id: rec.id, status: 'expired', kind: rec.kind, projectId: rec.projectId });
      scheduleExpiryContinuation(rec);
      expiredCount++;
    }
    return expiredCount;
  }

  // Which continuation an expiry runs. Kept as one decision in one place: a
  // stage prompt that times out is re-issued (onStale), every other kind keeps
  // its historical onReject. A stage-approval checkpoint with no onStale gets
  // no continuation at all rather than a rejection nobody can act on.
  function expiryContinuation(rec) {
    if (rec.kind === 'stage-approval') {
      return rec.onStale ? () => rec.onStale(rec) : null;
    }
    return rec.onReject ? () => rec.onReject(rec, 'expired') : null;
  }

  function scheduleExpiryContinuation(rec) {
    const continuation = expiryContinuation(rec);
    if (!continuation) return;
    void Promise.resolve()
      .then(continuation)
      .catch((err) => {
        // Sanitized: the checkpoint's identity and terminal state, never its
        // body or the operator's feedback.
        bus.emit('health.anomaly', {
          kind: 'checkpoint-expiry-continuation-failed',
          checkpointId: rec.id, checkpointKind: rec.kind, state: 'expired',
          error: (err && err.message) || String(err),
        });
      });
  }

  return { init, create, accept, reject, get, list, sweep };
}

module.exports = { createCheckpointRegistry };
