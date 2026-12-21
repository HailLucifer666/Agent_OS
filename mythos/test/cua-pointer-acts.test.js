'use strict';

// test/cua-pointer-acts.test.js — Phase 3 (2026-12-17): the four cua-driver
// pointer acts wired in from-cua-pointer.js — cua_double_click, cua_right_click,
// cua_drag and cua_scroll.
//
// WHY THIS FILE. A mutation sweep over the earlier cua surface found that
// dropping an optional argument passthrough changes neither the effector's
// reply nor any other assertion — the call silently writes to the wrong
// control and still "verifies" against the element the caller named. So every
// test that can assert the DRIVER'S arguments does so, not just the effector
// reply. The driver module is swapped for the real adapter boundary, as in
// cua-tool-surface-expansion.test.js.
//
// THE EVIDENCE CONTRACT. None of these four has an oracle for what the
// pointer did. "The driver accepted the request" is not "the world changed",
// so each returns evidence.unverified — never a bare ok:true. A driver refusal
// is a FAILURE (ok:false) and is never wrapped as unverified.
//
// MUTATION PROBES — run 2026-12-17 on this branch. Each mutation was applied by
// exact replacement, verified present by grep, the named tests run, and the file
// restored from a byte copy:
//   (a) from-cua-pointer.js baseArgs: delete the window_id passthrough
//       -> 4 red here: the double_click / right_click / drag / scroll
//       "forwards ..." deepEqual assertions.
//   (b) from-cua-pointer.js cua_drag: delete the args.steps passthrough
//       -> 1 red here: "cua_drag forwards every coordinate and every optional field".
//   (c) from-cua-pointer.js sendPointer: return ok(r.result) instead of
//       evidence.unverified(...)
//       -> 3 red here on 2026-12-20 (re-run on the merged tree): the exact
//       reason-wording assertions. The bare `res.unverified === true` assertions
//       stay green because from-cua.js wraps these tools through cuaActs.wrap,
//       which turns a bare ok into evidence.unverified with the generic sentence.
//       (Recorded 2026-12-17 as "5 red" before the wrapper was in the path.)
//   (d) adapters/cua-driver INPUT_INJECTING_TOOLS: remove 'drag'
//       -> 2 red: cua-adapter-input-gate "kills the driver for the pointer acts";
//       cua-tool-surface-expansion "READ_ONLY_TOOLS and INPUT_INJECTING_TOOLS
//       equal the declared sets".
//   (e) tiers.js: remove the cua_drag TIER_TABLE entry
//       -> 3 red: tiers-cua-coverage, tier-table-conformance, expansion hasOwn.
//   (f) input-target.js SHAPES: remove the cua_scroll entry
//       -> 1 red: input-gate "every desktop input tool the prompt covers ...".
//   (g) live-tools.js DEFAULT_ALLOWLIST: remove 'cua_scroll'
//       -> 3 red: allowlist-reachability (T2 must be voice-reachable),
//       live-tool-allowlist-reachability (cua_scroll allowlisted + declaration).
// Adjacent cases that stayed green under every probe: the fields a mutation did
// not name (dropping window_id left element_index/element_token/delivery_mode
// assertions green), and the driver-refusal tests — an ok:false path is
// unaffected by the evidence mutation (c) and still reports ok:false.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const FROM_CUA_PATH = path.resolve(__dirname, '../src/core/effectors/from-cua.js');

const originalRequire = Module.prototype.require;
function withMockedCuaDriver(mock, fn) {
  Module.prototype.require = function (id) {
    if (id === '../../../adapters/cua-driver') return mock;
    return originalRequire.apply(this, arguments);
  };
  delete require.cache[FROM_CUA_PATH];
  try {
    return fn(require(FROM_CUA_PATH));
  } finally {
    Module.prototype.require = originalRequire;
    delete require.cache[FROM_CUA_PATH];
  }
}

function mcpOk(structuredContent) {
  return { content: [], structuredContent: structuredContent || {}, isError: false };
}
function mcpError(text) {
  return { content: [{ type: 'text', text: text }], structuredContent: {}, isError: true };
}

function toolNamed(mod, name) {
  const t = mod.TOOLS.find((x) => x.name === name);
  assert.ok(t, 'expected a tool named ' + name + ' in from-cua.js TOOLS');
  return t;
}

function recordingDriver(handlers) {
  const calls = [];
  return {
    calls,
    getStatus: () => ({ state: 'ONLINE' }),
    invoke: async (tool, args) => {
      calls.push({ tool, args });
      const h = handlers[tool];
      if (!h) return { ok: false, result: mcpError('unexpected tool: ' + tool) };
      return typeof h === 'function' ? h(args) : h;
    },
  };
}

// ---------------------------------------------------------------------------
// Arguments reach the driver verbatim
// ---------------------------------------------------------------------------
describe('cua pointer acts — the driver receives the exact arguments', () => {
  it('cua_double_click forwards pid, window_id (coerced), element_index, element_token and delivery_mode', async () => {
    const driver = recordingDriver({ double_click: { ok: true, result: mcpOk({ done: true }) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_double_click').fn({
        pid: 55, window_id: '900', element_index: 4, element_token: 's0004:4', delivery_mode: 'foreground',
      });
      const sent = driver.calls.find((c) => c.tool === 'double_click').args;
      assert.deepEqual(sent, {
        pid: 55, window_id: 900, delivery_mode: 'foreground', element_index: 4, element_token: 's0004:4',
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true, 'the driver accepting the request is not proof the double-click landed');
      assert.match(res.reason, /nothing here reads back/);
      assert.equal(res.result.structuredContent.done, true, 'the driver result is passed through unchanged');
    });
  });

  it('cua_double_click supports the x/y (window-local screenshot pixel) mode', async () => {
    const driver = recordingDriver({ double_click: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_double_click').fn({ pid: 55, x: 120, y: 44 });
      const sent = driver.calls.find((c) => c.tool === 'double_click').args;
      assert.deepEqual(sent, { pid: 55, x: 120, y: 44 });
      assert.equal('element_index' in sent, false);
      assert.equal(res.unverified, true);
    });
  });

  it('cua_double_click accepts the snapshot token alone, as cua_set_value does', async () => {
    const driver = recordingDriver({ double_click: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      await toolNamed(m, 'cua_double_click').fn({ pid: 55, element_token: 's0004:2' });
      const sent = driver.calls.find((c) => c.tool === 'double_click').args;
      assert.equal(sent.element_token, 's0004:2');
      assert.equal(sent.pid, 55);
    });
  });

  it('forwards element_index 0 rather than treating it as absent', async () => {
    const driver = recordingDriver({ double_click: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      await toolNamed(m, 'cua_double_click').fn({ pid: 55, window_id: 900, element_index: 0 });
      const sent = driver.calls.find((c) => c.tool === 'double_click').args;
      assert.equal(sent.element_index, 0, 'zero is the first real element, not a falsy non-answer');
      assert.equal('element_token' in sent, false);
    });
  });

  it('names the token, not the index, when both are supplied — the driver gives the token precedence', async () => {
    const driver = recordingDriver({ double_click: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_double_click').fn({
        pid: 55, window_id: 900, element_index: 4, element_token: 's0004:4',
      });
      const sent = driver.calls.find((c) => c.tool === 'double_click').args;
      assert.equal(sent.element_token, 's0004:4', 'the token is forwarded');
      assert.equal(sent.element_index, 4, 'and the index is forwarded alongside it');
      assert.match(res.reason, /element s0004:4/, 'the reason must name the handle the driver acts on (describe: token takes precedence)');
      assert.doesNotMatch(res.reason, /element 4\b/);
    });
  });

  it('cua_right_click forwards pid, window_id and element_index', async () => {
    const driver = recordingDriver({ right_click: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_right_click').fn({ pid: 55, window_id: 900, element_index: 7 });
      const sent = driver.calls.find((c) => c.tool === 'right_click').args;
      assert.deepEqual(sent, { pid: 55, window_id: 900, element_index: 7 });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
    });
  });

  it('cua_drag forwards every coordinate and every optional field', async () => {
    const driver = recordingDriver({ drag: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_drag').fn({
        pid: 55, window_id: '900', from_x: 1, from_y: 2, to_x: 30, to_y: 40,
        button: 'right', duration_ms: 350, steps: 8, delivery_mode: 'foreground',
      });
      const sent = driver.calls.find((c) => c.tool === 'drag').args;
      assert.deepEqual(sent, {
        pid: 55, window_id: 900, delivery_mode: 'foreground',
        from_x: 1, from_y: 2, to_x: 30, to_y: 40,
        button: 'right', duration_ms: 350, steps: 8,
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /dragged from \(1,2\) to \(30,40\)/);
    });
  });

  it('cua_scroll forwards direction, amount, by, window_id, x and y', async () => {
    const driver = recordingDriver({ scroll: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_scroll').fn({
        pid: 55, window_id: 900, direction: 'down', amount: 5, by: 'page',
        x: 10, y: 20, delivery_mode: 'foreground',
      });
      const sent = driver.calls.find((c) => c.tool === 'scroll').args;
      assert.deepEqual(sent, {
        pid: 55, window_id: 900, delivery_mode: 'foreground',
        direction: 'down', amount: 5, by: 'page', x: 10, y: 20,
      });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /scrolled down in pid 55/);
    });
  });
});

// ---------------------------------------------------------------------------
// Local refusals — never a driver round-trip
// ---------------------------------------------------------------------------
describe('cua pointer acts — bad arguments are refused before any input is sent', () => {
  it('all four refuse without pid and name the window requirement', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const calls = [
        ['cua_double_click', { element_index: 1, window_id: 2 }],
        ['cua_right_click', { element_index: 1, window_id: 2 }],
        ['cua_drag', { from_x: 1, from_y: 1, to_x: 2, to_y: 2 }],
        ['cua_scroll', { direction: 'down' }],
      ];
      for (const [name, args] of calls) {
        const res = await toolNamed(m, name).fn(args);
        assert.equal(res.ok, false, name + ' must refuse without pid');
        assert.match(String(res.result), /requires pid/);
      }
      assert.equal(driver.calls.length, 0, 'no refusal may reach the driver');
    });
  });

  it('double_click and right_click require exactly one addressing mode', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      for (const name of ['cua_double_click', 'cua_right_click']) {
        const none = await toolNamed(m, name).fn({ pid: 55 });
        assert.equal(none.ok, false);
        assert.match(String(none.result), /requires element_index/);

        const both = await toolNamed(m, name).fn({ pid: 55, element_index: 4, window_id: 900, x: 1, y: 2 });
        assert.equal(both.ok, false);
        assert.match(String(both.result), /not both/);

        const half = await toolNamed(m, name).fn({ pid: 55, x: 1 });
        assert.equal(half.ok, false);
        assert.match(String(half.result), /requires both x and y/);
      }
      assert.equal(driver.calls.length, 0);
    });
  });

  it('cua_drag requires all four coordinates as numbers', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const missing = await toolNamed(m, 'cua_drag').fn({ pid: 55, from_x: 1, from_y: 2, to_x: 3 });
      assert.equal(missing.ok, false);
      assert.match(String(missing.result), /requires from_x, from_y, to_x and to_y/);
      const str = await toolNamed(m, 'cua_drag').fn({ pid: 55, from_x: '1', from_y: 2, to_x: 3, to_y: 4 });
      assert.equal(str.ok, false, 'numeric strings are not coordinates on this surface');
      assert.equal(driver.calls.length, 0);
    });
  });

  it('cua_scroll validates direction, by and the x/y pair locally', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const badDir = await toolNamed(m, 'cua_scroll').fn({ pid: 55, direction: 'sideways' });
      assert.equal(badDir.ok, false);
      assert.match(String(badDir.result), /direction: up, down, left or right/);
      const missingDir = await toolNamed(m, 'cua_scroll').fn({ pid: 55 });
      assert.equal(missingDir.ok, false);
      const badBy = await toolNamed(m, 'cua_scroll').fn({ pid: 55, direction: 'down', by: 'pixel' });
      assert.equal(badBy.ok, false);
      assert.match(String(badBy.result), /by must be "line" or "page"/);
      const halfXY = await toolNamed(m, 'cua_scroll').fn({ pid: 55, direction: 'down', x: 10 });
      assert.equal(halfXY.ok, false);
      assert.match(String(halfXY.result), /requires both x and y/);
      assert.equal(driver.calls.length, 0);
    });
  });

  it('cua_double_click / cua_right_click require window_id for element_index without a token', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      for (const name of ['cua_double_click', 'cua_right_click']) {
        const res = await toolNamed(m, name).fn({ pid: 55, element_index: 4 });
        assert.equal(res.ok, false, name + ' must refuse an index with no window_id');
        assert.match(String(res.result), /requires window_id/);
        // element_token carries its own window_id, so it alone is fine
        const tok = await toolNamed(m, name).fn({ pid: 55, element_token: 's0004:4' });
        assert.equal(tok.ok, false, 'no driver handler is configured, but the local validation passed');
        assert.match(String(tok.result), /unexpected tool/, 'the call reached the driver instead of being refused locally');
      }
      assert.equal(driver.calls.filter((c) => c.tool === 'double_click' || c.tool === 'right_click').length, 2,
        'only the two token calls reached the driver (each failure path also asks list_windows)');
    });
  });

  it('cua_drag and cua_scroll enforce the driver schema bounds locally', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const base = { pid: 55, from_x: 1, from_y: 2, to_x: 3, to_y: 4 };
      const badButton = await toolNamed(m, 'cua_drag').fn(Object.assign({ button: 'thumb' }, base));
      assert.equal(badButton.ok, false);
      assert.match(String(badButton.result), /button must be "left", "right" or "middle"/);
      for (const bad of [{ duration_ms: -1 }, { duration_ms: 10001 }, { duration_ms: 1.5 },
        { steps: 0 }, { steps: 201 }, { steps: 2.5 }]) {
        const res = await toolNamed(m, 'cua_drag').fn(Object.assign({}, base, bad));
        assert.equal(res.ok, false, JSON.stringify(bad) + ' must be refused locally');
      }
      for (const bad of [0, 51, 2.5]) {
        const res = await toolNamed(m, 'cua_scroll').fn({ pid: 55, direction: 'down', amount: bad });
        assert.equal(res.ok, false, 'amount ' + bad + ' must be refused locally');
        assert.match(String(res.result), /amount must be an integer from 1 to 50/);
      }
      assert.equal(driver.calls.length, 0);
    });
  });

  it('treats empty optional enum strings as absent and rejects non-finite coordinates', async () => {
    const driver = recordingDriver({
      drag: { ok: true, result: mcpOk({}) },
      scroll: { ok: true, result: mcpOk({}) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const d = await toolNamed(m, 'cua_drag').fn({ pid: 55, from_x: 1, from_y: 2, to_x: 3, to_y: 4, button: '' });
      assert.equal(d.ok, true);
      assert.equal('button' in driver.calls.find((c) => c.tool === 'drag').args, false, 'empty button is omitted');
      const s = await toolNamed(m, 'cua_scroll').fn({ pid: 55, direction: 'down', by: '' });
      assert.equal(s.ok, true);
      assert.equal('by' in driver.calls.find((c) => c.tool === 'scroll').args, false, 'empty by is omitted');
      const nan = await toolNamed(m, 'cua_drag').fn({ pid: 55, from_x: NaN, from_y: 2, to_x: 3, to_y: 4 });
      assert.equal(nan.ok, false, 'NaN is not a coordinate');
      assert.match(String(nan.result), /requires from_x/);
      const inf = await toolNamed(m, 'cua_scroll').fn({ pid: 55, direction: 'down', x: Infinity, y: 1 });
      assert.equal(inf.ok, false, 'Infinity is not a coordinate');
      assert.match(String(inf.result), /requires both x and y/);
    });
  });
});

// ---------------------------------------------------------------------------
// Background -> foreground escalation (same ladder as cua_click / from-spotify)
// ---------------------------------------------------------------------------
describe('cua pointer acts — background delivery escalates once to foreground', () => {
  it('retries with delivery_mode foreground when the driver says background delivery is unavailable', async () => {
    let n = 0;
    const driver = recordingDriver({
      scroll: () => {
        n += 1;
        if (n === 1) return { ok: false, result: 'Background delivery is not available for target window class on this event kind (mouse_scroll).' };
        return { ok: true, result: mcpOk({}) };
      },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_scroll').fn({ pid: 55, direction: 'down' });
      assert.equal(res.ok, true, 'the foreground retry succeeded');
      assert.equal(res.unverified, true);
      assert.equal(driver.calls.length, 2, 'one background attempt, one foreground retry');
      assert.equal(driver.calls[0].args.delivery_mode, undefined);
      assert.equal(driver.calls[1].args.delivery_mode, 'foreground');
    });
  });

  it('does not retry verified:false — returns unverified with the foreground remedy in the reason', async () => {
    let n = 0;
    const driver = recordingDriver({
      double_click: () => {
        n += 1;
        return n === 1
          ? { ok: true, result: mcpOk({ verified: false }) }
          : { ok: true, result: mcpOk({ verified: true }) };
      },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_double_click').fn({ pid: 55, x: 10, y: 20 });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.equal(driver.calls.length, 1, 'verified:false is not retried automatically — a retry could double-fire');
      assert.match(res.reason, /verified:false/);
      assert.match(res.reason, /delivery_mode "foreground"/, 'the model gets the exact next step in the receipt');
    });
  });

  it('does not retry when the caller explicitly asked for background', async () => {
    const driver = recordingDriver({
      right_click: { ok: false, result: 'Background delivery is not available for this event kind (mouse_click).' },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_right_click').fn({ pid: 55, x: 1, y: 2, delivery_mode: 'background' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /Background delivery is not available/);
      assert.equal(driver.calls.filter((c) => c.tool === 'right_click').length, 1,
        'an explicit delivery_mode is respected, not overridden');
    });
  });

  it('does not retry an unrelated driver error, and surfaces it', async () => {
    const driver = recordingDriver({
      double_click: { ok: false, result: mcpError('No window with pid 55 (it may have closed)') },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_double_click').fn({ pid: 55, window_id: 900, element_index: 4 });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /No window with pid 55/);
      assert.equal(driver.calls.filter((c) => c.tool === 'double_click').length, 1);
    });
  });
});

// ---------------------------------------------------------------------------
// Driver failures surface the driver's own words + live-window guidance
// ---------------------------------------------------------------------------
describe('cua pointer acts — driver failure is a failure, with the reason intact', () => {
  it('a driver error is ok:false with its text unwrapped (never [object Object]) and live windows listed', async () => {
    const driver = recordingDriver({
      double_click: { ok: false, result: mcpError('No window with pid 55 (it may have closed)') },
      list_windows: { ok: true, result: mcpOk({ windows: [{ pid: 7, title: 'Real App' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_double_click').fn({ pid: 55, window_id: 900, element_index: 4 });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /No window with pid 55/);
      assert.match(String(res.result), /pid 7 \("Real App"\)/, 'the failure carries the live windows, like cua_click');
      assert.equal(res.unverified, undefined, 'a refusal is not an attempt that might have landed');
      assert.equal(res.evidence, undefined);
    });
  });

  it('every pointer act returns a plain-string failure when the driver rejects the call', async () => {
    for (const [name, driverTool, args] of [
      ['cua_double_click', 'double_click', { pid: 55, element_index: 4, window_id: 900 }],
      ['cua_right_click', 'right_click', { pid: 55, element_index: 4, window_id: 900 }],
      ['cua_drag', 'drag', { pid: 55, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ['cua_scroll', 'scroll', { pid: 55, direction: 'down' }],
    ]) {
      const driver = recordingDriver({
        [driverTool]: { ok: false, result: mcpError('driver said no') },
        list_windows: { ok: false, result: mcpError('list failed') },
      });
      await withMockedCuaDriver(driver, async (m) => {
        const res = await toolNamed(m, name).fn(args);
        assert.equal(res.ok, false, name + ' failure must be ok:false');
        assert.equal(typeof res.result, 'string', name + ' failure must be a string, not an object');
        assert.match(res.result, /driver said no/);
        assert.doesNotMatch(res.result, /\[object Object\]/);
      });
    }
  });

  it('all four refuse honestly while the driver is OFFLINE without touching the driver', async () => {
    const driver = {
      getStatus: () => ({ state: 'OFFLINE', hint: 'binary absent' }),
      invoke: async () => { throw new Error('must not be called'); },
    };
    await withMockedCuaDriver(driver, async (m) => {
      const calls = [
        ['cua_double_click', { pid: 55, element_index: 1, window_id: 2 }],
        ['cua_right_click', { pid: 55, element_index: 1, window_id: 2 }],
        ['cua_drag', { pid: 55, from_x: 1, from_y: 1, to_x: 2, to_y: 2 }],
        ['cua_scroll', { pid: 55, direction: 'down' }],
      ];
      for (const [name, args] of calls) {
        const res = await toolNamed(m, name).fn(args);
        assert.equal(res.ok, false);
        assert.match(String(res.result), /OFFLINE/);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// The palette the model receives stays honest
// ---------------------------------------------------------------------------
describe('cua pointer acts — the exposed palette and adapter validation', () => {
  const REQUIRED = {
    cua_double_click: ['pid'],
    cua_right_click: ['pid'],
    cua_drag: ['pid', 'from_x', 'from_y', 'to_x', 'to_y'],
    cua_scroll: ['pid', 'direction'],
  };

  it('required params omit "(optional)" and every other param carries it', () => {
    const mod = require(FROM_CUA_PATH);
    for (const name of Object.keys(REQUIRED)) {
      const t = toolNamed(mod, name);
      for (const key of Object.keys(t.params)) {
        const optional = /\(optional\)/i.test(t.params[key]);
        assert.equal(optional, !REQUIRED[name].includes(key),
          name + '.' + key + ' optional marker disagrees with the required list — adapter.validate() '
          + 'would reject a valid voice call or accept a missing required field');
      }
    }
  });

  it('effectorFromTool.validate accepts a minimal valid call and refuses a missing pid', () => {
    const { effectorFromTool } = require('../src/core/effectors/adapter');
    const mod = require(FROM_CUA_PATH);
    const valid = {
      cua_double_click: { pid: 55, element_index: 4, window_id: 900 },
      cua_right_click: { pid: 55, x: 1, y: 2 },
      cua_drag: { pid: 55, from_x: 1, from_y: 2, to_x: 3, to_y: 4 },
      cua_scroll: { pid: 55, direction: 'down' },
    };
    for (const name of Object.keys(valid)) {
      const eff = effectorFromTool(toolNamed(mod, name));
      assert.equal(eff.validate(valid[name]).ok, true, name + ' minimal call must validate');
      const noPid = Object.assign({}, valid[name]);
      delete noPid.pid;
      assert.equal(eff.validate(noPid).ok, false, name + ' must reject a missing pid at the adapter boundary');
    }
  });

  it('the Live adapter treats all four pointer acts as SLOW_TOOLS — started ack, late outcome pushed; a fast tool is awaited', async () => {
    const { createLiveToolAdapter, SYSTEM_NOTICE_PREFIX } = require('../src/core/voice/live-tool-adapter');
    const { summarizeActionsForResult } = require('../src/core/voice/action-outcome-summary');
    function makeAdapter(dispatchAction, sent) {
      return createLiveToolAdapter({
        leash: { check: () => ({ allow: true, requireConfirm: false, tier: 2, reason: 'within-autonomous-max' }), confirm: { create: () => 'c' } },
        dispatchAction,
        bus: { emit() {} },
        logger: { warn() {}, info() {} },
        connectionId: 'conn-cua-pointer',
        toolResultHoldMaxMs: 0,
        memory: { working: { tick: 1 }, episodic: { write: async () => {} } },
        historyAppend: () => {},
        reflection: null,
        summarizeActionsForResult,
        getLiveSession: () => ({ isOpen: () => true, sendText: (t) => sent.push(t) }),
      });
    }
    const slowActs = [
      ['cua_double_click', { pid: 55, x: 10, y: 20 }],
      ['cua_right_click', { pid: 55, x: 10, y: 20 }],
      ['cua_drag', { pid: 55, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ['cua_scroll', { pid: 55, direction: 'down' }],
    ];
    for (const [name, args] of slowActs) {
      let resolveDispatch;
      const sent = [];
      const adapter = makeAdapter(() => new Promise((r) => { resolveDispatch = r; }), sent);
      const responses = [];
      await adapter.handleLiveToolCalls([{ id: 'p-' + name, name, args }], { sendToolResponse: (r) => responses.push(...r) });
      assert.equal(responses[0] && responses[0].response && responses[0].response.status, 'started',
        name + ' must ack started instead of being awaited inside the turn');
      resolveDispatch({ ok: true, unverified: true, reason: 'delivered', result: {} });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(sent.some((t) => t.startsWith(SYSTEM_NOTICE_PREFIX)),
        name + ' late outcome must be pushed as a system notice');
    }
    // Fast control: cua_set_value is not a SLOW_TOOL, so the turn waits for dispatch.
    let resolveFast;
    const fastSent = [];
    const fastAdapter = makeAdapter(() => new Promise((r) => { resolveFast = r; }), fastSent);
    const fastResponses = [];
    const pending = fastAdapter.handleLiveToolCalls(
      [{ id: 'f1', name: 'cua_set_value', args: { pid: 55, value: 'x' } }],
      { sendToolResponse: (r) => fastResponses.push(...r) },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fastResponses.length, 0, 'a non-SLOW tool must be awaited, not acked started');
    resolveFast({ ok: true, result: {} });
    await pending;
  });
});
