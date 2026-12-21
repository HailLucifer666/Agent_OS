'use strict';

// effectors/desktop-pick-model.js — Slice 2 (2026-12-17): the pure model behind
// desktop_controls / desktop_click.
//
// PORTED FROM OpenSky (https://github.com/saadkamal/opensky), MIT License,
// Copyright (c) 2026 Saad Kamal and Opensky contributors. The adapted pieces
// are app/controls/numbers.js (the 48 cap, the collision spacing and the
// 20 s list lifetime) and app/controls/windows.js (snapshot field validation
// and the hashed 64-hex token shape). MYTHOS keeps the model-facing numbered
// list only; there is no on-screen badge overlay (operator decision
// 2026-12-16). Full notice: mythos/THIRD_PARTY_NOTICES.md.
//
// Pure. No I/O, no clock, no adapter: numbering, snapshot validation and
// click-request validation are worth testing without a desktop. The 20 s
// expiry lives in ./desktop-snapshot.js because it needs a clock.

const MAX_NUMBERED = 48;          // OpenSky numbers.js `limit`
const MAX_NAME_CHARS = 80;        // model-facing name cap (the PS snapshot allows 96)
const MAX_SNAPSHOT_CONTROLS = 96; // OpenSky windows.js `controls.length > 96`
const SNAPSHOT_TTL_MS = 20000;    // OpenSky numbers.js `lifetime`
const COLLISION_X = 36;           // skip a control within this x distance of one already numbered
const COLLISION_Y = 32;           // ... AND within this y distance (both axes required)

const ROLES = ['button', 'link', 'tab', 'checkbox', 'radio', 'menuitem', 'switch'];
const TOKEN_RE = /^[a-f0-9]{64}$/;
const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_COORD = 1000000;

function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }

function validRect(rect) {
  if (!rect || typeof rect !== 'object') return false;
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every(isFiniteNumber)) return false;
  if (width < 1 || height < 1) return false;
  return Math.abs(x) <= MAX_COORD && Math.abs(y) <= MAX_COORD && width <= MAX_COORD && height <= MAX_COORD;
}

function truncateName(name) {
  const s = String(name == null ? '' : name).trim();
  if (s.length <= MAX_NAME_CHARS) return s;
  return s.slice(0, MAX_NAME_CHARS - 3) + '...';
}

// Turn the PS snapshot's controls into the model-facing numbered list.
// Reading order: top to bottom, then left to right. A control whose centre is
// within 36 px horizontally AND 32 px vertically of an already-numbered
// control is skipped (OpenSky's badge-crowding rule, adapted to points — two
// numbered items that close are indistinguishable to the model and would
// double-hit the same pixels). Numbering is 1-based, and the original snapshot
// `index` is preserved so controls_click still receives the PS-side identity.
function numberControls(controls) {
  const list = Array.isArray(controls) ? controls : [];
  const total = list.length;
  const ordered = list
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => c && typeof c === 'object' && validRect(c.rect))
    .sort((a, b) => (a.c.rect.y - b.c.rect.y) || (a.c.rect.x - b.c.rect.x) || (a.i - b.i));

  const items = [];
  const centres = [];
  let collisions = 0;
  for (const { c } of ordered) {
    if (items.length >= MAX_NUMBERED) break;
    const cx = c.rect.x + c.rect.width / 2;
    const cy = c.rect.y + c.rect.height / 2;
    const crowded = centres.some((p) => Math.abs(p.x - cx) < COLLISION_X && Math.abs(p.y - cy) < COLLISION_Y);
    if (crowded) { collisions++; continue; }
    centres.push({ x: cx, y: cy });
    items.push({
      number: items.length + 1,
      index: c.index,
      token: c.token,
      role: c.role,
      name: truncateName(c.name),
      rect: { x: c.rect.x, y: c.rect.y, width: c.rect.width, height: c.rect.height },
    });
  }
  return { items, total, omitted: total - items.length, collisions };
}

// The structural note attached to desktop_controls when the list is not the
// whole picture — same idea as ui-target.truncationAdvice: a complete list
// stays silent.
function truncationAdvice(info) {
  const numbered = (info && info.numbered) || { omitted: 0, total: 0 };
  const snapshot = (info && info.snapshot) || {};
  const notes = [];
  if (snapshot.truncated) {
    notes.push('The UI Automation walk stopped early (' + String(snapshot.limitedBy || 'limit') +
      ' limit, ' + (Number(snapshot.visited) || 0) + ' nodes visited), so this list is partial — controls may be missing. ' +
      'Re-run desktop_controls if what you need is not listed.');
  }
  if (numbered.omitted > 0) {
    notes.push(numbered.omitted + ' of ' + numbered.total + ' controls are not listed (the list caps at ' +
      MAX_NUMBERED + ' numbered controls and skips overlapping ones). ui_elements with a depth, ' +
      'see_and_click, or cua_get_window_state may find anything missing.');
  }
  return notes.length ? notes.join(' ') : null;
}

function validateSnapshotResult(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'snapshot reply was not an object' };
  const id = typeof raw.snapshot === 'string' ? raw.snapshot.trim() : '';
  if (!SNAPSHOT_ID_RE.test(id)) return { ok: false, error: 'snapshot id is missing or malformed' };
  const w = raw.window;
  if (!w || typeof w !== 'object') return { ok: false, error: 'snapshot window is missing' };
  const pid = Number(w.pid);
  const hwnd = Number(w.hwnd);
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: 'snapshot window pid must be a positive integer' };
  if (!Number.isInteger(hwnd) || hwnd <= 0) return { ok: false, error: 'snapshot window hwnd must be a positive integer' };
  if (w.title !== undefined && w.title !== null && typeof w.title !== 'string') {
    return { ok: false, error: 'snapshot window title must be a string' };
  }
  if (!Array.isArray(raw.controls)) return { ok: false, error: 'snapshot controls must be an array' };
  if (raw.controls.length > MAX_SNAPSHOT_CONTROLS) {
    return { ok: false, error: 'snapshot returned ' + raw.controls.length + ' controls (limit is ' + MAX_SNAPSHOT_CONTROLS + ')' };
  }

  const seenTokens = new Set();
  const seenIndexes = new Set();
  const controls = [];
  for (let i = 0; i < raw.controls.length; i++) {
    const c = raw.controls[i];
    if (!c || typeof c !== 'object') return { ok: false, error: 'control ' + (i + 1) + ' is not an object' };
    const idx = Number(c.index);
    if (!Number.isInteger(idx) || idx < 1) return { ok: false, error: 'control ' + (i + 1) + ' has no positive integer index' };
    if (seenIndexes.has(idx)) return { ok: false, error: 'duplicate control index ' + idx };
    seenIndexes.add(idx);
    if (typeof c.token !== 'string' || !TOKEN_RE.test(c.token)) {
      return { ok: false, error: 'control ' + idx + ' has a malformed token' };
    }
    if (seenTokens.has(c.token)) return { ok: false, error: 'duplicate token on control ' + idx };
    seenTokens.add(c.token);
    if (!ROLES.includes(c.role)) return { ok: false, error: 'control ' + idx + ' has unknown role ' + JSON.stringify(c.role) };
    if (typeof c.name !== 'string' || !c.name.trim()) return { ok: false, error: 'control ' + idx + ' has no name' };
    if (!validRect(c.rect)) return { ok: false, error: 'control ' + idx + ' has an invalid rect' };
    controls.push({
      index: idx,
      token: c.token,
      role: c.role,
      name: c.name,
      rect: { x: c.rect.x, y: c.rect.y, width: c.rect.width, height: c.rect.height },
    });
  }

  return {
    ok: true,
    snapshot: {
      id,
      window: { pid, hwnd, title: typeof w.title === 'string' ? w.title : '' },
      controls,
      truncated: raw.truncated === true,
      limitedBy: typeof raw.limitedBy === 'string' ? raw.limitedBy : null,
      visited: Number.isFinite(Number(raw.visited)) ? Number(raw.visited) : 0,
      ttlMs: Number.isFinite(Number(raw.ttlMs)) ? Number(raw.ttlMs) : SNAPSHOT_TTL_MS,
    },
  };
}

// index and token must AGREE. The numbered list is the model's addressing;
// the token is the PS snapshot's identity, and a disagreement means the two
// sides saw different things — refuse rather than guess.
function validateClickRequest(record, req) {
  if (!record || !Array.isArray(record.controls)) {
    return { ok: false, error: 'stale-snapshot: no live snapshot — desktop_controls again gives a fresh list' };
  }
  const index = req && req.index;
  if (!Number.isInteger(index) || index < 1 || index > record.controls.length) {
    return { ok: false, error: 'index-out-of-range: ' + String(index) + ' is not one of the ' + record.controls.length + ' numbered controls' };
  }
  const item = record.controls[index - 1];
  const token = req && req.token;
  if (typeof token !== 'string' || !TOKEN_RE.test(token) || token !== item.token) {
    return { ok: false, error: 'token-mismatch: the token does not match control ' + index + ' in this snapshot' };
  }
  return { ok: true, item };
}

module.exports = {
  MAX_NUMBERED,
  MAX_NAME_CHARS,
  MAX_SNAPSHOT_CONTROLS,
  SNAPSHOT_TTL_MS,
  COLLISION_X,
  COLLISION_Y,
  ROLES,
  TOKEN_RE,
  numberControls,
  truncationAdvice,
  validateSnapshotResult,
  validateClickRequest,
};
