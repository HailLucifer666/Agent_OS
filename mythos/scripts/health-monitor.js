'use strict';

// scripts/health-monitor.js — liveness + disk monitor with alerting (#227).
//
// THE GAP THIS CLOSES. The server exposes GET /health ({ok, uptime, authRequired})
// and boots fine on a Render disk that is filling up; nothing watched either
// from outside. Logs went to stdout only, and failures were discovered by the
// operator noticing. This script is the external probe: it polls /health,
// measures the filesystem that holds the vault, and emits one JSON summary
// line per tick (suitable for the platform log/metrics pipeline) plus an
// optional generic JSON POST to MYTHOS_ALERT_WEBHOOK_URL when something
// changes. It is deliberately an EXTERNAL process, not a server route: it keeps
// the server's file-size ratchet untouched and works even when the server is
// the thing that is down.
//
// USAGE
//   node scripts/health-monitor.js --once
//   node scripts/health-monitor.js --interval 60
//   node scripts/health-monitor.js --once --url http://127.0.0.1:4478/health --vault ./vault
//
// ENV (all optional; CLI flags win; main() also loads mythos/.env like src/main.js):
//   MYTHOS_HEALTH_URL        default http://127.0.0.1:${MYTHOS_PORT || PORT || 4478}/health
//                            (same port precedence as src/main.js and the Docker HEALTHCHECK)
//   MYTHOS_VAULT_ROOT        default <mythos>/vault; the packaged Electron app's vault is
//                            <userData>/vault (%APPDATA%/MYTHOS/vault on Windows) — set
//                            this variable (or pass --vault) to monitor a desktop install
//   MYTHOS_DISK_WARN_PCT     default 80  (percent of the volume used)
//   MYTHOS_DISK_CRIT_PCT     default 90  (must be >= WARN; swapped with a warning if not)
//   MYTHOS_ALERT_WEBHOOK_URL generic webhook: receives {text, alerts, ts, health, disk}
//
// EXIT CODES (--once, and each tick's evaluation):
//   0 healthy · 2 warning only (disk >= warn) · 1 critical (unreachable, /health
//   not ok, disk >= crit, or the vault root is missing) · 64 usage
//
// In --interval mode each tick is evaluated ONCE; the webhook is POSTed only
// when the alert state changes (first alert, changed alert set, or recovery to
// healthy), not every tick. The JSON line is printed every tick. SIGINT/SIGTERM
// stop the loop cleanly (including while a tick is in flight).

const fs = require('fs');
const path = require('path');

const MYTHOS_DIR = path.resolve(__dirname, '..');
const MAX_INTERVAL_SECONDS = 2147483; // setTimeout's 2^31-1 ms ceiling; larger values clamp to 1 ms (busy loop)

// Load mythos/.env (if present) the same way src/main.js and vault-backup.js do.
function loadDotEnv(envFile = path.join(MYTHOS_DIR, '.env')) {
  try {
    if (typeof process.loadEnvFile === 'function') process.loadEnvFile(envFile);
    return true;
  } catch (_) { return false; }
}

function defaultHealthUrl(env = process.env) {
  // Mirror src/main.js: MYTHOS_PORT wins; an injected PORT is promoted only when
  // MYTHOS_PORT is unset. Render injects PORT, so a monitor process sees only PORT.
  const port = env.MYTHOS_PORT || env.PORT || '4478';
  return `http://127.0.0.1:${port}/health`;
}

function resolveVaultRoot(env = process.env) {
  const explicit = env.MYTHOS_VAULT_ROOT;
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  return path.join(MYTHOS_DIR, 'vault');
}

function readPct(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : fallback;
}

function resolveThresholds(env = process.env) {
  const warnings = [];
  const parse = (raw, fallback, name) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0 || n > 100) {
      warnings.push(`${name} is not a percentage in (0,100]: ${JSON.stringify(raw)} — using ${fallback}`);
      return fallback;
    }
    return n;
  };
  let warnPct = parse(env.MYTHOS_DISK_WARN_PCT, 80, 'MYTHOS_DISK_WARN_PCT');
  let critPct = parse(env.MYTHOS_DISK_CRIT_PCT, 90, 'MYTHOS_DISK_CRIT_PCT');
  if (critPct < warnPct) {
    warnings.push(`MYTHOS_DISK_CRIT_PCT ${critPct} < MYTHOS_DISK_WARN_PCT ${warnPct} — swapped`);
    const t = warnPct; warnPct = critPct; critPct = t;
  }
  return { warnPct, critPct, warnings };
}

function evaluateDisk({ totalBytes, freeBytes, warnPct, critPct }) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes) || freeBytes < 0) {
    return { usedPct: null, status: 'unknown', alerts: [{ kind: 'disk-unknown', severity: 'warning', message: 'disk usage could not be read' }] };
  }
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const usedPct = Math.round((usedBytes / totalBytes) * 1000) / 10;
  const alerts = [];
  if (usedPct >= critPct) {
    alerts.push({ kind: 'disk-critical', severity: 'critical', message: `disk usage ${usedPct}% >= ${critPct}% (vault volume)` });
  } else if (usedPct >= warnPct) {
    alerts.push({ kind: 'disk-warn', severity: 'warning', message: `disk usage ${usedPct}% >= ${warnPct}% (vault volume)` });
  }
  return {
    usedPct,
    usedBytes,
    totalBytes,
    freeBytes,
    status: usedPct >= critPct ? 'critical' : usedPct >= warnPct ? 'warning' : 'ok',
    alerts,
  };
}

function diskUsageFor(vaultRoot, statfs) {
  if (!fs.existsSync(vaultRoot)) {
    return { totalBytes: 0, freeBytes: 0, missing: true };
  }
  const s = statfs(vaultRoot);
  const bsize = Number(s.bsize);
  const totalBytes = Number(s.blocks) * bsize;
  // bavail is the space unprivileged users may use; on the vault's own volume
  // that is the honest free figure (bfree counts root-reserved blocks too).
  const freeRaw = s.bavail != null ? s.bavail : s.bfree;
  const freeBytes = freeRaw == null ? NaN : Number(freeRaw) * bsize;
  return { totalBytes, freeBytes, missing: false };
}

async function probeHealth(url, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: null, error: 'fetch is unavailable in this Node runtime' };
  }
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    let body = null;
    try { body = await res.json(); } catch (_) { /* non-JSON body handled below */ }
    const ok = res.ok && !!body && body.ok === true;
    return {
      ok,
      status: res.status,
      uptime: body && typeof body.uptime === 'number' ? body.uptime : null,
      authRequired: body && typeof body.authRequired === 'boolean' ? body.authRequired : null,
      error: ok ? undefined : (res.ok ? 'health response is not {ok:true}' : `HTTP ${res.status}`),
    };
  } catch (err) {
    return { ok: false, status: null, error: err && err.message ? err.message : String(err) };
  }
}

async function postAlert(webhookUrl, payload, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (!webhookUrl) return null;
  if (typeof fetchImpl !== 'function') return { posted: false, ok: false, error: 'fetch is unavailable' };
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { posted: true, ok: res.ok, status: res.status };
  } catch (err) {
    return { posted: false, ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function alertKeyOf(alerts) {
  return (alerts || []).map((a) => `${a.kind}:${a.severity}`).sort().join(',');
}

// Pure transition rule for --interval mode: given the previous tick's alert key
// and the current result, decide whether a webhook payload is due.
//   'alert'     first non-empty alert state
//   'changed'   a different non-empty alert set
//   'recovered' alerts cleared
//   'none'      unchanged
function decideWebhook(prevKey, result) {
  const key = alertKeyOf(result.alerts);
  if (key === prevKey) return { key, action: 'none' };
  if (key !== '') return { key, action: prevKey === null ? 'alert' : 'changed' };
  if (prevKey) return { key, action: 'recovered' };
  return { key, action: 'none' };
}

function alertPayload(result) {
  return {
    text: `MYTHOS ${result.classification}: ${result.alerts.map((a) => a.message).join('; ')}`,
    alerts: result.alerts,
    ts: result.ts,
    health: result.health,
    disk: result.disk,
  };
}

function recoveryPayload(result) {
  return {
    text: `MYTHOS recovered: health ok, disk ${result.disk && result.disk.usedPct != null ? result.disk.usedPct + '% used' : 'unknown'}`,
    recovered: true,
    alerts: [],
    ts: result.ts,
    health: result.health,
    disk: result.disk,
  };
}

async function runOnce(opts = {}) {
  const env = opts.env || process.env;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const statfs = opts.statfsImpl || fs.statfsSync;
  const now = opts.now || new Date();
  const healthUrl = opts.healthUrl || env.MYTHOS_HEALTH_URL || defaultHealthUrl(env);
  const vaultRoot = path.resolve(opts.vaultRoot || resolveVaultRoot(env));
  const resolved = resolveThresholds(env);
  const warnPct = opts.warnPct != null ? readPct(opts.warnPct, resolved.warnPct) : resolved.warnPct;
  const critPct = opts.critPct != null ? readPct(opts.critPct, resolved.critPct) : resolved.critPct;
  const webhookUrl = opts.webhookUrl != null ? opts.webhookUrl : (env.MYTHOS_ALERT_WEBHOOK_URL || '');

  const health = await probeHealth(healthUrl, { fetchImpl, timeoutMs: opts.timeoutMs || 5000 });
  const alerts = [];
  if (!health.ok) {
    alerts.push({
      kind: 'health-unhealthy',
      severity: 'critical',
      message: `health probe ${healthUrl} failed: ${health.error || 'not ok'}`,
    });
  }

  let disk = null;
  try {
    const usage = diskUsageFor(vaultRoot, statfs);
    if (usage.missing) {
      disk = { vaultRoot, usedPct: null, status: 'critical', missing: true };
      alerts.push({ kind: 'vault-missing', severity: 'critical', message: `vault root is missing: ${vaultRoot}` });
    } else {
      const evaluated = evaluateDisk({ totalBytes: usage.totalBytes, freeBytes: usage.freeBytes, warnPct, critPct });
      disk = {
        vaultRoot,
        usedPct: evaluated.usedPct,
        usedBytes: evaluated.usedBytes,
        totalBytes: evaluated.totalBytes,
        freeBytes: evaluated.freeBytes,
        status: evaluated.status,
      };
      alerts.push(...evaluated.alerts);
    }
  } catch (err) {
    disk = { vaultRoot, usedPct: null, status: 'unknown' };
    alerts.push({ kind: 'disk-unreadable', severity: 'warning', message: `disk usage check failed: ${err.message}` });
  }

  let classification;
  if (alerts.some((a) => a.severity === 'critical')) classification = 'critical';
  else if (alerts.length > 0) classification = 'warning';
  else classification = 'ok';

  const result = {
    ts: now.toISOString(),
    ok: classification === 'ok',
    classification,
    exitCode: classification === 'ok' ? 0 : classification === 'warning' ? 2 : 1,
    health: { ok: health.ok, status: health.status || null, error: health.error || null, uptime: health.uptime != null ? health.uptime : null, authRequired: health.authRequired != null ? health.authRequired : null },
    disk,
    alerts,
  };
  if (resolved.warnings.length > 0) result.warnings = resolved.warnings;
  if (alerts.length > 0 && webhookUrl) {
    result.webhook = await postAlert(webhookUrl, alertPayload(result), { fetchImpl, timeoutMs: opts.timeoutMs || 5000 });
  }
  return result;
}

function parseArgs(argv) {
  const args = { interval: null, once: false };
  const need = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || String(v).startsWith('--')) { args.error = `missing value for ${flag}`; return null; }
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--once') args.once = true;
    else if (a === '--interval') { const v = need(i, a); if (v == null) break; args.interval = Number(v); i += 1; }
    else if (a === '--url') { const v = need(i, a); if (v == null) break; args.url = v; i += 1; }
    else if (a === '--vault') { const v = need(i, a); if (v == null) break; args.vault = v; i += 1; }
    else if (a === '--webhook') { const v = need(i, a); if (v == null) break; args.webhook = v; i += 1; }
  }
  return args;
}

const USAGE = 'usage: node scripts/health-monitor.js --once | --interval <seconds> [--url <healthUrl>] [--vault <dir>] [--webhook <url>]';

async function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') }) {
  loadDotEnv();
  const args = parseArgs(argv);
  if (args.error) { io.err(`${args.error}\n${USAGE}`); return 64; }
  if (args.interval !== null && (!Number.isFinite(args.interval) || args.interval <= 0 || args.interval > MAX_INTERVAL_SECONDS)) {
    io.err(`invalid --interval: must be seconds in (0, ${MAX_INTERVAL_SECONDS}]\n${USAGE}`);
    return 64;
  }
  const opts = {
    healthUrl: args.url,
    vaultRoot: args.vault,
    webhookUrl: args.webhook,
  };
  const intervalMode = Number.isFinite(args.interval) && args.interval > 0;
  if (!args.once && !intervalMode) {
    io.err(USAGE);
    return 64;
  }
  if (args.once || !intervalMode) {
    const result = await runOnce(opts);
    io.out(JSON.stringify(result));
    return result.exitCode;
  }
  const webhookUrl = opts.webhookUrl != null ? opts.webhookUrl : (process.env.MYTHOS_ALERT_WEBHOOK_URL || '');
  let lastKey = null;
  let stopped = false;
  let wake = null;
  const stop = () => { stopped = true; if (wake) wake(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  while (!stopped) {
    // One evaluation per tick: no re-probe between the state key and the post.
    const result = await runOnce({ ...opts, webhookUrl: '' });
    const decision = decideWebhook(lastKey, result);
    if (webhookUrl && (decision.action === 'alert' || decision.action === 'changed')) {
      result.webhook = await postAlert(webhookUrl, alertPayload(result));
    } else if (webhookUrl && decision.action === 'recovered') {
      result.webhook = await postAlert(webhookUrl, recoveryPayload(result));
    }
    lastKey = decision.key;
    io.out(JSON.stringify(result));
    if (stopped) break;
    await new Promise((resolve) => {
      const timer = setTimeout(() => { wake = null; resolve(); }, args.interval * 1000);
      wake = () => { clearTimeout(timer); wake = null; resolve(); };
    });
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = {
  runOnce, probeHealth, postAlert, evaluateDisk, diskUsageFor, defaultHealthUrl,
  resolveVaultRoot, readPct, resolveThresholds, decideWebhook, alertKeyOf, parseArgs, main,
  loadDotEnv, MAX_INTERVAL_SECONDS,
};
