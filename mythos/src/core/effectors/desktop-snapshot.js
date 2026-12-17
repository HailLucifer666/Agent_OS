'use strict';

// effectors/desktop-snapshot.js — Slice 2 (2026-12-17): the in-process registry
// mapping a live snapshot id to the window/controls desktop_click needs.
//
// WHY A MODULE. Two consumers need the same single live snapshot: the
// desktop_click effector (which forwards the PS index, token and window to
// controls_click) and input-target.js's SHAPES (which asks the leash's prepare
// step what window a click would reach). Both are synchronous lookups, and the
// registry is the one place the 20 s lifetime and single-slot replacement are
// enforced on the JS side (the PS side enforces the same lifetime in its own
// process memory — both must agree, and neither trusts the other alone).
//
// ONE SLOT, like the PS side: a new snapshot supersedes the old one, and a
// click consumes it (OpenSky's numbers.js clears the list before invoking the
// selected target). Snapshots are local, short-lived and contain no secrets.

const { SNAPSHOT_TTL_MS } = require('./desktop-pick-model');

function createSnapshotRegistry(opts) {
  const ttlMs = (opts && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0) ? opts.ttlMs : SNAPSHOT_TTL_MS;
  let current = null;

  function clock(now) {
    return Number.isFinite(now) ? now : Date.now();
  }

  function expired(rec, now) {
    return !rec || clock(now) >= rec.expiresAt;
  }

  return {
    ttlMs,
    record(snapshot, now) {
      const t = clock(now);
      // Follow the PS-reported TTL when it is shorter than the registry cap, so
      // the two processes cannot disagree about when a snapshot died. A
      // missing/invalid value uses the registry default (20 s).
      const reported = snapshot && Number.isFinite(snapshot.ttlMs) && snapshot.ttlMs > 0 ? snapshot.ttlMs : ttlMs;
      const effectiveTtl = Math.min(reported, ttlMs);
      current = Object.assign({}, snapshot, { recordedAt: t, expiresAt: t + effectiveTtl });
      return current;
    },
    get(id, now) {
      if (!current || current.id !== id) return null;
      if (expired(current, now)) { current = null; return null; }
      return current;
    },
    // Returns the record once and removes it. A second click with the same
    // snapshot id must re-read desktop_controls rather than act on a list the
    // first click may have invalidated.
    consume(id, now) {
      const rec = this.get(id, now);
      if (rec) current = null;
      return rec;
    },
    clear() { current = null; },
  };
}

const singleton = createSnapshotRegistry();
singleton.createSnapshotRegistry = createSnapshotRegistry;
singleton.SNAPSHOT_TTL_MS = SNAPSHOT_TTL_MS;

module.exports = singleton;
