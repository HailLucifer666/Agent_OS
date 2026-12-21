'use strict';

// test/cua-read-latch.test.js — BUG-439 pending-read ordering latch (Slice 4,
// 2026-12-18).
//
// THE RACE. cua_get_window_state({pid}) is not one driver call: it resolves
// window_id via list_windows first and only then calls get_window_state. A
// cua_* act issued from a later Live batch can reach the driver while that
// read is between its two calls, so the click lands before the tree the model
// depends on exists (2026-09-11 11:12Z: "Element 100 not in cache ... Call
// get_window_state first", 11.4 s before the state it had called returned).
// The adapter serialises individual requests; it cannot see that one effector
// call is a two-step read.
//
// THE FIX. cua-read-latch.js: every read effector (cua_list_windows,
// cua_get_window_state) registers its WHOLE promise in a module-level per-
// session Set, and every cua_* act awaits all pending reads before dispatch.
// After that, an act can no longer be delivered before a read that was already
// in flight when the act was called.
//
// MUTATION PROBES — run 2026-12-18 on branch feat/cua-action-loop. Each applied
// by exact single replacement (node .cache/slice4/mutate.js asserts one match,
// diffs via sha256, runs the named file, restores byte-exact):
//   M1 cua-read-latch.js `return Promise.allSettled(reads).then(...)` ->
//      `return Promise.resolve();` (wait() no-op) -> 4 red: the three ordering
//      tests + the pure latch test; only "an already-resolved latch does not
//      delay an act" stayed green (adjacent, as it should).
//   M2 from-cua.js remove cua_click's `await readLatch.wait();` -> 1 red:
//      "cua_click does not reach the driver before an in-flight
//      cua_get_window_state"; the other 4 stayed green.
//   M3 from-cua-pointer.js remove sendPointer's `await waitForReads();` ->
//      1 red: "every cua act is gated ... and the four pointer acts".
//   M4 cua-read-latch.js wrap(): `return track(...)` -> `return fn.apply(...)`
//      (reads untracked) -> 3 red: the three ordering tests; the pure latch
//      test stayed green (it exercises track() directly).
//   L28 (P2 sweep 2026-12-18) cua-read-latch.js track() catch `p =
//      Promise.reject(err);` -> `throw err;` -> 1 red: the sync-throw test
//      ("a synchronously throwing tracked fn becomes a rejected promise").
//      Preflight P2 also flagged wait()'s `if (!reads.length) return
//      Promise.resolve();`: deleting it is an equivalent mutant
//      (Promise.allSettled([]) resolves identically), so the branch was
//      removed rather than defended by a test that could not fail.
// Adjacent cases that stayed green under every probe: the resolved-latch path,
// the pure latch's read-started-after-wait rule under M2/M3, and every
// non-act path (refusals, offline).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const FROM_CUA_PATH = path.resolve(__dirname, '../src/core/effectors/from-cua.js');
const LATCH_PATH = path.resolve(__dirname, '../src/core/effectors/cua-read-latch.js');

const originalRequire = Module.prototype.require;
function withMockedCuaDriver(mock, fn) {
  Module.prototype.require = function (id) {
    if (id === '../../../adapters/cua-driver') return mock;
    return originalRequire.apply(this, arguments);
  };
  delete require.cache[FROM_CUA_PATH];
  if (require.cache[LATCH_PATH]) delete require.cache[LATCH_PATH];
  try {
    return fn(require(FROM_CUA_PATH));
  } finally {
    Module.prototype.require = originalRequire;
    delete require.cache[FROM_CUA_PATH];
    delete require.cache[LATCH_PATH];
  }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function mcpOk(structuredContent) {
  return { content: [], structuredContent: structuredContent || {}, isError: false };
}

function toolNamed(mod, name) {
  const t = mod.TOOLS.find((x) => x.name === name);
  assert.ok(t, 'expected a tool named ' + name);
  return t;
}

const flush = () => new Promise((r) => setImmediate(r));

describe('BUG-439 — a cua act waits for an in-flight read before it is dispatched', () => {
  it('cua_click does not reach the driver before an in-flight cua_get_window_state (pid resolution + state)', async () => {
    const calls = [];
    const listGate = deferred();
    const stateGate = deferred();
    const driver = {
      getStatus: () => ({ state: 'ONLINE' }),
      invoke: async (tool, args) => {
        calls.push(tool);
        if (tool === 'list_windows') {
          await listGate.promise;
          return { ok: true, result: mcpOk({ windows: [{ pid: 4242, window_id: 'w-1', title: 'YouTube' }] }) };
        }
        if (tool === 'get_window_state') {
          if (calls.filter((c) => c === 'get_window_state').length === 1) await stateGate.promise;
          return { ok: true, result: mcpOk({ elements: [{ element_index: 7, role: 'button', label: 'Play' }] }) };
        }
        if (tool === 'click') return { ok: true, result: mcpOk({}) };
        throw new Error('unexpected tool: ' + tool);
      },
    };

    await withMockedCuaDriver(driver, async (mod) => {
      const read = toolNamed(mod, 'cua_get_window_state').fn({ pid: 4242 });
      // Let the read reach its first (list_windows) await.
      await flush();
      assert.deepEqual(calls, ['list_windows'], 'the read must still be in flight at its first step');

      const click = toolNamed(mod, 'cua_click').fn({ pid: 4242, element_index: 7 });
      await flush();
      assert.deepEqual(calls, ['list_windows'],
        'the act must NOT be dispatched while a read is in flight — the driver would answer "not in cache"');

      listGate.resolve();
      await flush();
      assert.deepEqual(calls, ['list_windows', 'get_window_state'],
        'after list_windows resolves the read dispatches get_window_state before any act');

      stateGate.resolve();
      const [stateRes, clickRes] = await Promise.all([read, click]);
      assert.equal(stateRes.ok, true);
      assert.equal(clickRes.ok, true);
      assert.deepEqual(calls.slice(0, 3), ['list_windows', 'get_window_state', 'click'],
        'the click is dispatched only after the window state read that was already in flight finished');
    });
  });

  it('an act waits for an in-flight cua_list_windows too', async () => {
    const calls = [];
    const gate = deferred();
    const driver = {
      getStatus: () => ({ state: 'ONLINE' }),
      invoke: async (tool) => {
        calls.push(tool);
        if (tool === 'list_windows') {
          await gate.promise;
          return { ok: true, result: mcpOk({ windows: [] }) };
        }
        if (tool === 'press_key') return { ok: true, result: mcpOk({}) };
        throw new Error('unexpected tool: ' + tool);
      },
    };
    await withMockedCuaDriver(driver, async (mod) => {
      const listing = toolNamed(mod, 'cua_list_windows').fn({});
      await flush();
      const press = toolNamed(mod, 'cua_press_key').fn({ pid: 4242, key: 'escape' });
      await flush();
      assert.deepEqual(calls, ['list_windows'], 'press_key must wait for the in-flight list_windows');
      gate.resolve();
      await Promise.all([listing, press]);
      assert.deepEqual(calls, ['list_windows', 'press_key']);
    });
  });

  it('every cua act is gated: bring_to_front, set_value, press_key, type_text and the four pointer acts', async () => {
    const order = [];
    const gate = deferred();
    let readStarted = false;
    const driver = {
      getStatus: () => ({ state: 'ONLINE' }),
      invoke: async (tool, args) => {
        order.push(tool);
        if (tool === 'list_windows' && !readStarted) {
          readStarted = true;
          await gate.promise;
          return { ok: true, result: mcpOk({ windows: [] }) };
        }
        if (tool === 'get_window_state') return { ok: true, result: mcpOk({ elements: [] }) };
        return { ok: true, result: mcpOk({}) };
      },
    };
    await withMockedCuaDriver(driver, async (mod) => {
      const acts = [
        ['cua_bring_to_front', { pid: 4242 }],
        ['cua_set_value', { pid: 4242, value: 'x' }],
        ['cua_press_key', { pid: 4242, key: 'escape' }],
        ['cua_type_text', { pid: 4242, text: 'hi' }],
        ['cua_double_click', { pid: 4242, x: 10, y: 10 }],
        ['cua_right_click', { pid: 4242, x: 10, y: 10 }],
        ['cua_drag', { pid: 4242, from_x: 1, from_y: 1, to_x: 2, to_y: 2 }],
        ['cua_scroll', { pid: 4242, direction: 'down' }],
      ];
      const reading = toolNamed(mod, 'cua_list_windows').fn({});
      await flush();
      const running = acts.map(([name, args]) => toolNamed(mod, name).fn(args));
      await flush();
      assert.deepEqual(order, ['list_windows'], 'no act may run while the read is pending');
      gate.resolve();
      await Promise.all([reading, ...running]);
      assert.deepEqual(order[0], 'list_windows');
      // set_value with no element_index does not read back; the others may do one
      // get_window_state each — but every act's own driver tool must come after the read.
      const firstActIdx = order.findIndex((t) => ['bring_to_front', 'set_value', 'press_key', 'type_text', 'double_click', 'right_click', 'drag', 'scroll'].includes(t));
      assert.ok(firstActIdx > 0, 'acts ran: ' + JSON.stringify(order));
      assert.equal(order.length > firstActIdx, true);
      assert.equal(order.includes('click'), false, 'cua_click was not part of this batch');
    });
  });

  it('an already-resolved latch does not delay an act (adjacent: a finished read leaves no latch)', async () => {
    const calls = [];
    const driver = {
      getStatus: () => ({ state: 'ONLINE' }),
      invoke: async (tool) => {
        calls.push(tool);
        if (tool === 'list_windows') return { ok: true, result: mcpOk({ windows: [] }) };
        return { ok: true, result: mcpOk({}) };
      },
    };
    await withMockedCuaDriver(driver, async (mod) => {
      await toolNamed(mod, 'cua_list_windows').fn({});
      await toolNamed(mod, 'cua_press_key').fn({ pid: 1, key: 'escape' });
      assert.deepEqual(calls, ['list_windows', 'press_key']);
    });
  });

  it('the pure latch: a synchronously throwing tracked fn becomes a rejected promise and leaves no pending read', async () => {
    const { createLatch } = require(LATCH_PATH);
    const latch = createLatch();
    const p = latch.track(() => { throw new Error('boom'); });
    await assert.rejects(p, /boom/);
    await Promise.resolve();
    assert.equal(latch.size(), 0, 'a rejected read must not stay in the latch');
    await latch.wait(); // an empty latch resolves (Promise.allSettled([]))
  });

  it('the pure latch: wait() awaits reads already in flight, and a read started after wait begins does not extend it', async () => {
    const { createLatch } = require(LATCH_PATH);
    const latch = createLatch();
    const first = deferred();
    const second = deferred();
    let firstDone = false;
    const read1 = latch.track(async () => { await first.promise; firstDone = true; return 'r1'; });
    const read2 = latch.track(async () => { await second.promise; return 'r2'; });
    assert.equal(latch.size(), 2);

    const waiter = latch.wait();
    // A read started after wait() was called is not part of this wait.
    const read3 = latch.track(async () => { await deferred().promise; return 'r3' });
    first.resolve();
    second.resolve();
    await waiter;
    assert.equal(firstDone, true);
    // All of the snapshot's reads settled; the later read is still pending.
    assert.equal(latch.size(), 1, 'the waiter awaited only the reads in flight when it was called');
    // Settle read3 so nothing leaks into the next test.
    read3.catch(() => {});
    await read1;
    await read2;
  });
});
