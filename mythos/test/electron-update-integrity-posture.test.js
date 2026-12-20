'use strict';

// test/electron-update-integrity-posture.test.js — #215: the unsigned update
// path is a documented accepted risk, and the code comments say what the code
// does.
//
// The issue (M8) asks: sign when budget allows; until then keep the documented
// risk visible in SECURITY.md and consider autoDownload=false. This test pins
// the DOCUMENTED posture so it cannot drift silently:
//   - SECURITY.md must state the mechanism (no publisherName -> verifySignature
//     skipped, not failed), what integrity actually relies on (sha512 in
//     latest.yml over HTTPS from GitHub Releases), that autoDownload is true,
//     that the operator's click is still required (autoInstallOnAppQuit false),
//     the MYTHOS_AUTO_UPDATE=off escape hatch, and that signing is the control
//     that closes the remaining gap.
//   - electron/main.js must not carry a comment claiming autoDownload stays
//     false while the code sets it true (the stale "house rule" that survived
//     the 2026-08-11 reversal).
//
// Red-first: before #215, SECURITY.md carried none of these statements and
// main.js's comment block said "autoDownload stays false". Both assertions
// failed; with the doc section and the corrected comment they pass, and the
// sabotage probes are recorded in the branch commit.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..', '..');

function read(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

test('SECURITY.md documents the unsigned-update integrity risk and its real mechanism (#215)', () => {
  const sec = read('SECURITY.md');
  assert.match(sec, /Update integrity/i, 'SECURITY.md must carry an update-integrity section');
  for (const needle of [
    /unsigned/i,
    /publisherName/,
    /verifySignature/,
    /sha512/,
    /latest\.yml/,
    /autoDownload/,
    /autoInstallOnAppQuit/,
    /MYTHOS_AUTO_UPDATE/,
    /code-signing/i,
  ]) {
    assert.match(sec, needle, `SECURITY.md update-integrity section must mention ${needle}`);
  }
});

test('electron/main.js does not claim autoDownload stays false while the code sets it true (#215)', () => {
  const text = read(path.join('electron', 'main.js'));
  assert.doesNotMatch(text, /autoDownload\s+stays\s+false/,
    'the stale house-rule comment contradicts autoUpdater.autoDownload = true');
  assert.match(text, /autoDownload\s*=\s*true/,
    'the actual behavior (auto-download, operator-click install) stays pinned here too');
  assert.match(text, /autoInstallOnAppQuit\s*=\s*false/,
    'quitting must never become an install');
});
