'use strict';

// test/boot-banner.test.js — Phase 7 / #230 coverage gap verification.
//
// The 2026-12-17 audit heuristic found boot-banner.js's basename absent from
// every test file. The gap is real: nothing exercised enabled() or print().
//
// WHAT THIS FILE PINS. The report is TTY-only cosmetics with a hard contract:
// it must stay completely silent under the test runner and on pipes (boot.test.js
// and log-scraping consumers depend on plain JSON with zero added latency), and
// MYTHOS_LOG_PRETTY=force must override every other gate. print() itself writes
// the wordmark, the product name, the port and the handshake sweep.
//
// print() runs in a child process on purpose: stubbing process.stdout.write
// in-process swallows node --test's own result stream and truncates the
// report (measured 2026-12-21 while probing (b) below). A child with a real
// pipe isolates the banner's stdout without touching the runner's.
//
// Mutation probes (run 2026-12-21, files restored sha256-exact):
//   (a) enabled(): `if (process.env.MYTHOS_LOG_PRETTY === 'force') return true;`
//       changed to `return false;` => "MYTHOS_LOG_PRETTY=force wins..." and
//       "print() writes the wordmark..." fail.
//   (b) print(): `if (!enabled()) return;` removed => "print() is silent when
//       disabled" fails (the child's pipe receives banner bytes).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const banner = require('../src/core/boot-banner');

const ENV_KEYS = ['MYTHOS_LOG_PRETTY', 'NODE_ENV', 'NODE_TEST_CONTEXT'];
const BANNER_PATH = path.join(__dirname, '..', 'src', 'core', 'boot-banner.js');

async function withEnv(vars, fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  try {
    for (const k of ENV_KEYS) {
      if (Object.prototype.hasOwnProperty.call(vars, k)) {
        if (vars[k] === undefined) delete process.env[k];
        else process.env[k] = vars[k];
      }
    }
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function runPrintChild(env, callsSource) {
  const script = 'const banner = require(' + JSON.stringify(BANNER_PATH) + ');\n'
    + '(async () => {\n' + callsSource + '\n  process.stdout.write("<<<DONE>>>");\n'
    + '})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });\n';
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_ENV;
  delete childEnv.MYTHOS_LOG_PRETTY;
  Object.assign(childEnv, env);
  const res = spawnSync(process.execPath, ['-e', script], {
    env: childEnv, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(res.status, 0, 'child print run failed: ' + (res.stderr || ''));
  return res.stdout;
}

test('enabled() stays off under the test runner when no override is set', async () => {
  const off = await withEnv({ MYTHOS_LOG_PRETTY: undefined }, () => banner.enabled());
  assert.equal(off, false,
    'the banner must be silent by default under node --test — a stray TTY or NODE_ENV=test run must not write ANSI into the suite output');
});

test('MYTHOS_LOG_PRETTY=false disables the banner everywhere', async () => {
  const off = await withEnv({ MYTHOS_LOG_PRETTY: 'false', NODE_ENV: 'production', NODE_TEST_CONTEXT: undefined }, () => banner.enabled());
  assert.equal(off, false);
});

test('MYTHOS_LOG_PRETTY=force wins over NODE_ENV=test and the test-runner gate', async () => {
  const on = await withEnv({ MYTHOS_LOG_PRETTY: 'force', NODE_ENV: 'test', NODE_TEST_CONTEXT: 'child-v8' }, () => banner.enabled());
  assert.equal(on, true, 'force is an explicit debug override and must outrank every other gate');
});

test('NODE_ENV=test disables the banner when no override is set and stdout is a TTY-like pipe', async () => {
  // The test-runner process's stdout is piped, so the isTTY branch is already
  // false; NODE_ENV=test must independently keep it off even when a runner is
  // attached to a terminal.
  const on = await withEnv({ MYTHOS_LOG_PRETTY: undefined, NODE_ENV: 'test', NODE_TEST_CONTEXT: undefined }, () => banner.enabled());
  assert.equal(on, false);
});

test('print() is silent when disabled', () => {
  const out = runPrintChild({ NODE_ENV: 'production' },
    "await banner.print({ name: 'SHOULD-NOT-APPEAR', port: 61111 });");
  assert.equal(out, '<<<DONE>>>',
    'print() must write nothing at all when disabled (only the child marker is expected)');
});

test('print() writes the wordmark, name and port when forced', () => {
  const out = runPrintChild({ MYTHOS_LOG_PRETTY: 'force' },
    "await banner.print({ name: 'P7BANNER', port: 61111 });\n  await banner.print({});");
  assert.match(out, /███╗   ███╗/,
    'the ANSI wordmark must be written');
  assert.match(out, /P7BANNER/,
    'the configured name must be written');
  assert.match(out, /127\.0\.0\.1:61111/,
    'the configured port must be written');
  assert.match(out, /establishing neural link/,
    'the handshake sweep is the second half of the boot cinematic and must run');
  assert.match(out, /127\.0\.0\.1:4478/,
    'with no port supplied the banner must name the default 4478 listener');
  assert.match(out, /MYTHOS/,
    'with no name supplied the banner must name MYTHOS');
});
