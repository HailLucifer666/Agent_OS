'use strict';

// test/desktop-pick-model.test.js — Slice 2 (2026-12-17): the pure numbered
// controls model and the snapshot registry behind desktop_controls /
// desktop_click.
//
// WHAT THIS IS. A port of OpenSky's app/controls/numbers.js numbering rules
// (MIT, (c) Saad Kamal and Opensky contributors; full notice in
// THIRD_PARTY_NOTICES.md) into MYTHOS's model-facing numbered list. OpenSky
// draws badges over controls; the operator decision for MYTHOS is a numbered
// list to the model only, no overlay — so the numbering/collision/cap rules
// live in a pure module, and the UI side is deliberately absent.
//
// WHY PURE. Every bug this module can have (off-by-one in the 1-based list, the
// 48 cap, the collision skip, token/index disagreement, an expired snapshot
// accepted) is reachable without a desktop. The effector and PowerShell sides
// are covered in desktop-pick-effector.test.js and
// desktop-pick-ps-source.test.js.
//
// MUTATION PROBES — run 2026-12-17 on this branch. Each was applied by exact
// single replacement, verified (sha256 changed), the named file run, and the
// source restored from the original bytes:
//   (a) desktop-pick-model.js: `if (items.length >= MAX_NUMBERED) break;`
//       -> `if (false) break;` — reds "caps the numbered list at 48".
//   (b) desktop-pick-model.js: `if (crowded) { collisions++; continue; }`
//       -> `if (false) { ... }` — reds "skips a control whose centre ...".
//   (c) desktop-pick-model.js: duplicate-token refusal -> `if (false)`
//       — reds "rejects a duplicate token".
//   (d) desktop-pick-model.js: index > controls.length check dropped
//       — reds "accepts a matching index/token and refuses an out-of-range ...".
//   (e) desktop-snapshot.js: `return !rec || clock(now) >= rec.expiresAt;`
//       -> `return !rec;` — reds "records, returns while live, and refuses
//       once expired or superseded".
// Adjacent cases that stayed green under each probe: the other numbering,
// validation and registry tests in this file.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const model = require('../src/core/effectors/desktop-pick-model');
const { createSnapshotRegistry } = require('../src/core/effectors/desktop-snapshot');

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const TOKEN_C = 'c'.repeat(64);

function control(over) {
  return Object.assign({
    index: 1, token: TOKEN_A, role: 'button', name: 'Sign in',
    rect: { x: 100, y: 100, width: 80, height: 30 },
  }, over);
}

describe('desktop-pick-model: numbering', () => {
  it('numbers in reading order (top, then left), 1-based, keeps the original snapshot index and token', () => {
    const controls = [
      control({ index: 3, token: TOKEN_C, name: 'Third', rect: { x: 300, y: 200, width: 60, height: 24 } }),
      control({ index: 1, token: TOKEN_A, name: 'First', rect: { x: 100, y: 100, width: 80, height: 30 } }),
      control({ index: 2, token: TOKEN_B, name: 'Second', rect: { x: 20, y: 100, width: 60, height: 30 } }),
    ];
    const out = model.numberControls(controls);
    assert.deepEqual(out.items.map((i) => i.number), [1, 2, 3]);
    assert.deepEqual(out.items.map((i) => i.name), ['Second', 'First', 'Third'], 'top row first, left to right');
    assert.deepEqual(out.items.map((i) => i.index), [2, 1, 3], 'the PS snapshot index is preserved for controls_click');
    assert.equal(out.items[0].token, TOKEN_B);
    assert.equal(out.omitted, 0);
    assert.equal(out.total, 3);
  });

  it('caps the numbered list at 48 and says how many were omitted', () => {
    const many = [];
    for (let i = 0; i < 60; i++) {
      // grid: 60 wide apart in x so nothing collides
      many.push(control({
        index: i + 1, token: i.toString(16).padStart(64, '0'), name: 'C' + i,
        rect: { x: i * 50, y: 10, width: 20, height: 20 },
      }));
    }
    const out = model.numberControls(many);
    assert.equal(out.items.length, 48);
    assert.equal(out.items[47].number, 48);
    assert.equal(out.omitted, 12);
    assert.equal(out.total, 60);
    assert.match(model.truncationAdvice({ snapshot: { truncated: false }, numbered: out }),
      /12 of 60/);
  });

  it('skips a control whose centre is within 36 x 32 px of one already numbered, and keeps the adjacent cases', () => {
    const controls = [
      control({ index: 1, token: TOKEN_A, name: 'Wide', rect: { x: 100, y: 100, width: 40, height: 20 } }),   // centre 120,110
      control({ index: 2, token: TOKEN_B, name: 'Close', rect: { x: 135, y: 100, width: 40, height: 20 } }),  // centre 155,110 -> dx=35 < 36 skip
      control({ index: 3, token: TOKEN_C, name: 'Far', rect: { x: 200, y: 100, width: 40, height: 20 } }),    // centre 220,110 kept
    ];
    const out = model.numberControls(controls);
    assert.deepEqual(out.items.map((i) => i.name), ['Wide', 'Far']);
    assert.equal(out.omitted, 1);

    // ADJACENT: exactly 36 px apart is allowed (the rule is strictly inside the box).
    const edge = [
      control({ index: 1, token: TOKEN_A, name: 'A', rect: { x: 100, y: 100, width: 20, height: 20 } }),   // centre 110,110
      control({ index: 2, token: TOKEN_B, name: 'B', rect: { x: 136, y: 100, width: 20, height: 20 } }),   // centre 146,110 -> dx 36
    ];
    assert.equal(model.numberControls(edge).items.length, 2, 'dx == 36 is not a collision');

    // ADJACENT: far in x, close in y is not a collision — the check needs both axes.
    const stack = [
      control({ index: 1, token: TOKEN_A, name: 'A', rect: { x: 100, y: 100, width: 20, height: 20 } }),
      control({ index: 2, token: TOKEN_B, name: 'B', rect: { x: 180, y: 110, width: 20, height: 20 } }),
    ];
    assert.equal(model.numberControls(stack).items.length, 2, 'one axis alone does not collide');
  });

  it('truncates a very long control name to 80 chars and keeps the list readable', () => {
    const longName = 'X'.repeat(140);
    const out = model.numberControls([control({ name: longName })]);
    assert.equal(out.items[0].name.length, 80);
    assert.ok(out.items[0].name.endsWith('...'));
  });

  it('a complete, fully-listed snapshot produces no truncation advice', () => {
    const numbered = model.numberControls([control()]);
    assert.equal(model.truncationAdvice({ snapshot: { truncated: false }, numbered }), null);
  });

  it('a walk that stopped early says so, naming what stopped it', () => {
    const numbered = model.numberControls([control()]);
    const note = model.truncationAdvice({
      snapshot: { truncated: true, limitedBy: 'time', visited: 512 },
      numbered,
    });
    assert.match(note, /stopped early/i);
    assert.match(note, /time/);
    assert.match(note, /partial/i);
  });
});

describe('desktop-pick-model: snapshot validation', () => {
  function rawSnapshot() {
    return {
      snapshot: 's'.repeat(32),
      window: { pid: 4242, hwnd: 123456, title: 'Demo - Notepad' },
      controls: [
        control({ index: 1 }),
        control({ index: 2, token: TOKEN_B, name: 'Cancel', rect: { x: 200, y: 100, width: 80, height: 30 } }),
      ],
      count: 2, visited: 10, truncated: false, limitedBy: null, ttlMs: 20000,
    };
  }

  it('accepts a well-formed snapshot reply and normalises the window and controls', () => {
    const parsed = model.validateSnapshotResult(rawSnapshot());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.snapshot.id, 's'.repeat(32));
    assert.equal(parsed.snapshot.window.pid, 4242);
    assert.equal(parsed.snapshot.window.hwnd, 123456);
    assert.equal(parsed.snapshot.controls.length, 2);
    assert.equal(parsed.snapshot.truncated, false);
  });

  it('rejects a duplicate token — two controls must never share one identity', () => {
    const raw = rawSnapshot();
    raw.controls[1].token = raw.controls[0].token;
    raw.controls[1].name = 'Clone';
    const parsed = model.validateSnapshotResult(raw);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /duplicate token/i);
  });

  it('rejects a bad token, an unknown role, a non-positive rect, and an oversized list', () => {
    const cases = [
      (raw) => { raw.controls[0].token = 'NOT-A-TOKEN'; },
      (raw) => { raw.controls[0].role = 'textbox'; },
      (raw) => { raw.controls[0].rect = null; },
      (raw) => { raw.controls[0].rect = { x: 0, y: 0, width: '80', height: 30 }; },
      (raw) => { raw.controls[0].rect.width = 0; },
      (raw) => { raw.controls[0].name = '   '; },
      (raw) => { raw.controls[0].index = 0; },
      (raw) => { raw.controls[1].index = raw.controls[0].index; },
      (raw) => { raw.controls[0] = null; },
      (raw) => { raw.controls = 'nope'; },
      (raw) => { raw.snapshot = 'bad id!'; },
      (raw) => { raw.window.hwnd = 0; },
      (raw) => { raw.window.title = 123; },
      (raw) => { raw.controls = new Array(97).fill(0).map((_, i) => control({ index: i + 1, token: i.toString(16).padStart(64, '0') })); },
      (raw) => { raw.window.pid = 0; },
    ];
    for (const mutate of cases) {
      const raw = rawSnapshot();
      mutate(raw);
      const parsed = model.validateSnapshotResult(raw);
      assert.equal(parsed.ok, false, 'expected rejection for ' + JSON.stringify(raw.controls[0] || raw.window));
      assert.equal(typeof parsed.error, 'string');
      assert.ok(parsed.error.length > 0);
    }
  });

  it('rejects a non-object snapshot reply entirely, and validateClickRequest refuses a missing record', () => {
    assert.equal(model.validateSnapshotResult(null).ok, false);
    assert.equal(model.validateSnapshotResult('nope').ok, false);
    const nonArray = model.validateSnapshotResult({ snapshot: 's'.repeat(32), window: { pid: 1, hwnd: 2, title: 'x' }, controls: 'nope' });
    assert.equal(nonArray.ok, false);
    assert.match(nonArray.error, /must be an array/);
    const noRecord = model.validateClickRequest(null, { index: 1, token: TOKEN_A });
    assert.equal(noRecord.ok, false);
    assert.match(noRecord.error, /stale-snapshot/);
  });
});

describe('desktop-pick-model: click request validation', () => {
  const record = {
    id: 's'.repeat(32),
    controls: model.numberControls([
      control({ index: 5, token: TOKEN_A, name: 'Save', rect: { x: 100, y: 100, width: 80, height: 30 } }),
      control({ index: 6, token: TOKEN_B, name: 'Cancel', rect: { x: 100, y: 200, width: 80, height: 30 } }),
    ]).items,
  };

  it('accepts a matching index/token and refuses an out-of-range or non-integer index', () => {
    const ok = model.validateClickRequest(record, { index: 1, token: TOKEN_A });
    assert.equal(ok.ok, true);
    assert.equal(ok.item.name, 'Save');
    for (const index of [0, 3, 1.5, '1', null, undefined]) {
      const bad = model.validateClickRequest(record, { index, token: TOKEN_A });
      assert.equal(bad.ok, false, 'index ' + index + ' must be refused');
      assert.match(bad.error, /index/);
    }
  });

  it('refuses a token that does not match the indexed control — index and token cannot disagree', () => {
    const swapped = model.validateClickRequest(record, { index: 1, token: TOKEN_B });
    assert.equal(swapped.ok, false);
    assert.match(swapped.error, /token/);
    const malformed = model.validateClickRequest(record, { index: 1, token: 'abc' });
    assert.equal(malformed.ok, false);
    assert.match(malformed.error, /token/);
  });
});

describe('desktop-snapshot: the 20 s registry and its expiry', () => {
  it('records, returns while live, and refuses once expired or superseded', () => {
    const reg = createSnapshotRegistry({ ttlMs: 20000 });
    const t0 = 1000000;
    reg.record({ id: 'one', window: { pid: 1, hwnd: 2 }, controls: [] }, t0);
    assert.ok(reg.get('one', t0 + 19999), 'still live just before the 20 s boundary');
    assert.equal(reg.get('one', t0 + 20000), null, 'expired exactly at the TTL');
    reg.record({ id: 'two', window: { pid: 3, hwnd: 4 }, controls: [] }, t0);
    assert.equal(reg.get('one', t0 + 1000), null, 'a new snapshot supersedes the old one');
    assert.ok(reg.get('two', t0 + 1000));
  });

  it('consuming a snapshot removes it so the same list cannot be clicked twice', () => {
    const reg = createSnapshotRegistry({ ttlMs: 20000 });
    reg.record({ id: 'x', window: { pid: 1, hwnd: 2 }, controls: [] }, 1000);
    const used = reg.consume('x', 1001);
    assert.ok(used, 'consume returns the record once');
    assert.equal(reg.get('x', 1001), null);
    assert.equal(reg.consume('x', 1002), null);
  });

  it('follows a PS-reported TTL that is shorter, and caps a longer one at the registry TTL', () => {
    const reg = createSnapshotRegistry({ ttlMs: 20000 });
    const t0 = 5000;
    reg.record({ id: 'short', window: { pid: 1, hwnd: 2 }, controls: [], ttlMs: 1000 }, t0);
    assert.ok(reg.get('short', t0 + 999));
    assert.equal(reg.get('short', t0 + 1000), null, 'PS said 1000 ms; JS must agree even though its cap is 20000');
    reg.record({ id: 'long', window: { pid: 1, hwnd: 2 }, controls: [], ttlMs: 60000 }, t0);
    assert.ok(reg.get('long', t0 + 19999));
    assert.equal(reg.get('long', t0 + 20000), null, 'a longer PS TTL is capped at the registry TTL');
  });
});
