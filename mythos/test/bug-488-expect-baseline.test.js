'use strict';

// test/bug-488-expect-baseline.test.js — BUG-488 (release-gate H2, 2026-12-18).
//
// THE BUG. settleForChange returned kind:'expected' the moment the AFTER OCR
// read contained the expect text, without asking whether it was ALREADY there
// before the action. Executed proof from the gate: beforeText 'Settings Save',
// unchanged screen, expect 'Save' -> kind:'expected' and clickVerdict().verified
// true — a no-op click reported as proven. The same settle is shared by
// desktop_click, click_at and see_and_click. The cua_* path already refused it
// in cua-act-evidence.js (baseline-key check + pid-scoped read).
//
// THE FIX. One shared rule (ocr-text-match.js baselineContainsExpect) is applied
// inside settleForChange: an expect already in beforeText returns kind:'baseline'
// before any after-read is spent. Callers turn 'baseline' into an unverified
// reason. Where a target pid exists the OCR read is scoped to it:
//   - desktop_click: snapshot window pid (rec.window.pid) on both reads;
//   - see_and_click: existing optional pid on both reads;
//   - click_at: explicit scope decision — a raw coordinate click has no window
//     identity of its own, so it keeps the whole-desktop read when no pid is
//     given, and gains an OPTIONAL pid that scopes both reads when the caller
//     knows the window (same shape as see_and_click).
//
// MUTATION PROBES — run 2026-12-19 (each verified applied, run alone, reverted
// byte-exact, sha256-checked):
//   (a) see-and-click-settle.js baseline refusal `if (want && baselineContainsExpect(...))`
//       -> `if (false)` — 4 red.
//   (b) desktop_click drops the pid argument (`readScreenText(targetPid)` ->
//       `readScreenText()`) — 2 red.
//   (c) click_at scope drops pid (`const scope = {}`) — 1 red.
//   (d) ui-target.js clickVerdict 'baseline' branch -> `if (false)` — 2 red
//       (click_at baseline reason falls into the unchanged wording).
//   (e) ui-target.js seeAndClickUnverifiedReason baseline branch -> `if (false)`
//       — 1 red.
// Release-gate code audit (2026-12-19) widened-read probes, each restored sha256-exact:
//   (f) from-desktop-pick.js `if (cmd.pid !== undefined && (r.note || r.scope === 'screen'))`
//       -> `if (false)` — 1 red: desktop_click widened-read refusal.
//   (g) from-pc.js readScreenRegions widened check -> `if (false) return` — 2 red:
//       click_at + see_and_click widened-read refusals.
//   (h) cua-act-evidence.js defaultReadScreenText widened check -> `if (false)` — 1 red:
//       "a dead-pid widened screen read is refused" (test/cua-act-evidence.test.js).

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { settleForChange } = require('../src/core/effectors/see-and-click-settle');
const { baselineContainsExpect } = require('../src/core/effectors/ocr-text-match');
const snapshotRegistry = require('../src/core/effectors/desktop-snapshot');

const FROM_PICK_PATH = path.resolve(__dirname, '../src/core/effectors/from-desktop-pick.js');
const FROM_PC_PATH = path.resolve(__dirname, '../src/core/effectors/from-pc.js');
const PC_CHILD_PATH = require.resolve('../adapters/pc-child');

const TOKEN_A = 'a'.repeat(64);
const SNAP_ID = '1'.repeat(32);

const originalRequire = Module.prototype.require;
function withMockedPickPc(mock, fn) {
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

function snapshotResult() {
  return {
    ok: true,
    result: {
      snapshot: SNAP_ID,
      window: { pid: 4242, hwnd: 123456, title: 'Demo - Notepad' },
      controls: [
        { index: 1, token: TOKEN_A, role: 'button', name: 'Play', rect: { x: 100, y: 100, width: 80, height: 30 } },
      ],
      count: 1, visited: 3, truncated: false, limitedBy: null, ttlMs: 20000,
    },
  };
}

function toolNamed(mod, name) {
  const t = mod.TOOLS.find((x) => x.name === name);
  assert.ok(t, 'expected a tool named ' + name + ' in from-desktop-pick.js TOOLS');
  return t;
}

beforeEach(() => snapshotRegistry.clear());

// Stub pc-child for from-pc.js (Module._load intercept, same pattern as
// see-and-click.test.js). Records every command sent on the wire.
function withStubbedPcChild(script, run) {
  const calls = [];
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    const resolved = (() => { try { return require.resolve(request, { paths: [parent.path] }); } catch { return null; } })();
    if (resolved === PC_CHILD_PATH) {
      return {
        getStatus: () => ({ state: 'ONLINE' }),
        sendCommand: async (cmd) => {
          calls.push(cmd);
          const reply = script(cmd, calls.length);
          if (reply === undefined) return { ok: true, result: {} };
          return reply;
        },
      };
    }
    return original.apply(this, arguments);
  };
  try {
    delete require.cache[FROM_PC_PATH];
    const fromPc = require(FROM_PC_PATH);
    return run(fromPc, calls);
  } finally {
    Module._load = original;
    delete require.cache[FROM_PC_PATH];
  }
}

const asOcr = (regions) => ({
  ok: true,
  result: { text: regions.map((r) => r.text).join('\n'), lineCount: regions.length, regions },
});

const WHATSAPP = [
  { text: 'Search or start a new chat', x: 40, y: 90, width: 300, height: 22 },
  { text: 'Mousumi', x: 60, y: 180, width: 120, height: 26 },
];

describe('BUG-488 — baselineContainsExpect (shared rule)', () => {
  it('finds the normalized expect key inside the baseline text', () => {
    assert.equal(baselineContainsExpect('Settings Save', 'Save'), 'save');
    assert.equal(baselineContainsExpect('Settings Save', '  settings   save '), 'settings save');
    assert.equal(baselineContainsExpect('Settings', 'Save'), '', 'absent text is not a baseline hit');
    assert.equal(baselineContainsExpect('', 'Save'), '');
    assert.equal(baselineContainsExpect(null, 'Save'), '');
  });

  it('adjacent: a non-comparable expect (non-ASCII) is never treated as a baseline hit', () => {
    assert.equal(baselineContainsExpect('Café', 'Café'), '', 'expectProblem refuses non-ASCII; caller reports it not checkable');
  });
});

describe('BUG-488 — settleForChange refuses an expect already in the baseline', () => {
  it('returns baseline without spending a single after-read', async () => {
    let reads = 0;
    const res = await settleForChange({
      read: async () => { reads += 1; return { ok: true, text: 'Settings Save' }; },
      beforeText: 'Settings Save',
      expect: 'Save',
    });
    assert.equal(res.kind, 'baseline');
    assert.equal(reads, 0, 'the refusal short-circuits before any after-read');
  });

  it('adjacent: an expect absent from the baseline still polls and can return expected', async () => {
    let reads = 0;
    const res = await settleForChange({
      read: async () => { reads += 1; return { ok: true, text: 'Settings Save' }; },
      beforeText: 'Settings',
      expect: 'Save',
      attempts: 1,
    });
    assert.equal(res.kind, 'expected');
    assert.equal(reads, 1);
  });

  it('adjacent: a non-comparable expect follows the old no-oracle path, not baseline', async () => {
    const res = await settleForChange({
      read: async () => ({ ok: true, text: 'Café' }),
      beforeText: 'Café',
      expect: 'Café',
      attempts: 1,
    });
    assert.equal(res.kind, 'unchanged');
  });
});

describe('BUG-488 — desktop_click', () => {
  it('a no-op click with the expect text already on screen is unverified, not verified', async () => {
    const screenReads = [];
    const pc = {
      getStatus: () => ({ state: 'ONLINE', hint: null }),
      sendCommand: async (cmd) => {
        if (cmd.cmd === 'controls_snapshot') return snapshotResult();
        if (cmd.cmd === 'controls_click') {
          return { ok: true, result: { clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button' } };
        }
        if (cmd.cmd === 'screen_read_text') {
          screenReads.push(cmd);
          return { ok: true, result: { text: 'Settings Save' } };
        }
        return { ok: true, result: {} };
      },
    };
    await withMockedPickPc(pc.adapter || pc, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1, expect: 'Save' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true, 'the click was delivered but the expect proves nothing');
      assert.match(String(res.reason), /already on screen beforehand/);
      assert.equal(screenReads.length, 1, 'only the baseline read; no after-read is spent on a refused expect');
      assert.equal(screenReads[0].pid, 4242, 'desktop_click scopes both OCR reads to the snapshot window pid');
    });
  });

  it('adjacent: an expect that really appears afterwards is verified with pid-scoped before and after reads', async () => {
    const screenReads = [];
    let n = 0;
    const pc = {
      getStatus: () => ({ state: 'ONLINE', hint: null }),
      sendCommand: async (cmd) => {
        if (cmd.cmd === 'controls_snapshot') return snapshotResult();
        if (cmd.cmd === 'controls_click') {
          return { ok: true, result: { clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button' } };
        }
        if (cmd.cmd === 'screen_read_text') {
          screenReads.push(cmd);
          n += 1;
          return { ok: true, result: { text: n === 1 ? 'Settings menu' : 'Now playing: Zoom Zoom' } };
        }
        return { ok: true, result: {} };
      },
    };
    await withMockedPickPc(pc.adapter || pc, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1, expect: 'Zoom Zoom' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false);
      assert.equal(res.evidence.oracle, 'ocr');
      assert.equal(screenReads.length, 2);
      assert.deepEqual(screenReads.map((c) => c.pid), [4242, 4242], 'baseline and settle reads both carry the snapshot pid');
    });
  });

  it('a dead-pid read that widens to the whole screen is refused, not used to verify', async () => {
    // Release-gate code audit finding (2026-12-19, MEDIUM, fixed): screen_read_text
    // WIDENS a dead pid to the whole desktop (BUG-126: scope='screen' + note).
    // Using that text as the settle read could match the HUD/another window and
    // falsely verify; it must become an unreadable settle (unverified).
    let reads = 0;
    const pc = {
      getStatus: () => ({ state: 'ONLINE', hint: null }),
      sendCommand: async (cmd) => {
        if (cmd.cmd === 'controls_snapshot') return snapshotResult();
        if (cmd.cmd === 'controls_click') {
          return { ok: true, result: { clicked: true, invoked: true, mechanism: 'invoke', snapshot: SNAP_ID, index: 1, name: 'Play', role: 'button' } };
        }
        if (cmd.cmd === 'screen_read_text') {
          reads += 1;
          if (reads === 1) return { ok: true, result: { text: 'Settings menu', scope: 'window' } };
          return { ok: true, result: { text: 'Settings Save', scope: 'screen', note: 'PID 4242 no longer exists, so I could not read that window.' } };
        }
        return { ok: true, result: {} };
      },
    };
    await withMockedPickPc(pc, async (m) => {
      await toolNamed(m, 'desktop_controls').fn({});
      const res = await toolNamed(m, 'desktop_click').fn({ snapshot: SNAP_ID, index: 1, expect: 'Save' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true, 'a widened whole-screen after-read must not verify the click');
      assert.match(String(res.reason), /could not be re-read/);
    });
  });
});

describe('BUG-488 — click_at', () => {
  it('a no-op click with the expect text already on screen is unverified, not verified', async () => {
    let screenReads = 0;
    await withStubbedPcChild((cmd) => {
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
      if (cmd.cmd === 'screen_read_text') {
        screenReads += 1;
        return { ok: true, result: { text: 'Settings Save', regions: [{ text: 'Settings Save', x: 0, y: 0, width: 100, height: 20 }] } };
      }
      return undefined;
    }, async (fromPc) => {
      const out = await fromPc.click_at({ x: 10, y: 20, expect: 'Save' });
      assert.equal(out.ok, true);
      assert.equal(out.unverified, true, 'a no-op click must not be reported verified');
      assert.match(String(out.reason), /already on screen beforehand/);
      assert.equal(screenReads, 1, 'baseline read only — no after-read spent on a refused expect');
    });
  });

  it('optional pid scopes both OCR reads; omitting it keeps the whole-desktop default', async () => {
    const reads = [];
    await withStubbedPcChild((cmd) => {
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
      if (cmd.cmd === 'screen_read_text') {
        reads.push(cmd);
        return { ok: true, result: { text: reads.length === 1 ? 'before' : 'now playing the video', regions: [] } };
      }
      return undefined;
    }, async (fromPc) => {
      const scoped = await fromPc.click_at({ x: 10, y: 20, expect: 'now playing', pid: 5150 });
      assert.equal(scoped.ok, true);
      assert.equal(scoped.unverified, false);
      assert.deepEqual(reads.map((c) => c.pid), [5150, 5150], 'both reads carry the caller-supplied pid');
    });

    const unscoped = [];
    await withStubbedPcChild((cmd) => {
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
      if (cmd.cmd === 'screen_read_text') {
        unscoped.push(cmd);
        return { ok: true, result: { text: unscoped.length === 1 ? 'before' : 'now playing the video', regions: [] } };
      }
      return undefined;
    }, async (fromPc) => {
      const out = await fromPc.click_at({ x: 10, y: 20, expect: 'now playing' });
      assert.equal(out.ok, true);
      assert.equal(out.unverified, false);
      assert.deepEqual(unscoped.map((c) => Object.prototype.hasOwnProperty.call(c, 'pid')), [false, false],
        'no pid given -> whole-desktop read (documented scope decision)');
    });
  });

  it('a dead-pid read that widens to the whole screen is refused, not used to verify', async () => {
    let reads = 0;
    await withStubbedPcChild((cmd) => {
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
      if (cmd.cmd === 'screen_read_text') {
        reads += 1;
        if (reads === 1) return { ok: true, result: { text: 'Settings menu', scope: 'window', regions: [] } };
        return { ok: true, result: { text: 'Settings Save', scope: 'screen', note: 'PID 5150 no longer exists', regions: [] } };
      }
      return undefined;
    }, async (fromPc) => {
      const out = await fromPc.click_at({ x: 10, y: 20, expect: 'Save', pid: 5150 });
      assert.equal(out.ok, true);
      assert.equal(out.unverified, true, 'a widened whole-screen after-read must not verify the click');
      assert.match(String(out.reason), /could not be re-read/);
    });
  });
});

describe('BUG-488 — see_and_click', () => {
  it('a click whose expect text is already on screen is unverified, not confirmed', async () => {
    let screenReads = 0;
    await withStubbedPcChild((cmd) => {
      if (cmd.cmd === 'screen_read_text') {
        screenReads += 1;
        return asOcr(WHATSAPP.concat([{ text: 'Type a message to Mousumi', x: 300, y: 700, width: 260, height: 24 }]));
      }
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
      return undefined;
    }, async (fromPc) => {
      const res = await fromPc.see_and_click({ text: 'Mousumi', expect: 'Type a message to Mousumi' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true, 'the click was delivered, but the expect was already there');
      assert.match(String(res.reason), /already on screen beforehand/);
      assert.equal(res.result && res.result.confirmed, undefined, 'never returns the confirmed marker for pre-existing text');
      assert.equal(screenReads, 1, 'baseline read only');
    });
  });

  it('adjacent: the expect appearing only after the click is still confirmed, and pid scopes both reads', async () => {
    const reads = [];
    let count = 0;
    await withStubbedPcChild((cmd) => {
      if (cmd.cmd === 'screen_read_text') {
        reads.push(cmd);
        count += 1;
        return count === 1
          ? asOcr(WHATSAPP)
          : asOcr([{ text: 'Type a message to Mousumi', x: 300, y: 700, width: 260, height: 24 }]);
      }
      if (cmd.cmd === 'click_at') return { ok: true, result: {} };
      return undefined;
    }, async (fromPc) => {
      const res = await fromPc.see_and_click({ text: 'Mousumi', expect: 'Type a message to Mousumi', pid: 777 });
      assert.equal(res.ok, true);
      assert.equal(res.result.confirmed, 'Type a message to Mousumi');
      assert.equal(res.result.evidence, 'ocr');
      assert.deepEqual(reads.map((c) => c.pid), [777, 777], 'baseline and settle reads both carry the target pid');
    });
  });

  it('a dead-pid read that widens to the whole screen is refused, not used to verify', async () => {
    let reads = 0;
    const afterRegions = WHATSAPP.concat([{ text: 'Type a message to Mousumi', x: 300, y: 700, width: 260, height: 24 }]);
    await withStubbedPcChild((cmd) => {
      if (cmd.cmd === 'focus_window') return { ok: true, result: {} };
      if (cmd.cmd === 'screen_read_text') {
        reads += 1;
        if (reads === 1) return asOcr(WHATSAPP);
        return { ok: true, result: { text: afterRegions.map((r) => r.text).join('\n'), regions: afterRegions, scope: 'screen', note: 'PID 777 no longer exists' } };
      }
      if (cmd.cmd === 'click_at') return { ok: true, result: {} };
      return undefined;
    }, async (fromPc) => {
      const res = await fromPc.see_and_click({ text: 'Mousumi', expect: 'Type a message to Mousumi', pid: 777 });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true, 'a widened whole-screen after-read must not confirm the click');
      assert.match(String(res.reason), /could not be re-read/);
      assert.equal(res.result && res.result.confirmed, undefined);
    });
  });
});
