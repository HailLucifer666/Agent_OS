#!/usr/bin/env node
'use strict';

/**
 * tap-verdict.js — did a `node --test --test-reporter=tap` run pass? One answer,
 * for every gate that asks (BUG-453).
 *
 * WHY
 *
 * The pre-commit hook, CI and sync-test-count.js each decided "did the suite
 * pass" by reading the `# fail N` summary line. That line counts failed LEAF
 * tests only. Measured 2026-09-23 on Node v26.1.0, four shapes of a broken run
 * print `# fail 0` while the runner itself exits 1:
 *
 *   a describe() body that throws (a require of a deleted module)
 *       not ok 1 - <suite>      type: 'suite'  failureType: 'testCodeFailure'
 *       # tests / # pass drop by however many tests the suite never defined
 *   the same, one describe deeper
 *       not ok 1 - <outer>      failureType: 'subtestsFailed'   # fail 0
 *   a before() hook that throws
 *       not ok 1 - <suite>      failureType: 'hookFailed'       # cancelled 1
 *   a test that times out
 *       not ok 1 - <test>       failureType: 'testTimeoutFailure' # cancelled 1
 *
 * The hook read only `# fail`, so it passed all four. CI also read
 * `# cancelled`, so it caught the last two and passed the first two.
 * sync-test-count --write would have recorded the smaller count as the baseline.
 *
 * THE RULE. A run is clean only when ALL of these hold:
 *   - the TAP summary is complete: # tests, # pass, # fail, # cancelled and
 *     # skipped are present, and tests === pass + fail + cancelled + skipped + todo
 *   - `# fail` is 0 and `# cancelled` is 0
 *   - `# skipped` is at or below the explicit bound (default 2 — the
 *     Chrome-absent browser-extension-dom guards; override with --max-skipped
 *     or MYTHOS_MAX_SKIPPED). Three fixture-dependent allowlist skips were
 *     removed in #213 by exercising the real matcher against a synthetic stat.
 *   - no top-level `not ok` line, other than a TODO test point
 *   - the runner's own exit code is 0, when the caller knows it
 *
 * The exit code is the runner's own verdict and is the strongest signal here,
 * but a TAP file piped in from disk has lost it, so the top-level `not ok` check
 * has to stand on its own too. Every failing leaf rolls up into a failing
 * top-level ancestor, so that check sees every failure the count sees, and the
 * ones it does not.
 *
 * Attacked before shipping; the answers are kept here where they will be read.
 *   What else matches `^not ok`? Only real test points. A test file's own
 *     stdout reaches the TAP stream prefixed `# `, YAML bodies are indented, and
 *     a `#` inside a test name is escaped `\#` — so column 0 is the runner's.
 *   What does it catch by mistake? A failing TODO test prints
 *     `not ok 1 - name # TODO reason` and the runner exits 0. Counting that
 *     would block good commits, so an unescaped `# TODO` directive is excluded.
 *     A name containing an escaped `\# TODO` is still counted.
 *   Which summary line? The LAST one. A child whose stdout carries its own
 *     `fail 0` reaches the stream as `# fail 0`, earlier than the runner's real
 *     summary, which is always printed last.
 *   Not covered: a test file that calls process.exit(0) before its tests
 *     finish. The runner reports that file as `ok` and exits 0; nothing in the
 *     stream says otherwise, so no reader of it can tell.
 *
 * Usage:
 *   node --test --test-reporter=tap | node scripts/tap-verdict.js --runner-exit <code> [--max-skipped N]
 * Exit 0 when clean, 1 when not, 2 on a bad argument.
 *
 * Zero dependencies.
 */

const SUMMARY_FIELDS = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const REQUIRED_SUMMARY_FIELDS = ['tests', 'pass', 'fail', 'cancelled', 'skipped'];
const DEFAULT_MAX_SKIPPED = 2;
const TOP_LEVEL_NOT_OK = /^not ok\b/;
const TODO_DIRECTIVE = /(?<!\\)#\s*TODO\b/i;

function readSummary(tap) {
  const summary = {};
  for (const name of SUMMARY_FIELDS) {
    const all = [...tap.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))];
    summary[name] = all.length ? Number(all[all.length - 1][1]) : null;
  }
  return summary;
}

function topLevelFailures(tap) {
  return tap.split(/\r?\n/)
    .filter((line) => TOP_LEVEL_NOT_OK.test(line) && !TODO_DIRECTIVE.test(line))
    .map((line) => line.replace(/^not ok\s*\d*\s*-?\s*/, ''));
}

function topLevelSkips(tap) {
  return tap.split(/\r?\n/)
    .filter((line) => /^ok\b/.test(line) && /#\s*SKIP\b/i.test(line))
    .map((line) => line.replace(/^ok\s*\d*\s*-?\s*/, '').replace(/\s+#\s*SKIP\b.*$/i, ''));
}

function readTapVerdict(tap, { runnerExit = null, maxSkipped = DEFAULT_MAX_SKIPPED } = {}) {
  const summary = readSummary(String(tap || ''));
  const failures = topLevelFailures(String(tap || ''));
  const skips = topLevelSkips(String(tap || ''));
  const reasons = [];
  if (summary.fail === null) reasons.push('no "# fail N" summary line: the suite died before reporting');
  const missing = REQUIRED_SUMMARY_FIELDS.filter((name) => summary[name] === null);
  if (missing.length) reasons.push(`incomplete TAP summary: missing ${missing.map((name) => '# ' + name).join(', ')}`);
  if (summary.fail > 0) reasons.push(`${summary.fail} failing test(s)`);
  if (summary.cancelled > 0) reasons.push(`${summary.cancelled} cancelled test(s): a timeout or a failed before() hook`);
  if (summary.skipped !== null && maxSkipped !== null && summary.skipped > maxSkipped) {
    reasons.push(`${summary.skipped} skipped test(s), above the allowed maximum of ${maxSkipped}`);
  }
  if (missing.length === 0) {
    const expected = summary.pass + summary.fail + summary.cancelled + summary.skipped + summary.todo;
    if (summary.tests !== expected) {
      reasons.push(`inconsistent TAP summary: # tests ${summary.tests} != pass+fail+cancelled+skipped+todo ${expected}`);
    }
  }
  if (failures.length) reasons.push(`${failures.length} top-level "not ok" line(s)`);
  if (runnerExit !== null && runnerExit !== 0) reasons.push(`node --test exited ${runnerExit}`);
  const isClean = reasons.length === 0;
  // The run failed and the count says it did not. That is the state in which a
  // count derived from this run is wrong, not merely red.
  const isUncounted = !isClean && summary.fail === 0;
  return { summary, failures, skips, runnerExit, isClean, isUncounted, reasons };
}

function parseRunnerExit(argv) {
  const at = argv.indexOf('--runner-exit');
  if (at === -1) return null;
  const raw = argv[at + 1];
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`tap-verdict: --runner-exit needs a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

function parseMaxSkipped(argv) {
  const at = argv.indexOf('--max-skipped');
  if (at === -1) {
    const raw = process.env.MYTHOS_MAX_SKIPPED;
    if (raw === undefined || raw === '') return DEFAULT_MAX_SKIPPED;
    if (!/^\d+$/.test(String(raw))) {
      throw new Error(`tap-verdict: MYTHOS_MAX_SKIPPED needs a non-negative integer, got ${JSON.stringify(raw)}`);
    }
    return Number(raw);
  }
  const raw = argv[at + 1];
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`tap-verdict: --max-skipped needs a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

const MAX_NAMED = 20;

function main() {
  let runnerExit;
  let maxSkipped;
  try {
    runnerExit = parseRunnerExit(process.argv.slice(2));
    maxSkipped = parseMaxSkipped(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => {
    const verdict = readTapVerdict(Buffer.concat(chunks).toString('utf8'), { runnerExit, maxSkipped });
    if (verdict.isClean) {
      const s = verdict.summary;
      console.log(`tap-verdict: clean (tests=${s.tests} pass=${s.pass} fail=0 cancelled=${s.cancelled ?? 0} skipped=${s.skipped ?? 0})`);
      return;
    }
    console.log(`tap-verdict: NOT CLEAN: ${verdict.reasons.join('; ')}`);
    for (const name of verdict.failures.slice(0, MAX_NAMED)) console.log(`tap-verdict:   not ok - ${name}`);
    if (verdict.failures.length > MAX_NAMED) {
      console.log(`tap-verdict:   ...and ${verdict.failures.length - MAX_NAMED} more`);
    }
    for (const name of verdict.skips.slice(0, MAX_NAMED)) console.log(`tap-verdict:   skipped - ${name}`);
    if (verdict.skips.length > MAX_NAMED) {
      console.log(`tap-verdict:   ...and ${verdict.skips.length - MAX_NAMED} more skipped`);
    }
    process.exitCode = 1;
  });
  process.stdin.resume();
}

if (require.main === module) main();

module.exports = { readTapVerdict, readSummary, topLevelFailures, topLevelSkips, parseRunnerExit, parseMaxSkipped, DEFAULT_MAX_SKIPPED };
