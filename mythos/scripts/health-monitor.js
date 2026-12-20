'use strict';

// scripts/health-monitor.js — liveness + disk monitor with alerting (#227).
//
// THE GAP THIS CLOSES. The server exposes GET /health ({ok, uptime, authRequired})
// and boots fine on a Render disk that is filling up; nothing watched either
// from outside. Logs went to stdout only, and failures were discovered by the
// operator noticing. This script is the external probe: it polls /health,
// measures the filesystem that holds the vault, and emits one JSON summary
// line per tick (suitable for the platform log/metrics pipeline) plus an
// optional generic JSON POST to MYTHOS_ALERT_WEBHOOK_URL when something is
// wrong. It is deliberately an EXTERNAL process, not a server route: it keeps
// the server's file-size ratchet untouched and works even when the server is
// the thing that is down.
//
// USAGE
//   node scripts/health-monitor.js --once
//   node scripts/health-monitor.js --interval 60
//   node scripts/health-monitor.js --once --url http://127.0.0.1:4478/health --vault ./vault
//
// ENV (all optional; CLI flags win):
//   MYTHOS_HEALTH_URL        default http://127.0.0.1:${MYTHOS_PORT || 4478}/health
//   MYTHOS_VAULT_ROOT        default <mythos>/vault (same rule as vault-backup.js)
//   MYTHOS_DISK_WARN_PCT     default 80  (percent of the volume used)
//   MYTHOS_DISK_CRIT_PCT     default 90
//   MYTHOS_ALERT_WEBHOOK_URL generic webhook: receives {text, alerts, ts, health, disk}
//
// EXIT CODES (--once, and each tick's evaluation):
//   0 healthy · 2 warning only (disk >= warn) · 1 critical (unreachable, /health
//   not ok, disk >= crit, or the vault root is missing)
//
// In --interval mode alerts are POSTed on state transitions (a new alert key
// set) rather than every tick, so a flapping-free ongoing disk warning does not
// page every minute; the JSON line is still printed every tick. SIGINT/SIGTERM
// stop the loop cleanly.

const fs = require('fs');
const path = require('path');

const MYTHOS_DIR = path.resolve(__dirname, '..');

function defaultHealthUrl(env = process.env) {
  const port = env.MYTHOS_PORT || '4478';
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

function evaluateDisk({ totalBytes, freeBytes, warnPct, critPct }) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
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
  const freeBytes = Number(s.bavail != null ? s.bavail : s.bfree) * bsize;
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

async function runOnce(opts = {}) {
  const env = opts.env || process.env;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const statfs = opts.statfsImpl || fs.statfsSync;
  const now = opts.now || new Date();
  const healthUrl = opts.healthUrl || env.MYTHOS_HEALTH_URL || defaultHealthUrl(env);
  const vaultRoot = path.resolve(opts.vaultRoot || resolveVaultRoot(env));
  const warnPct = readPct(opts.warnPct != null ? opts.warnPct : env.MYTHOS_DISK_WARN_PCT, 80);
  const critPct = readPct(opts.critPct != null ? opts.critPct : env.MYTHOS_DISK_CRIT_PCT, 90);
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
  let classification = 'critical';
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
  if (alerts.length > 0 && webhookUrl) {
    result.webhook = await postAlert(webhookUrl, {
      text: `MYTHOS ${classification}: ${alerts.map((a) => a.message).join('; ')}`,
      alerts,
      ts: result.ts,
      health: result.health,
      disk: result.disk,
    }, { fetchImpl, timeoutMs: opts.timeoutMs || 5000 });
  }
  return result;
}

function parseArgs(argv) {
  const args = { interval: null, once: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--once') args.once = true;
    else if (a === '--interval') { args.interval = Number(argv[i + 1]); i += 1; }
    else if (a === '--url') { args.url = argv[i + 1]; i += 1; }
    else if (a === '--vault') { args.vault = argv[i + 1]; i += 1; }
    else if (a === '--webhook') { args.webhook = argv[i + 1]; i += 1; }
  }
  return args;
}

async function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') }) {
  const args = parseArgs(argv);
  const opts = {
    healthUrl: args.url,
    vaultRoot: args.vault,
    webhookUrl: args.webhook,
  };
  if (!args.once && !(Number.isFinite(args.interval) && args.interval > 0)) {
    io.err('usage: node scripts/health-monitor.js --once | --interval <seconds> [--url <healthUrl>] [--vault <dir>] [--webhook <url>]');
    return 64;
  }
  if (args.once || !(Number.isFinite(args.interval) && args.interval > 0)) {
    const result = await runOnce(opts);
    io.out(JSON.stringify(result));
    return result.exitCode;
  }
  let lastKey = null;
  let stopped = false;
  let wake = null;
  const stop = () => { stopped = true; if (wake) wake(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  while (!stopped) {
    // First evaluate without a webhook so the state key is known, then post
    // only when the alert key set changed since the previous tick (including
    // the first tick). runOnce's webhook is therefore driven by the loop.
    const probe = await runOnce({ ...opts, webhookUrl: '' });
    const key = probe.alerts.map((a) => `${a.kind}:${a.severity}`).sort().join(',');
    const shouldAlert = probe.alerts.length > 0 && key !== lastKey;
    const result = shouldAlert
      ? await runOnce(opts)
      : probe;
    lastKey = key;
    io.out(JSON.stringify(result));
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
  resolveVaultRoot, readPct, parseArgs, main,
};
