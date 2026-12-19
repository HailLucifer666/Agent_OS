'use strict';

// test/ci-workflow-least-privilege.test.js
//
// Issue #229 / NEW-06: ci.yml declared no workflow-level permissions stanza, so
// the GITHUB_TOKEN scope inherited the repository default. The workflow only
// needs to read the repository; every write scope would be excess authority.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CI = path.join(__dirname, '..', '..', '.github', 'workflows', 'ci.yml');

describe('ci.yml token permissions (#229)', () => {
  test('declares workflow-level contents: read and no broader scope', () => {
    const text = fs.readFileSync(CI, 'utf8').replace(/\r\n/g, '\n');
    const block = /\npermissions:\n((?:[ \t]+[^\n]*\n)+)/.exec(text);
    assert.ok(block, 'ci.yml must declare an explicit workflow-level permissions block');
    const grants = block[1]
      .split('\n')
      .map((line) => line.replace(/#.*$/, '').trim())
      .filter(Boolean);
    assert.deepEqual(grants, ['contents: read'],
      `ci.yml should grant only contents: read, found: ${grants.join(', ') || '(none)'}`);
  });
});
