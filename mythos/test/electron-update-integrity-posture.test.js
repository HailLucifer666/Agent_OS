'use strict';

// test/electron-update-integrity-posture.test.js — #215: the unsigned update
// path is a documented accepted risk, and every surface that describes it
// agrees with the code.
//
// The issue (M8) asks: sign when budget allows; until then keep the documented
// risk visible in SECURITY.md and consider autoDownload=false. This test pins
// the DOCUMENTED posture so it cannot drift silently:
//   - the SECURITY.md "Update integrity" SECTION (sliced, not file-wide) must
//     state the mechanism (no publisherName -> verifySignature skipped, not
//     failed), what integrity relies on (sha512 in latest.yml over HTTPS for the
//     default GitHub Releases feed), the MYTHOS_UPDATE_URL override caveat, that
//     autoDownload is true, the operator-click install (autoInstallOnAppQuit
//     false), MYTHOS_AUTO_UPDATE=off, and that signing closes the gap;
//   - package.json must still BE that unsigned/GitHub posture (forceCodeSigning
//     false, publish.provider github) — the doc and its premise pinned together;
//   - electron/main.js's house-rules comment block must not claim autoDownload
//     is false/off while the code sets it true (the stale rule that survived
//     the 2026-08-11 reversal);
//   - CONTRIBUTING.md's installer section must not contradict the same fact
//     with the old "never auto-installs / only checks and logs" wording.
//
// Red-first: before #215, SECURITY.md had no section and main.js's comment said
// "autoDownload stays false" (2/2 failed). The strengthened assertions were
// then watched failing against ab34aaaa (CONTRIBUTING still said "never
// auto-installs"; the SECURITY section lacked the MYTHOS_UPDATE_URL caveat)
// before the review-fix commit landed. Probes are recorded in the branch
// commits and the #215 preflight report.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..', '..');

function read(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function sliceSection(text, heading) {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `expected a "${heading}" section`);
  const rest = text.slice(start);
  const next = rest.indexOf('\n## ', 1);
  return next === -1 ? rest : rest.slice(0, next);
}

// The intro paragraphs of a section, stopping at the next ## or ### heading —
// the installer section nests ### subsections whose later item 3 repeats the
// positive phrase, which would mask a reverted intro paragraph.
function introOfSection(text, heading) {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `expected a "${heading}" heading`);
  const rest = text.slice(start + heading.length);
  const next = rest.search(/\n#{2,3} /);
  return next === -1 ? rest : rest.slice(0, next);
}

test('SECURITY.md Update integrity section documents the unsigned-update risk and its real mechanism (#215)', () => {
  const section = sliceSection(read('SECURITY.md'), '## Update integrity');
  for (const needle of [
    /unsigned/i,
    /publisherName/,
    /verifySignature/,
    /sha512/,
    /latest\.yml/,
    /GitHub Releases/,
    /HTTPS/,
    /MYTHOS_UPDATE_URL/,
    /autoDownload/,
    /autoInstallOnAppQuit/,
    /MYTHOS_AUTO_UPDATE/,
    /code-signing/i,
  ]) {
    assert.match(section, needle, `SECURITY.md Update integrity section must mention ${needle}`);
  }
});

test('the documented unsigned posture matches package.json (doc and premise pinned together)', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.build.win.forceCodeSigning, false,
    'SECURITY.md says forceCodeSigning is false — package.json must agree');
  const github = pkg.build.publish.find((p) => p && p.provider === 'github');
  assert.ok(github, 'SECURITY.md names GitHub Releases as the update feed — publish must be github');
});

test('electron/main.js house-rules comment states the real autoDownload behavior (#215)', () => {
  const lines = read(path.join('electron', 'main.js')).split(/\r?\n/);
  const start = lines.findIndex((l) => /House rules that hold regardless of host:/.test(l));
  assert.notEqual(start, -1, 'the house-rules comment block must exist');
  const block = lines.slice(start, start + 4).join('\n');
  assert.match(block, /autoDownload is TRUE/,
    'the comment must state the real behaviour (autoDownload = true since 2026-08-11)');
  assert.doesNotMatch(block, /autoDownload[^\n]*(false|off)/i,
    'no house-rule line may claim autoDownload is false/off while the code sets it true');
  assert.match(block, /autoInstallOnAppQuit stays false/,
    'the operator-click install guarantee stays stated in the same block');
  const text = lines.join('\n');
  assert.match(text, /autoDownload\s*=\s*true/, 'code still sets autoDownload = true');
  assert.match(text, /autoInstallOnAppQuit\s*=\s*false/, 'code still sets autoInstallOnAppQuit = false');
});

test('CONTRIBUTING.md installer section does not contradict the auto-update behavior (#215)', () => {
  // Sliced to the installer section: the same phrase appears later in item 3,
  // which would make a file-wide positive match pass even when this section
  // reverted to the pre-2026-08-11 notify-only wording.
  const section = introOfSection(read('CONTRIBUTING.md'), '## Building the desktop installer');
  assert.doesNotMatch(section, /Auto-update never\s+auto-installs/,
    'CONTRIBUTING.md installer section still had the pre-2026-08-11 notify-only statement');
  assert.doesNotMatch(section, /never silently\s+replaced/,
    'CONTRIBUTING.md installer section still claimed a stale version is never silently replaced');
  assert.match(section, /downloads a newer release in the background/,
    'CONTRIBUTING.md installer section must describe the real behaviour');
});
