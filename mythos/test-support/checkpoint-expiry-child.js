'use strict';

// test-support/checkpoint-expiry-child.js — the real child process for
// test/checkpoint-expiry-containment.test.js.
//
// WHY A REAL PROCESS IS THE ONLY HONEST ORACLE HERE. The unit tests inject a
// fake bus, so they cannot reach the path that actually kills MYTHOS:
// `bus.publish()` runs middleware with no try/catch of its own, so a throwing
// middleware escapes `emit()`, escapes `sweep()`, and lands in the
// `setInterval` callback src/main.js wires. `crash-handlers.js` turns an
// uncaught exception there into `process.exit(1)`. Asserting "sweep() did not
// throw" in-process proves the registry contains it; only a real child with the
// production handler installed proves the process is still alive afterwards.
//
// The sweep interval is real, not simulated, for the same reason: the claim is
// that a TIMER-driven sweep survives, and a `for` loop in a test cannot show it.
//
// WHY test-support/ AND NOT test/. node --test's discovery is DIRECTORY-based:
// it collects every .js under any directory named `test`, whatever the filename.
// This harness boots a real process and a real interval, so it must not join the
// unit gate. `test/test-dir-hygiene.test.js` (BUG-134) is the repo's guard for
// exactly this, and it rejected the first version of this file; the e2e harness
// was resolved the same way, by moving to mythos/scripts/e2e/. The marker
// argument below is kept as a second fence, and
// test/checkpoint-expiry-containment.test.js pins both.

const fs = require('node:fs');
const path = require('node:path');

const CORE = path.join(__dirname, '..', 'src', 'core');
const { installCrashHandlers } = require(path.join(CORE, 'crash-handlers'));
const { createBus } = require(path.join(CORE, 'bus'));
const { createFsStore } = require(path.join(CORE, 'memory', 'fs-store'));
const { createCheckpointRegistry } = require(path.join(CORE, 'leash', 'checkpoints'));

const TICKS = 8;
const TICK_MS = 10;

function run(vaultDir, outDir) {
  const crashFile = path.join(outDir, 'crash.json');
  const anomalyFile = path.join(outDir, 'anomalies.jsonl');
  const reportFile = path.join(outDir, 'report.json');

  // The PRODUCTION handler, installed exactly as src/main.js installs it, with
  // only the logger redirected to a file this test can read.
  installCrashHandlers({
    logger: {
      error: function (event, fields) {
        fs.writeFileSync(crashFile, JSON.stringify({ event: event, fields: fields }, null, 2));
      }
    }
  });

  const bus = createBus({ historySize: 500 });

  // The escape under test: publish() has no try/catch around middleware.
  bus.use(function (e) {
    if (e.type === 'checkpoint.resolved') throw new Error('middleware-boom');
    return e;
  });

  // Written as it happens, synchronously, so a crash still leaves the record
  // the anomaly is supposed to be.
  bus.subscribe('health.anomaly', function (e) {
    fs.appendFileSync(anomalyFile, JSON.stringify(e.payload) + '\n');
  });

  const fsStore = createFsStore(function () { return vaultDir; }, bus);
  let audits = 0;
  const checkpoints = createCheckpointRegistry({
    config: { CHECKPOINT_TTL_MS: 1800000 },
    bus: bus,
    auditWriter: { write: function () { audits += 1; return { ok: true }; } },
    fs: fsStore
  });

  checkpoints.create({
    kind: 'final-review', expiresAt: Date.now() - 1,
    onReject: function () { return Promise.reject(new Error('rejected-continuation')); }
  });
  checkpoints.create({
    kind: 'final-review', expiresAt: Date.now() - 1,
    onReject: function () { throw new Error('sync-continuation'); }
  });

  const sweeps = [];
  let ticks = 0;
  const timer = setInterval(function () {
    sweeps.push(checkpoints.sweep());
    ticks += 1;
    if (ticks < TICKS) return;
    clearInterval(timer);
    fs.writeFileSync(reportFile, JSON.stringify({
      sweeps: sweeps,
      audits: audits,
      sweepsAfterFirstTick: sweeps.slice(1)
    }, null, 2));
    process.exit(0);
  }, TICK_MS);
}

// The single entry gate. The parent test is the only caller and it passes the
// marker; a bare `require()` reaches neither branch, which is what
// test/checkpoint-expiry-containment.test.js asserts. There is deliberately no
// `module.exports`: nothing imports this file, and an export branch that no
// caller can observe is dead surface a mutation sweep cannot prove (measured:
// removing it left every test green).
if (process.argv[2] === '--checkpoint-expiry-child-run') {
  run(process.argv[3], process.argv[4]);
}
