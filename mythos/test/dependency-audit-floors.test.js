'use strict';

// test/dependency-audit-floors.test.js — #207: floors for the transitive
// dependency vulnerabilities `npm audit fix` and the documented overrides fix.
//
// WHY A LOCK-WALKING FLOOR TEST. dependency-security-floors.test.js pins the
// DIRECT manifest dependencies; the security updates in #207 are mostly
// transitive (body-parser/qs under express, protobufjs under transformers, the
// overridden sharp/tar/unzipper/image-size/uuid) and a future lock regeneration
// could silently bring a vulnerable instance back — including a NESTED copy
// under node_modules/<pkg>/node_modules/<name>. This walks EVERY resolved
// entry in both lockfiles by package name and checks the floor per major where
// the advisory spans majors.
//
// Floors come from the 2026-12-20 audit run (`mythos/docs/DEPENDENCY-AUDIT-2026-12-20.md`).
// Red-first: written before the override/audit-fix changes landed; the newly
// added transitive floors failed on the pre-#207 lock entries (0.34.5 sharp,
// 7.5.22 tar, 2.3.0 body-parser, 7.0.6 cross-spawn, 1.2.1 image-size, ...).
// The direct-dependency floors (ws, playwright-core, mediapipe,
// onnxruntime-web) re-state dependency-security-floors.test.js and were already
// green before this branch. brace-expansion is pinned to the patched line
// selected by npm audit fix (1.1.22 / 2.1.8; 1.1.21 / 2.1.7 already cleared
// the advisory), and every floor is checked against BOTH the lockfile and any
// installed copy present under node_modules. Probes are recorded in the #207
// commit, the closing-review commit and the preflight reports.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MYTHOS_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(MYTHOS_ROOT, '..');

function parse(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v || ''));
  if (!m) throw new Error(`not a semver: ${v}`);
  return { nums: m.slice(1, 4).map(Number), pre: m[4] || '' };
}
function atLeast(actual, floor) {
  const a = parse(actual); const f = parse(floor);
  for (let i = 0; i < 3; i += 1) {
    if (a.nums[i] > f.nums[i]) return true;
    if (a.nums[i] < f.nums[i]) return false;
  }
  // Equal numeric triple: a prerelease orders BELOW the stable release and must
  // not satisfy a stable floor (0.35.6-rc.1 is inside the advisory range).
  if (a.pre && !f.pre) return false;
  if (a.pre && f.pre) return a.pre >= f.pre;
  return true;
}

function lockEntries(lockPath, name) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const suffix = `node_modules/${name}`;
  const out = [];
  for (const [key, entry] of Object.entries(lock.packages || {})) {
    if (key === suffix || key.endsWith(`/${suffix}`)) {
      if (entry && entry.version) out.push({ key, version: entry.version });
    }
  }
  return out;
}

function assertLockFloor({ root, name, floor, byMajor, directOnly }) {
  const lockPath = path.join(root, 'package-lock.json');
  const entries = lockEntries(lockPath, name).filter((e) => !directOnly || e.key === `node_modules/${name}`);
  assert.ok(entries.length > 0, `${lockPath}: no resolved entry for ${name}`);
  for (const e of entries) {
    const major = parse(e.version).nums[0];
    const want = byMajor ? byMajor[major] : floor;
    assert.ok(want, `${name}@${e.version} (${e.key}): no floor declared for major ${major}`);
    assert.ok(atLeast(e.version, want),
      `${name}@${e.version} at ${e.key} is below the required floor ${want}`);
    // Two routes, one answer: a stale node_modules tree must not pass while the
    // lockfile is new. Optional platform packages are absent and skipped.
    const installedPkg = path.join(root, e.key, 'package.json');
    if (fs.existsSync(installedPkg)) {
      const installed = JSON.parse(fs.readFileSync(installedPkg, 'utf8')).version;
      assert.equal(installed, e.version,
        `${name}@${e.key}: installed ${installed} disagrees with lockfile ${e.version} — run npm ci`);
    }
  }
}

const MYTHOS_FLOORS = [
  { name: 'ws', floor: '8.23.0' },
  { name: 'playwright-core', floor: '1.66.0' },
  { name: '@mediapipe/tasks-vision', floor: '1.4.0' },
  { name: 'onnxruntime-web', floor: '1.31.1', directOnly: true },
  { name: 'body-parser', floor: '2.4.0' },
  { name: 'qs', floor: '6.17.2' },
  { name: 'semver', floor: '7.8.6' },
  { name: 'protobufjs', floor: '7.6.6' },
  { name: 'sharp', floor: '0.35.6' },
  { name: 'tar', floor: '8.1.10' },
  { name: 'unzipper', floor: '0.12.5' },
  { name: 'image-size', floor: '2.4.0' },
  { name: 'uuid', floor: '11.1.1' },
  { name: 'brace-expansion', byMajor: { 1: '1.1.22', 2: '2.1.8', 5: '5.1.6' } },
];

const ROOT_FLOORS = [
  { name: 'cross-spawn', floor: '7.1.2' },
  { name: 'js-yaml', floor: '4.3.3' },
  { name: 'undici', byMajor: { 6: '6.29.2', 7: '7.30.5' } },
  { name: 'tar', floor: '8.1.10' },
  { name: 'semver', byMajor: { 5: '5.7.3', 6: '6.3.2', 7: '7.8.6' } },
  { name: 'brace-expansion', byMajor: { 1: '1.1.22', 2: '2.1.8', 5: '5.1.6' } },
];

test('#207 mythos lock resolves every transitive security floor (including nested instances)', () => {
  for (const f of MYTHOS_FLOORS) assertLockFloor({ root: MYTHOS_ROOT, ...f });
});

test('#207 root lock resolves every transitive security floor (dev build chain included)', () => {
  for (const f of ROOT_FLOORS) assertLockFloor({ root: REPO_ROOT, ...f });
});

test('#207 package.json overrides are declared explicitly and pinned (five mythos overrides; root tar + nested semver)', () => {
  const mythosPkg = JSON.parse(fs.readFileSync(path.join(MYTHOS_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(mythosPkg.overrides, {
    sharp: '0.35.6',
    tar: '8.1.10',
    unzipper: '0.12.5',
    'image-size': '2.4.0',
    uuid: '11.1.1',
  }, 'mythos overrides must stay explicit and pinned (documented in DEPENDENCY-AUDIT-2026-12-20.md)');
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(rootPkg.overrides, {
    tar: '8.1.10',
    'app-builder-lib': { semver: '7.8.6' },
    'electron-updater': { semver: '7.8.6' },
  }, 'root overrides pin tar and the two nested semver 7.7.4 sits to the patched line (documented)');
});
