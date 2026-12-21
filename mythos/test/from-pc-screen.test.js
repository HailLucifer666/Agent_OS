'use strict';

// test/from-pc-screen.test.js — Phase 7 / #218 extraction characterization.
//
// from-pc.js sat at its 1,390-line file-size-ratchet ceiling (one line of
// headroom). The screen-reading cluster — screen_look (screenshot + vision
// description, OCR-grounded) and screen_read_text (Windows.Media.Ocr literal
// text) plus their helpers — moved to effectors/from-pc-screen.js as a
// dependency-injected factory, so the giant effector file shrinks without
// changing any behaviour.
//
// WHAT THIS FILE PINS. The extracted unit's contract with from-pc.js:
//   - screen_read_text forwards a coerced pid, offsets window-relative OCR
//     regions by `origin` (BUG-108) and surfaces a widened-read `note` as
//     unverified (BUG-126) — all through the injected delegate/ok/fail;
//   - screen_look reads the vision runtime at call time (registerFromPc can
//     replace it), refuses honestly without a brain or screenshot data, rejects
//     a bare URL / empty description, grounds the description against OCR and
//     returns the literal OCR sample (WAVE 4 / BUG-275);
//   - from-pc.js still exports the same screen functions and registers the same
//     screen_look/screen_read_text tool descriptors.
//
// Mutation probes (run 2026-12-21, from-pc-screen.js restored sha256-exact):
//   P1 origin offset removed (if (!ox && !oy) return regions; -> return regions;)
//      => "screen_read_text offsets window-relative OCR regions..." fails;
//   P2 widened-read note branch disabled => "...reports a widened read as unverified..." fails;
//   P3 bare-URL rejection disabled => "screen_look rejects a bare URL..." fails;
//   P4 OCR grounding disabled => the grounded/mismatch screen_look tests fail;
//   P5 the runtime getter left unused in screen_look => screen_look tests fail;
//   P6 reviewer-fix probes (2026-12-21): the OCR best-effort catch changed to
//      rethrow => "a throwing OCR read degrades to ungrounded..." fails; the
//      runtime read moved back before the screenshot await => "screen_look reads
//      the runtime AFTER the screenshot delegate resolves..." fails.
//
// Written BEFORE the extraction (red: Cannot find module) and green after; the
// existing screen-look-validation / screen-read-text / bug-108 / bug-126
// suites were re-run unchanged.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const SCREEN_PATH = path.resolve(__dirname, '../src/core/effectors/from-pc-screen.js');
const FROM_PC_PATH = path.resolve(__dirname, '../src/core/effectors/from-pc.js');

function ok(result) { return { ok: true, result }; }
function fail(reason) { return { ok: false, result: reason }; }
function coercePid(pid) {
  if (typeof pid === 'number' && Number.isFinite(pid) && pid > 0) return pid;
  if (typeof pid === 'string' && /^\d+$/.test(pid.trim())) return Number(pid.trim());
  return null;
}

function makeTools(opts) {
  const o = opts || {};
  const { createScreenTools } = require(SCREEN_PATH);
  return createScreenTools({
    ok, fail, coercePid,
    delegate: o.delegate,
    runtime: o.runtime || (() => ({
      brain: null, pcLogger: null, visionTimeoutMs: null, visionAttemptTimeoutMs: null,
      visionChainForOverride: null,
    })),
  });
}

function ocrDelegate(calls, answer) {
  return async (cmd) => {
    calls.push(cmd);
    return answer(cmd);
  };
}

// ---- screen_read_text -----------------------------------------------------

test('screen_read_text sends the plain command with no pid when none is supplied', async () => {
  const calls = [];
  const tools = makeTools({
    delegate: ocrDelegate(calls, () => ok({ text: 'hello', lineCount: 1 })),
  });
  const res = await tools.screen_read_text({});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'screen_read_text');
  assert.equal('pid' in calls[0], false, 'a missing pid must not be sent as an undefined/placeholder value');
  assert.deepEqual(res, { ok: true, result: { text: 'hello', lineCount: 1 } });
});

test('screen_read_text coerces numeric pids and drops placeholder strings', async () => {
  const calls = [];
  const tools = makeTools({ delegate: ocrDelegate(calls, () => ok({ text: 'x' })) });
  await tools.screen_read_text({ pid: '4242' });
  await tools.screen_read_text({ pid: 7788 });
  await tools.screen_read_text({ pid: 'Notepad PID' });
  assert.equal(calls[0].pid, 4242);
  assert.equal(calls[1].pid, 7788);
  assert.equal('pid' in calls[2], false, 'a non-numeric placeholder counts as no target');
});

test('screen_read_text offsets window-relative OCR regions by origin exactly once', async () => {
  const regions = [{ x: 10, y: 20, text: 'First' }, { x: 30, y: 40, text: 'Second' }];
  const tools = makeTools({
    delegate: async () => ok({ text: 'First\nSecond', regions, origin: { x: 100, y: 50 } }),
  });
  const res = await tools.screen_read_text({ pid: 4242 });
  assert.equal(res.ok, true);
  assert.deepEqual(res.result.regions, [
    { x: 110, y: 70, text: 'First' },
    { x: 130, y: 90, text: 'Second' },
  ]);
  assert.deepEqual(regions[0], { x: 10, y: 20, text: 'First' }, 'the adapter reply object must not be mutated');
});

test('screen_read_text leaves a full-desktop read untouched when origin is zero or absent', async () => {
  const regions = [{ x: 10, y: 20, text: 'Only' }];
  const tools = makeTools({ delegate: async () => ok({ text: 'Only', regions }) });
  const res = await tools.screen_read_text();
  assert.equal(res.ok, true);
  assert.deepEqual(res.result.regions, regions);
});

test('screen_read_text reports a widened read as unverified with the adapter note (BUG-126)', async () => {
  const note = 'pid 4242 was gone — the read widened to the whole screen';
  const tools = makeTools({
    delegate: async () => ok({ text: 'x', note }),
  });
  const res = await tools.screen_read_text({ pid: 4242 });
  assert.equal(res.ok, true);
  assert.equal(res.unverified, true);
  assert.equal(res.reason, note);
  assert.equal(res.result.note, note);
});

test('screen_read_text passes a delegate failure through unchanged', async () => {
  const tools = makeTools({ delegate: async () => fail('PC automation is OFFLINE.') });
  const res = await tools.screen_read_text({});
  assert.deepEqual(res, { ok: false, result: 'PC automation is OFFLINE.' });
});

// ---- screen_look ----------------------------------------------------------

const SCREENSHOT = { base64: 'ZmFrZS1wbmc=', width: 1920, height: 1080 };

function lookRuntime(brain, extra) {
  return () => Object.assign({
    brain,
    pcLogger: null,
    visionTimeoutMs: null,
    visionAttemptTimeoutMs: null,
    visionChainForOverride: async () => [{ provider: 'test', model: 'test-vision' }],
  }, extra || {});
}

function lookDelegate(ocrText, screenshot) {
  return async (cmd) => {
    if (cmd.cmd === 'screen_look') {
      return screenshot === undefined ? ok(SCREENSHOT) : screenshot;
    }
    if (cmd.cmd === 'screen_read_text') {
      return ocrText === null ? fail('no OCR language pack installed') : ok({ text: ocrText, lineCount: String(ocrText).split('\n').length });
    }
    return ok({});
  };
}

test('screen_look refuses honestly when no vision brain is available', async () => {
  const calls = [];
  const tools = makeTools({
    delegate: ocrDelegate(calls, () => ok(SCREENSHOT)),
    runtime: lookRuntime(null),
  });
  const res = await tools.screen_look({ query: 'what is on screen?' });
  assert.equal(res.ok, false);
  assert.match(String(res.result), /no vision brain/i);
  assert.equal(calls[0].cmd, 'screen_look');
});

test('screen_look refuses when the adapter sends no screenshot data', async () => {
  const brain = { think: async () => ({ content: 'anything', offline: false }) };
  const tools = makeTools({ delegate: lookDelegate('x', ok({})), runtime: lookRuntime(brain) });
  const res = await tools.screen_look({});
  assert.equal(res.ok, false);
  assert.match(String(res.result), /Screenshot data not received/i);
});

test('screen_look passes a grounded description with the literal OCR sample', async () => {
  const ocr = 'Untitled - Notepad\nFile Edit View\nLn 1, Col 1\nWindows (CRLF)';
  const brain = { think: async () => ({ content: 'An empty Notepad window titled Untitled with the caret at Ln 1, Col 1.', offline: false }) };
  const tools = makeTools({ delegate: lookDelegate(ocr), runtime: lookRuntime(brain) });
  const res = await tools.screen_look({ query: 'describe the screen' });
  assert.equal(res.ok, true);
  assert.equal(res.result.grounded, true);
  assert.ok(res.result.ocrSample.some((l) => /Untitled - Notepad/.test(l)));
  assert.equal(res.result.descriptionTruncated, false);
});

test('screen_look rejects a description sharing no words with the OCR text', async () => {
  const ocr = 'Slack\nExample Person\nyesterday\nHuddle\nThreads\nMentions';
  const brain = { think: async () => ({ content: 'When you type text in Notepad, it immediately appears in the document area of the window.', offline: false }) };
  const tools = makeTools({ delegate: lookDelegate(ocr), runtime: lookRuntime(brain) });
  const res = await tools.screen_look({ query: 'what is on screen?' });
  assert.equal(res.ok, false);
  assert.match(String(res.result), /does not match the screen/i);
});

test('a throwing OCR read degrades to ungrounded instead of failing the look', async () => {
  const brain = { think: async () => ({ content: 'A photograph of a mountain range at sunset, mostly orange sky.', offline: false }) };
  const delegate = async (cmd) => {
    if (cmd.cmd === 'screen_look') return ok(SCREENSHOT);
    if (cmd.cmd === 'screen_read_text') throw new Error('OCR adapter blew up');
    return ok({});
  };
  const tools = makeTools({ delegate, runtime: lookRuntime(brain) });
  const res = await tools.screen_look({});
  assert.equal(res.ok, true, 'OCR is best-effort ground truth; a thrown OCR read must not fail the look');
  assert.equal(res.result.grounded, false);
  assert.deepEqual(res.result.ocrSample, []);
});

test('screen_look rejects a bare URL and an empty description', async () => {
  const urlBrain = { think: async () => ({ content: 'https://i.imgur.com/SYP5Cfi.png', offline: false }) };
  const emptyBrain = { think: async () => ({ content: '   ', offline: false }) };
  const urlRes = await makeTools({ delegate: lookDelegate('Untitled - Notepad\nFile Edit'), runtime: lookRuntime(urlBrain) })
    .screen_look({});
  assert.equal(urlRes.ok, false);
  assert.match(String(urlRes.result), /bare URL|fabrication/i);
  const emptyRes = await makeTools({ delegate: lookDelegate('Untitled - Notepad\nFile Edit'), runtime: lookRuntime(emptyBrain) })
    .screen_look({});
  assert.equal(emptyRes.ok, false);
  assert.match(String(emptyRes.result), /empty description/i);
});

test('screen_look reads the vision runtime at call time (registerFromPc can replace the brain)', async () => {
  let current = { think: async () => ({ content: 'Untitled Notepad is open showing an empty document.', offline: false }) };
  const tools = makeTools({
    delegate: lookDelegate('Untitled - Notepad\nFile Edit View\nLn 1, Col 1'),
    runtime: () => ({ brain: current, pcLogger: null, visionTimeoutMs: null, visionAttemptTimeoutMs: null,
      visionChainForOverride: async () => [{ provider: 'test', model: 'test-vision' }] }),
  });
  const first = await tools.screen_look({});
  assert.equal(first.ok, true);
  current = { think: async () => ({ content: 'https://example.com/hallucinated.png', offline: false }) };
  const second = await tools.screen_look({});
  assert.equal(second.ok, false, 'a later call must observe the replaced runtime brain');
});

test('screen_look reads the runtime AFTER the screenshot delegate resolves (pre-extraction timing)', async () => {
  // The pre-extraction closure read its module vars at their use sites, after
  // the screenshot await; the factory getter must keep that timing so a
  // registerFromPc() during an in-flight look applies to this call (reviewer
  // finding, 2026-12-21).
  const order = [];
  const brain = { think: async () => ({ content: 'An empty Notepad window titled Untitled with the caret at Ln 1, Col 1.', offline: false }) };
  const tools = makeTools({
    delegate: async (cmd) => {
      if (cmd.cmd === 'screen_look') { order.push('delegate'); return ok(SCREENSHOT); }
      return ok({ text: 'Untitled - Notepad\nFile Edit View\nLn 1, Col 1' });
    },
    runtime: () => {
      order.push('runtime');
      return { brain, pcLogger: null, visionTimeoutMs: null, visionAttemptTimeoutMs: null,
        visionChainForOverride: async () => [{ provider: 'test', model: 'test-vision' }] };
    },
  });
  const res = await tools.screen_look({});
  assert.equal(res.ok, true);
  assert.deepEqual(order.slice(0, 2), ['delegate', 'runtime'],
    'the runtime getter must run after the screenshot delegate resolves, as the module-var reads did before extraction');
});

// ---- from-pc.js boundary preserved ---------------------------------------

function withStubbedChild(run) {
  const mock = {
    getStatus: () => ({ state: 'ONLINE' }),
    sendCommand: async () => ({ ok: true, result: {} }),
  };
  const originalRequire = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === '../../../adapters/pc-child') return mock;
    return originalRequire.apply(this, arguments);
  };
  delete require.cache[FROM_PC_PATH];
  try {
    return run(require(FROM_PC_PATH));
  } finally {
    Module.prototype.require = originalRequire;
    delete require.cache[FROM_PC_PATH];
  }
}

test('from-pc.js still exports the screen functions and registers the same descriptors', () => {
  withStubbedChild((fromPc) => {
    assert.equal(typeof fromPc.screen_look, 'function');
    assert.equal(typeof fromPc.screen_read_text, 'function');
    assert.equal(typeof fromPc.registerFromPc, 'function');

    const look = fromPc.TOOLS.find((t) => t.name === 'screen_look');
    const read = fromPc.TOOLS.find((t) => t.name === 'screen_read_text');
    assert.ok(look && read, 'both screen tools must remain in the catalog');
    assert.equal(look.danger, false);
    assert.equal(look.desktop, true);
    assert.equal(look.needs_result, true);
    assert.ok(look.params.query, 'screen_look keeps its optional query');
    assert.equal(read.danger, false);
    assert.equal(read.desktop, true);
    assert.equal(read.needs_result, true);
    assert.ok(read.params.pid, 'screen_read_text keeps its optional pid scope');

    const registered = [];
    const hub = { register: (e) => registered.push(e) };
    const out = fromPc.registerFromPc(hub, {});
    assert.equal(typeof out.count, 'number');
    assert.equal(out.count, fromPc.TOOLS.length);
    assert.ok(registered.length > 0);
  });
});

test('the extracted module does not require from-pc.js (no circular edge)', () => {
  const src = fs.readFileSync(SCREEN_PATH, 'utf8');
  // Tolerant of quote style and whitespace so a single-vs-double-quote require
  // cannot slip past the tripwire (reviewer finding, 2026-12-21).
  assert.doesNotMatch(src, /require\s*\(\s*['"]\.\/from-pc(?:\.js)?['"]\s*\)/,
    'from-pc-screen.js must be a leaf module; from-pc.js wires it via createScreenTools deps');
});
