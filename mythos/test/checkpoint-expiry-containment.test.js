'use strict';

// test/checkpoint-expiry-containment.test.js — Wave 1D (2026-12-05).
//
// End-to-end containment, in a REAL process, with the PRODUCTION fatal handler
// installed. The registry's own tests (test/checkpoints.test.js) prove the sweep
// contains a throwing publish; this file proves the containment is worth
// anything once crash-handlers.js is watching, which is the only arrangement
// that exists in production.
//
// The child lives in test-support/, not test/ (see the harness's own header):
// node --test collects every .js under a directory named `test`, and this child
// boots a real interval.
//
// The child expires two checkpoints whose settle block throws (a middleware on
// `checkpoint.resolved`) and whose continuations fail one sync and one async.
// Before Wave 1D the first throw escaped `sweep()` into the interval callback,
// crash-handlers.js logged `uncaught-exception`, and the process exited 1 — so
// the child must exit 0 with a report, and no crash file may exist.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const FIXTURE = path.join(__dirname, '..', 'test-support', 'checkpoint-expiry-child.js');
const MARKER = '--checkpoint-expiry-child-run';

test('the child harness cannot join the unit gate: outside test/, and inert on require', () => {
  // node --test's discovery is DIRECTORY-based: every .js under a directory
  // named `test` is collected, whatever its filename. This harness boots a real
  // process and a real interval on invocation, so it must live outside that
  // tree — `test/test-dir-hygiene.test.js` (BUG-134) enforces the same rule for
  // everything else. The marker argument is the second fence, for the case where
  // someone moves the file back into test/ and the hygiene guard is not what
  // catches it first.
  const rel = path.relative(__dirname, FIXTURE).split(path.sep).join('/');
  assert.ok(rel.startsWith('../'),
    'the harness boots a real process and must not live under test/, got ' + rel);
  const out = execFileSync(process.execPath, ['-e', 'require(' + JSON.stringify(FIXTURE) + ')'], {
    encoding: 'utf8', timeout: 20000, stdio: 'pipe'
  });
  assert.equal(out.trim(), '', 'requiring the harness must not start the child');
});

test('a real process with the production fatal handler survives a throwing sweep', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-expiry-child-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(vault);
  const reportFile = path.join(dir, 'report.json');
  const anomalyFile = path.join(dir, 'anomalies.jsonl');
  const crashFile = path.join(dir, 'crash.json');

  let code = 0;
  let stderr = '';
  try {
    execFileSync(process.execPath, [FIXTURE, MARKER, vault, dir], {
      encoding: 'utf8', timeout: 20000, stdio: 'pipe'
    });
  } catch (err) {
    code = err.status;
    stderr = String(err.stderr || '');
  }

  assert.equal(fs.existsSync(crashFile), false,
    'the production fatal handler fired, so the process was not contained: '
    + (fs.existsSync(crashFile) ? fs.readFileSync(crashFile, 'utf8') : ''));
  assert.equal(code, 0, 'the child must finish its own run and exit 0; got ' + code
    + ' stderr=' + stderr);
  assert.ok(fs.existsSync(reportFile),
    'the child never reached its final tick; stderr=' + stderr);
  assert.ok(fs.existsSync(anomalyFile), 'no anomaly was recorded at all');

  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(report.sweeps.length, 8,
    'the interval must fire all 8 ticks — the report only exists past the last one, '
    + 'so this is the liveness count: ' + JSON.stringify(report.sweeps));
  assert.equal(report.sweeps[0], 2, 'both expired checkpoints settled in the first sweep');
  assert.ok(report.sweepsAfterFirstTick.every((n) => n === 0),
    'a repeated sweep re-settled an expired checkpoint: ' + JSON.stringify(report.sweeps));
  assert.equal(report.audits, 2, 'each checkpoint was audited exactly once');

  const anomalies = fs.readFileSync(anomalyFile, 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const settle = anomalies.filter((a) => a.phase === 'settle');
  const continuation = anomalies.filter((a) => a.phase === 'continuation');
  assert.equal(settle.length, 2,
    'one sanitized anomaly per failed settle, got ' + JSON.stringify(anomalies));
  assert.equal(continuation.length, 2,
    'both failing continuations were contained and reported, got ' + JSON.stringify(anomalies));

  for (const a of anomalies) {
    // Two kinds, split by phase: a settle that could not publish is not a
    // continuation failure (review finding 2).
    assert.equal(a.kind, a.phase === 'settle'
      ? 'checkpoint-expiry-settle-failed'
      : 'checkpoint-expiry-continuation-failed');
    assert.ok(typeof a.checkpointId === 'string' && a.checkpointId.startsWith('checkpoint-'),
      'the anomaly must name its checkpoint: ' + JSON.stringify(a));
    assert.equal(a.checkpointKind, 'final-review');
    assert.equal(a.state, 'expired');
    assert.ok(!('body' in a) && !('feedback' in a), 'the anomaly is sanitized');
  }
  assert.match(settle[0].error, /middleware-boom/);
  const continuationErrors = continuation.map((a) => a.error).sort();
  assert.deepEqual(continuationErrors, ['rejected-continuation', 'sync-continuation'],
    'a rejected promise and a synchronous throw are both contained: '
    + JSON.stringify(continuationErrors));
});
