// spend.js — token spend tracking for the brain.
// CA from NOVA app/lib/activity-log.js.
// In-memory ring buffer + daily aggregates. Honest-inert: recording never throws.
// Token counts approximate: ~4 chars/token.
//
// Issue #208 (2026-12-20): the rolling `recent` ring buffer is NOT quota data.
// Daily provider quotas are counted in aggregates.byProviderDay, bucketed by
// the provider's own reset timezone (quota.dayKeyForProvider) and persisted to
// the vault via attachStore() at server construction. `byProvider` stays the
// recent-window view the HUD token widget renders; `byProviderToday` is the
// per-provider daily counter quota.getQuotaStatus() reads.

const quota = require('../quota'); // day-key/timezone source of truth (quota requires nothing)

const MAX_RECENT = 200;
const RATE_WINDOW_MS = 60 * 1000;
const COUNTERS_REL_PATH = 'Checkpoints/provider-quota-counters.json';
const KEEP_PROVIDER_DAYS = 7;

const recent = [];
let store = null; // { fs, relPath, bus } — attached once at boot by attachStore()
let aggregates = { totalCalls: 0, totalTokensIn: 0, totalTokensOut: 0, byProvider: {}, byDay: {}, byProviderDay: {} };

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function estimate(str) {
  if (!str) return 0;
  return Math.max(1, Math.ceil(String(str).length / 4));
}

function pruneProviderDays(days) {
  const keys = Object.keys(days).sort();
  while (keys.length > KEEP_PROVIDER_DAYS) delete days[keys.shift()];
}

// Attach the vault fs-store so provider-day counters survive a restart. Safe to
// call with an absent/fake store (returns false; in-memory counting continues).
// Idempotent for the same store. Persisted counts are loaded only while the
// in-memory counter is empty: attach once at boot, BEFORE calls are recorded; a
// later attach keeps memory authoritative rather than adding the file twice.
function attachStore(fs, opts) {
  if (!fs || typeof fs.readJSON !== 'function' || typeof fs.writeJSON !== 'function') return false;
  const relPath = (opts && opts.relPath) || COUNTERS_REL_PATH;
  const bus = opts && opts.bus ? opts.bus : null;
  if (store && store.fs === fs && store.relPath === relPath) return true;
  let loaded = null;
  try {
    const raw = typeof fs.readJSONStrict === 'function'
      ? fs.readJSONStrict(relPath, null)
      : fs.readJSON(relPath, null);
    if (raw && typeof raw === 'object' && raw.byProviderDay
        && typeof raw.byProviderDay === 'object' && !Array.isArray(raw.byProviderDay)) loaded = raw.byProviderDay;
  } catch (err) {
    // readJSONStrict already reported json-corrupt on the store's own bus. Only
    // a read failure it did NOT report (EBUSY/EPERM) needs this layer's anomaly;
    // repeating the corrupt one would count one incident twice.
    if (bus && (!err || err.code !== 'EJSONCORRUPT')) {
      try { bus.emit('health.anomaly', { kind: 'quota-counters-load-failed', path: relPath, error: String(err && err.message) }); }
      catch (_) { /* anomaly emit must never break attach */ }
    }
  }
  if (loaded && Object.keys(aggregates.byProviderDay).length === 0) {
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0) ? v : 0;
    for (const prov of Object.keys(loaded)) {
      const days = loaded[prov];
      if (!days || typeof days !== 'object') continue;
      if (!aggregates.byProviderDay[prov]) aggregates.byProviderDay[prov] = {};
      for (const day of Object.keys(days)) {
        const src = days[day];
        if (!src || typeof src !== 'object') continue;
        const dst = aggregates.byProviderDay[prov][day] || (aggregates.byProviderDay[prov][day] = { calls: 0, tokensIn: 0, tokensOut: 0, failures: 0 });
        dst.calls += num(src.calls);
        dst.tokensIn += num(src.tokensIn);
        dst.tokensOut += num(src.tokensOut);
        dst.failures += num(src.failures);
      }
      pruneProviderDays(aggregates.byProviderDay[prov]);
    }
  }
  store = { fs, relPath, bus };
  return true;
}

function persistCounters() {
  if (!store) return;
  try {
    store.fs.writeJSON(store.relPath, { version: 1, byProviderDay: aggregates.byProviderDay });
  } catch (err) {
    if (store.bus) {
      try { store.bus.emit('health.anomaly', { kind: 'quota-counters-persist-failed', path: store.relPath, error: String(err && err.message) }); }
      catch (_) { /* anomaly emit must never break recording */ }
    }
  }
}

function recordCall(entry) {
  try {
    if (!entry || typeof entry !== 'object') return null;
    const { provider, model, source, ok, latencyMs, inputTokens, outputTokens, inputText, outputText, error } = entry || {};
    const inTok = typeof inputTokens === 'number' ? inputTokens : estimate(inputText);
    const outTok = typeof outputTokens === 'number' ? outputTokens : estimate(outputText);
    const ts = Date.now();
    const record = {
      ts, provider: provider || 'unknown', model: model || null, source: source || null,
      ok: Boolean(ok), latencyMs: typeof latencyMs === 'number' ? latencyMs : null,
      inputTokens: inTok, outputTokens: outTok, error: ok ? null : (error || 'unknown error'),
    };
    recent.push(record);
    while (recent.length > MAX_RECENT) recent.shift();
    aggregates.totalCalls += 1;
    aggregates.totalTokensIn += inTok;
    aggregates.totalTokensOut += outTok;
    const prov = record.provider;
    if (!aggregates.byProvider[prov]) aggregates.byProvider[prov] = { calls: 0, tokensIn: 0, tokensOut: 0, failures: 0 };
    aggregates.byProvider[prov].calls += 1;
    aggregates.byProvider[prov].tokensIn += inTok;
    aggregates.byProvider[prov].tokensOut += outTok;
    if (!ok) aggregates.byProvider[prov].failures += 1;
    const day = todayKey();
    if (!aggregates.byDay[day]) aggregates.byDay[day] = { calls: 0, tokensIn: 0, tokensOut: 0 };
    aggregates.byDay[day].calls += 1;
    aggregates.byDay[day].tokensIn += inTok;
    aggregates.byDay[day].tokensOut += outTok;
    // Issue #208: per-provider daily counter in the provider's own timezone —
    // the only thing quota.getQuotaStatus() may read for "today".
    const provDay = quota.dayKeyForProvider(prov, ts);
    if (!aggregates.byProviderDay[prov]) aggregates.byProviderDay[prov] = {};
    const dayBucket = aggregates.byProviderDay[prov][provDay]
      || (aggregates.byProviderDay[prov][provDay] = { calls: 0, tokensIn: 0, tokensOut: 0, failures: 0 });
    dayBucket.calls += 1;
    dayBucket.tokensIn += inTok;
    dayBucket.tokensOut += outTok;
    if (!ok) dayBucket.failures += 1;
    pruneProviderDays(aggregates.byProviderDay[prov]);
    persistCounters();
    return record;
  } catch { return null; }
}

function getRecent(limit) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), MAX_RECENT);
  return recent.slice(-n).reverse();
}

function getStats() {
  const now = Date.now();
  const windowStart = now - RATE_WINDOW_MS;
  const inWindow = recent.filter(r => r.ts >= windowStart);
  const callsInWindow = inWindow.length;
  const tokensInWindow = inWindow.reduce((s, r) => s + (r.inputTokens || 0) + (r.outputTokens || 0), 0);
  const successes = recent.filter(r => r.ok).length;
  const successRate = recent.length ? Math.round((successes / recent.length) * 100) : 100;
  const byProvider = {};
  for (const r of recent) {
    if (!byProvider[r.provider]) byProvider[r.provider] = { calls: 0, tokens: 0, failures: 0, lastLatencyMs: null };
    byProvider[r.provider].calls += 1;
    byProvider[r.provider].tokens += (r.inputTokens || 0) + (r.outputTokens || 0);
    if (!r.ok) byProvider[r.provider].failures += 1;
    if (r.latencyMs !== null) byProvider[r.provider].lastLatencyMs = r.latencyMs;
  }
  // Issue #208: today's persisted per-provider counter, keyed in each
  // provider's own reset timezone; quota.getQuotaStatus() reads only this.
  const byProviderToday = {};
  for (const prov of Object.keys(aggregates.byProviderDay)) {
    const bucket = aggregates.byProviderDay[prov][quota.dayKeyForProvider(prov, now)];
    if (!bucket) continue;
    byProviderToday[prov] = {
      calls: bucket.calls,
      tokens: bucket.tokensIn + bucket.tokensOut,
      tokensIn: bucket.tokensIn,
      tokensOut: bucket.tokensOut,
      failures: bucket.failures,
    };
  }
  return {
    windowMs: RATE_WINDOW_MS, callsPerMin: callsInWindow, tokensPerMin: tokensInWindow,
    successRate, recentCount: recent.length,
    aggregates: { totalCalls: aggregates.totalCalls, totalTokensIn: aggregates.totalTokensIn, totalTokensOut: aggregates.totalTokensOut },
    byProvider, byProviderToday, today: aggregates.byDay[todayKey()] || { calls: 0, tokensIn: 0, tokensOut: 0 },
  };
}

function _reset() {
  recent.length = 0;
  store = null;
  aggregates = { totalCalls: 0, totalTokensIn: 0, totalTokensOut: 0, byProvider: {}, byDay: {}, byProviderDay: {} };
}

module.exports = { recordCall, getRecent, getStats, estimate, _reset, attachStore, COUNTERS_REL_PATH };
