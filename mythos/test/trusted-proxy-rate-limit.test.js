'use strict';
// Issue #221 (M14 — red-team audit 2026-12-17): the rate limiter keyed on the
// socket IP and the server never set `trust proxy`. Behind Render's
// TLS-terminating proxy every client arrives from the proxy address, so all
// clients share ONE 240/min global bucket — one noisy client exhausts it for
// everyone.
//
// After the fix: TRUST_PROXY_HOPS (schema, default 0 = direct/loopback
// deployment) sets Express `trust proxy` to the configured hop count. With
// hops=1 behind one proxy, req.ip — the limiter key — is the address the
// proxy appended (the rightmost X-Forwarded-For entry), so distinct clients
// get distinct buckets. With the default 0, Express ignores X-Forwarded-For
// entirely: a client-supplied header cannot mint buckets (pinned).
//
// Probes run 2026-12-19, all RED against this commit's fix (each restored after):
//   M1 app.set('trust proxy') removed → distinct-clients + spoofed-prefix tests red;
//   M2c trust proxy always forced to one hop (ignores the hops=0 default) →
//      the default-unspoofable pin goes red;
//   M3 one hop over-trusted (hops + 1) → the spoofed leftmost X-Forwarded-For
//      becomes the key and the spoofed-prefix test goes red.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const WebSocket = require('ws');
const { createBus } = require('../src/core/bus');
const { createServer } = require('../server');

const TOKEN = 'trusted-proxy-rate-limit-test-token-do-not-reuse';

function baseDeps(bus, extraConfig) {
  return {
    bus,
    config: Object.assign({
      MYTHOS_PORT: 0, MYTHOS_BIND: '127.0.0.1', MYTHOS_NAME: 'TEST',
      MYTHOS_IDLE_SALIENCE: 0.3, ACTION_TIMEOUT_MS: 30000, MYTHOS_AUTH_TOKEN: TOKEN,
    }, extraConfig || {}),
    logger: { info() {}, warn() {}, error() {} },
    memory: { working: { tick: 0, activeGoalId: null }, episodic: { write: async () => {} }, fs: { vaultPath: (...s) => path.join('/test-vault', ...s) } },
    goalsEffector: { addGoal: () => [], listGoals: () => [], stats: () => ({ total: 0, done: 0, active: 0 }) },
    kanbanEffector: { listBoard: () => ({ cards: [] }) },
    pipelineEffector: { listAll: () => ({}) },
    effectors: { breakers: new Map(), invoke: async () => ({ ok: true }), effectors: new Map() },
    leash: { confirm: { create: () => 'cf-1', accept: () => null, reject: () => true } },
    goals: { debitBudget: () => {} },
    probes: { getStatus: async () => ({ ok: true }) },
    agentActions: { assembleKanbanPlan: () => ({}), buildKanbanCard: () => ({}), reviewKanbanCard: () => ({}) },
    buildRunner: { getJob: () => null, onJobUpdate: () => () => {} },
  };
}

function statusOf(port, headers) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/status', headers: headers || {} }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
}

async function boot(extraConfig) {
  const server = createServer(baseDeps(createBus({ historySize: 10 }), extraConfig));
  await server.ready;
  return { server, port: server.httpServer.address().port };
}

async function withGlobalMax(max, fn) {
  const prev = process.env.RATE_LIMIT_GLOBAL;
  process.env.RATE_LIMIT_GLOBAL = String(max);
  try { return await fn(); }
  finally { if (prev === undefined) delete process.env.RATE_LIMIT_GLOBAL; else process.env.RATE_LIMIT_GLOBAL = prev; }
}

function wsStatus(port, xff) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'X-Forwarded-For': xff } });
    ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
    ws.on('open', () => { try { ws.close(); } catch (_) {} resolve('opened'); });
    ws.on('error', () => resolve('error'));
  });
}

describe('issue #221 — rate-limit key follows trusted proxy hops (red before the fix)', () => {
  test('default (no TRUST_PROXY_HOPS): X-Forwarded-For cannot mint separate buckets (unspoofable)', async () => {
    await withGlobalMax(2, async () => {
      const { server, port } = await boot();
      try {
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '1.1.1.1' }), 401);
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '2.2.2.2' }), 401);
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '3.3.3.3' }), 429,
          'a client-supplied X-Forwarded-For must not create a fresh bucket when no proxy is trusted');
      } finally { await server.stop(); }
    });
  });

  test('TRUST_PROXY_HOPS=1: distinct clients behind the proxy get distinct buckets', async () => {
    await withGlobalMax(2, async () => {
      const { server, port } = await boot({ TRUST_PROXY_HOPS: 1 });
      try {
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '1.1.1.1' }), 401);
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '1.1.1.1' }), 401);
        // A second client must NOT be throttled by the first client's bucket.
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '2.2.2.2' }), 401,
          'behind a trusted proxy, another client must have its own bucket');
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '1.1.1.1' }), 429,
          'the first client is still throttled on its own bucket');
      } finally { await server.stop(); }
    });
  });

  test('TRUST_PROXY_HOPS=1: a spoofed left-most X-Forwarded-For entry cannot reset a real client bucket', async () => {
    await withGlobalMax(1, async () => {
      const { server, port } = await boot({ TRUST_PROXY_HOPS: 1 });
      try {
        // The proxy APPENDS the real client (5.5.5.5); a client-forged prefix is ignored.
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '9.9.9.9, 5.5.5.5' }), 401);
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '1.2.3.4, 6.6.6.6' }), 401,
          'a different real client gets its own bucket');
        assert.equal(await statusOf(port, { 'X-Forwarded-For': '8.8.8.8, 5.5.5.5' }), 429,
          'changing only the forged prefix must not escape the real client bucket');
      } finally { await server.stop(); }
    });
  });

  test('TRUST_PROXY_HOPS=1: the WS-upgrade limiter keys on the proxy-appended client address too (review fix)', async () => {
    const prev = process.env.RATE_LIMIT_WS_UPGRADE;
    process.env.RATE_LIMIT_WS_UPGRADE = '1';
    const { server, port } = await boot({ TRUST_PROXY_HOPS: 1 });
    try {
      const a1 = await wsStatus(port, '1.1.1.1');
      assert.notEqual(a1, 429, 'first upgrade from client A must not be rate-limited; got ' + a1);
      const a2 = await wsStatus(port, '1.1.1.1');
      assert.equal(a2, 429, 'client A\'s second upgrade exceeds its own bucket');
      const b1 = await wsStatus(port, '2.2.2.2');
      assert.notEqual(b1, 429, 'client B must have its own WS-upgrade bucket behind the proxy; got ' + b1);
    } finally {
      await server.stop();
      if (prev === undefined) delete process.env.RATE_LIMIT_WS_UPGRADE; else process.env.RATE_LIMIT_WS_UPGRADE = prev;
    }
  });
});
