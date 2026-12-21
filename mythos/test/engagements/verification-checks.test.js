'use strict';

// verification-checks.js owns the command splitter used by EVERY command-type
// verification. It had no unit test until the Wave 1A extraction exposed eleven
// unexercised branches (2026-12-04); this pins each one behaviourally rather
// than trusting the parser's shape by reading it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseVerifyCmd } = require('../../src/core/engagements/verification-checks');

test('a plain command splits into command + args', () => {
  assert.deepEqual(parseVerifyCmd('node --version'), { command: 'node', args: ['--version'] });
});

test('a command with no args yields an empty args array', () => {
  assert.deepEqual(parseVerifyCmd('npm'), { command: 'npm', args: [] });
});

test('double quotes keep a spaced argument whole', () => {
  assert.deepEqual(parseVerifyCmd('node "a b" c'), { command: 'node', args: ['a b', 'c'] });
});

test('single quotes keep a spaced argument whole', () => {
  assert.deepEqual(parseVerifyCmd("node 'a b'"), { command: 'node', args: ['a b'] });
});

test('a backslash inside quotes escapes the next character', () => {
  assert.deepEqual(parseVerifyCmd('node "a\\ b"'), { command: 'node', args: ['a b'] });
});

test('whitespace between tokens is not a token', () => {
  assert.deepEqual(parseVerifyCmd('  node   --version  '), { command: 'node', args: ['--version'] });
});

test('an unterminated quote is unparseable, not a guessed command', () => {
  assert.equal(parseVerifyCmd('node "unterminated'), null);
  assert.equal(parseVerifyCmd("node 'unterminated"), null);
});

test('empty, whitespace-only and non-string input is unparseable', () => {
  assert.equal(parseVerifyCmd(''), null);
  assert.equal(parseVerifyCmd('   '), null);
  assert.equal(parseVerifyCmd(null), null);
  assert.equal(parseVerifyCmd(undefined), null);
  assert.equal(parseVerifyCmd(42), null);
});

test('an escaped quote stays inside the quoted argument', () => {
  // The backslash branch must CONSUME the escaped character. A mutation that
  // skips it leaves this input unterminated (`"` closes the quote early) while
  // a backslash-space case still parses the same — so this is the case that
  // distinguishes the branch (probed 2026-12-04).
  assert.deepEqual(parseVerifyCmd('node "a\\"b"'), { command: 'node', args: ['a"b'] });
});
