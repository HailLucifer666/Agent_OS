'use strict';
// Issue #228 (NEW-05 — red-team audit 2026-12-17): the session cookie's Secure
// flag was derived from req.secure, and no trust proxy was configured. Behind
// a TLS-terminating proxy (Render forwards plain HTTP) req.secure was false,
// so the session cookie was issued WITHOUT Secure.
//
// The mechanism that fixes it is #221's TRUST_PROXY_HOPS: behind a trusted
// proxy Express's req.protocol reads X-Forwarded-Proto, so req.secure — and
// with it sessionCookieOptions()'s `secure` — becomes true for an HTTPS
// request at the proxy. With the default (hops 0) X-Forwarded-Proto is
// ignored and the Secure flag cannot be spoofed on a direct connection.
//
// On the Phase 1 baseline (no trust proxy) test 1 is RED; this branch is
// stacked on fix/221-trusted-proxy-rate-limit where the setting exists.
// Probe M1 (app.set('trust proxy') removed, restored) turns test 1 red again.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createBus } = require('../src/core/bus');
const { createServer } = require('../server');

const TOKEN = 'secure-cookie-proxy-test-token-do-not-reuse';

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

function login(port, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ token: TOKEN });
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/auth/session', method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, extraHeaders || {}),
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function setCookieOf(res) {
  return (res.headers['set-cookie'] || []).join('\n');
}

async function boot(extraConfig) {
  const server = createServer(baseDeps(createBus({ historySize: 10 }), extraConfig));
  await server.ready;
  return { server, port: server.httpServer.address().port };
}

describe('issue #228 — session cookie Secure behind a TLS-terminating proxy', () => {
  test('TRUST_PROXY_HOPS=1 + X-Forwarded-Proto: https issues a Secure cookie (red on the Phase 1 baseline)', async () => {
    const { server, port } = await boot({ TRUST_PROXY_HOPS: 1 });
    try {
      const r = await login(port, { 'X-Forwarded-Proto': 'https' });
      assert.equal(r.status, 200, r.body);
      const sc = setCookieOf(r);
      assert.match(sc, /mythos_session=/, 'session cookie expected, got: ' + sc);
      assert.match(sc, /;\s*Secure(;|$)/i, 'the cookie must carry Secure behind the TLS terminator: ' + sc);
      assert.match(sc, /HttpOnly/i);
      assert.match(sc, /SameSite=Strict/i);
    } finally { await server.stop(); }
  });

  test('TRUST_PROXY_HOPS=1 over plain HTTP issues the cookie without Secure', async () => {
    const { server, port } = await boot({ TRUST_PROXY_HOPS: 1 });
    try {
      const r = await login(port, {});
      assert.equal(r.status, 200, r.body);
      const sc = setCookieOf(r);
      assert.match(sc, /mythos_session=/);
      assert.doesNotMatch(sc, /;\s*Secure(;|$)/i, 'no TLS, no Secure flag: ' + sc);
    } finally { await server.stop(); }
  });

  test('default (no trusted proxy): a spoofed X-Forwarded-Proto cannot force Secure', async () => {
    const { server, port } = await boot();
    try {
      const r = await login(port, { 'X-Forwarded-Proto': 'https' });
      assert.equal(r.status, 200, r.body);
      assert.doesNotMatch(setCookieOf(r), /;\s*Secure(;|$)/i,
        'X-Forwarded-Proto must be ignored when no proxy is trusted');
    } finally { await server.stop(); }
  });

  test('a client-forged left-most X-Forwarded-Proto cannot drop or fake Secure (review fix)', async () => {
    const { server, port } = await boot({ TRUST_PROXY_HOPS: 1 });
    try {
      // Proxy appended https after a forged http prefix -> the trusted hop says https.
      const a = await login(port, { 'X-Forwarded-Proto': 'http, https' });
      assert.equal(a.status, 200, a.body);
      assert.match(setCookieOf(a), /;\s*Secure(;|$)/i,
        'the right-most (proxy-appended) https must still set Secure: ' + setCookieOf(a));
      // Proxy appended http after a forged https prefix -> no Secure
      // (Express\'s req.secure reads the left-most value and would say https).
      const b = await login(port, { 'X-Forwarded-Proto': 'https, http' });
      assert.equal(b.status, 200, b.body);
      assert.doesNotMatch(setCookieOf(b), /;\s*Secure(;|$)/i,
        'the proxy-appended http must not be overridden by a forged https prefix');
    } finally { await server.stop(); }
  });
});
