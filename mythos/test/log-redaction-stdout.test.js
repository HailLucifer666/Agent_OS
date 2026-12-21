'use strict';
// Issue #225 (NEW-02 — red-team audit 2026-12-17): plain stdout / container
// logs carried raw tool arguments.
//
// redactLogEntry only scrubbed the WS relay copy (server/index.js onLog →
// broadcastAll / replay). logger.js wrote its own line to stdout BEFORE
// notifying listeners, so secret-shaped fields and values reached container
// logs; and live-tool-adapter.js logged `{ tool, args }` of the duplicate-call
// signature event — raw model tool arguments (typed text, search queries,
// URLs, email bodies) went to stdout / Render logs.
//
// After the fix:
//   1. Redaction lives in src/core/log-redact.js and is applied INSIDE
//      logger.emit before any write — stdout, stderr and every onLog listener
//      get the same redacted entry. There is no unredacted copy leaving the
//      process.
//   2. live.duplicate-tool-call-signature logs `argsHash` (a short stable
//      sha256 prefix) instead of `args`.
//
// Probes run 2026-12-19, all RED against this commit's fix (each restored after):
//   M1 logger.emit skips redaction → stdout + listener tests red;
//   M2 value-pattern redaction disabled → secret-shaped value reaches stdout;
//   M3 key-name redaction disabled → apiKey/password/token reach stdout;
//   M4 adapter logs raw args again → duplicate-signature test red;
//   M5 hashArgs ignores content → hashArgs stability/difference test red.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createLogger } = require('../src/core/logger');
const { createLiveToolAdapter } = require('../src/core/voice/live-tool-adapter');

const LOG_REDACT_PATH = path.join(__dirname, '..', 'src', 'core', 'log-redact.js');

// String concat so secret scanners don't flag this test file (repo convention).
const SK_SECRET = 'sk-' + 'stdout-sentinel-' + 'a'.repeat(24);
const KEY_FIELD_SECRET = 'sk-test-sentinel';

function captureStdout(fn) {
  const chunks = [];
  const orig = process.stdout.write;
  process.stdout.write = function (chunk) { chunks.push(String(chunk)); return true; };
  let out;
  try { out = fn(); } finally { process.stdout.write = orig; }
  return { text: chunks.join(''), out: out };
}

describe('issue #225 — logger redacts before stdout (red before the fix)', () => {
  test('a secret-shaped value and a sensitive field never reach stdout', () => {
    const { text } = captureStdout(() => {
      const logger = createLogger('info');
      logger.info('probe.tool-call ' + SK_SECRET, {
        apiKey: KEY_FIELD_SECRET,
        nested: { password: 'hunter2hunter2' },
        tool: 'browser_type',
        safe: 'harmless',
      });
    });
    assert.equal(text.includes(SK_SECRET), false, 'the sk- secret must not be written to stdout');
    assert.equal(text.includes(KEY_FIELD_SECRET), false, 'an apiKey field must not be written to stdout');
    assert.equal(text.includes('hunter2hunter2'), false, 'a nested password field must not be written to stdout');
    assert.match(text, /\[REDACTED\]/);
    const json = JSON.parse(text.trim().split('\n').pop());
    assert.equal(json.apiKey, '[REDACTED]');
    assert.equal(json.nested.password, '[REDACTED]');
    assert.equal(json.safe, 'harmless', 'benign fields pass through');
    assert.equal(json.tool, 'browser_type');
  });

  test('onLog listeners receive the same redacted entry (no unredacted copy leaves)', () => {
    const seen = [];
    const logger = createLogger('info');
    logger.onLog((entry) => seen.push(entry));
    captureStdout(() => logger.info('probe.token', { token: 'raw-token-value', nested: { apiKey: KEY_FIELD_SECRET } }));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].token, '[REDACTED]');
    assert.equal(seen[0].nested.apiKey, '[REDACTED]');
  });
});

describe('issue #225 — duplicate-signature log hashes tool args (red before the fix)', () => {
  function makeAdapter(logger) {
    return createLiveToolAdapter({
      leash: { check: () => ({ allow: true, requireConfirm: false, tier: 2, reason: 'within-autonomous-max' }), confirm: { create: () => 'cf-225' } },
      dispatchAction: async () => ({ ok: true, result: {} }),
      bus: { emit() {} },
      logger,
      connectionId: 'conn-225',
      toolResultHoldMaxMs: 0,
      memory: { working: { tick: 1 }, episodic: { write: async () => {} } },
      historyAppend: () => {},
      reflection: null,
      summarizeActionsForResult: () => null,
      getLiveSession: () => null,
    });
  }

  function call(adapter, id, name, args) {
    const responses = [];
    return adapter
      .handleLiveToolCalls([{ id, name, args }], { sendToolResponse: (r) => responses.push(...r) })
      .then(() => responses[0] && responses[0].response);
  }

  test('the duplicate-call signature event logs argsHash, never the raw args', async () => {
    const infos = [];
    const logger = { warn() {}, error() {}, info(msg, fields) { infos.push({ msg, fields }); } };
    const adapter = makeAdapter(logger);
    const confidential = 'https://example.com/search?q=confidential-medical-query';
    await call(adapter, 'call-a', 'open_web', { url: confidential });
    const second = await call(adapter, 'call-b', 'open_web', { url: confidential });
    assert.equal(second && second.status, 'duplicate-suppressed', 'fixture: the second identical call must hit the signature gate');
    const hit = infos.find((e) => e.msg === 'live.duplicate-tool-call-signature');
    assert.ok(hit, 'the signature log line must be emitted');
    assert.equal('args' in hit.fields, false, 'raw args must not be logged');
    assert.match(String(hit.fields.argsHash), /^[0-9a-f]{16}$/, 'argsHash must be a 16-hex digest');
    assert.equal(JSON.stringify(hit.fields).includes('confidential-medical-query'), false, 'the raw arg content must not appear');
    assert.equal(hit.fields.tool, 'open_web');
  });
});

describe('issue #225 — log-redact helper', () => {
  test('hashArgs is stable across key order, differs on content, and is 16 hex', () => {
    const { hashArgs } = require(LOG_REDACT_PATH);
    const a = hashArgs({ b: 2, a: 1, nested: { y: 'y', x: 'x' } });
    const b = hashArgs({ a: 1, b: 2, nested: { x: 'x', y: 'y' } });
    const c = hashArgs({ a: 1, b: 3, nested: { x: 'x', y: 'y' } });
    assert.match(a, /^[0-9a-f]{16}$/);
    assert.equal(a, b, 'same args in a different key order hash the same');
    assert.notEqual(a, c, 'different args hash differently');
  });

  test('NAME=value credential assignments and objects past the depth cap do not leak (review fix)', () => {
    const { text } = captureStdout(() => {
      const logger = createLogger('info');
      logger.info('probe.detail', {
        detail: 'MYTHOS_AUTH_TOKEN=supersecrettokenvalue123',
        envLine: 'DB_PASSWORD=hunter2andmore',
        deep: { a: { b: { c: { d: { e: { f: { g: 'nested-secret-value' } } } } } } },
      });
    });
    assert.equal(text.includes('supersecrettokenvalue123'), false, 'a NAME=value credential assignment must be masked');
    assert.equal(text.includes('hunter2andmore'), false, 'a PASSWORD=value assignment must be masked');
    assert.equal(text.includes('nested-secret-value'), false, 'an object beyond depth 5 must be replaced, not passed through');
    assert.match(text, /\[REDACTED\]/);
  });
});
