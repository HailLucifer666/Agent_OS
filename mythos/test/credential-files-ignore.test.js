'use strict';
// Issue #216 (M9 — red-team audit 2026-12-17): local credential files and
// their ignore coverage.
//
// Live provider keys sit in the working tree (gitignored, never committed,
// excluded from packaging) — but .gitignore had no generic `*.env` rule: a
// renamed copy such as "Nvidia NIM (1).env", or any `something.env` file
// inside the tree, was TRACKABLE, and neither the Docker context nor the
// Electron package allowlist excluded arbitrary `*.env` either.
//
// This pins:
//   - *.env is ignored by git anywhere in the tree (git check-ignore), while
//     .env.example stays visible;
//   - no tracked path is an env secret file;
//   - mythos/.dockerignore and package.json build.files exclude *.env.
//
// NO secret value is read or printed here; the exposure assessment (files on
// the operator's checkout, untracked, absent from history) is in the tracker.
//
// Probes run 2026-12-19, all RED (each restored): P1 *.env removed from
// .gitignore; P2 *.env removed from .dockerignore; P3 "!mythos/**/*.env"
// removed from package.json build.files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MYTHOS = path.join(__dirname, '..');
const REPO_ROOT = path.join(MYTHOS, '..');

function isIgnored(p) {
  try {
    execFileSync('git', ['check-ignore', '-q', '--no-index', p], { cwd: REPO_ROOT, stdio: 'ignore' });
    return true;
  } catch (_) { return false; }
}

function trackedFiles() {
  return execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
}

test('*.env is ignored anywhere in the tree; .env.example stays visible', () => {
  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
  assert.ok(gitignore.includes('*.env'), '.gitignore must carry the generic *.env rule');
  for (const p of ['probe.env', 'Nvidia NIM (1).env', 'mythos/extra.env', 'mythos/config/backup.env']) {
    assert.equal(isIgnored(p), true, p + ' must be ignored by git');
  }
  assert.equal(isIgnored('.env.example'), false, '.env.example must stay trackable');
  assert.equal(isIgnored('mythos/.env.example'), false, 'mythos/.env.example must stay trackable');
});

test('no tracked path is an env secret file', () => {
  const tracked = trackedFiles();
  const bad = tracked.filter((p) => /(^|\/)\.env$/i.test(p) || (/\.env$/i.test(p) && !/\.example$/i.test(p)));
  assert.deepEqual(bad, [], 'env files must never be tracked: ' + bad.join(', '));
  assert.ok(tracked.includes('mythos/.env.example'), '.env.example stays tracked and documented');
});

test('Docker context and Electron package exclude *.env', () => {
  const dockerignore = fs.readFileSync(path.join(MYTHOS, '.dockerignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
  assert.ok(dockerignore.includes('*.env'), 'mythos/.dockerignore must exclude *.env');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const files = (pkg.build && pkg.build.files) || [];
  assert.ok(files.some((f) => typeof f === 'string' && f.startsWith('!') && /\*\.env\b/.test(f.replace(/\*\*/g, '*'))),
    'package.json build.files must exclude *.env under mythos/');
});
