'use strict';

// Issue #208 (red-team HA-H-1, 2026-12-17): getQuotaStatus() read
// stats.byProvider, which spend.getStats() builds from the 200-entry rolling
// `recent` ring buffer rather than a per-day bucket, so a "daily" quota counted
// previous days' calls until newer calls evicted them and capped at the ring
// size on busy days. It also mixed clocks: spend bucketed byDay with the local
// day while quota advertised a UTC reset for resetsTz:'UTC' providers.
//
// THE FIX. spend.recordCall keeps a persisted per-provider per-day counter
// keyed by the provider's own reset timezone (quota.PROVIDER_QUOTAS[provider]
// .resetsTz, UTC fallback); getStats() exposes byProviderToday from that
// counter; getQuotaStatus() reads only byProviderToday. The counters attach to
// the vault fs-store at server construction (Checkpoints/provider-quota-
// counters.json) so a restart does not forget today's usage. byProvider stays
// as the recent-usage view the HUD token widget uses.
//
// Mutation probes (run 2026-12-20; applied+diffed, restored sha256-exact):
//   P1  quota reads byProvider again — ring-buffer test + ignores-byProvider
//       test red.
//   P2  spend buckets by local todayKey() instead of the provider's timezone —
//       provider-timezone test red.
//   P3  quota advertises a UTC reset for a non-UTC provider — timezone test red.
//   P4  recordCall stops persisting — restart-reload test red.
//   P5  attachStore stops loading the file — restart-reload test red.
//   P6  getStats sums all days instead of today's provider day — UTC rollover
//       test red.
//   P7  createServer stops attaching the store — server wiring test red.
//   P8  nextResetInTz drops its second DST pass — the Sydney spring/fall
//       assertions go red (one pass returns 13:00Z/14:00Z, an hour off).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tempVaultDir, cleanupVaultDir } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createBus } = require('../src/core/bus');
const { createServer } = require('../server');
const spend = require('../src/core/brain/spend');
const quota = require('../src/core/quota');

function withNow(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return fn(); } finally { Date.now = real; }
}

function serverBaseDeps(bus, fs) {
  return {
    bus,
    config: { MYTHOS_PORT: 0, MYTHOS_BIND: '127.0.0.1', MYTHOS_NAME: 'TEST', MYTHOS_IDLE_SALIENCE: 0.3, ACTION_TIMEOUT_MS: 30000 },
    logger: { info() {}, warn() {}, error() {} },
    memory: { working: { tick: 0, activeGoalId: null }, episodic: { write: async () => {} }, fs },
    goalsEffector: { listGoals: () => [], stats: () => ({ total: 0, done: 0, active: 0 }) },
    kanbanEffector: { listBoard: () => ({ cards: [] }) },
    pipelineEffector: { listAll: () => ({}) },
    effectors: { breakers: new Map(), invoke: async () => ({ ok: true }), effectors: new Map() },
    leash: { confirm: { create: () => 'cf-1', accept: () => null, reject: () => true } },
    goals: { debitBudget: () => {} },
    probes: { getStatus: async () => ({}) },
    agentActions: {},
    buildRunner: { getJob: () => null, onJobUpdate: () => () => {} },
  };
}

test('#208: quota usage counts every call today, even past the 200-entry ring buffer', () => {
  spend._reset();
  try {
    const T = Date.parse('2026-12-20T10:00:00Z');
    withNow(T, () => {
      for (let i = 0; i < 250; i += 1) spend.recordCall({ provider: 'groq', ok: true, inputTokens: 1, outputTokens: 1 });
      const stats = spend.getStats();
      assert.equal(stats.byProvider.groq.calls, 200, 'precondition: the rolling ring buffer only holds the newest 200 calls');
      const q = quota.getQuotaStatus('groq', stats);
      assert.equal(q.unit, 'requests');
      assert.equal(q.used, 250, 'daily quota must come from the day counter, not the ring buffer');
      assert.equal(q.remaining, 750);
    });
  } finally { spend._reset(); }
});

test('#208: UTC day rollover excludes yesterday and resetsAt names the next UTC midnight; counters persist across attach', () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    spend._reset();
    assert.equal(spend.attachStore(fs), true);
    const before = Date.parse('2026-12-20T23:50:00Z');
    withNow(before, () => {
      for (let i = 0; i < 5; i += 1) spend.recordCall({ provider: 'groq', ok: true, inputTokens: 1, outputTokens: 1 });
      const q = quota.getQuotaStatus('groq', spend.getStats());
      assert.equal(q.used, 5);
      assert.equal(q.resetsAt, '2026-12-21T00:00:00.000Z');
    });
    const after = Date.parse('2026-12-21T00:10:00Z');
    withNow(after, () => {
      for (let i = 0; i < 3; i += 1) spend.recordCall({ provider: 'groq', ok: true, inputTokens: 1, outputTokens: 1 });
      const stats = spend.getStats();
      assert.equal(stats.byProviderToday.groq.calls, 3);
      const q = quota.getQuotaStatus('groq', stats);
      assert.equal(q.used, 3, 'yesterday\'s 5 UTC calls must not count on the new UTC day');
      assert.equal(q.resetsAt, '2026-12-22T00:00:00.000Z');
    });
    const onDisk = fs.readJSON(spend.COUNTERS_REL_PATH, null);
    assert.ok(onDisk && onDisk.byProviderDay && onDisk.byProviderDay.groq, 'counters must be written to the vault');
    assert.equal(onDisk.byProviderDay.groq['2026-12-20'].calls, 5);
    assert.equal(onDisk.byProviderDay.groq['2026-12-21'].calls, 3);

    // Simulated restart: fresh in-memory state re-attached to the same vault.
    spend._reset();
    assert.equal(spend.attachStore(fs), true);
    withNow(after, () => {
      assert.equal(spend.getStats().byProviderToday.groq.calls, 3, 'persisted counters must reload after restart');
    });
  } finally { spend._reset(); cleanupVaultDir(dir); }
});

test('#208: provider resetsTz controls the day bucket and resetsAt', () => {
  const orig = quota.PROVIDER_QUOTAS.groq.resetsTz;
  quota.PROVIDER_QUOTAS.groq.resetsTz = 'America/New_York';
  spend._reset();
  try {
    // 2026-12-20T02:00Z = 2026-12-19 21:00 EST (Dec 19 in New York, Dec 20 in UTC).
    const t1 = Date.parse('2026-12-20T02:00:00Z');
    withNow(t1, () => {
      spend.recordCall({ provider: 'groq', ok: true, inputTokens: 10, outputTokens: 5 });
      spend.recordCall({ provider: 'groq', ok: true, inputTokens: 10, outputTokens: 5 });
      const stats = spend.getStats();
      assert.equal(stats.byProviderToday.groq.calls, 2, 'bucket uses the New York day');
      const q = quota.getQuotaStatus('groq', stats);
      assert.equal(q.used, 2);
      assert.equal(q.resetsAt, '2026-12-20T05:00:00.000Z', 'next reset is midnight EST (UTC-5)');
    });
    // 2026-12-20T06:00Z = 2026-12-20 01:00 EST: the New York day has rolled over.
    const t2 = Date.parse('2026-12-20T06:00:00Z');
    withNow(t2, () => {
      const stats = spend.getStats();
      assert.equal((stats.byProviderToday.groq || { calls: 0 }).calls, 0, 'New York day rolled over');
      const q = quota.getQuotaStatus('groq', stats);
      assert.equal(q.used, 0);
      assert.equal(q.resetsAt, '2026-12-21T05:00:00.000Z');
    });
  } finally {
    quota.PROVIDER_QUOTAS.groq.resetsTz = orig;
    spend._reset();
  }
});

test('#208: nextResetInTz/dayKeyInTz follow IANA time zones across DST', () => {
  assert.equal(quota.nextResetInTz(Date.parse('2026-03-08T12:00:00Z'), 'America/New_York'), '2026-03-09T04:00:00.000Z', 'EDT (-4)');
  assert.equal(quota.nextResetInTz(Date.parse('2026-11-01T12:00:00Z'), 'America/New_York'), '2026-11-02T05:00:00.000Z', 'EST (-5)');
  assert.equal(quota.nextResetInTz(Date.parse('2026-10-03T12:00:00Z'), 'Australia/Sydney'), '2026-10-03T14:00:00.000Z', 'AEST -> AEDT at local midnight');
  assert.equal(quota.nextResetInTz(Date.parse('2026-04-04T12:00:00Z'), 'Australia/Sydney'), '2026-04-04T13:00:00.000Z', 'AEDT -> AEST at local midnight');
  assert.equal(quota.dayKeyInTz(Date.parse('2026-12-20T02:00:00Z'), 'America/New_York'), '2026-12-19');
  assert.equal(quota.dayKeyInTz(Date.parse('2026-12-20T02:00:00Z'), 'UTC'), '2026-12-20');
  assert.equal(quota.dayKeyInTz(Date.parse('2026-12-20T16:00:00Z'), 'Asia/Tokyo'), '2026-12-21');
});

test('#208: getQuotaStatus reads only byProviderToday, never the rolling byProvider buffer', () => {
  const q = quota.getQuotaStatus('groq', {
    byProvider: { groq: { calls: 999, tokens: 99999 } },
    byProviderToday: { groq: { calls: 4, tokens: 200 } },
    today: { calls: 999 },
  });
  assert.equal(q.used, 4);
  assert.equal(q.unit, 'requests');
  const missing = quota.getQuotaStatus('groq', { byProvider: { groq: { calls: 999, tokens: 99999 } } });
  assert.equal(missing.used, 0, 'without a daily bucket, usage is zero — never inferred from the ring buffer');
});

test('#208: corrupt persisted counters are reported once by the store and recording recovers', () => {
  const dir = tempVaultDir();
  try {
    const bus = createBus({ historySize: 50 });
    const fs = createFsStore(() => dir, bus);
    fs.writeText(spend.COUNTERS_REL_PATH, '{"byProviderDay": broken');
    spend._reset();
    assert.equal(spend.attachStore(fs, { bus }), true);
    const corrupt = bus.history((e) => e.type === 'health.anomaly' && e.payload.kind === 'json-corrupt');
    assert.equal(corrupt.length, 1, 'the store reports the corruption it found, not silently empty');
    const second = bus.history((e) => e.type === 'health.anomaly' && e.payload.kind === 'quota-counters-load-failed');
    assert.equal(second.length, 0, 'the same incident must not be reported twice');
    const T = Date.parse('2026-12-20T10:00:00Z');
    withNow(T, () => {
      spend.recordCall({ provider: 'groq', ok: true, inputTokens: 1, outputTokens: 1 });
      assert.equal(spend.getStats().byProviderToday.groq.calls, 1);
    });
    const recovered = fs.readJSON(spend.COUNTERS_REL_PATH, null);
    assert.equal(recovered.byProviderDay.groq['2026-12-20'].calls, 1, 'next recordCall rewrites a valid counter file');
  } finally { spend._reset(); cleanupVaultDir(dir); }
});

test('#208: createServer attaches the vault store so persisted counters load at boot', async () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    const T = Date.parse('2026-12-20T10:00:00Z');
    const day = quota.dayKeyForProvider('groq', T);
    fs.writeJSON(spend.COUNTERS_REL_PATH, { version: 1, byProviderDay: { groq: { [day]: { calls: 7, tokensIn: 10, tokensOut: 5, failures: 0 } } } });
    spend._reset();
    const bus = createBus({ historySize: 50 });
    const server = createServer(serverBaseDeps(bus, fs));
    await server.ready;
    try {
      withNow(T, () => {
        const q = quota.getQuotaStatus('groq', spend.getStats());
        assert.equal(q.used, 7, 'the server boot must attach the vault counters to spend');
      });
    } finally { await server.stop(); }
  } finally { spend._reset(); cleanupVaultDir(dir); }
});
