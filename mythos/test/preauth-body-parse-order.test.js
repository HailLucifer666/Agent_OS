'use strict';
// Issue #203 (H6 — red-team audit 2026-12-17): request body parsing ran BEFORE
// auth, CORS-origin and rate limiting.
//
// app.use(express.json({ limit: '1mb' })) was mounted before the /api
// crossOriginGuard, the global rate limiter and requireToken. Every request
// was JSON-parsed before any origin check, rate limit or authentication — an
// unauthenticated client reached the parser (including the body-parser@2.3.0
// DoS advisory fixed in 2.4.0) and a malformed body produced a parser 400
// before the auth gate could answer 401 / the origin guard 403 / the limiter 429.
//
// After the fix:
//   - The JSON parser is mounted on /api AFTER crossOriginGuard, the global
//     rate limiter and requireToken. Unauthenticated, cross-origin and
//     rate-limited requests are refused without the body being parsed.
//   - /api/auth/session (exempt from requireToken — it IS the way in) parses
//     its own body AFTER its tight per-route exchange limiter.
//   - Authenticated requests still parse normally, and the raw-audio route
//     keeps its own route-level parser.
//
// Probes run 2026-12-19, all RED against this commit's fix (each restored after):
//   M1 the early global express.json() restored → auth/origin/rate-limit/6th-attempt tests red;
//   M2 the requireToken wrapper stops parsing the body → authenticated-parse test red;
//   M3 the login route's own parseJson removed → valid token exchange red;
//   M4 the login route parses before its exchange limiter → 5-malformed-6th-429 test red.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createBus } = require('../src/core/bus');
const { createServer } = require('../server');

const TOKEN = 'preauth-body-parse-test-token-do-not-reuse';

function fakeFs() {
  return { vaultPath: (...s) => require('node:path').join('/test-vault', ...s) };
}

function baseDeps(bus, overrides) {
  return Object.assign({
    bus,
    config: { MYTHOS_PORT: 0, MYTHOS_BIND: '127.0.0.1', MYTHOS_NAME: 'TEST', MYTHOS_IDLE_SALIENCE: 0.3, ACTION_TIMEOUT_MS: 30000, MYTHOS_AUTH_TOKEN: TOKEN },
    logger: { info() {}, warn() {}, error() {} },
    memory: { working: { tick: 0, activeGoalId: null }, episodic: { write: async () => {} }, fs: fakeFs() },
    goalsEffector: {
      addGoal: (text, category) => [{ id: 'g1', text, category }],
      listGoals: () => [{ id: 'g1', text: 'buy milk' }],
      stats: () => ({ total: 1, done: 0, active: 1 }),
    },
    kanbanEffector: { listBoard: () => ({ cards: [] }) },
    pipelineEffector: { listAll: () => ({}) },
    effectors: { breakers: new Map(), invoke: async () => ({ ok: true }), effectors: new Map() },
    leash: { confirm: { create: () => 'cf-1', accept: () => null, reject: () => true } },
    goals: { debitBudget: () => {} },
    probes: { getStatus: async () => ({ ok: true }) },
    agentActions: { assembleKanbanPlan: () => ({}), buildKanbanCard: () => ({}), reviewKanbanCard: () => ({}) },
    buildRunner: { getJob: () => null, onJobUpdate: () => () => {} },
  }, overrides || {});
}

function httpReq(port, method, pathName, rawBody, headers) {
  return new Promise((resolve, reject) => {
    const data = rawBody === undefined || rawBody === null ? '' : rawBody;
    const req = http.request({
      host: '127.0.0.1', port, path: pathName, method,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {}),
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function boot(overrides) {
  const bus = createBus({ historySize: 20 });
  const server = createServer(baseDeps(bus, overrides));
  await server.ready;
  return { server, port: server.httpServer.address().port };
}

const MALFORMED = '{"text": ';
const BEARER = { Authorization: 'Bearer ' + TOKEN };

describe('issue #203 — auth, origin and rate limit run before body parsing (red before the fix)', () => {
  test('an unauthenticated malformed JSON body is rejected by the auth gate (401), not the parser (400)', async () => {
    const { server, port } = await boot();
    try {
      const r = await httpReq(port, 'POST', '/api/goals', MALFORMED);
      assert.equal(r.status, 401, 'auth must run before the JSON parser; got ' + r.status + ' ' + r.body);
      const control = await httpReq(port, 'POST', '/api/goals', JSON.stringify({ text: 'x' }));
      assert.equal(control.status, 401, 'valid JSON without auth is 401 either way');
    } finally { await server.stop(); }
  });

  test('a disallowed Origin is rejected (403) before the body is parsed', async () => {
    const { server, port } = await boot();
    try {
      const r = await httpReq(port, 'POST', '/api/goals', MALFORMED, Object.assign({ Origin: 'https://evil.example' }, BEARER));
      assert.equal(r.status, 403, 'origin guard must run before the JSON parser; got ' + r.status + ' ' + r.body);
    } finally { await server.stop(); }
  });

  test('the global rate limiter (429) applies before the body is parsed', async () => {
    const prev = process.env.RATE_LIMIT_GLOBAL;
    process.env.RATE_LIMIT_GLOBAL = '2';
    let srv;
    try {
      srv = await boot();
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await httpReq(srv.port, 'POST', '/api/goals', MALFORMED)).status);
      }
      assert.deepEqual(statuses, [401, 401, 429],
        'the limiter must count these requests before the parser can refuse them; got ' + JSON.stringify(statuses));
    } finally {
      if (prev === undefined) delete process.env.RATE_LIMIT_GLOBAL; else process.env.RATE_LIMIT_GLOBAL = prev;
      if (srv) await srv.server.stop();
    }
  });

  test('authenticated requests still parse: malformed is 400, valid reaches the handler', async () => {
    const { server, port } = await boot();
    try {
      const bad = await httpReq(port, 'POST', '/api/goals', MALFORMED, BEARER);
      assert.equal(bad.status, 400, 'with auth the parser still rejects malformed JSON');
      const ok = await httpReq(port, 'POST', '/api/goals', JSON.stringify({ text: 'buy milk' }), BEARER);
      assert.equal(ok.status, 200, 'authenticated valid JSON must reach the route: ' + ok.body);
      assert.match(ok.body, /buy milk/);
    } finally { await server.stop(); }
  });
});

describe('issue #203 — /api/auth/session parses its body after its own limiter (red before the fix)', () => {
  test('5 malformed attempts are 400 and the 6th is 429 (the exchange limiter sees them before the parser)', async () => {
    const { server, port } = await boot();
    try {
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        statuses.push((await httpReq(port, 'POST', '/api/auth/session', MALFORMED)).status);
      }
      assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429],
        'the per-route limiter must run before the parser; got ' + JSON.stringify(statuses));
    } finally { await server.stop(); }
  });

  test('a valid token exchange still parses and sets the session cookie', async () => {
    const { server, port } = await boot();
    try {
      const r = await httpReq(port, 'POST', '/api/auth/session', JSON.stringify({ token: TOKEN }));
      assert.equal(r.status, 200, r.body);
      const sc = (r.headers['set-cookie'] || []).join(';');
      assert.match(sc, /mythos_session=/, 'session cookie expected, got: ' + sc);
    } finally { await server.stop(); }
  });
});
