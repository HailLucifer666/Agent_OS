'use strict';

// test/false-green-guards.test.js
//
// Issue #213: no-op `assert.ok(true)` assertions read as coverage but cannot
// fail. The 2026-12-19 sweep removed the six placeholders; this guard stops the
// pattern from returning.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TEST_DIR = __dirname;
const PLACEHOLDER = /assert\.ok\(\s*true\s*(?:,|\))/;

function testFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testFiles(full));
    else if (entry.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

describe('false-green test guards (#213)', () => {
  test('no test file uses a no-op true assertion placeholder', () => {
    const offenders = [];
    for (const file of testFiles(TEST_DIR)) {
      const src = fs.readFileSync(file, 'utf8').replace(/\/\/[^\n]*/g, '');
      if (PLACEHOLDER.test(src)) offenders.push(path.relative(TEST_DIR, file));
    }
    assert.deepEqual(offenders, [],
      'replace the no-op assertion with assert.doesNotReject/depends/doesNotThrow or a real check: ' + offenders.join(', '));
  });
});
