'use strict';

// test/cua-adapter-input-gate.test.js — the adapter DOOR, not the effector surface.
//
// Three questions that all answer "what does the cua-driver adapter refuse, and what
// does it let through?", split out of cua-tool-surface-expansion.test.js when that
// file crossed the 800-line house limit:
//
//   1. the BUG-354 kill budget — which tools spend a driver kill on timeout;
//   2. MYTHOS's own window — every act is refused there, before the driver is asked;
//   3. the reads that would have been dead on arrival had they missed READ_ONLY_TOOLS.
//
// All three drive the REAL adapter against a stubbed child and a stubbed pc-child,
// because a source-shape assertion over a Set literal cannot tell you whether the
// gate actually reached the call. The effector-level behaviour of the same tools is
// in cua-tool-surface-expansion.test.js; nothing here imports from-cua.js.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { wedgedDriver } = require('./helpers/cua-wedged-driver');

const ADAPTER_PATH = path.resolve(__dirname, '../adapters/cua-driver/index.js');

// ---------------------------------------------------------------------------
// Input-injection classification — BEHAVIOURAL, using BUG-354's own harness.
//
// The adapter kills the driver when an INPUT-INJECTING call times out, so that
// input cannot land after the caller was told it failed. Which tools are in that
// set is load-bearing, and a source-shape assertion over a Set literal cannot
// tell you whether the budget actually charges them. So: wedge the driver, time
// the call out, and read `killed`.
// ---------------------------------------------------------------------------
describe('input-injection classification — the timeout-kill budget charges the right tools', () => {
  let adapter;
  let pcChildForDoor;

  function makeWedgedChild() {
    return wedgedDriver();
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitOnline(deadlineMs) {
    const until = Date.now() + (deadlineMs || 3000);
    while (Date.now() < until) {
      if (adapter.getStatus().state === 'ONLINE') return true;
      await sleep(5);
    }
    return false;
  }

  before(async () => {
    // The adapter's input gate asks pc-child which window a pid reaches, and
    // refuses when pc-child cannot answer. These tests are about the timeout
    // budget, not the gate, so pc-child answers that pid 1 is an ordinary window.
    pcChildForDoor = require('../adapters/pc-child');
    await pcChildForDoor.startPcChild({ spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      child.stdin = { write: (s) => {
        const c = JSON.parse(s);
        const result = c.cmd === 'input_target'
          ? { windows: [{ role: 'the target window', kind: 'ordinary', why: '', hwnd: 1, pid: 1, start: '1', process: 'notepad', title: 'Notepad' }] }
          : {};
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ id: c.id, ok: true, result }) + '\n')));
      } };
      return child;
    } });
  });

  after(() => { if (pcChildForDoor) pcChildForDoor.shutdownPcChild(); });

  beforeEach(() => {
    delete require.cache[ADAPTER_PATH];
    adapter = require(ADAPTER_PATH);
  });
  afterEach(() => { if (adapter) adapter.shutdownCuaDriver(); });

  async function wedgeAndTimeOut(toolName, args) {
    let child;
    adapter.startCuaDriver({
      commandTimeoutMs: 30,
      spawnImpl: () => { child = makeWedgedChild(); return child; },
    });
    assert.ok(await waitOnline(), 'the driver must reach ONLINE before the call under test');
    const r = await adapter.invoke(toolName, args);
    return { r, child };
  }

  it('kills the driver for type_text — characters in flight cannot be recalled', async () => {
    const { r, child } = await wedgeAndTimeOut('type_text', { text: 'hi', pid: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.timedOut, true);
    assert.equal(child.killed, true);
  });

  it('kills the driver for press_key — a key in flight cannot be recalled', async () => {
    const { r, child } = await wedgeAndTimeOut('press_key', { key: 'return', pid: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.timedOut, true);
    assert.equal(child.killed, true);
  });

  it('kills the driver for the pointer acts — pointer input in flight cannot be recalled', async () => {
    for (const [tool, args] of [
      ['double_click', { pid: 1, element_index: 4, window_id: 1 }],
      ['right_click', { pid: 1, element_index: 4, window_id: 1 }],
      ['drag', { pid: 1, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ['scroll', { pid: 1, direction: 'down' }],
    ]) {
      const { r, child } = await wedgeAndTimeOut(tool, args);
      assert.equal(r.ok, false, tool + ' should time out against a wedged driver');
      assert.equal(r.timedOut, true);
      assert.equal(child.killed, true,
        tool + ' is input-injecting — a wedged call must kill the driver so it cannot land after the caller was told it failed');
      adapter.shutdownCuaDriver();
    }
  });

  it('does NOT kill the driver for set_value — a ValuePattern write is not input in flight', async () => {
    const { r, child } = await wedgeAndTimeOut('set_value', { pid: 1, value: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.timedOut, true);
    assert.equal(child.killed, false,
      'a pattern call on an addressed element leaves nothing half-delivered to abandon; killing the '
      + 'driver for it trades a harmless wait for a dead surface');
  });

  it('does NOT kill the driver for the new read tools — they act in no window at all', async () => {
    for (const tool of ['list_apps', 'health_report', 'get_accessibility_tree']) {
      const { r, child } = await wedgeAndTimeOut(tool, {});
      assert.equal(r.ok, false, tool + ' should time out against a wedged driver');
      assert.equal(child.killed, false, tool + ' is a read — it must not spend a kill');
      adapter.shutdownCuaDriver();
    }
  });
});

// ---------------------------------------------------------------------------
// The act matrix's "pid of MYTHOS's own window" cell, exercised at the real
// door. The acts carry no self-window check of their own on purpose (a second
// copy of that rule would only consult a cached snapshot and could disagree
// with the gate); this test is what proves the first copy is actually reached.
// ---------------------------------------------------------------------------
describe('the adapter refuses an act aimed at MYTHOS\'s own window', () => {
  let adapter;
  let pcChildForDoor;

  before(async () => {
    pcChildForDoor = require('../adapters/pc-child');
    await pcChildForDoor.startPcChild({ spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      child.stdin = { write: (s) => {
        const c = JSON.parse(s);
        const result = c.cmd === 'input_target'
          ? { windows: [{ role: 'the HUD', kind: 'own', why: 'MYTHOS HUD window', hwnd: 2, pid: 7, start: '7', process: 'electron' }] }
          : {};
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ id: c.id, ok: true, result }) + '\n')));
      } };
      return child;
    } });
  });

  after(() => {
    if (adapter) adapter.shutdownCuaDriver();
    if (pcChildForDoor) pcChildForDoor.shutdownPcChild();
  });

  it('type_text, press_key and set_value are all refused BEFORE the driver is asked', async () => {
    delete require.cache[ADAPTER_PATH];
    adapter = require(ADAPTER_PATH);
    adapter.startCuaDriver({ commandTimeoutMs: 30, spawnImpl: () => wedgedDriver() });
    const until = Date.now() + 3000;
    while (Date.now() < until && adapter.getStatus().state !== 'ONLINE') {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(adapter.getStatus().state, 'ONLINE');

    const calls = [
      ['type_text', { text: 'hi', pid: 7 }],
      ['press_key', { key: 'return', pid: 7 }],
      ['set_value', { pid: 7, value: 'x' }],
      ['double_click', { pid: 7, element_index: 4, window_id: 2 }],
      ['right_click', { pid: 7, element_index: 4, window_id: 2 }],
      ['drag', { pid: 7, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ['scroll', { pid: 7, direction: 'down' }],
    ];
    for (const [tool, args] of calls) {
      const r = await adapter.invoke(tool, args);
      assert.equal(r.ok, false, tool + ' must be refused');
      assert.match(String(r.result), /own window/, tool + ' must name the reason');
      assert.notEqual(r.timedOut, true,
        tool + ' was refused before the request went out — a timeout here means the gate let it through');
    }
  });
});

// ---------------------------------------------------------------------------
// The gate that would have made Phase 1 dead on arrival.
// ---------------------------------------------------------------------------
describe('the adapter lets the new reads through its input gate', () => {
  it('list_apps / health_report / get_accessibility_tree are not asked for a pid', async () => {
    // inputGate REFUSES any tool outside CUA_NOT_INPUT that cannot name a pid.
    // A read tool left out of that set answers "needs the pid of its window" to
    // every call — which is why READ_ONLY_TOOLS and CUA_NOT_INPUT are now one
    // derived list rather than two hand-kept ones.
    const adapterMod = require(ADAPTER_PATH);
    const wedged = [];
    adapterMod.startCuaDriver({
      commandTimeoutMs: 30,
      spawnImpl: () => wedgedDriver((proc) => wedged.push(proc)),
    });
    const until = Date.now() + 3000;
    while (Date.now() < until && adapterMod.getStatus().state !== 'ONLINE') {
      await new Promise((r) => setTimeout(r, 5));
    }
    try {
      for (const tool of ['list_apps', 'health_report', 'get_accessibility_tree']) {
        const r = await adapterMod.invoke(tool, {});
        assert.doesNotMatch(String(r.result || ''), /needs the pid of its window/,
          tool + ' was refused by the input gate — it is missing from READ_ONLY_TOOLS/CUA_NOT_INPUT, '
          + 'so the tool is dead on arrival however well its effector is written');
      }
    } finally {
      adapterMod.shutdownCuaDriver();
    }
  });
});
