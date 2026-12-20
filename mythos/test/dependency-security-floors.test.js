'use strict';

// test/dependency-security-floors.test.js — regression floors for the Phase 6
// dependency security updates and pinned dependency floors. It starts with #195
// (ws); each later dependency branch appends its own block, so this header never
// claims a floor that is not in the file.
//
// WHY A VERSION FLOOR TEST. A dependency bump's only behaviour change is the
// resolved version, so a future lockfile regeneration that silently reverts to
// the vulnerable release would pass every workflow test — the patched behaviour
// is usually invisible to them. Each block asserts ALL THREE routes to the
// version and requires them to agree:
//   1. the declared range in package.json,
//   2. the lockfile entry `npm ci` installs from,
//   3. the installed package.json the tests actually load.
// A hand-edited lockfile cannot pass while the installed tree is old, and a
// reverted manifest range cannot hide behind a newer lock.
//
// Red-first record for each floor: watched failing against the pre-bump
// lock/install before its bump landed (exact output and the restored sha256
// digests are in the issue commit and its preflight report).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MYTHOS_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(MYTHOS_ROOT, '..');

function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v || ''));
  if (!m) throw new Error(`not a semver version: ${v}`);
  return { nums: m.slice(1, 4).map(Number), pre: m[4] || '' };
}

function assertAtLeast(actual, floor, label) {
  const a = parseSemver(actual);
  const f = parseSemver(floor);
  for (let i = 0; i < 3; i += 1) {
    if (a.nums[i] > f.nums[i]) return;
    if (a.nums[i] < f.nums[i]) assert.fail(`${label}: ${actual} is below the required floor ${floor}`);
  }
  // Equal numeric triple: the same release number can still be a prerelease,
  // which semver orders BELOW the stable release and which a numeric-only
  // compare would let through (an advisory range < 8.23.0 includes 8.23.0-rc.1).
  if (a.pre && !f.pre) assert.fail(`${label}: ${actual} is a prerelease below the required stable floor ${floor}`);
  if (a.pre && f.pre && a.pre < f.pre) assert.fail(`${label}: ${actual} is below the required floor ${floor}`);
}

// The declared range's minimum version (e.g. "^8.23.2" -> "8.23.2").
function rangeMinimum(range) {
  const m = /(?:^|[~^>= ])\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(range || ''));
  if (!m) throw new Error(`cannot read a minimum version from range: ${range}`);
  return m[1];
}

function lockDependency(lockPath, name, section) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const entry = lock.packages && lock.packages[`node_modules/${name}`];
  assert.ok(entry && entry.version, `${lockPath}: no resolved install of ${name}`);
  const rootPkg = lock.packages && lock.packages[''];
  const declaredInLock = rootPkg && rootPkg[section] && rootPkg[section][name];
  return { version: entry.version, declaredInLock };
}

function installedVersion(root, name) {
  const pkgPath = path.join(root, 'node_modules', ...name.split('/'), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return pkg.version;
}

function assertFloor({ root, name, floor, section = 'dependencies' }) {
  const manifestPath = path.join(root, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // Strict by section: a runtime floor must live in `dependencies`; moving a
  // package to another section makes the floor FAIL rather than silently pass
  // (devDependency callers must opt in explicitly via `section`).
  const manifestRange = manifest[section] && manifest[section][name];
  assert.ok(manifestRange, `${manifestPath}: no declared ${section} dependency on ${name}`);

  const fromLock = lockDependency(path.join(root, 'package-lock.json'), name, section);
  assert.equal(fromLock.declaredInLock, manifestRange,
    `${name}: package.json declares ${section} ${manifestRange} but the lockfile root declares ${fromLock.declaredInLock} — lockfile is stale`);
  assertAtLeast(rangeMinimum(manifestRange), floor, `${name} (package.json range ${manifestRange})`);

  const fromInstall = installedVersion(root, name);
  assert.equal(fromInstall, fromLock.version,
    `${name}: installed ${fromInstall} disagrees with lockfile ${fromLock.version} — run npm ci`);
  assertAtLeast(fromLock.version, floor, name);
}

test('#195 ws is at least 8.23.0 (GHSA-37g9-w4hg-h9qr: unbounded automatic pong responses)', () => {
  assertFloor({ root: MYTHOS_ROOT, name: 'ws', floor: '8.23.0' });
});

test('#196 playwright-core is at least 1.66.0 (browser engine roll to Chromium 160 + routing/console fixes)', () => {
  assertFloor({ root: MYTHOS_ROOT, name: 'playwright-core', floor: '1.66.0' });
});

test('#194 @mediapipe/tasks-vision is at least 1.4.0 (gesture runtime bundle served from node_modules, vendor mount keyed on this version)', () => {
  assertFloor({ root: MYTHOS_ROOT, name: '@mediapipe/tasks-vision', floor: '1.4.0' });
});

test('#177 @ghostery/adblocker-electron is at least 2.20.3 (root Electron dependency; ad-blocker wires into electron/main.js)', () => {
  assertFloor({ root: REPO_ROOT, name: '@ghostery/adblocker-electron', floor: '2.20.3' });
});

test('#197 electron is at least 45.7.0 (root desktop shell runtime; Electron 45.7 backports Chromium/V8/WebRTC fixes)', () => {
  assertFloor({ root: REPO_ROOT, name: 'electron', floor: '45.7.0', section: 'devDependencies' });
});

test('#176 onnxruntime-web is at least 1.31.1 (wake-word/silero WASM runtime served from node_modules via the version-keyed /vendor/onnxruntime@<version> mount)', () => {
  assertFloor({ root: MYTHOS_ROOT, name: 'onnxruntime-web', floor: '1.31.1' });
});

test('assertFloor is section-strict: a runtime floor moved to devDependencies fails (#197 review)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-floors-'));
  try {
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { foo: '^1.0.0' }, devDependencies: { bar: '^1.0.0' } },
        'node_modules/foo': { version: '1.0.0' },
        'node_modules/bar': { version: '1.0.0' },
      },
    };
    fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ dependencies: { foo: '^1.0.0' }, devDependencies: { bar: '^1.0.0' } }));
    fs.writeFileSync(path.join(base, 'package-lock.json'), JSON.stringify(lock));
    for (const name of ['foo', 'bar']) {
      fs.mkdirSync(path.join(base, 'node_modules', name), { recursive: true });
      fs.writeFileSync(path.join(base, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    }
    assert.doesNotThrow(() => assertFloor({ root: base, name: 'foo', floor: '1.0.0' }));
    assert.doesNotThrow(() => assertFloor({ root: base, name: 'bar', floor: '1.0.0', section: 'devDependencies' }));
    assert.throws(() => assertFloor({ root: base, name: 'bar', floor: '1.0.0' }), /no declared dependencies dependency on bar/);
    assert.throws(() => assertFloor({ root: base, name: 'foo', floor: '1.0.0', section: 'devDependencies' }), /no declared devDependencies dependency on foo/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

module.exports = { assertFloor };
