'use strict';
// Issue #201 (H4 — red-team audit 2026-12-17; same hole recorded as HA-C-2 in
// docs/HARDENING-AUDIT-2026-10-30.md): the run_command allowlist accepted
// arguments it never inspected.
//
// Two holes, each proven live by the tests below BEFORE the fix:
//   1. A bare entry (`node`) parsed to an EMPTY argument set. The flag check
//      only ran when the set was non-empty, so no argument was ever checked:
//      `node pwn.js` ran a script the operator never allowed.
//   2. The colon form (`node:--no-warnings`) checked only args starting with
//      '-'. Positional args were never checked, so `node --no-warnings pwn.js`
//      ran, and `npm:test` admitted `npm exec <anything>`.
//
// The contract after the fix: EVERY argument — flag or positional — must be
// listed after the command's colon. A bare entry permits the command with
// ZERO arguments. Items may be multi-word (`run build`): they match as a
// consecutive sequence (longest first), so `npm:test,install,run build`
// allows `npm run build` and denies `npm install run` — the latter would make
// npm fetch and install the registry package named `run`.
//
// Known residual, deliberate: single-word items are matched left-to-right and
// are order-independent (`npm:test,install` accepts `npm test install`). An
// operator who needs an argument order pinned writes the phrase as one item.
// `parseAllowlist` still adds `--x` / `-x` spellings for a single listed word
// (pre-existing ergonomics, e.g. `version` → `--version`); multi-word items do
// not get that expansion.
//
// Probes run 2026-12-19, all RED against this commit's fix (each restored after):
//   P1 blank the empty-set guard in matchArgs → bare-entry test + zero-arg control red;
//   P2 run_command prefilters to dash-args → bare + unlisted-positional tests red;
//   P3 split phrase items into single words → phrase-order test red;
//   P4 from-installer passes strict=false → healthCommand-args test red.
// Adjacent cases kept green: listed positional runs; bare entries run the
// installer's fixed stages; listed healthCommand args run; single-word order
// independence; --word spelling for a single listed word.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tempVaultDir, cleanupVaultDir } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const {
  buildTools, parseAllowlist, matchArgs
} = require('../src/core/effectors/from-runner');
const { buildTools: buildInstallerTools } = require('../src/core/effectors/from-installer');

// A script the model is NOT allowed to run. Running it writes pwned.txt in the
// pinned cwd; the tests assert both the denial AND that the file never appears
// (the side effect never fired, not merely that the return value looked right).
const PWN_SOURCE = "require('fs').writeFileSync('pwned.txt','x')\n";

function makeRunRunner(allowlist) {
  const dir = tempVaultDir();
  const vault = createFsStore(() => dir, null);
  const cwd = vault.vaultPath(path.join('builds', 'projects', 'p201'));
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'pwn.js'), PWN_SOURCE);
  const tools = buildTools({ vault: vault, config: { RUN_COMMAND_ALLOWLIST: allowlist, RUN_COMMAND_TIMEOUT_MS: 5000 } });
  return { dir: dir, cwd: cwd, run_command: tools[0].fn };
}

describe('issue #201 — run_command bare entry admits no arguments (hole 1)', () => {
  it('bare entry denies an argument and never spawns (red before the fix: pwn.js ran)', async () => {
    const r = makeRunRunner('node');
    try {
      const out = await r.run_command({ command: 'node', args: ['pwn.js'], projectSlug: 'p201' });
      assert.equal(out.ok, false, 'bare entry must not accept arguments: ' + JSON.stringify(out));
      assert.match(out.result.error, /allowlist-denied/);
      assert.match(out.result.error, /bare entry/, 'the error must say WHY a bare entry refused args');
      assert.equal(fs.existsSync(path.join(r.cwd, 'pwned.txt')), false, 'the denied script must never have executed');
    } finally { cleanupVaultDir(r.dir); }
  });

  it('bare entry admits the command with zero arguments (matcher control)', () => {
    const allowed = parseAllowlist('node').get('node');
    assert.equal(allowed.size, 0);
    assert.equal(matchArgs(allowed, []), null);
    assert.deepEqual(matchArgs(allowed, ['--version']), { index: 0, arg: '--version' });
  });
});

describe('issue #201 — run_command colon form checks positional arguments (hole 2)', () => {
  it('unlisted positional is denied and never spawned (red before the fix: pwn.js ran)', async () => {
    const r = makeRunRunner('node:--no-warnings');
    try {
      const out = await r.run_command({ command: 'node', args: ['--no-warnings', 'pwn.js'], projectSlug: 'p201' });
      assert.equal(out.ok, false, 'an unlisted positional must be refused: ' + JSON.stringify(out));
      assert.match(out.result.error, /allowlist-denied/);
      assert.match(out.result.error, /pwn\.js/, 'the error must name the denied argument');
      assert.equal(fs.existsSync(path.join(r.cwd, 'pwned.txt')), false, 'the denied script must never have executed');
    } finally { cleanupVaultDir(r.dir); }
  });

  it('explicitly listed positional is allowed (opt-in still works)', async () => {
    const r = makeRunRunner('node:--no-warnings,pwn.js');
    try {
      const out = await r.run_command({ command: 'node', args: ['--no-warnings', 'pwn.js'], projectSlug: 'p201' });
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(fs.existsSync(path.join(r.cwd, 'pwned.txt')), true, 'the listed script ran in the pinned cwd');
    } finally { cleanupVaultDir(r.dir); }
  });

  it('disallowed flag still names the flag (existing behaviour kept)', async () => {
    const r = makeRunRunner('node:--version');
    try {
      const out = await r.run_command({ command: 'node', args: ['--eval'] });
      assert.equal(out.ok, false);
      assert.match(out.result.error, /allowlist-denied/);
      assert.match(out.result.error, /--eval/);
    } finally { cleanupVaultDir(r.dir); }
  });
});

describe('issue #201 — argument matching rules (pure)', () => {
  it('every listed word is allowed; anything else is denied', () => {
    const allowed = parseAllowlist('npm:test,install,run build').get('npm');
    assert.equal(matchArgs(allowed, ['test']), null);
    assert.equal(matchArgs(allowed, ['install']), null);
    assert.equal(matchArgs(allowed, ['run', 'build']), null);
    assert.deepEqual(matchArgs(allowed, ['build']), { index: 0, arg: 'build' });
    assert.deepEqual(matchArgs(allowed, ['run']), { index: 0, arg: 'run' });
    assert.deepEqual(matchArgs(allowed, ['run', 'test']), { index: 0, arg: 'run' });
  });

  it('a multi-word item pins its order: npm install run is denied while npm run build passes', () => {
    // The documented example is exactly this list. Under the old matcher both
    // lines were admitted (positionals unchecked); the permutation is the hole.
    const allowed = parseAllowlist('npm:test,install,run build').get('npm');
    assert.equal(matchArgs(allowed, ['run', 'build']), null);
    assert.deepEqual(matchArgs(allowed, ['install', 'run']), { index: 1, arg: 'run' });
    assert.deepEqual(matchArgs(allowed, ['install', 'build']), { index: 1, arg: 'build' });
  });

  it('single-word items remain order-independent (documented residual)', () => {
    const allowed = parseAllowlist('git:status,diff').get('git');
    assert.equal(matchArgs(allowed, ['status', 'diff']), null);
    assert.equal(matchArgs(allowed, ['diff', 'status']), null);
    assert.deepEqual(matchArgs(allowed, ['status', 'commit']), { index: 1, arg: 'commit' });
  });

  it('single listed word still gains --word / -word spellings; a phrase does not', () => {
    const single = parseAllowlist('node:version').get('node');
    assert.ok(single.has('version'));
    assert.ok(single.has('--version'));
    assert.ok(single.has('-version'));
    const phrase = parseAllowlist('npm:run build').get('npm');
    assert.ok(phrase.has('run build'));
    assert.equal(phrase.has('--run build'), false);
    assert.equal(phrase.has('run --build'), false);
  });

  it('empty list never matches an argument', () => {
    assert.equal(matchArgs(parseAllowlist('').get('x') || new Set(), []), null);
    assert.deepEqual(matchArgs(new Set(), ['a']), { index: 0, arg: 'a' });
  });

  it('later args are reported at their real index after a phrase consumed the head', () => {
    const allowed = parseAllowlist('npm:run build').get('npm');
    assert.deepEqual(matchArgs(allowed, ['run', 'build', 'evil']), { index: 2, arg: 'evil' });
  });
});

describe('issue #201 — install_from_github shares the list with a stated contract', () => {
  // Minimal stub runner (mirrors from-installer.test.js): records every spawn
  // and fabricates the clone + manifest a real clone would have produced.
  function makeInstaller(allowlist, runner, extra) {
    const dir = tempVaultDir();
    const vault = createFsStore(() => dir, null);
    const tools = buildInstallerTools({
      vault: vault,
      config: { RUN_COMMAND_ALLOWLIST: allowlist, INSTALL_TIMEOUT_MS: 5000 },
      runner: runner,
      webSearch: extra && extra.webSearch
    });
    return { dir: dir, install: tools[0].fn };
  }

  function stubRunner() {
    const calls = [];
    return {
      calls: calls,
      run: async function (spec) {
        calls.push(spec);
        if (spec.command === 'git' && spec.args[0] === 'clone') {
          const target = path.join(spec.cwd, spec.args[2]);
          fs.mkdirSync(path.join(target, '.git'), { recursive: true });
          fs.writeFileSync(path.join(target, 'package.json'), '{"name":"pkg"}');
        }
        return { ok: true, result: { exitCode: 0, stdout: 'done', stderr: '' } };
      }
    };
  }

  it('bare entries still grant the installer its code-fixed stages (git clone, npm install, npm ls)', async () => {
    const runner = stubRunner();
    const e = makeInstaller('git;npm', runner);
    try {
      const out = await e.install({ url: 'https://github.com/a/b' });
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.deepEqual(runner.calls.map((c) => c.command + ' ' + c.args.join(' ')), [
        'git clone https://github.com/a/b b',
        'npm install',
        'npm ls --depth=0'
      ]);
    } finally { cleanupVaultDir(e.dir); }
  });

  it('caller-supplied healthCommand arguments are strictly matched (red before the fix: npm exec evil spawned)', async () => {
    const runner = stubRunner();
    const e = makeInstaller('git;npm', runner);
    try {
      const out = await e.install({
        url: 'https://github.com/a/b',
        healthCommand: { command: 'npm', args: ['exec', 'evil'] }
      });
      assert.equal(out.ok, true, 'install completes; the health check is the denied step');
      assert.equal(out.result.healthCheck.ok, false);
      assert.match(out.result.steps[2].error, /allowlist-denied/);
      assert.equal(runner.calls.length, 2, 'the unlisted health command must never reach the runner');
    } finally { cleanupVaultDir(e.dir); }
  });

  it('caller-supplied healthCommand with explicitly listed args still runs', async () => {
    const runner = stubRunner();
    const e = makeInstaller('git;npm;agent-reach:doctor', runner);
    try {
      const out = await e.install({
        url: 'https://github.com/a/b',
        healthCommand: { command: 'agent-reach', args: ['doctor'] }
      });
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.result.healthCheck.ok, true);
      assert.equal(runner.calls.length, 3);
      assert.equal(runner.calls[2].command, 'agent-reach');
      assert.deepEqual(runner.calls[2].args, ['doctor']);
    } finally { cleanupVaultDir(e.dir); }
  });
});
