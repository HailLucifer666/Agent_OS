'use strict';

// test/dependency-security-floors.test.js — regression floors for the Phase 6
// dependency security updates (#195/#196/#194/#177/#176/#197, #207).
//
// WHY A VERSION FLOOR TEST. A dependency bump's only behaviour change is the
// resolved version, so a future lockfile regeneration that silently reverts to
// the vulnerable release would pass every workflow test — the patched behaviour
// is usually invisible to them. Each block asserts BOTH routes to the version:
// the lockfile `npm ci` installs from, and the installed package.json the tests
// actually load. They must agree, so a hand-edited lockfile cannot pass while
// the installed tree is old (and the reverse).
//
// Red-first record: every floor below was watched failing against the
// pre-bump lock/install before its bump landed; probes and the restored
// sha256 digests are recorded in the issue commit message and the preflight
// report.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MYTHOS_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(MYTHOS_ROOT, '..');

function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  if (!m) throw new Error(`not a semver version: ${v}`);
  return m.slice(1, 4).map(Number);
}

function assertAtLeast(actual, floor, label) {
  const a = parseSemver(actual);
  const f = parseSemver(floor);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > f[i]) return;
    if (a[i] < f[i]) assert.fail(`${label}: ${actual} is below the required floor ${floor}`);
  }
}

function lockVersion(lockPath, name) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const entry = lock.packages && lock.packages[`node_modules/${name}`];
  assert.ok(entry && entry.version, `${lockPath}: no resolved install of ${name}`);
  return entry.version;
}

function installedVersion(root, name) {
  const pkgPath = path.join(root, 'node_modules', ...name.split('/'), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return pkg.version;
}

function assertFloor({ root, lockPath, name, floor }) {
  const fromLock = lockVersion(lockPath, name);
  const fromInstall = installedVersion(root, name);
  assert.equal(fromInstall, fromLock,
    `${name}: installed ${fromInstall} disagrees with lockfile ${fromLock} — run npm ci`);
  assertAtLeast(fromLock, floor, name);
}

describe('dependency security floors (Phase 6)', () => {
  test('#195 ws is at least 8.23.0 (GHSA-37g9-w4hg-h9qr: unbounded automatic pong responses)', () => {
    assertFloor({
      root: MYTHOS_ROOT,
      lockPath: path.join(MYTHOS_ROOT, 'package-lock.json'),
      name: 'ws',
      floor: '8.23.0',
    });
  });
});
