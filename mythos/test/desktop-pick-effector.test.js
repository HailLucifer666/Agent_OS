'use strict';

// test/desktop-pick-effector.test.js — Slice 2 (2026-12-17): desktop_controls
// (T0) and desktop_click (T3) — the OpenSky controls-layer port's model-facing
// side.
//
// WHY THIS FILE. The pure numbering/validation rules are in
// desktop-pick-model.test.js. Here we cover the wiring that can silently do the
// wrong thing with a real desktop: what reaches pc-child, what is refused
// before anything is sent (stale/expired snapshot, bad index), how the PS UIA
// oracle is turned into the evidence contract (verified only on confirmed:true;
// expect uses the OCR settle), and the forward gates (tiers, Live allowlist +
// read counterpart, input-target SHAPES, claim categories, registration).
//
// The mock replaces the real pc-child adapter at the require boundary (same
// pattern as bug-397-ui-click-path-fabrication.test.js), so every command is
// visible on the wire.
//
// MUTATION PROBES — run 2026-12-17 on this branch (exact single replacement,
// sha256-verified, file run, restored byte-exact):
//   (f) from-desktop-pick.js: remove `snapshotRegistry.consume(rec.id);`
//       — reds "delegates controls_click with the PS index and token, then
//       consumes the snapshot" (a second click with the same snapshot would run).
//   (g) from-desktop-pick.js: the `if (!rec)` stale-snapshot refusal -> `if (false)`
//       — reds "refuses a snapshot that is not live before sending anything".
//   (h) from-desktop-pick.js: `if (oracle.confirmed === true)` -> `if (false)`
//       — reds the confirmed-toggle verified assertion.
//   (i) from-desktop-pick.js: `if (oracle.confirmed === false)` -> `if (false)`
//       — reds the unconfirmed-oracle unverified assertion.
//   (j) from-desktop-pick.js: `if (verdict.verified)` -> `if (false)`
//       — reds "expect proves through OCR".
//   (k) input-target.js: missing-snapshot shape returning null -> a pid 0
//       controls_click shape — reds input-gate "desktop_click resolves a live
//       snapshot ... and refuses a missing one".
// Adjacent cases that stayed green: offline/malformed/refusal paths and the
// forward-gate assertions not named by the mutation.

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const FROM_PICK_PATH = path.resolve(__dirname, '../src/core/effectors/from-desktop-pick.js');
const snapshotRegistry = require('../src/core/effectors/desktop-snapshot');
const inputTarget = require('../src/core/effectors/input-target');
const { TIER_TABLE } = require('../src/core/leash/tiers');
const liveTools = require('../src/core/voice/live-tools');
const claimCheck = require('../src/core/voice/claim-check');
const voiceAgent = require('../src/core/voice/voice-agent');
const { createEffectorHub } = require('../src/core/effectors/hub');
const { fakeBus } = require('./helpers');

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const SNAP_ID = '1'.repeat(32);

const originalRequire = Module.prototype.require;
function withMockedPcChild(mock, fn) {
  Module.prototype.require = function (id) {
    if (id === '../../../adapters/pc-child') return mock;
    return originalRequire.apply(this, arguments);
  };
  delete require.cache[FROM_PICK_PATH];
  try {
    return fn(require(FROM_PICK_PATH));
  } finally {
    Module.prototype.require = originalRequire;
    delete require.cache[FROM_PICK_PATH];
  }
}

function mockPc(handlers, opts) {
  const o = opts || {};
  const sent = [];
  const adapter = {
    getStatus: () => (o.status || { state: 'ONLINE', hint: null }),
    sendCommand: async (cmd) => {
      sent.push(cmd);
      const h = handlers && handlers[cmd.cmd];
      if (h) return typeof h === 'function' ? h(cmd) : h;
      return { ok: true, result: {} };
    },
  };
  return { sent, adapter };
}

function snapshotResult(over) {
  const r = {
    snapshot: SNAP_ID,
    window: { pid: 4242, hwnd: 123456, title: 'Demo - Notepad' },
    controls: [
      { index: 1, token: TOKEN_A, role: 'button', name: 'Play', rect: { x: 100, y: 100, width: 80, height: 30 } },
      { index: 2, token: TOKEN_B, role: 'link', name: 'More', rect: { x: 100, y: 200, width: 60, height: 24 } },
    ],
    count: 2, visited: 7, truncated: false, limitedBy: null, ttlMs: 20000,
  };
  return { ok: true, result: Object.assign(r, over || {}) };
}

function toolNamed(mod, name) {
  const t = mod.TOOLS.find((x) => x.name === name);
  assert.ok(t, 'expected a tool named ' + name + ' in from-desktop-pick.js TOOLS');
  return t;
}

beforeEach(() => snapshotRegistry.clear());

describe('desktop_controls: the numbered read', () => {
  it('sends controls_snapshot and returns a compact numbered list without tokens', async () => {
    const pc = mockPc({ controls_snapshot: snapshotResult() });
    await withMockedPcChild(pc.adapter, async (m) => {
      const res = await toolNamed(m, 'desktop_controls').fn({});
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual(pc.sent, [{ cmd: 'controls_snapshot' }]);
      assert.equal(res.result.snapshot, SNAP_ID);
      assert.deepEqual(res.result.window, { pid: 4242, hwnd: 123456, title: 'Demo - Notepad' });
      assert.equal(res.result.count, 2);
      assert.deepEqual(res.result.controls.map((c) => [c.index, c.role, c.name]), [
        [1, 'button', 'Play'], [2, 'link', 'More'],
      ]);
      assert.equal('token' in res.result.controls[0], false, 'the token is internal; the model addresses by number');
    });
  });

  it('forwards optional pid and hwnd verbatim', async () => {
    const pc = mockPc({ controls_snapshot: snapshotResult() });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({ pid: 55, hwnd: 999 });
      assert.deepEqual(pc.sent, [{ cmd: 'controls_snapshot', pid: 55, hwnd: 999 }]);
    });
  });

  it('offline pc-child is an honest failure, and nothing is sent', async () => {
    const pc = mockPc({}, { status: { state: 'OFFLINE', hint: 'pc-child is not running' } });
    await withMockedPcChild(pc.adapter, async (m) => {
      const res = await toolNamed(m, 'desktop_controls').fn({});
      assert.equal(res.ok, false);
      assert.match(String(res.result), /OFFLINE/);
      assert.match(String(res.result), /pc-child is not running/);
      assert.equal(pc.sent.length, 0);
    });
  });

  it('a malformed snapshot reply is refused with a reason naming the tool, not passed through', async () => {
    const pc = mockPc({ controls_snapshot: { ok: true, result: { snapshot: 'x', controls: 'nope' } } });
    await withMockedPcChild(pc.adapter, async (m) => {
      const res = await toolNamed(m, 'desktop_controls').fn({});
      assert.equal(res.ok, false);
      assert.match(String(res.result), /desktop_controls/);
    });
  });

  it('a reply whose walk stopped early carries a structural note, not a silent short list', async () => {
    const pc = mockPc({ controls_snapshot: snapshotResult({ truncated: true, limitedBy: 'time', visited: 512 }) });
    await withMockedPcChild(pc.adapter, async (m) => {
      const res = await toolNamed(m, 'desktop_controls').fn({});
      assert.equal(res.ok, true);
      assert.equal(res.result.truncated, true);
      assert.match(res.result.note, /partial/i);
      assert.match(res.result.note, /time/);
    });
  });

  it('refuses an invalid pid or hwnd before sending anything', async () => {
    const pc = mockPc({});
    await withMockedPcChild(pc.adapter, async (m) => {
      for (const args of [{ pid: 0 }, { pid: 'abc' }, { hwnd: 0 }, { hwnd: 'abc' }]) {
        const res = await toolNamed(m, 'desktop_controls').fn(args);
        assert.equal(res.ok, false, JSON.stringify(args));
        assert.match(String(res.result), /pid|hwnd/);
      }
      assert.equal(pc.sent.length, 0);
    });
  });

  it('a pc-child send failure is reported, not thrown', async () => {
    const pc = {
      getStatus: () => ({ state: 'ONLINE' }),
      sendCommand: async () => { throw new Error('pipe broke'); },
    };
    await withMockedPcChild(pc, async (m) => {
      const res = await toolNamed(m, 'desktop_controls').fn({});
      assert.equal(res.ok, false);
      assert.match(String(res.result), /pipe broke/);
    });
  });

  it('a window with no supported controls says so instead of presenting an empty list as complete', async () => {
    const pc = mockPc({ controls_snapshot: snapshotResult({ controls: [], count: 0 }) });
    await withMockedPcChild(pc.adapter, async (m) => {
      const res = await toolNamed(m, 'desktop_controls').fn({});
      assert.equal(res.ok, true);
      assert.equal(res.result.count, 0);
      assert.match(res.result.note, /No supported controls/);
    });
  });
});

describe('desktop_click: the single-use snapshot act', () => {
  it('refuses a snapshot that is not live before sending anything', async () => {
    const pc = mockPc({});
    await withMockedPcChild(pc.adapter, async (m) => {
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: 'not-live', index: 1 });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /stale-snapshot/);
      assert.equal(pc.sent.length, 0);
    });
  });

  it('refuses a missing or blank snapshot argument before sending anything', async () => {
    const pc = mockPc({});
    await withMockedPcChild(pc.adapter, async (m) => {
      for (const args of [{ index: 1 }, { snapshot: '', index: 1 }, { snapshot: '   ', index: 1 }]) {
        const res = await toolNamed(m, 'desktop_click').fn(args);
        assert.equal(res.ok, false, JSON.stringify(args));
        assert.match(String(res.result), /snapshot/);
      }
      assert.equal(pc.sent.length, 0);
    });
  });

  it('refuses a corrupted record token before sending (defence in depth; the model never supplies a token)', async () => {
    const pc = mockPc({ controls_snapshot: snapshotResult() });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const rec = snapshotRegistry.get(SNAP_ID);
      rec.controls[0].token = 'not-a-token';
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1 });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /token/);
      assert.equal(pc.sent.filter((c) => c.cmd === 'controls_click').length, 0);
    });
  });

  it('a non-object controls_click reply is refused, not treated as a delivered click', async () => {
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: { ok: true, result: 'clicked maybe' },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1 });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /no usable result/);
    });
  });

  it('refuses an out-of-range index before sending anything', async () => {
    const pc = mockPc({ controls_snapshot: snapshotResult() });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 9 });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /index/);
      assert.equal(pc.sent.filter((c) => c.cmd === 'controls_click').length, 0);
    });
  });

  it('delegates controls_click with the PS index and token, then consumes the snapshot', async () => {
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: {
        ok: true,
        result: {
          clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 2, name: 'More', role: 'link',
          oracle: { name: 'invoke-side-effect', before: 'windows 1, children 2, fg 10, expand n/a', after: 'windows 2, children 2, fg 10, expand n/a', confirmed: true },
        },
      },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 2 });
      const clickCmd = pc.sent.find((c) => c.cmd === 'controls_click');
      assert.deepEqual(clickCmd, {
        cmd: 'controls_click', snapshot: SNAP_ID, index: 2, token: TOKEN_B, pid: 4242, hwnd: 123456,
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false, 'a confirmed UIA oracle is real evidence');
      assert.equal(res.evidence.oracle, 'ui-pattern-state');
      assert.match(res.evidence.observed, /invoke-side-effect/);
      assert.match(res.evidence.observed, /before .*after /);

      const again = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 2 });
      assert.equal(again.ok, false, 'one snapshot is consumed by a click');
      assert.match(String(again.result), /stale-snapshot/);
    });
  });

  it('an unconfirmed UIA oracle is unverified, never a verified click, and names the expect remedy', async () => {
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: {
        ok: true,
        result: {
          clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button',
          oracle: { name: 'invoke-side-effect', before: 'windows 1, children 2, fg 10, expand n/a', after: 'windows 1, children 2, fg 10, expand n/a', confirmed: false },
        },
      },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1 });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.equal(res.evidence, undefined);
      assert.match(res.reason, /did not change/);
      assert.match(res.reason, /expect/);
    });
  });

  it('an already-selected oracle says unverified, not verified: the click changed nothing observable', async () => {
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: {
        ok: true,
        result: {
          clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button',
          oracle: { name: 'is-selected', before: true, after: true, confirmed: true, alreadySelected: true },
        },
      },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1 });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true, 'an already-selected element is not proof the click changed anything');
      assert.equal(res.evidence, undefined);
      assert.match(res.reason, /already selected/);
    });
  });

  it('no oracle is unverified too — the call accepting the invoke is not proof the world changed', async () => {
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: {
        ok: true,
        result: { clicked: true, invoked: false, mechanism: 'toggle', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button' },
      },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1 });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.equal(res.evidence, undefined);
      assert.match(res.reason, /expect/);
    });
  });

  it('a PS refusal (stale snapshot / token mismatch / window changed) surfaces as ok:false', async () => {
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: { ok: false, error: 'token-mismatch: the token does not match control 1 in this snapshot. Call desktop_controls again.' },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1 });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /token-mismatch/);
    });
  });

  it('expect proves through OCR: matching text after the click is verified with the ocr oracle', async () => {
    let screenReads = 0;
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: {
        ok: true,
        result: {
          clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button',
          oracle: { name: 'invoke-side-effect', before: 'a', after: 'a', confirmed: false },
        },
      },
      screen_read_text: () => {
        screenReads++;
        return { ok: true, result: { text: screenReads === 1 ? 'Before' : 'Now playing: Zoom Zoom' } };
      },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1, expect: 'Zoom Zoom' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false);
      assert.equal(res.evidence.oracle, 'ocr');
      assert.equal(res.evidence.expected, 'Zoom Zoom');
      assert.match(res.evidence.observed, /Zoom Zoom/);
      assert.equal(screenReads, 2);
    });
  });

  it('expect that does not appear is unverified, even when the UIA oracle said confirmed', async () => {
    let screenReads = 0;
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: {
        ok: true,
        result: {
          clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button',
          oracle: { name: 'invoke-side-effect', before: 'a', after: 'b', confirmed: true },
        },
      },
      screen_read_text: () => {
        screenReads++;
        return { ok: true, result: { text: screenReads === 1 ? 'Before' : 'Something else changed' } };
      },
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1, expect: 'Video starts playing' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /did not appear/);
      assert.match(res.reason, /not checkable/, 'a description-expect is reported honestly');
    });
  });

  it('expect with an unreadable OCR read is unverified and says so', async () => {
    const pc = mockPc({
      controls_snapshot: snapshotResult(),
      controls_click: { ok: true, result: { clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button' } },
      screen_read_text: () => ({ ok: false, error: 'OCR unavailable' }),
    });
    await withMockedPcChild(pc.adapter, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1, expect: 'Zoom Zoom' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /could not be read/);
    });
  });
});

describe('desktop-pick forward gates', () => {
  it('input-target SHAPES resolves a live snapshot to the controls_click target and refuses an unknown one', () => {
    assert.equal(inputTarget.SHAPES.desktop_click({ snapshot: 'unknown' }), null);
    snapshotRegistry.record({
      id: SNAP_ID,
      window: { pid: 4242, hwnd: 123456, title: 'Demo' },
      controls: [{ number: 1, index: 1, token: TOKEN_A, role: 'button', name: 'Play', rect: { x: 0, y: 0, width: 1, height: 1 } }],
    });
    const shape = inputTarget.SHAPES.desktop_click({ snapshot: SNAP_ID });
    assert.deepEqual(shape, { cmd: 'controls_click', pid: 4242, hwnd: 123456 });
    assert.deepEqual(inputTarget.SHAPES.desktop_click({ snapshot: '  ' + SNAP_ID + '  ' }), shape,
      'a whitespace-padded snapshot id resolves the same way the effector trims it');
    assert.equal(inputTarget.FOCUS_FIRST.has('desktop_click'), true,
      'an approved desktop_click must bring its snapshot window forward before controls_click re-validates foreground');
  });

  it('prepareFor(desktop_click) asks pc-child about the snapshot window, and names desktop_controls when missing', async () => {
    const sent = [];
    const realPc = require('../adapters/pc-child');
    const origSend = realPc.sendCommand;
    realPc.sendCommand = async (cmd) => {
      sent.push(cmd);
      if (cmd.cmd === 'input_target') {
        return { ok: true, result: { windows: [{ role: 'the target window', kind: 'ordinary', pid: 4242, hwnd: 123456, process: 'notepad', title: 'Demo' }] } };
      }
      return { ok: true, result: {} };
    };
    try {
      snapshotRegistry.record({ id: SNAP_ID, window: { pid: 4242, hwnd: 123456, title: 'Demo' }, controls: [] });
      const res = await inputTarget.prepareFor('desktop_click')({ snapshot: SNAP_ID });
      assert.equal(res.resolved, true);
      assert.deepEqual(sent[0], { cmd: 'input_target', target: { cmd: 'controls_click', pid: 4242, hwnd: 123456 } });
      const missing = await inputTarget.prepareFor('desktop_click')({ snapshot: 'gone' });
      assert.equal(missing.resolved, false);
      assert.match(missing.reason, /desktop_controls/);
    } finally {
      realPc.sendCommand = origSend;
    }
  });

  it('tiers: desktop_controls is T0 and desktop_click is T3 like every other click tool', () => {
    assert.equal(TIER_TABLE.desktop_controls, 0);
    assert.equal(TIER_TABLE.desktop_click, 3);
  });

  it('operator-present trust: desktop_click is mapped as the pointer operation family, and stays T3', () => {
    const authority = require('../src/core/voice/operator-authority');
    assert.equal(authority.TOOL_OPERATION.desktop_click, 'pointer');
    assert.equal(TIER_TABLE.desktop_click, 3);
  });

  it('Live allowlist: both reachable, desktop_click ships with its read counterpart, and the gap guard fires without it', () => {
    assert.ok(liveTools.DEFAULT_ALLOWLIST.includes('desktop_controls'));
    assert.ok(liveTools.DEFAULT_ALLOWLIST.includes('desktop_click'));
    assert.deepEqual(liveTools.ACT_TOOL_READ_COUNTERPARTS.desktop_click, ['desktop_controls']);
    assert.deepEqual(liveTools.findMissingReadCounterparts(new Set(['desktop_click'])), [{
      tool: 'desktop_click', missing: ['desktop_controls'],
    }]);
    assert.deepEqual(liveTools.findMissingReadCounterparts(new Set(['desktop_click', 'desktop_controls'])), []);
  });

  it('claim categories and outcome-claimed tools both include desktop_click (derived gates)', () => {
    const clicking = claimCheck.CLAIM_CATEGORIES.find((c) => c.name === 'clicking');
    assert.ok(clicking.tools.includes('desktop_click'));
    assert.equal(voiceAgent._internal.OUTCOME_CLAIMED_TOOLS.desktop_click, true);
  });

  it('registerFromDesktopPick registers two tools, and desktop_click carries the input prepare/approvalFor', () => {
    withMockedPcChild(mockPc({}).adapter, (m) => {
      const hub = createEffectorHub({ bus: fakeBus(), config: {} });
      const wiring = m.registerFromDesktopPick(hub);
      assert.equal(wiring.count, 2);
      assert.equal(hub.count(), 2);
      const click = hub.get('desktop_click');
      assert.equal(typeof click.prepare, 'function');
      assert.equal(typeof click.approvalFor, 'function');
      const controls = hub.get('desktop_controls');
      assert.equal(controls.prepare, undefined, 'ADJACENT: a read tool is not input-gated');
    });
  });
});
