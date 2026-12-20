'use strict';

// test/health-monitor.test.js — #227 external health + disk monitor.
//
// Covers the pure evaluations and runOnce with injected fetch/statfs, plus one
// real local HTTP probe through main() so the /health contract is exercised
// over a socket, not only through a mock.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const hm = require('../scripts/health-monitor.js');

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

const HEALTHY_BODY = { ok: true, uptime: 42.5, authRequired: false };

function fakeFetch({ health = { status: 200, body: HEALTHY_BODY }, webhook = { status: 204 } } = {}) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (opts.method === 'POST') {
      if (webhook instanceof Error) throw webhook;
      return { ok: webhook.status >= 200 && webhook.status < 300, status: webhook.status };
    }
    if (health instanceof Error) throw health;
    return {
      ok: health.status >= 200 && health.status < 300,
      status: health.status,
      json: async () => {
        if (health.body instanceof Error) throw health.body;
        return health.body;
      },
    };
  };
  return { impl, calls };
}

const STATFS_50 = () => ({ bsize: 4096, blocks: 1000, bfree: 600, bavail: 500 });

describe('#227 evaluateDisk thresholds', () => {
  it('classifies under warn, at warn, at crit and zero total', () => {
    const ok = hm.evaluateDisk({ totalBytes: 1000, freeBytes: 300, warnPct: 80, critPct: 90 });
    assert.equal(ok.status, 'ok');
    assert.equal(ok.alerts.length, 0);

    const warn = hm.evaluateDisk({ totalBytes: 1000, freeBytes: 200, warnPct: 80, critPct: 90 });
    assert.equal(warn.status, 'warning');
    assert.equal(warn.usedPct, 80);
    assert.equal(warn.alerts[0].kind, 'disk-warn');
    assert.equal(warn.alerts[0].severity, 'warning');

    const crit = hm.evaluateDisk({ totalBytes: 1000, freeBytes: 100, warnPct: 80, critPct: 90 });
    assert.equal(crit.status, 'critical');
    assert.equal(crit.alerts[0].kind, 'disk-critical');
    assert.equal(crit.alerts[0].severity, 'critical');

    const unknown = hm.evaluateDisk({ totalBytes: 0, freeBytes: 0, warnPct: 80, critPct: 90 });
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.usedPct, null);
    assert.equal(unknown.alerts[0].kind, 'disk-unknown');
  });

  it('diskUsageFor reads total/free bytes from statfs and reports a missing vault', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-hm-'));
    try {
      const u = hm.diskUsageFor(base, () => ({ bsize: 4096, blocks: 100, bfree: 40, bavail: 30 }));
      assert.equal(u.missing, false);
      assert.equal(u.totalBytes, 409600);
      assert.equal(u.freeBytes, 30 * 4096);
      const missing = hm.diskUsageFor(path.join(base, 'missing'), () => { throw new Error('must not stat'); });
      assert.equal(missing.missing, true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('#227 probeHealth and runOnce', () => {
  it('healthy probe: ok, classification ok, exit 0, no alerts, no webhook call', async () => {
    const { impl, calls } = fakeFetch();
    const result = await hm.runOnce({
      env: {},
      fetchImpl: impl,
      statfsImpl: STATFS_50,
      vaultRoot: os.tmpdir(),
      healthUrl: 'http://127.0.0.1:1/health',
      webhookUrl: 'http://hooks.invalid/x',
      now: new Date('2026-12-20T00:00:00Z'),
    });
    assert.equal(result.ok, true);
    assert.equal(result.classification, 'ok');
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.alerts, []);
    assert.equal(result.health.uptime, 42.5);
    assert.equal(result.disk.usedPct, 50);
    assert.equal(result.webhook, undefined);
    assert.equal(calls.filter((c) => c.opts && c.opts.method === 'POST').length, 0, 'healthy tick must not post a webhook');
  });

  it('unreachable /health plus critical disk: critical classification, both alerts, webhook posted', async () => {
    const { impl, calls } = fakeFetch({ health: new Error('connect ECONNREFUSED') });
    const result = await hm.runOnce({
      env: {},
      fetchImpl: impl,
      statfsImpl: () => ({ bsize: 4096, blocks: 1000, bfree: 50, bavail: 50 }), // 95% used
      vaultRoot: os.tmpdir(),
      healthUrl: 'http://127.0.0.1:1/health',
      webhookUrl: 'http://hooks.invalid/x',
    });
    assert.equal(result.ok, false);
    assert.equal(result.classification, 'critical');
    assert.equal(result.exitCode, 1);
    const kinds = result.alerts.map((a) => a.kind).sort();
    assert.deepEqual(kinds, ['disk-critical', 'health-unhealthy']);
    assert.match(result.health.error, /ECONNREFUSED/);
    const post = calls.find((c) => c.opts && c.opts.method === 'POST');
    assert.ok(post, 'an alert tick must POST to the webhook');
    const payload = JSON.parse(post.opts.body);
    assert.deepEqual(payload.alerts.map((a) => a.kind).sort(), ['disk-critical', 'health-unhealthy']);
    assert.match(payload.text, /MYTHOS critical/);
    assert.equal(result.webhook.posted, true);
    assert.equal(result.webhook.ok, true);
  });

  it('disk warn alone: exit 2, webhook fired; a webhook failure never hides the alert', async () => {
    const { impl } = fakeFetch({ webhook: new Error('webhook down') });
    const result = await hm.runOnce({
      env: {},
      fetchImpl: impl,
      statfsImpl: () => ({ bsize: 4096, blocks: 1000, bfree: 150, bavail: 150 }), // 85% used
      vaultRoot: os.tmpdir(),
      healthUrl: 'http://127.0.0.1:1/health',
      webhookUrl: 'http://hooks.invalid/x',
    });
    assert.equal(result.classification, 'warning');
    assert.equal(result.exitCode, 2);
    assert.equal(result.alerts[0].kind, 'disk-warn');
    assert.equal(result.webhook.posted, false);
    assert.match(result.webhook.error, /webhook down/);
  });

  it('a missing vault root is critical and does not statfs a parent guess', async () => {
    const { impl } = fakeFetch();
    let statfsCalled = false;
    const result = await hm.runOnce({
      env: {},
      fetchImpl: impl,
      statfsImpl: () => { statfsCalled = true; return STATFS_50(); },
      vaultRoot: path.join(os.tmpdir(), 'mythos-hm-does-not-exist-xyz'),
      healthUrl: 'http://127.0.0.1:1/health',
      webhookUrl: '',
    });
    assert.equal(result.classification, 'critical');
    assert.equal(statfsCalled, false);
    assert.equal(result.alerts.some((a) => a.kind === 'vault-missing'), true);
  });

  it('a 200 with a non-JSON body is reported as unhealthy with a readable error', async () => {
    const { impl } = fakeFetch({ health: { status: 200, body: new Error('not json') } });
    const probe = await hm.probeHealth('http://127.0.0.1:1/health', { fetchImpl: impl });
    assert.equal(probe.ok, false);
    assert.equal(probe.status, 200);
    assert.match(probe.error, /not \{ok:true\}/);
  });

  it('a 200 with {ok:false} is unhealthy — the contract is {ok:true}, not merely a JSON body', async () => {
    const { impl } = fakeFetch({ health: { status: 200, body: { ok: false } } });
    const probe = await hm.probeHealth('http://127.0.0.1:1/health', { fetchImpl: impl });
    assert.equal(probe.ok, false);
    assert.equal(probe.status, 200);
    assert.match(probe.error, /not \{ok:true\}/);
  });

  it('HTTP 500 is unhealthy with the status in the error', async () => {
    const { impl } = fakeFetch({ health: { status: 500, body: { ok: false } } });
    const probe = await hm.probeHealth('http://127.0.0.1:1/health', { fetchImpl: impl });
    assert.equal(probe.ok, false);
    assert.equal(probe.status, 500);
    assert.match(probe.error, /HTTP 500/);
  });
});

describe('#227 main() over a real socket', () => {
  it('--once exits 0 on {ok:true} and 1 on a 500, and 64 on missing mode', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-hm-cli-'));
    const prevWarn = process.env.MYTHOS_DISK_WARN_PCT;
    const prevCrit = process.env.MYTHOS_DISK_CRIT_PCT;
    process.env.MYTHOS_DISK_WARN_PCT = '100';
    process.env.MYTHOS_DISK_CRIT_PCT = '100';
    let healthy = true;
    const { server, url } = await listen((req, res) => {
      res.writeHead(healthy ? 200 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(healthy ? HEALTHY_BODY : { ok: false }));
    });
    const lines = [];
    const io = { out: (s) => lines.push(s), err: (s) => lines.push('ERR ' + s) };
    try {
      const good = await hm.main(['--once', '--url', `${url}/health`, '--vault', base], io);
      assert.equal(good, 0);
      const parsed = JSON.parse(lines[lines.length - 1]);
      assert.equal(parsed.health.status, 200);
      assert.equal(parsed.health.ok, true);

      healthy = false;
      const bad = await hm.main(['--once', '--url', `${url}/health`, '--vault', base], io);
      assert.equal(bad, 1);
      assert.equal(JSON.parse(lines[lines.length - 1]).alerts.some((a) => a.kind === 'health-unhealthy'), true);

      const usage = await hm.main(['--bogus'], io);
      assert.equal(usage, 64);
      const missing = await hm.main(['--interval', '--once'], io);
      assert.equal(missing, 64, 'a flag consumed as a missing option value is a usage error');
    } finally {
      await close(server);
      if (prevWarn === undefined) delete process.env.MYTHOS_DISK_WARN_PCT; else process.env.MYTHOS_DISK_WARN_PCT = prevWarn;
      if (prevCrit === undefined) delete process.env.MYTHOS_DISK_CRIT_PCT; else process.env.MYTHOS_DISK_CRIT_PCT = prevCrit;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('#227 review fixes (PORT precedence, single-evaluation transitions, threshold validation)', () => {
  it('defaultHealthUrl mirrors the server precedence: MYTHOS_PORT, then Render-injected PORT, then 4478', () => {
    assert.equal(hm.defaultHealthUrl({}), 'http://127.0.0.1:4478/health');
    assert.equal(hm.defaultHealthUrl({ PORT: '10000' }), 'http://127.0.0.1:10000/health',
      'Render injects only PORT into the monitor process');
    assert.equal(hm.defaultHealthUrl({ MYTHOS_PORT: '5000', PORT: '10000' }), 'http://127.0.0.1:5000/health',
      'MYTHOS_PORT must win, matching src/main.js');
  });

  it('runOnce without --url finds /health on an injected PORT', async () => {
    let seenUrl = null;
    const fetchImpl = async (url) => { seenUrl = url; return { ok: true, status: 200, json: async () => ({ ok: true, uptime: 1, authRequired: false }) }; };
    const result = await hm.runOnce({ env: { PORT: '12345' }, fetchImpl, statfsImpl: STATFS_50, vaultRoot: os.tmpdir() });
    assert.equal(seenUrl, 'http://127.0.0.1:12345/health');
    assert.equal(result.ok, true);
  });

  it('decideWebhook alerts once, suppresses repeats, fires on change and on recovery', () => {
    const r = (alerts) => ({ alerts });
    const warn = { kind: 'disk-warn', severity: 'warning' };
    const crit = { kind: 'disk-critical', severity: 'critical' };
    assert.equal(hm.decideWebhook(null, r([])).action, 'none');
    assert.equal(hm.decideWebhook(null, r([warn])).action, 'alert');
    assert.equal(hm.decideWebhook('disk-warn:warning', r([warn])).action, 'none');
    assert.equal(hm.decideWebhook('disk-warn:warning', r([crit])).action, 'changed');
    assert.equal(hm.decideWebhook('disk-critical:critical', r([])).action, 'recovered');
    assert.equal(hm.decideWebhook('', r([])).action, 'none');
  });

  it('evaluateDisk treats unreadable free bytes as unknown, never ok', () => {
    const unknown = hm.evaluateDisk({ totalBytes: 1000, freeBytes: NaN, warnPct: 80, critPct: 90 });
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.alerts[0].kind, 'disk-unknown');
  });

  it('resolveThresholds swaps an inverted pair with a warning and warns on invalid env values', () => {
    const swapped = hm.resolveThresholds({ MYTHOS_DISK_WARN_PCT: '95', MYTHOS_DISK_CRIT_PCT: '80' });
    assert.equal(swapped.warnPct, 80);
    assert.equal(swapped.critPct, 95);
    assert.ok(swapped.warnings.some((w) => /swapped/.test(w)));
    const bad = hm.resolveThresholds({ MYTHOS_DISK_WARN_PCT: '80%', MYTHOS_DISK_CRIT_PCT: '95' });
    assert.equal(bad.warnPct, 80);
    assert.ok(bad.warnings.some((w) => /MYTHOS_DISK_WARN_PCT/.test(w)));
    const clean = hm.resolveThresholds({});
    assert.deepEqual(clean.warnings, []);
    assert.equal(clean.warnPct, 80);
    assert.equal(clean.critPct, 90);
  });

  it('runOnce carries threshold warnings in its JSON line', async () => {
    const { impl } = fakeFetch();
    const result = await hm.runOnce({
      env: { MYTHOS_DISK_WARN_PCT: 'wat' }, fetchImpl: impl, statfsImpl: STATFS_50,
      vaultRoot: os.tmpdir(), healthUrl: 'http://127.0.0.1:1/health', webhookUrl: '',
    });
    assert.ok(Array.isArray(result.warnings));
    assert.ok(result.warnings.some((w) => /MYTHOS_DISK_WARN_PCT/.test(w)));
  });

  it('a non-2xx webhook response is reported as posted:true, ok:false without hiding the alert', async () => {
    const { impl } = fakeFetch({ webhook: { status: 500 } });
    const r2 = await hm.runOnce({
      env: {}, fetchImpl: impl, statfsImpl: () => ({ bsize: 4096, blocks: 1000, bfree: 1, bavail: 1 }),
      vaultRoot: os.tmpdir(), healthUrl: 'http://127.0.0.1:1/health', webhookUrl: 'http://hooks.invalid/x',
    });
    assert.equal(r2.classification, 'critical');
    assert.equal(r2.webhook.posted, true);
    assert.equal(r2.webhook.ok, false);
    assert.equal(r2.webhook.status, 500);
  });
});

describe('release-gate fixes: .env loading and --interval bound (2026-12-21)', () => {
  it('loadDotEnv loads MYTHOS_VAULT_ROOT and resolveVaultRoot follows it', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-hm-env-'));
    const vault = path.join(base, 'realvault');
    fs.mkdirSync(vault);
    const envFile = path.join(base, 'test.env');
    fs.writeFileSync(envFile, `MYTHOS_VAULT_ROOT=${vault}\n`);
    const prev = process.env.MYTHOS_VAULT_ROOT;
    delete process.env.MYTHOS_VAULT_ROOT;
    try {
      assert.equal(hm.loadDotEnv(envFile), true);
      assert.equal(hm.resolveVaultRoot(), path.resolve(vault));
    } finally {
      if (prev === undefined) delete process.env.MYTHOS_VAULT_ROOT; else process.env.MYTHOS_VAULT_ROOT = prev;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('main rejects --interval values above the setTimeout ceiling or non-positive with 64', async () => {
    const io = { out: () => {}, err: () => {} };
    assert.equal(hm.MAX_INTERVAL_SECONDS, 2147483);
    for (const bad of ['2147484', '3000000', '0', '-5', 'abc']) {
      assert.equal(await hm.main(['--interval', bad], io), 64, `--interval ${bad} must be a usage error`);
    }
  });
});
