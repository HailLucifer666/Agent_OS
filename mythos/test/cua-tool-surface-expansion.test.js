'use strict';

// test/cua-tool-surface-expansion.test.js — Phase 1 + Phase 2 of the 2026-11-10
// cua-driver tool-surface build (P1 reads, P2 semantic acts, P5 adapter hygiene).
//
// WHY THIS FILE EXISTS AS ONE GATE. `tiers-cua-coverage.test.js` already proves
// every cua_* name found in the effector source has a tier, and
// `tier-table-conformance.test.js` proves TIER_TABLE and the hub agree both
// ways. Neither can see the failure this build actually risks:
//
//   * a tool wired at the ADAPTER but never registered as an effector (dead
//     code that reads as a capability), or the reverse;
//   * a tool registered as an effector but missing from the adapter's
//     READ_ONLY_TOOLS, which does not merely gate it — `inputGate` REFUSES any
//     non-read tool that cannot name a pid, so a read tool left out of that set
//     is dead on arrival. That is the bug this file was written after finding:
//     the first draft of Phase 1 added list_apps/health_report/
//     get_accessibility_tree as effectors and would have had every call answered
//     with "needs the pid of its window".
//
// So the declaration-surface test below pins the exact wired set, and the
// input-injection tests are BEHAVIOURAL (BUG-354's own harness) rather than a
// source-shape assertion — a grep over a Set literal cannot tell you whether the
// timeout-kill budget actually charges the tool.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const FROM_CUA_PATH = path.resolve(__dirname, '../src/core/effectors/from-cua.js');
const ADAPTER_PATH = path.resolve(__dirname, '../adapters/cua-driver/index.js');

const { TIER_TABLE, tierOf } = require('../src/core/leash/tiers');

// ---------------------------------------------------------------------------
// Mock seam, same shape as cua-arg-validation.test.js: swap the adapter module
// for the duration of one assertion, then restore.
// ---------------------------------------------------------------------------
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
  return { content: [], structuredContent: structuredContent, isError: false };
}
function mcpError(text) {
  return { content: [{ type: 'text', text: text }], structuredContent: {}, isError: true };
}

function toolNamed(mod, name) {
  const t = mod.TOOLS.find((x) => x.name === name);
  assert.ok(t, 'expected a tool named ' + name + ' in from-cua.js TOOLS');
  return t;
}

// A driver that records every call it is asked to make, so a test can assert
// not only the answer but WHICH calls produced it — e.g. that a write with no
// element_index never spends a tree read trying to verify itself.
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
// Declaration surface
// ---------------------------------------------------------------------------
describe('cua tool surface — the exact wired set', () => {
  it('registers exactly these tools, so adding or dropping one is a visible decision', () => {
    const mod = require(FROM_CUA_PATH);
    const wired = mod.TOOLS.map((t) => t.name).sort();
    assert.deepEqual(wired, [
      'cua_bring_to_front',
      'cua_click',
      'cua_double_click',
      'cua_drag',
      'cua_get_accessibility_tree',
      'cua_get_window_state',
      'cua_health_report',
      'cua_list_apps',
      'cua_list_windows',
      'cua_press_key',
      'cua_right_click',
      'cua_scroll',
      'cua_set_value',
      'cua_type_text',
    ], 'the wired cua_* set changed — update this list deliberately, and check the new tool is '
      + 'registered in adapters/cua-driver READ_ONLY_TOOLS (reads) or CUA_NOT_INPUT is irrelevant to it (acts)');
  });

  it('every wired tool declares its driver tool, read-only flag and injection flag', () => {
    // GATES D — the declaration lives on the tool, and the adapter's two Sets are
    // CHECKED against it below rather than retyped. The prefix convention is the
    // only transformation: cua_set_value -> set_value.
    const mod = require(FROM_CUA_PATH);
    for (const t of mod.TOOLS) {
      assert.match(t.name, /^cua_[a-z0-9_]+$/, t.name + ' must carry the cua_ prefix');
      assert.equal(typeof t.driver_tool, 'string', t.name + ' must declare driver_tool (the name passed to invoke)');
      assert.equal(t.driver_tool, t.name.replace(/^cua_/, ''),
        t.name + ' declares driver_tool ' + JSON.stringify(t.driver_tool) + ' — a mismatch is a tool that answers "unknown tool" at runtime and nowhere earlier');
      assert.equal(typeof t.read_only, 'boolean', t.name + ' must declare read_only');
      assert.equal(typeof t.injects_input, 'boolean', t.name + ' must declare injects_input');
      assert.equal(t.read_only && t.injects_input, false,
        t.name + ' cannot be both read-only and input-injecting');
    }
  });

  it('the adapter\'s READ_ONLY_TOOLS and INPUT_INJECTING_TOOLS equal the declared sets', () => {
    // THE DRIFT THIS STOPS, in both directions and both silent:
    //  * a read tool missing from READ_ONLY_TOOLS is refused by inputGate with
    //    "needs the pid of its window" on every call — dead on arrival;
    //  * an input-injecting tool missing from INPUT_INJECTING_TOOLS is excluded
    //    from the BUG-354 timeout-kill budget, so a wedged SendInput can land
    //    after the caller was told it failed.
    // Neither shows up in ordinary use until the unlucky condition.
    const mod = require(FROM_CUA_PATH);
    const adapter = require(ADAPTER_PATH);
    const declaredRead = mod.TOOLS.filter((t) => t.read_only).map((t) => t.driver_tool).sort();
    const declaredInject = mod.TOOLS.filter((t) => t.injects_input).map((t) => t.driver_tool).sort();
    assert.deepEqual([...adapter.READ_ONLY_TOOLS].sort(), declaredRead,
      'READ_ONLY_TOOLS disagrees with what from-cua.js declares — a read tool outside that set is refused by inputGate');
    assert.deepEqual([...adapter.INPUT_INJECTING_TOOLS].sort(), declaredInject,
      'INPUT_INJECTING_TOOLS disagrees with what from-cua.js declares — an injecting tool outside it escapes the timeout-kill budget');
  });
});

// ---------------------------------------------------------------------------
// Tiers — explicit, and never the T3 unknown-tool fail-safe
// ---------------------------------------------------------------------------
describe('cua tool surface — tiers are explicit choices', () => {
  it('the three new reads are T0', () => {
    assert.equal(tierOf('cua_list_apps'), 0);
    assert.equal(tierOf('cua_health_report'), 0);
    assert.equal(tierOf('cua_get_accessibility_tree'), 0);
  });

  it('the new acts sit with their pc-child equivalents', () => {
    // cua_press_key mirrors send_key (2); the value-writes mirror ui_type (3).
    assert.equal(tierOf('cua_press_key'), TIER_TABLE.send_key);
    assert.equal(tierOf('cua_set_value'), TIER_TABLE.ui_type);
    assert.equal(tierOf('cua_type_text'), TIER_TABLE.ui_type);
    // Phase 3 pointer acts: same blast-radius class as their pc-child twins.
    assert.equal(tierOf('cua_double_click'), TIER_TABLE.click_at);
    assert.equal(tierOf('cua_right_click'), TIER_TABLE.right_click_at);
    assert.equal(tierOf('cua_drag'), TIER_TABLE.drag);
    assert.equal(tierOf('cua_scroll'), TIER_TABLE.scroll_at);
  });

  it('every new tool has its OWN TIER_TABLE entry, not just a tierOf() that happens to be 3', () => {
    // tierOf() returns 3 for an unmapped name, so asserting === 3 is exactly the
    // false green BUG-102 was: it cannot distinguish "chosen T3" from
    // "nobody chose anything". hasOwn is the question that matters.
    for (const name of ['cua_list_apps', 'cua_health_report', 'cua_get_accessibility_tree',
      'cua_set_value', 'cua_press_key', 'cua_type_text',
      'cua_double_click', 'cua_right_click', 'cua_drag', 'cua_scroll']) {
      assert.ok(Object.hasOwn(TIER_TABLE, name),
        name + ' has no TIER_TABLE entry — it is resolving to the T3 fail-safe, not a decision');
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 1 reads
// ---------------------------------------------------------------------------
describe('Phase 1 — read-only tools', () => {
  it('cua_health_report passes the driver report through', async () => {
    const driver = recordingDriver({ health_report: { ok: true, result: mcpOk({ overall: 'ok', driver_version: '0.12.6' }) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_health_report').fn({});
      assert.equal(res.ok, true);
      assert.equal(res.result.structuredContent.driver_version, '0.12.6');
    });
  });

  it('cua_get_accessibility_tree returns the inventory', async () => {
    const driver = recordingDriver({ get_accessibility_tree: { ok: true, result: mcpOk({ processes: [], windows: [] }) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_get_accessibility_tree').fn({});
      assert.equal(res.ok, true);
      assert.ok(Array.isArray(res.result.structuredContent.windows));
    });
  });

  it('cua_list_apps surfaces a driver failure instead of an empty success', async () => {
    const driver = recordingDriver({ list_apps: { ok: false, result: mcpError('enumeration failed') } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_list_apps').fn({});
      assert.equal(res.ok, false);
      assert.match(String(res.result), /enumeration failed/);
    });
  });

  it('cua_list_apps passes a successful inventory through', async () => {
    const driver = recordingDriver({ list_apps: { ok: true, result: mcpOk({ apps: [{ name: 'Brave', running: true }], processes: [] }) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_list_apps').fn({});
      assert.equal(res.ok, true);
      assert.equal(res.result.structuredContent.apps[0].name, 'Brave');
      assert.equal(driver.calls.length, 1);
      assert.equal(driver.calls[0].tool, 'list_apps');
    });
  });

  it('cua_set_value reports unverified, not failure/verified, when the read-back tree read fails', async () => {
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: false, result: mcpError('tree read failed') },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 7, value: 'hello world' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /read-back failed/);
      assert.match(res.reason, /tree read failed/);
    });
  });

  it('all three refuse honestly when the driver is OFFLINE', async () => {
    const driver = { getStatus: () => ({ state: 'OFFLINE', hint: 'binary absent' }), invoke: async () => { throw new Error('must not be called'); } };
    await withMockedCuaDriver(driver, async (m) => {
      for (const name of ['cua_list_apps', 'cua_health_report', 'cua_get_accessibility_tree']) {
        const res = await toolNamed(m, name).fn({});
        assert.equal(res.ok, false, name + ' must not report success while OFFLINE');
        assert.match(String(res.result), /OFFLINE/);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 2 — cua_set_value and its read-back oracle
// ---------------------------------------------------------------------------
describe('cua_set_value — reads its own write back or says so', () => {
  it('verifies when the element reads back the value written', async () => {
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 7, label: 'scratchbox', value: 'hello world' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 7, value: 'hello world' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false, 'a read-back that matches is proof, not an attempt');
      assert.equal(res.evidence.oracle, 'read-back');
      assert.match(res.evidence.observed, /hello world/);
      // The mutation sweep left the passthrough of `element_index` standing: the
      // effector answer and the read-back both still "worked" when the index was
      // dropped, because the READ-BACK re-reads the element the caller named
      // while the WRITE went to the window's default target. Assert the wire.
      const sent = driver.calls.find((c) => c.tool === 'set_value').args;
      assert.equal(sent.element_index, 7, 'the index IS the address — dropping it writes somewhere else and verifies the right control');
      assert.equal(sent.window_id, 900);
    });
  });

  it('THE DEFECT CLASS: a read-back that disagrees is unverified, never a bare ok', async () => {
    // Not a failure. "The write did not land" and "the tree was re-indexed
    // between the write and the read" are different claims, and this oracle
    // cannot tell them apart — so it says neither.
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 7, label: 'something else' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 7, value: 'hello world' });
      assert.equal(res.ok, true, 'the driver DID accept the write — denying it would be its own kind of lying');
      assert.equal(res.unverified, true);
      assert.match(res.reason, /something else/);
      assert.match(res.reason, /hello world/);
    });
  });

  it('reads the element\'s VALUE, not its label (measured 2026-11-10)', async () => {
    // The driver's elements carry both. `label` is the control's NAME
    // ("scratchbox"); `value` is its content. A committed early revision
    // compared `label` — which agrees on a WinForms Edit by luck, and reads the
    // wrong field on every ComboBox and list, where the label never changes.
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 7, label: 'scratchbox', value: 'hello world' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 7, value: 'hello world' });
      assert.equal(res.unverified, false, 'the VALUE is what was written; the label matching is irrelevant');
      assert.match(res.evidence.observed, /hello world/);
    });
  });

  it('a label that matches while the VALUE disagrees is NOT evidence', async () => {
    // The inverse of the test above, and the one the old code got wrong in the
    // dangerous direction: it would have called this verified.
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 7, label: 'hello world', value: 'stale content' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 7, value: 'hello world' });
      assert.equal(res.ok, true, 'the driver did accept the write');
      assert.equal(res.unverified, true, 'the control\'s content is what a read-back proves, not its name');
      assert.match(res.reason, /stale content/);
    });
  });

  it('a clear whose read-back reports NO value is unverified, not a false mismatch (measured)', async () => {
    // Live 2026-11-10: after set_value value:"" the driver omitted `value`
    // entirely and the element came back {label:"t"} — "t" being the textarea's
    // id. The early label fallback compared "t" to "" and reported a MISMATCH
    // for a write that had worked.
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 2, label: 't' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 2, value: '' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.doesNotMatch(res.reason, /rather than/, 'this is not a disagreement — the driver reported nothing to disagree with');
      assert.match(res.reason, /reports no value/);
      assert.match(res.reason, /control's name, not its content/);
    });
  });

  it('does not spend a tree read on a write it could never verify', async () => {
    const driver = recordingDriver({ set_value: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, value: 'x' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /pid, window_id AND element_index/);
      assert.equal(driver.calls.filter((c) => c.tool === 'get_window_state').length, 0,
        'with no element_index there is nothing to re-read — a tree walk here would cost 0.3-0.9 s to learn nothing');
    });
  });

  it('requires pid and value locally, before any driver round trip', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const noPid = await toolNamed(m, 'cua_set_value').fn({ value: 'x' });
      assert.equal(noPid.ok, false);
      assert.match(String(noPid.result), /requires pid/);
      const noValue = await toolNamed(m, 'cua_set_value').fn({ pid: 55 });
      assert.equal(noValue.ok, false);
      assert.match(String(noValue.result), /requires value/);
      assert.equal(driver.calls.length, 0, 'neither refusal should have reached the driver');
    });
  });

  // ---- the act matrix (PREFLIGHT Gate C): the states outside the happy path ----
  it('an element GONE from the refreshed tree is unverified, not a mismatch', async () => {
    // The write may have worked, or the control may have been destroyed by it
    // (a row removed by the value that was set). "Element 7 is not there" is a
    // third answer, and it must not be reported as "element 7 reads X".
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 3, value: 'other control' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 7, value: 'hello' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.match(res.reason, /not in the refreshed tree/);
      assert.doesNotMatch(res.reason, /rather than/, 'nothing was compared, so nothing disagreed');
    });
  });

  it('a driver refusal (dead pid) is a FAILURE, and is never read back', async () => {
    // pid died between cua_list_windows and this call. The driver refuses; there
    // is no write to verify, so spending a tree read would turn a clean failure
    // into a confusing unverified one.
    const driver = recordingDriver({
      set_value: { ok: false, result: mcpError('No window with pid 999 (it may have closed)') },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 999, window_id: 900, element_index: 7, value: 'hello' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /No window with pid 999/);
      assert.equal(res.unverified, undefined, 'a refusal is not an attempt that might have landed');
      assert.equal(res.evidence, undefined, 'and it carries no proof object either');
      assert.equal(driver.calls.filter((c) => c.tool === 'get_window_state').length, 0);
    });
  });

  it('a superseded element_token surfaces the driver\'s own refusal verbatim', async () => {
    // element_token is snapshot-scoped ("s0004:0"). A token from a snapshot the
    // driver has since dropped cannot address anything, and this file cannot
    // re-derive which element was meant — so the driver's message is the honest
    // answer, not a paraphrase and not an unverified success.
    const driver = recordingDriver({
      set_value: { ok: false, result: mcpError('element_token s0004:0 is stale: snapshot 4 is no longer current') },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_token: 's0004:0', value: 'hello' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /s0004:0 is stale/);
      assert.equal(res.unverified, undefined);
      assert.equal(driver.calls.filter((c) => c.tool === 'get_window_state').length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// The arguments the driver actually receives.
//
// WHY THIS DESCRIBE EXISTS. A mutation sweep over every branch in from-cua.js
// (2026-11-10, preflight P2) left exactly these lines standing: the optional
// argument passthroughs. That is the shape a blind spot takes here — dropping
// `element_token` does not throw, does not fail, and does not change the
// EffECTOR's answer; it silently demotes an addressed write to "whatever holds
// the caret", which is the whole defect class BUG-480 was filed for. So these
// assert the driver's arguments directly instead of the effector's reply.
// ---------------------------------------------------------------------------
describe('arguments reach the driver verbatim — the passthroughs a mutation sweep found unguarded', () => {
  it('set_value forwards window_id and element_token even when it cannot read back', async () => {
    const driver = recordingDriver({ set_value: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_token: 's0004:2', value: 'hello' });
      const sent = driver.calls.find((c) => c.tool === 'set_value').args;
      assert.equal(sent.window_id, 900, 'the driver needs the window when a token addresses the element');
      assert.equal(sent.element_token, 's0004:2', 'dropping the token would write at the caret instead of into the element');
      assert.equal(res.unverified, true, 'a token is not an index, so there is still nothing to re-read');
    });
  });

  it('press_key forwards element_index, element_token and delivery_mode', async () => {
    const driver = recordingDriver({ press_key: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      await toolNamed(m, 'cua_press_key').fn({ pid: 55, window_id: 900, key: 'n', element_index: 4, element_token: 's0004:4', delivery_mode: 'foreground' });
      const sent = driver.calls.find((c) => c.tool === 'press_key').args;
      assert.equal(sent.window_id, 900, 'without the window the driver posts into whatever window has focus');
      assert.equal(sent.element_index, 4);
      assert.equal(sent.element_token, 's0004:4');
      assert.equal(sent.delivery_mode, 'foreground', 'a dropped delivery_mode answers a Chromium-dropped key with the same mode that dropped it');
    });
  });

  it('type_text forwards element_index, element_token, delivery_mode and delay_ms', async () => {
    const driver = recordingDriver({ type_text: { ok: true, result: mcpOk({ verify: 'confirmed', path: 'ax' }) } });
    await withMockedCuaDriver(driver, async (m) => {
      await toolNamed(m, 'cua_type_text').fn({ pid: 55, window_id: 900, text: 'hi', element_index: 4, element_token: 's0004:4', delivery_mode: 'foreground', delay_ms: 12 });
      const sent = driver.calls.find((c) => c.tool === 'type_text').args;
      assert.equal(sent.window_id, 900, 'without the window the driver posts into whatever window has focus');
      assert.equal(sent.element_index, 4, 'without the index the driver posts at the caret and cannot verify');
      assert.equal(sent.element_token, 's0004:4');
      assert.equal(sent.delivery_mode, 'foreground');
      assert.equal(sent.delay_ms, 12);
    });
  });

  it('a mismatch remedy carries the pid and window_id it needs, not a sentence naming them', async () => {
    // BUG-425's ratchet: the next call is pre-filled or it is prose to copy out
    // of. A remedy that says "re-read the window" without the pid is the latter.
    const driver = recordingDriver({
      set_value: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 7, value: 'stale' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_set_value').fn({ pid: 55, window_id: 900, element_index: 7, value: 'hello' });
      assert.equal(res.unverified, true);
      assert.equal(res.remedy && res.remedy.tool, 'cua_get_window_state');
      assert.deepEqual(res.remedy.args, { pid: 55, window_id: 900 }, 'the re-read must be executable as handed over');
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 2 — cua_press_key
// ---------------------------------------------------------------------------
describe('cua_press_key — one key, named window, honest result', () => {
  it('refuses a "ctrl+n" combo and hands back the exact call as a STRUCTURED remedy', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_press_key').fn({ pid: 55, key: 'ctrl+n' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /modifiers/);
      // BUG-425: the corrected call is a structure, not a sentence to copy out
      // of. Prose-encoded args are the exact drift the ratchet forbids.
      assert.equal(res.remedy && res.remedy.tool, 'cua_press_key');
      assert.deepEqual(res.remedy.args, { key: 'n', modifiers: ['ctrl'] });
      assert.equal(typeof res.remedy.why, 'string');
      assert.equal(driver.calls.length, 0, 'a refused combo must never reach the driver');
    });
  });

  it('refuses an unknown key name', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_press_key').fn({ pid: 55, key: 'banana' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /unknown key/);
    });
  });

  it('refuses without pid, because the window must be identified first', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_press_key').fn({ key: 'escape' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /requires pid/);
      assert.equal(res.remedy && res.remedy.tool, 'send_key', 'the refusal must carry the pid-less alternative as a call, not a sentence');
      assert.deepEqual(res.remedy.args, { key: 'escape' });
    });
  });

  it('sends key and modifiers as separate fields and reports unverified', async () => {
    const driver = recordingDriver({ press_key: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_press_key').fn({ pid: 55, key: 'n', modifiers: ['Ctrl'] });
      const sent = driver.calls.find((c) => c.tool === 'press_key').args;
      assert.equal(sent.key, 'n');
      assert.deepEqual(sent.modifiers, ['ctrl'], 'modifiers are lower-cased for the driver');
      assert.equal(sent.pid, 55);
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true, 'a keystroke has no oracle for what it did');
    });
  });

  it('refuses an unknown modifier rather than passing it through', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_press_key').fn({ pid: 55, key: 'n', modifiers: ['hyper'] });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /unknown modifier/);
      assert.equal(driver.calls.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 2 — cua_type_text
// ---------------------------------------------------------------------------
describe('cua_type_text — named target, verified only where verification is possible', () => {
  it('refuses without pid and carries ui_type as a structured remedy', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_type_text').fn({ text: 'hi' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /requires pid/);
      assert.equal(res.remedy && res.remedy.tool, 'ui_type');
      assert.deepEqual(res.remedy.args, { text: 'hi' });
      assert.equal(driver.calls.length, 0);
    });
  });

  it('refuses empty text and carries cua_set_value as a structured remedy', async () => {
    const driver = recordingDriver({});
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_type_text').fn({ pid: 55, text: '' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /cua_set_value/);
      assert.equal(res.remedy && res.remedy.tool, 'cua_set_value');
      assert.equal(res.remedy.args.value, '', 'the remedy is what empties the control');
    });
  });

  it('reads the value back when an older driver reports no verify at all', async () => {
    // The fallback path: no structuredContent.verify means our own read-back is
    // the only oracle left, and it reads the element's VALUE.
    const driver = recordingDriver({
      type_text: { ok: true, result: mcpOk({}) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 3, label: 'scratchbox', value: 'typed text' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_type_text').fn({ pid: 55, window_id: 900, element_index: 3, text: 'typed text' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false);
      assert.equal(res.evidence.oracle, 'read-back');
    });
  });

  it('trusts the driver\'s own read-back instead of spending a second tree read (P5)', async () => {
    // Measured 2026-11-10: type_text with element_index returns
    // structuredContent {verify:"confirmed", verified:true, path:"ax"} because
    // the driver already re-reads the element by handle. Our own follow-up tree
    // walk was a second route to a worse answer — a confirmed ValuePattern write
    // APPENDS to the field, so comparing it to the requested text reported a
    // successful write as unverified.
    const driver = recordingDriver({
      type_text: { ok: true, result: mcpOk({ characters: 10, effect: 'confirmed', path: 'ax', verified: true, verify: 'confirmed' }) },
      get_window_state: { ok: true, result: mcpOk({ elements: [{ element_index: 3, value: 'appended typed text' }] }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_type_text').fn({ pid: 55, window_id: 900, element_index: 3, text: 'typed text' });
      assert.equal(res.unverified, false, 'a driver verify of confirmed IS the read-back oracle');
      assert.match(res.evidence.observed, /verify=confirmed/);
      assert.equal(driver.calls.filter((c) => c.tool === 'get_window_state').length, 0,
        'the driver already read the element back — a second tree walk costs 0.3-0.9 s to learn a worse answer');
    });
  });

  it('reports the driver\'s own unreadable verdict rather than inventing one', async () => {
    const driver = recordingDriver({
      type_text: { ok: true, result: mcpOk({ characters: 10, effect: 'unverifiable', path: 'key_events', verified: false, verify: 'unreadable', escalation: { reason: 'background insert could not be confirmed', recommended: 'foreground' } }) },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_type_text').fn({ pid: 55, window_id: 900, element_index: 3, text: 'typed text' });
      assert.equal(res.unverified, true);
      assert.match(res.reason, /verify=unreadable/);
      assert.match(res.reason, /background insert could not be confirmed/,
        'the driver\'s own reason is the actionable part — it says how to retry');
    });
  });

  it('a driver that never answers is a failure with no read-back attempted', async () => {
    // BUG-354's shape: the adapter flags the timeout (`timedOut`) and kills the
    // driver for an input-injecting tool. What this file must not do is answer a
    // silence as "unverified but probably fine" — and it must not follow it with
    // a tree read against a driver that is being torn down.
    const driver = recordingDriver({
      type_text: { ok: false, timedOut: true, result: 'cua-driver did not answer within 15000 ms' },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_type_text').fn({ pid: 55, window_id: 900, element_index: 3, text: 'typed text' });
      assert.equal(res.ok, false);
      assert.match(String(res.result), /did not answer within 15000 ms/);
      assert.equal(res.unverified, undefined);
      assert.equal(driver.calls.filter((c) => c.tool === 'get_window_state').length, 0,
        'the driver is mid-teardown — a tree read now can only time out too');
    });
  });

  it('does NOT claim a read-back when it posted characters at the caret', async () => {
    // Without element_index the driver posts WM_CHAR, so the field's label is
    // whatever it already held PLUS the insert. Comparing that to `text` would
    // fail every legitimate call — and calling it verified would be worse.
    const driver = recordingDriver({ type_text: { ok: true, result: mcpOk({}) } });
    await withMockedCuaDriver(driver, async (m) => {
      const res = await toolNamed(m, 'cua_type_text').fn({ pid: 55, text: 'hi' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.equal(driver.calls.filter((c) => c.tool === 'get_window_state').length, 0);
    });
  });
});


// ---------------------------------------------------------------------------
// The live oracle's one piece of judgement, kept pure so it can be exercised
// without a desktop.
//
// WHY IT NEEDS A TEST AT ALL. `scripts/verify-cua-tool-surface.js` is the only
// thing that can call a read tool LIVE-VERIFIED, and one of its five checks
// rests on a comparison between two different driver calls. A comparison with
// no test is the shape this repo keeps paying for: the verifier prints PASS on
// a number it could not read. Here the failure mode is the opposite and just as
// bad — a tolerance that fails on ordinary desktop churn teaches the operator
// to ignore the one check that means something.
// ---------------------------------------------------------------------------
describe('judgeWindowAgreement — the live window-set comparison', () => {
  const { judgeWindowAgreement } = require('../scripts/verify-cua-tool-surface');

  it('passes identical sets and says so without hedging', () => {
    const v = judgeWindowAgreement(['a', 'b', 'c'], ['a', 'b', 'c']);
    assert.equal(v.ok, true);
    assert.deepEqual(v.missing, []);
    assert.deepEqual(v.extra, []);
    assert.match(v.detail, /identical window_id set \(3 windows\)/);
  });

  it('tolerates one window appearing or closing between the two calls', () => {
    // Two calls a second apart on a live desktop: a notification closes, a
    // splash appears. Neither is evidence about the tool under test.
    const closed = judgeWindowAgreement(['a', 'b', 'c'], ['a', 'b']);
    assert.equal(closed.ok, true, 'one window closed between the calls');
    assert.deepEqual(closed.missing, ['c']);
    assert.match(closed.detail, /within the desktop-churn tolerance/);

    const opened = judgeWindowAgreement(['a', 'b'], ['a', 'b', 'c']);
    assert.equal(opened.ok, true, 'one window opened between the calls');
    assert.deepEqual(opened.extra, ['c']);
  });

  it('fails a systematic disagreement, which is the defect this check exists for', () => {
    const v = judgeWindowAgreement(['a', 'b', 'c'], ['x', 'y', 'z']);
    assert.equal(v.ok, false);
    assert.deepEqual(v.missing, ['a', 'b', 'c']);
    assert.deepEqual(v.extra, ['x', 'y', 'z']);
    assert.match(v.detail, /only in cua_list_windows a,b,c/);
    assert.match(v.detail, /only in the tree x,y,z/);
    assert.doesNotMatch(v.detail, /tolerance/, 'a real disagreement must not be softened');
  });

  it('fails when the disagreement exceeds the tolerance in ONE direction only', () => {
    // The shape a broken tree read produces: it lists the windows it knows
    // about and silently omits the rest. One omission is churn; two is a
    // truncated answer.
    const v = judgeWindowAgreement(['a', 'b', 'c'], ['a']);
    assert.equal(v.ok, false);
    assert.deepEqual(v.missing, ['b', 'c']);
    assert.deepEqual(v.extra, []);
  });

  it('compares window_id by value, not by JavaScript type', () => {
    // list_windows and get_accessibility_tree are different driver code paths;
    // nothing promises they spell an opaque id the same way. A type-sensitive
    // Set would report a systematic disagreement that does not exist.
    const v = judgeWindowAgreement([12, '13'], ['12', 13]);
    assert.equal(v.ok, true, '12/"12" is the same window, and so is 13/"13"');
    assert.deepEqual(v.missing, []);
    assert.deepEqual(v.extra, []);
  });
});


describe('honesty guards — offline and driver failure', () => {
  it('press_key and type_text refuse while OFFLINE', async () => {
    const driver = { getStatus: () => ({ state: 'OFFLINE', hint: 'binary absent' }), invoke: async () => { throw new Error('must not be called'); } };
    await withMockedCuaDriver(driver, async (m) => {
      const pk = await toolNamed(m, 'cua_press_key').fn({ pid: 55, key: 'a' });
      assert.equal(pk.ok, false, 'press_key must not report success while OFFLINE');
      assert.match(String(pk.result), /OFFLINE/);
      const tt = await toolNamed(m, 'cua_type_text').fn({ pid: 55, text: 'x' });
      assert.equal(tt.ok, false, 'type_text must not report success while OFFLINE');
      assert.match(String(tt.result), /OFFLINE/);
    });
  });

  it('health_report and get_accessibility_tree surface a driver failure', async () => {
    const driver = recordingDriver({
      health_report: { ok: false, result: mcpError('health boom') },
      get_accessibility_tree: { ok: false, result: mcpError('tree boom') },
    });
    await withMockedCuaDriver(driver, async (m) => {
      const h = await toolNamed(m, 'cua_health_report').fn({});
      assert.equal(h.ok, false);
      assert.match(String(h.result), /health boom/);
      const t = await toolNamed(m, 'cua_get_accessibility_tree').fn({});
      assert.equal(t.ok, false);
      assert.match(String(t.result), /tree boom/);
    });
  });
});

