'use strict';

// Phase 5 preflight evidence: the added branches that the per-issue test files
// did not reach. Each test here exists because a sabotage of the named branch
// SURVIVED the issue's own suite (kee preflight P2: "break it, name the test
// that goes red"). The mapping is recorded in the handoff; these are defensive
// paths on persistence, teardown and diagnostics, not new features.
//
// Probes: every branch named below was disabled once, the mutation was diffed
// before trusting it, this file went red, and the source was restored
// sha256-exact (2026-12-20).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { tempVaultDir, cleanupVaultDir } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createBus } = require('../src/core/bus');
const { createBuildRunner } = require('../src/core/effectors/build-runner');
const { createLiveFrameTrace, wrapLiveSocket, textLaneLatency } = require('../src/core/voice/live-frame-trace');
const spend = require('../src/core/brain/spend');

function withNow(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return fn(); } finally { Date.now = real; }
}

const T = Date.parse('2026-12-20T10:00:00Z');

test('attachStore refuses a store that cannot persist (no readJSON/writeJSON)', () => {
  spend._reset();
  try {
    assert.equal(spend.attachStore(null), false);
    assert.equal(spend.attachStore({ vaultPath() {} }), false, 'a fake store must not be attached');
    assert.equal(spend.attachStore({ readJSON() {}, writeJSON() {} }), true, 'a minimal JSON store is enough');
  } finally { spend._reset(); }
});

test('attaching the same store twice does not double-count the persisted day', () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    spend._reset();
    assert.equal(spend.attachStore(fs), true);
    withNow(T, () => spend.recordCall({ provider: 'groq', ok: true, inputTokens: 1, outputTokens: 1 }));
    spend._reset(); // counters now only on disk
    assert.equal(spend.attachStore(fs), true);
    assert.equal(spend.attachStore(fs), true); // idempotent
    withNow(T, () => assert.equal(spend.getStats().byProviderToday.groq.calls, 1));
  } finally { spend._reset(); cleanupVaultDir(dir); }
});

test('malformed persisted entries are skipped instead of throwing out of attachStore', () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    fs.writeJSON(spend.COUNTERS_REL_PATH, {
      byProviderDay: {
        groq: null,                                      // malformed provider map
        mistral: { '2026-12-20': null },                  // malformed day bucket
        zcode: { '2026-12-20': { calls: 'x', tokensIn: -5, tokensOut: 2 } }, // wrong values
      },
    });
    spend._reset();
    assert.equal(spend.attachStore(fs), true, 'a bad nested shape must not fail boot');
    withNow(T, () => {
      const stats = spend.getStats();
      // Only honest non-negative numbers survive; unknown provider/day shapes contribute nothing.
      assert.equal(stats.byProviderToday.zcode.tokensIn, 0);
      assert.equal(stats.byProviderToday.zcode.tokensOut, 2);
      assert.equal(stats.byProviderToday.zcode.calls, 0);
    });
  } finally { spend._reset(); cleanupVaultDir(dir); }
});

test('a failing counter write is reported once and never breaks recording', () => {
  const bus = createBus({ historySize: 50 });
  const realEmit = bus.emit.bind(bus);
  const anomalies = [];
  bus.emit = (type, payload) => {
    if (type === 'health.anomaly' && payload && payload.kind === 'quota-counters-persist-failed') {
      anomalies.push(payload);
      realEmit(type, payload);
      throw new Error('bus subscriber is down'); // the anomaly emit itself failing
    }
    return realEmit(type, payload);
  };
  const badStore = { readJSON: () => null, writeJSON: () => { throw new Error('disk full'); } };
  spend._reset();
  try {
    assert.equal(spend.attachStore(badStore, { bus }), true);
    let rec;
    withNow(T, () => { rec = spend.recordCall({ provider: 'groq', ok: true, inputTokens: 1, outputTokens: 1 }); });
    assert.ok(rec, 'recordCall must still return the record when persistence fails');
    assert.equal(anomalies.length, 1, 'the persistence failure must be reported, not swallowed');
    assert.match(anomalies[0].error, /disk full/);
  } finally { spend._reset(); }
});

test('a throwing anomaly bus cannot escape attachStore', () => {
  const busyStore = {
    readJSON() { return null; },
    readJSONStrict() { const err = new Error('file is locked'); err.code = 'EBUSY'; throw err; },
    writeJSON() {},
  };
  spend._reset();
  try {
    assert.equal(spend.attachStore(busyStore, { bus: { emit() { throw new Error('bus down'); } } }), true);
  } finally { spend._reset(); }
});

test('byProviderToday carries failures, not only calls and tokens', () => {
  spend._reset();
  try {
    withNow(T, () => {
      spend.recordCall({ provider: 'groq', ok: false, inputTokens: 1, outputTokens: 1, error: 'rate limited' });
      assert.equal(spend.getStats().byProviderToday.groq.failures, 1);
    });
  } finally { spend._reset(); }
});

test('the re-verification warnings of a successful retry are recorded on the job', async () => {
  let verifies = 0;
  let generation = 0;
  const runner = createBuildRunner({
    config: {},
    vault: { readJSON() { return null; }, readJSONStrict: () => ({ jobs: [] }), writeJSON() {} },
    buildEngine: {
      generate: async () => ({ content: generation++ === 0 ? 'first draft' : 'repaired draft', offline: false }),
    },
    verifier: {
      verify: async () => {
        verifies += 1;
        return verifies === 1
          ? { pass: false, issues: ['missing cta'], warnings: [] }
          : { pass: true, issues: [], warnings: ['style advisory from the judge'] };
      },
    },
  });
  const job = runner.enqueue({ kind: 'build', prompt: 'Build a page', run: async () => ({}) });
  const finished = await new Promise((resolve) => {
    const unsubscribe = runner.onJobUpdate((j) => {
      if (j.id === job.id && (j.status === 'done' || j.status === 'failed')) { unsubscribe(); resolve(j); }
    });
  });
  assert.equal(finished.status, 'done', finished.error);
  assert.deepEqual(finished.verifyWarnings, ['style advisory from the judge']);
});

test('observe ignores frames that are not objects instead of throwing', () => {
  const lines = [];
  const trace = createLiveFrameTrace({ logger: { info: (event, fields) => lines.push({ event, fields }), warn() {} } });
  assert.doesNotThrow(() => { trace.observe(null); trace.observe('frame'); trace.observe(42); });
  assert.equal(lines.length, 0);
});

test('textLaneLatency refuses a non-number instead of coercing it', () => {
  assert.equal(textLaneLatency('1000', 2500), null);
  assert.equal(textLaneLatency(1000, '2500'), null);
  assert.deepEqual(textLaneLatency(1000, 2500), { msToFirstChunk: 1500 });
});

class FakeSocket extends EventEmitter {
  constructor() { super(); this.OPEN = 1; this.CLOSED = 3; this.readyState = 0; this.sent = []; }
  send(json) { this.sent.push(JSON.parse(json)); }
  close() { this.readyState = this.CLOSED; this.emit('close', 1000, 'test-close'); }
}

test('a failing trace warns once, not once per frame', () => {
  let warnings = 0;
  const socket = new FakeSocket();
  const wrapped = wrapLiveSocket(() => socket, {
    config: { LIVE_FRAME_TRACE: true },
    logger: { info() { throw new Error('trace logger down'); }, warn() { warnings += 1; } },
  });
  wrapped('ws://fake');
  socket.emit('message', Buffer.from(JSON.stringify({ serverContent: { turnComplete: true } })));
  socket.emit('message', Buffer.from(JSON.stringify({ serverContent: { turnComplete: true } })));
  assert.equal(warnings, 1, 'one warning per traced socket, not one per frame');
});

test('an unreadable counter store is reported and stays in-memory (not mistaken for empty)', () => {
  const bus = createBus({ historySize: 50 });
  const busyStore = {
    readJSON() { return null; },
    readJSONStrict() { const err = new Error('file is locked'); err.code = 'EBUSY'; throw err; },
    writeJSON() {},
  };
  spend._reset();
  try {
    assert.equal(spend.attachStore(busyStore, { bus }), true);
    const reported = bus.history((e) => e.type === 'health.anomaly' && e.payload.kind === 'quota-counters-load-failed');
    assert.equal(reported.length, 1);
    assert.match(reported[0].payload.error, /locked/);
  } finally { spend._reset(); }
});

test('a second store instance over the same vault does not add the file twice', () => {
  const dir = tempVaultDir();
  try {
    const fsA = createFsStore(() => dir, null);
    spend._reset();
    spend.attachStore(fsA);
    withNow(T, () => spend.recordCall({ provider: 'groq', ok: true, inputTokens: 1, outputTokens: 1 }));
    const fsB = createFsStore(() => dir, null); // distinct instance, same vault file
    spend.attachStore(fsB);
    withNow(T, () => assert.equal(spend.getStats().byProviderToday.groq.calls, 1, 'memory is authoritative once counters exist'));
  } finally { spend._reset(); cleanupVaultDir(dir); }
});

test('an array-shaped byProviderDay is rejected, not loaded as providers', () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    fs.writeJSON(spend.COUNTERS_REL_PATH, { byProviderDay: [{ '2026-12-20': { calls: 9, tokensIn: 0, tokensOut: 0, failures: 0 } }] });
    spend._reset();
    spend.attachStore(fs);
    withNow(T, () => assert.deepEqual(spend.getStats().byProviderToday, {}, 'an array is not a provider map'));
  } finally { spend._reset(); cleanupVaultDir(dir); }
});
