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
//       -> 5 red here: every "res.unverified" assertion on a delivered call.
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
describe('cua pointer acts — the exposed palette and tier choices', () => {
  it('each description marks pid required and every alternative param optional', () => {
    const mod = require(FROM_CUA_PATH);
    for (const name of ['cua_double_click', 'cua_right_click', 'cua_drag', 'cua_scroll']) {
      const t = toolNamed(mod, name);
      assert.doesNotMatch(t.params.pid, /\(optional\)/i, name + ' pid must be required');
      assert.match(t.params.pid, /window process ID/);
    }
    for (const [name, key] of [['cua_double_click', 'element_index'], ['cua_double_click', 'x'],
      ['cua_right_click', 'element_index'], ['cua_drag', 'button'], ['cua_scroll', 'amount']]) {
      assert.match(toolNamed(mod, name).params[key], /\(optional\)/i, name + '.' + key + ' is optional');
    }
    assert.doesNotMatch(toolNamed(mod, 'cua_scroll').params.direction, /\(optional\)/i,
      'direction is required by the driver schema');
  });
});
