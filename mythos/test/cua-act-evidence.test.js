'use strict';

// test/cua-act-evidence.test.js — Slice 4 (2026-12-18): the one honest action
// loop for cua_* input acts.
//
// THE CONTRACT. A delivered cua act must never be a bare ok:true. Either a real
// oracle verified it (set_value/type_text read-back, or OCR `expect`) or it is
// evidence.unverified with a reason. A refusal/failure stays a failure and is
// never turned into "unverified". `expect` is opt-in: no expect means no OCR
// read, and the driver never receives the expect field.
//
// TWO LAYERS. The unit describe drives createCuaActEvidence directly with
// injected settle/screen-read functions (no desktop, no timers). The
// integration describe drives the real TOOLS entries in from-cua.js with both
// the cua-driver adapter and pc-child stubbed at the require boundary — the
// real settleForChange loop runs, including one full 3-attempt miss.
//
// MUTATION PROBES — run 2026-12-18 on branch feat/cua-action-loop with
// .cache/slice4/mutate.js (exact single replacement asserted + sha256 diffed,
// named file run, restored byte-exact):
//   N1 cua-act-evidence.js `if (v.verified) {` -> `if (false) {` -> 3 red:
//      the unit expected-verifies test + both integration expect-verifies tests
//      (cua_click, cua_scroll); 12 stayed green.
//   N2 cua-act-evidence.js the bare-ok unverified return -> `return res;` ->
//      2 red: "a delivered bare ok becomes unverified ..." and integration
//      "cua_click with no expect returns unverified ...".
//   N3 cua-act-evidence.js read-back short-circuit `if (res.unverified === false
//      && res.evidence) return res;` -> `if (false) return res;` -> 1 red:
//      "a read-back verified result is returned untouched ...".
//   N4 from-cua.js `fn: cuaActs.wrap(cua_click, 'cua_click')` -> `fn: cua_click`
//      -> 4 red: every integration test that goes through cua_click; the
//      pointer expect test stayed green (pointer wrapping independent).
//   N5 cua-act-evidence.js `if (!before || !before.ok) {` -> `if (false) {` ->
//      2 red: unit "baseline read fails" + integration "pc-child OFFLINE turns
//      expect into an honest unverified"; the rest stayed green.
//   P2 sweep, 2026-12-18 (preflight branch rows, .cache/slice4/p2-probes.js),
//   all red on this file and restored byte-exact:
//   E33 pc-child-unavailable return -> `throw err;` -> 1 red (require failure test).
//   E37 `if (!st || st.state !== 'ONLINE') {` -> `if (false) {` -> 2 red
//      (OFFLINE unit + integration; sendCommand would be called).
//   E43 `if (!resp || !resp.ok) return ...` -> `if (false) return ...` -> 1 red
//      (screen_read_text refusal test).
//   E45 sendCommand catch return -> `throw err;` -> 1 red (throwing sendCommand test).
//   E53/56/60 verdict branches -> `if (false)` -> 3/1/1 red (expected, changed,
//      unreadable wording tests).
//   E80 refusal early return -> `if (false) return res;` -> 1 red (refusal identity).
//   E86 read-back short-circuit -> `if (false) return res;` -> 1 red.
//   E88 `if (want) {` -> `if (false) {` -> 12 red (all expect tests).
//   E89 baseline guard -> `if (false) {` -> 4 red.
//   E103 `if (v.verified) {` -> `if (false) {` -> 3 red.
//   E114 own-wording return -> `if (false) return res;` -> 1 red.
// Reviewer-fix probes, 2026-12-18 (.cache/slice4/p2-probes2.js), all red on
// this file and restored byte-exact:
//   R47 pid pass `if (Number.isInteger(n) && n > 0) cmd.pid = n;` -> `if (false)`
//      -> 2 red: "passes pid to screen_read_text when given..." + integration
//      "cua_click with expect proves the click by OCR..." (pid assertions).
//   R109 baseline-already-visible check -> `if (false) {` -> 1 red: "expect
//      already visible BEFORE the action is not proof".
//   Rprior priorReason condition -> `return (false)` -> 2 red: "a failed baseline
//      read keeps the act's own unverified reason in front" + "an act that
//      already said unverified keeps that reason in front".
// See the block at the bottom of this file for the full transcript.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { createCuaActEvidence } = require('../src/core/effectors/cua-act-evidence');

const FROM_CUA_PATH = path.resolve(__dirname, '../src/core/effectors/from-cua.js');

const originalRequire = Module.prototype.require;

function mcpOk(structuredContent) {
  return { content: [], structuredContent: structuredContent || {}, isError: false };
}

function toolNamed(mod, name) {
  const t = mod.TOOLS.find((x) => x.name === name);
  assert.ok(t, 'expected a tool named ' + name);
  return t;
}

// The hook stays installed across awaits because the pc-child require inside
// cua-act-evidence is lazy (at call time, not module load).
async function withMockedCua(driverMock, pcMock, fn) {
  Module.prototype.require = function (id) {
    if (id === '../../../adapters/cua-driver') return driverMock;
    if (id === '../../../adapters/pc-child') return pcMock;
    return originalRequire.apply(this, arguments);
  };
  delete require.cache[FROM_CUA_PATH];
  try {
    const mod = require(FROM_CUA_PATH);
    return await fn(mod);
  } finally {
    Module.prototype.require = originalRequire;
    delete require.cache[FROM_CUA_PATH];
  }
}

function pcScreen(texts) {
  const calls = [];
  let i = 0;
  return {
    calls,
    adapter: {
      getStatus: () => ({ state: 'ONLINE', hint: null }),
      sendCommand: async (cmd) => {
        calls.push(cmd);
        if (cmd.cmd === 'screen_read_text') {
          const text = Array.isArray(texts) ? texts[Math.min(i++, texts.length - 1)] : texts;
          return { ok: true, result: { text } };
        }
        return { ok: true, result: {} };
      },
    },
  };
}

describe('cua-act-evidence — the unit contract (injected collaborators)', () => {
  function harness({ settleKind, settleCalls, screenSeq, fnResult }) {
    const reads = [];
    const settles = settleCalls || [];
    let idx = 0;
    const seq = screenSeq || [{ ok: true, text: 'before' }, { ok: true, text: 'after' }];
    const act = createCuaActEvidence({
      settleForChange: async (opts) => {
        settles.push(opts);
        return { kind: settleKind || 'expected', attempts: 2 };
      },
      readScreenText: async () => {
        reads.push(true);
        return seq[Math.min(idx++, seq.length - 1)];
      },
    });
    const wrapped = act.wrap(async () => fnResult || { ok: true, result: { delivered: true } }, 'cua_press_key');
    return { wrapped, reads, settles };
  }

  it('a delivered bare ok becomes unverified with a reason naming the tool and expect', async () => {
    const h = harness({});
    const res = await h.wrapped({ pid: 1, key: 'escape' });
    assert.equal(res.ok, true);
    assert.equal(res.unverified, true);
    assert.match(res.reason, /cua_press_key/);
    assert.match(res.reason, /nothing here reads back/);
    assert.match(res.reason, /expect/);
    assert.equal(h.reads.length, 0, 'no expect means no screen read');
  });

  it('an act\'s own unverified wording is preserved when no expect was given', async () => {
    const raw = { ok: true, unverified: true, reason: 'scrolled down in pid 1 — the driver accepted the request, but nothing here reads back what it did' };
    const h = harness({ fnResult: raw });
    const res = await h.wrapped({ pid: 1, direction: 'down' });
    assert.equal(res, raw, 'the existing pointer-act sentence must not be rewritten');
    assert.equal(h.reads.length, 0);
  });

  it('a read-back verified result is returned untouched and never runs the OCR settle', async () => {
    const raw = { ok: true, unverified: false, evidence: { oracle: 'read-back', observed: 'element 3 now reads "hi"' }, result: {} };
    const h = harness({ fnResult: raw });
    const res = await h.wrapped({ pid: 1, value: 'hi', expect: 'hi' });
    assert.equal(res, raw);
    assert.equal(h.settles.length, 0, 'the read-back already proved it');
  });

  it('a refusal/failure is returned unchanged and never becomes unverified', async () => {
    const refusal = { ok: false, result: 'cua_press_key requires pid' };
    const h = harness({ fnResult: refusal });
    const res = await h.wrapped({ key: 'escape', expect: 'anything' });
    assert.equal(res, refusal);
    assert.equal(res.unverified, undefined);
    assert.equal(h.settles.length, 0, 'a refused action has no effect to verify');
  });

  it('expect that is on screen afterwards is verified with the ocr oracle and attempts', async () => {
    const h = harness({
      settleKind: 'expected',
      screenSeq: [{ ok: true, text: 'before' }, { ok: true, text: 'Now watching: Zoom Zoom' }],
    });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Now watching' });
    assert.equal(res.ok, true);
    assert.equal(res.unverified, false);
    assert.equal(res.evidence.oracle, 'ocr');
    assert.equal(res.evidence.expected, 'Now watching');
    assert.match(res.evidence.observed, /on screen after press key/);
    assert.equal(res.result.attempts, 2);
    assert.equal(h.settles.length, 1);
    assert.equal(h.settles[0].expect, 'Now watching');
    assert.equal(h.settles[0].beforeText, 'before');
  });

  it('expect whose baseline read fails is unverified, and no settle runs', async () => {
    const h = harness({ screenSeq: [{ ok: false, error: 'PC automation is OFFLINE' }] });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Done' });
    assert.equal(res.ok, true);
    assert.equal(res.unverified, true);
    assert.match(res.reason, /could not be read beforehand/);
    assert.equal(h.settles.length, 0);
  });

  it('a failed baseline read keeps the act\'s own unverified reason in front (reviewer finding 3)', async () => {
    const h = harness({
      screenSeq: [{ ok: false, error: 'PC automation is OFFLINE' }],
      fnResult: { ok: true, unverified: true, reason: 'typed "hi" — the driver could not confirm it (verify=unreadable)' },
    });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Done' });
    assert.equal(res.unverified, true);
    assert.match(res.reason, /^typed "hi" — the driver could not confirm it/);
    assert.match(res.reason, /could not be read beforehand/);
    assert.equal(h.settles.length, 0);
  });

  it('expect already visible BEFORE the action is not proof (reviewer finding 1)', async () => {
    // before and after both contain the expected word: a dead click must not be
    // verified by text that was already on screen — and the settle is not even run.
    const h = harness({
      settleKind: 'expected',
      screenSeq: [{ ok: true, text: 'Play' }, { ok: true, text: 'Play' }],
    });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Play' });
    assert.equal(res.ok, true);
    assert.equal(res.unverified, true);
    assert.match(res.reason, /already on screen beforehand/);
    assert.equal(h.settles.length, 0, 'the baseline check short-circuits before settleForChange');
  });

  it('the scoped screen read passes the act\'s pid to readScreenText (reviewer finding 2)', async () => {
    const pids = [];
    const act = createCuaActEvidence({
      settleForChange: async (opts) => {
        assert.equal(opts.beforeText, 'Idle');
        const after = await opts.read();
        assert.equal(after.text, 'Now watching');
        return { kind: 'expected', attempts: 1 };
      },
      readScreenText: async (pid) => {
        pids.push(pid);
        return { ok: true, text: pid === 77 && pids.length > 1 ? 'Now watching' : 'Idle' };
      },
    });
    const wrapped = act.wrap(async () => ({ ok: true, result: {} }), 'cua_click');
    const res = await wrapped({ pid: 77, expect: 'Now watching' });
    assert.equal(res.unverified, false);
    assert.deepEqual(pids, [77, 77], 'both the baseline and the settle re-read must carry the act pid');
  });

  it('an unchanged screen with a description-style expect says it was not checkable', async () => {
    const h = harness({ settleKind: 'unchanged' });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Video starts playing' });
    assert.equal(res.unverified, true);
    assert.match(res.reason, /reads exactly the same/);
    assert.match(res.reason, /reads like a description/);
  });

  it('a changed screen that does not contain expect is unverified naming the mismatch', async () => {
    const h = harness({ settleKind: 'changed' });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Saved' });
    assert.equal(res.unverified, true);
    assert.match(res.reason, /did not appear/);
    assert.match(res.reason, /"Saved"/);
  });

  it('an unreadable after-read is unverified, distinct from unchanged', async () => {
    const h = harness({ settleKind: 'unreadable' });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Saved' });
    assert.equal(res.unverified, true);
    assert.match(res.reason, /could not be re-read/);
  });

  it('an act that already said unverified keeps that reason in front of the expect verdict', async () => {
    const h = harness({
      settleKind: 'unchanged',
      fnResult: { ok: true, unverified: true, reason: 'typed "hi" — the driver could not confirm it (verify=unreadable)' },
    });
    const res = await h.wrapped({ pid: 1, key: 'return', expect: 'Saved' });
    assert.equal(res.unverified, true);
    assert.match(res.reason, /^typed "hi" — the driver could not confirm it/);
    assert.match(res.reason, /reads exactly the same/);
  });
});

describe('cua-act-evidence — the default screen read (pc-child) error paths', () => {
  // The default readScreenText is exercised only when the factory is built
  // without an injected reader. A require-time stub lets us drive its four
  // failure branches without a desktop.
  function withPcRequire(behavior, fn) {
    Module.prototype.require = function (id) {
      if (id === '../../../adapters/pc-child') {
        if (behavior === 'throw') throw new Error('pc-child module failed to load');
        return behavior;
      }
      return originalRequire.apply(this, arguments);
    };
    return Promise.resolve().then(fn).finally(() => { Module.prototype.require = originalRequire; });
  }

  function defaultAct(settleCalls) {
    return createCuaActEvidence({
      evidence: require('../src/core/effectors/evidence'),
      settleForChange: async () => { settleCalls.push(true); return { kind: 'expected', attempts: 1 }; },
    });
  }

  it('a pc-child require failure is an honest unverified before-read failure, never a crash', async () => {
    const settles = [];
    await withPcRequire('throw', async () => {
      const act = defaultAct(settles);
      const wrapped = act.wrap(async () => ({ ok: true, result: {} }), 'cua_press_key');
      const res = await wrapped({ pid: 1, key: 'escape', expect: 'Saved' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /could not be read beforehand/);
      assert.equal(settles.length, 0);
      const direct = await act.readScreenText();
      assert.equal(direct.ok, false);
      assert.match(direct.error, /pc-child is unavailable/);
    });
  });

  it('pc-child OFFLINE is reported as OFFLINE and sendCommand is never called', async () => {
    let sent = 0;
    const mock = { getStatus: () => ({ state: 'OFFLINE', hint: 'no pc-child' }), sendCommand: async () => { sent++; return { ok: true, result: { text: 'x' } }; } };
    await withPcRequire(mock, async () => {
      const act = defaultAct([]);
      const r = await act.readScreenText();
      assert.equal(r.ok, false);
      assert.match(r.error, /PC automation is OFFLINE/);
      assert.equal(sent, 0, 'an OFFLINE adapter must not be asked to run a command');
    });
  });

  it('a screen_read_text refusal (ok:false) surfaces its reason and runs no settle', async () => {
    const settles = [];
    const mock = { getStatus: () => ({ state: 'ONLINE' }), sendCommand: async () => ({ ok: false, error: 'OCR language pack missing' }) };
    await withPcRequire(mock, async () => {
      const act = defaultAct(settles);
      const wrapped = act.wrap(async () => ({ ok: true, result: {} }), 'cua_press_key');
      const res = await wrapped({ pid: 1, key: 'escape', expect: 'Saved' });
      assert.equal(res.unverified, true);
      assert.match(res.reason, /could not be read beforehand/);
      assert.equal(settles.length, 0);
      const direct = await act.readScreenText();
      assert.equal(direct.ok, false);
      assert.match(direct.error, /OCR language pack missing/);
    });
  });

  it('a throwing sendCommand is caught as an unverified before-read failure', async () => {
    const mock = { getStatus: () => ({ state: 'ONLINE' }), sendCommand: async () => { throw new Error('pipe died'); } };
    await withPcRequire(mock, async () => {
      const act = defaultAct([]);
      const r = await act.readScreenText();
      assert.equal(r.ok, false);
      assert.match(r.error, /pipe died/);
    });
  });

  it('passes pid to screen_read_text when given and omits it otherwise', async () => {
    const sent = [];
    const mock = { getStatus: () => ({ state: 'ONLINE' }), sendCommand: async (cmd) => { sent.push(cmd); return { ok: true, result: { text: 'x' } }; } };
    await withPcRequire(mock, async () => {
      const act = defaultAct([]);
      const r1 = await act.readScreenText(4242);
      assert.equal(r1.ok, true);
      assert.equal(sent[0].cmd, 'screen_read_text');
      assert.equal(sent[0].pid, 4242);
      await act.readScreenText();
      assert.equal(Object.hasOwn(sent[1], 'pid'), false, 'no pid means the whole-desktop read');
    });
  });
});

describe('cua-act-evidence — wired through from-cua.js (mocked driver + pc-child)', () => {
  const driverOk = (calls) => ({
    getStatus: () => ({ state: 'ONLINE' }),
    invoke: async (tool, args) => {
      calls.push({ tool, args });
      if (tool === 'get_window_state') return { ok: true, result: mcpOk({ elements: [] }) };
      if (tool === 'list_windows') return { ok: true, result: mcpOk({ windows: [{ pid: 4242, window_id: 'w-1', title: 'T' }] }) };
      return { ok: true, result: mcpOk({}) };
    },
  });

  it('cua_click with no expect returns unverified (never a bare ok) and reads no screen', async () => {
    const calls = [];
    const pc = pcScreen(['before', 'after']);
    await withMockedCua(driverOk(calls), pc.adapter, async (mod) => {
      const res = await toolNamed(mod, 'cua_click').fn({ pid: 4242, window_id: 'w-1', element_index: 7 });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /cua_click/);
      assert.match(res.reason, /nothing here reads back/);
      assert.equal(pc.calls.filter((c) => c.cmd === 'screen_read_text').length, 0,
        'without expect there is no reason to pay for OCR');
      assert.equal(calls.filter((c) => c.tool === 'click').length, 1);
    });
  });

  it('a dead-pid widened screen read is refused (never used as settle evidence)', async () => {
    // Release-gate code audit finding (2026-12-19, MEDIUM, fixed): a dead pid
    // widens screen_read_text to the whole desktop (scope='screen' + note). The
    // default reader must surface that as a failed read so a HUD/other-window
    // match cannot verify the act.
    const calls = [];
    const pc = {
      calls: [],
      adapter: {
        getStatus: () => ({ state: 'ONLINE', hint: null }),
        sendCommand: async (cmd) => {
          pc.calls.push(cmd);
          if (cmd.cmd === 'screen_read_text') {
            return { ok: true, result: { text: 'HUD says Now watching', scope: 'screen', note: 'PID 4242 no longer exists, so I could not read that window.' } };
          }
          return { ok: true, result: {} };
        },
      },
    };
    await withMockedCua(driverOk(calls), pc.adapter, async (mod) => {
      const res = await toolNamed(mod, 'cua_click').fn({ pid: 4242, window_id: 'w-1', element_index: 7, expect: 'Now watching' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(String(res.reason), /could not be read beforehand/);
      assert.equal(pc.calls.filter((c) => c.cmd === 'screen_read_text').length, 1, 'baseline refused -> no settle read');
    });
  });

  it('cua_click with expect proves the click by OCR, and never forwards expect to the driver', async () => {
    const calls = [];
    const pc = pcScreen(['Idle', 'Now watching: Zoom Zoom']);
    await withMockedCua(driverOk(calls), pc.adapter, async (mod) => {
      const res = await toolNamed(mod, 'cua_click').fn({
        pid: 4242, window_id: 'w-1', element_index: 7, expect: 'Now watching',
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false);
      assert.equal(res.evidence.oracle, 'ocr');
      assert.match(res.evidence.observed, /Now watching/);
      const click = calls.find((c) => c.tool === 'click');
      assert.ok(click, 'the click must still be delivered');
      assert.equal(Object.hasOwn(click.args, 'expect'), false, 'expect is ours, not a driver field');
      const reads = pc.calls.filter((c) => c.cmd === 'screen_read_text');
      assert.equal(reads.length, 2);
      assert.ok(reads.every((c) => c.pid === 4242), 'both OCR reads are scoped to the act pid');
    });
  });

  it('a pointer act (cua_scroll) with expect is also verified by OCR, and expect never reaches the driver', async () => {
    const calls = [];
    const pc = pcScreen(['Top of page', 'Bottom of page']);
    await withMockedCua(driverOk(calls), pc.adapter, async (mod) => {
      const res = await toolNamed(mod, 'cua_scroll').fn({
        pid: 4242, direction: 'down', expect: 'Bottom of page',
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false);
      assert.equal(res.evidence.oracle, 'ocr');
      const scroll = calls.find((c) => c.tool === 'scroll');
      assert.equal(Object.hasOwn(scroll.args, 'expect'), false);
      assert.equal(scroll.args.direction, 'down');
    });
  });

  it('cua_click with a missing expect stays unverified through the real settle loop', async () => {
    const calls = [];
    const pc = pcScreen(['Same screen']);
    await withMockedCua(driverOk(calls), pc.adapter, async (mod) => {
      const res = await toolNamed(mod, 'cua_click').fn({
        pid: 4242, window_id: 'w-1', element_index: 7, expect: 'Never appears',
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /reads exactly the same/);
      assert.equal(res.result.attempts, 3, 'the real settle loop polled three times');
    });
  });

  it('pc-child OFFLINE turns expect into an honest unverified rather than a crash', async () => {
    const calls = [];
    const sent = [];
    const pc = { adapter: { getStatus: () => ({ state: 'OFFLINE', hint: 'no pc-child' }), sendCommand: async (cmd) => { sent.push(cmd); throw new Error('must not be called'); } } };
    await withMockedCua(driverOk(calls), pc.adapter, async (mod) => {
      const res = await toolNamed(mod, 'cua_click').fn({
        pid: 4242, window_id: 'w-1', element_index: 7, expect: 'Now watching',
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /could not be read beforehand/);
      assert.equal(sent.length, 0, 'OFFLINE means no screen_read_text command is sent');
      assert.equal(calls.filter((c) => c.tool === 'click').length, 1, 'the click itself was still delivered');
    });
  });
});
