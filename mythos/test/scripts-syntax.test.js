'use strict';

// Regression guard for the release-code-audit BLOCKER (2026-12-21):
// verify-wakeword.js was left unparseable by the #176 edit (a dropped closing
// brace before the new `/vendor-versions` branch) and nothing in the suite
// imports the harness, so a green suite could not see it. Every script under
// mythos/scripts must at least parse.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPTS_DIR = path.join(__dirname, '..', 'scripts');

test('every local script under mythos/scripts parses (node --check)', () => {
  const files = fs.readdirSync(SCRIPTS_DIR).filter((f) => f.endsWith('.js')).sort();
  assert.ok(files.length >= 10, 'expected the scripts directory to contain the repository scripts');
  const broken = [];
  for (const name of files) {
    const r = spawnSync(process.execPath, ['--check', path.join(SCRIPTS_DIR, name)], { encoding: 'utf8' });
    if (r.status !== 0) {
      const first = String(r.stderr || '').split(/\r?\n/).find((l) => /Error/.test(l)) || String(r.stderr || '').trim();
      broken.push(`${name}: ${first}`);
    }
  }
  assert.deepEqual(broken, [], `unparseable script(s): ${broken.join('; ')}`);
});
