'use strict';

// Issue #209 (red-team HA-H-2, 2026-12-17): the Live tool adapter subscribed to
// `voice.live.toolcancel` on the shared bus and discarded the unsubscribe
// function the bus returns. The server creates one adapter per WebSocket
// connection and deletes it from liveAdaptersByConnection on close, so every
// socket open/close left a stale subscriber on the bus forever.
//
// THE FIX. The adapter retains the unsubscribe and exposes destroy(); the
// server's ws 'close' path calls destroy() before dropping the map entry.
//
// Mutation probes (run 2026-12-20; applied+diffed, restored sha256-exact:
// live-tool-adapter 48a0e0ac…, server/index.js e29d1f20…):
//   P1  adapter destroy() made a no-op — all 4 tests red (unit + both server
//       wiring tests stay subscribed; two-adapter isolation red too).
//   P2  server close path skips destroy() — both server wiring tests red
//       (subscription survives socket close).
//   P3  retention dropped (plain bus.subscribe without storing the
//       unsubscribe) — all 4 tests red (typeof guard makes destroy a no-op).
//   P4  server reads the adapter under the wrong map key — both server wiring
//       tests red (nothing destroyed for this connection).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { createBus } = require('../src/core/bus');
const { createServer } = require('../server');
const { createLiveToolAdapter } = require('../src/core/voice/live-tool-adapter');

function trackingBus() {
  const handlers = new Map();
  return {
    emit(type, payload) { for (const fn of [...(handlers.get(type) || [])]) fn({ type, payload }); },
    subscribe(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
      let active = true;
      return () => { if (active) { active = false; handlers.get(type).delete(fn); } };
    },
    active(type) { return (handlers.get(type) || new Set()).size; },
  };
}

function adapterDeps(bus, overrides) {
  return Object.assign({
    leash: {
      check: () => ({ allow: true, requireConfirm: false, tier: 0, reason: 'within-autonomous-max' }),
      confirm: { create: () => 'confirm-1' },
    },
    dispatchAction: async () => ({ ok: true, result: {} }),
    bus,
    logger: { warn() {}, info() {} },
    connectionId: 'conn-1',
    memory: { working: { tick: 1 }, episodic: { write: async () => {} } },
    historyAppend: () => {},
    reflection: { noteTurn() {} },
    summarizeActionsForResult: () => null,
    getLiveSession: () => null,
  }, overrides || {});
}

function fakeFs() {
  return { vaultPath: (...s) => path.join('/test-vault', ...s) };
}

class FakeGeminiSocket extends EventEmitter {
  constructor() {
    super();
    this.OPEN = 1;
    this.CLOSED = 3;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
  }
  send(json) { this.sent.push(JSON.parse(json)); }
  close() {
    this.closed = true;
    this.readyState = this.CLOSED;
    this.emit('close', 1000, 'test-close');
  }
  simulateOpen() { this.readyState = this.OPEN; this.emit('open'); }
  serverFrame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
}

function baseDeps(bus, overrides) {
  const ov = overrides || {};
  const config = Object.assign({
    MYTHOS_PORT: 0, MYTHOS_BIND: '127.0.0.1', MYTHOS_NAME: 'TEST',
    MYTHOS_IDLE_SALIENCE: 0.3, ACTION_TIMEOUT_MS: 30000, MYTHOS_AUTH_TOKEN: '',
  }, ov.config || {});
  const base = {
    bus,
    config,
    logger: { info() {}, warn() {}, error() {} },
    memory: {
      working: { tick: 0, activeGoalId: null },
      episodic: { write: async () => {} },
      fs: fakeFs(),
      audit: { write: () => ({ ok: true }) },
    },
    goalsEffector: { listGoals: () => [], stats: () => ({ total: 0, done: 0, active: 0 }) },
    kanbanEffector: { listBoard: () => ({ cards: [] }) },
    pipelineEffector: { listAll: () => ({}) },
    effectors: {
      breakers: { allow: () => true },
      invoke: async () => ({ ok: true }),
      effectors: new Map(),
      catalog: () => [],
      get: () => undefined,
    },
    leash: {
      check: () => ({ allow: true, requireConfirm: false, tier: 0, reason: 'within-autonomous-max' }),
      confirm: { create: () => 'cf-1', accept: () => null, reject: () => true },
    },
    goals: { debitBudget: () => {} },
    probes: { getStatus: async () => ({ ok: true }) },
    agentActions: {
      assembleKanbanPlan: () => ({ job: { id: 'j1', status: 'queued' } }),
      buildKanbanCard: () => ({ job: { id: 'j1', status: 'queued' }, board: { cards: [] } }),
      reviewKanbanCard: () => ({ job: { id: 'j1', status: 'queued' } }),
    },
    buildRunner: { getJob: () => null, onJobUpdate: () => () => {} },
  };
  const merged = Object.assign({}, base, ov);
  merged.config = config;
  return merged;
}

function waitFor(fn, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function check() {
      let ok;
      try { ok = fn(); } catch { ok = false; }
      if (ok) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor: condition never became true'));
      setTimeout(check, 10);
    })();
  });
}

describe('#209: live tool adapter retains and releases its bus subscription', () => {
  it('destroy() unsubscribes this adapter from voice.live.toolcancel; calling it twice is safe', () => {
    const bus = trackingBus();
    const adapter = createLiveToolAdapter(adapterDeps(bus));
    assert.equal(bus.active('voice.live.toolcancel'), 1, 'adapter must subscribe while alive');
    assert.equal(typeof adapter.destroy, 'function', 'adapter must expose a destroy() for connection teardown');
    adapter.destroy();
    assert.equal(bus.active('voice.live.toolcancel'), 0, 'destroy() must drop the subscription it registered');
    assert.doesNotThrow(() => adapter.destroy());
    assert.equal(bus.active('voice.live.toolcancel'), 0);
  });

  it('destroying one adapter leaves another adapter on the same bus subscribed', () => {
    const bus = trackingBus();
    const a = createLiveToolAdapter(adapterDeps(bus, { connectionId: 'conn-a' }));
    const b = createLiveToolAdapter(adapterDeps(bus, { connectionId: 'conn-b' }));
    assert.equal(bus.active('voice.live.toolcancel'), 2);
    a.destroy();
    assert.equal(bus.active('voice.live.toolcancel'), 1, 'another connection\'s subscription must survive');
    b.destroy();
    assert.equal(bus.active('voice.live.toolcancel'), 0);
  });

  it('server ws close path destroys the connection adapter and removes only its subscription', async () => {
    const realBus = createBus({ historySize: 50 });
    let activeToolCancel = 0;
    const realSubscribe = realBus.subscribe.bind(realBus);
    realBus.subscribe = (pattern, handler) => {
      const unsub = realSubscribe(pattern, handler);
      if (pattern !== 'voice.live.toolcancel') return unsub;
      activeToolCancel += 1;
      let done = false;
      return () => { if (!done) { done = true; activeToolCancel -= 1; } unsub(); };
    };
    const sockets = [];
    const createLiveSocket = () => { const s = new FakeGeminiSocket(); sockets.push(s); return s; };
    const prevKey = process.env.GOOGLE_API_KEY;
    process.env.GOOGLE_API_KEY = 'test-key-for-issue-209';
    const server = createServer(baseDeps(realBus, { config: { VOICE_S2S_ENABLED: true }, createLiveSocket }));
    await server.ready;
    const { port } = server.httpServer.address();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
      ws.send(JSON.stringify({ type: 'live-open' }));
      await waitFor(() => sockets.length === 1);
      sockets[0].simulateOpen();
      sockets[0].serverFrame({ setupComplete: {} });
      await waitFor(() => sockets[0].sent.some((f) => f.setup));
      assert.equal(activeToolCancel, 1, 'one connection => one live toolcancel subscription');

      ws.close();
      await waitFor(() => sockets[0].closed === true);
      await waitFor(() => activeToolCancel === 0);
      assert.equal(activeToolCancel, 0, 'closing the socket must release the adapter subscription');
    } finally {
      if (prevKey === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = prevKey;
      await server.stop();
    }
  });

  it('two sockets: closing one leaves the other connection\'s subscription active until it closes too', async () => {
    const realBus = createBus({ historySize: 50 });
    let activeToolCancel = 0;
    const realSubscribe = realBus.subscribe.bind(realBus);
    realBus.subscribe = (pattern, handler) => {
      const unsub = realSubscribe(pattern, handler);
      if (pattern !== 'voice.live.toolcancel') return unsub;
      activeToolCancel += 1;
      let done = false;
      return () => { if (!done) { done = true; activeToolCancel -= 1; } unsub(); };
    };
    const sockets = [];
    const createLiveSocket = () => { const s = new FakeGeminiSocket(); sockets.push(s); return s; };
    const prevKey = process.env.GOOGLE_API_KEY;
    process.env.GOOGLE_API_KEY = 'test-key-for-issue-209-two';
    const server = createServer(baseDeps(realBus, { config: { VOICE_S2S_ENABLED: true }, createLiveSocket }));
    await server.ready;
    const { port } = server.httpServer.address();
    try {
      const openOne = async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
        ws.send(JSON.stringify({ type: 'live-open' }));
        return ws;
      };
      const ws1 = await openOne();
      await waitFor(() => sockets.length === 1);
      sockets[0].simulateOpen();
      sockets[0].serverFrame({ setupComplete: {} });
      await waitFor(() => sockets[0].sent.some((f) => f.setup));
      const ws2 = await openOne();
      await waitFor(() => sockets.length === 2);
      sockets[1].simulateOpen();
      sockets[1].serverFrame({ setupComplete: {} });
      await waitFor(() => sockets[1].sent.some((f) => f.setup));
      assert.equal(activeToolCancel, 2, 'each live connection subscribes once');

      ws1.close();
      await waitFor(() => sockets[0].closed === true);
      await waitFor(() => activeToolCancel === 1);
      assert.equal(activeToolCancel, 1, 'closing one socket must not unsubscribe the other connection');
      ws2.close();
      await waitFor(() => sockets[1].closed === true);
      await waitFor(() => activeToolCancel === 0);
      assert.equal(activeToolCancel, 0);
    } finally {
      if (prevKey === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = prevKey;
      await server.stop();
    }
  });
});
