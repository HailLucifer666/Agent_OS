'use strict';

// test/forge-prompts.test.js — Phase 7 / #230 coverage gap verification.
//
// The 2026-12-17 audit named effectors/forge-prompts.js absent from every test
// file. It is indirectly reached through forge-runner.test.js (happy-path plan
// parse, fenced JSON, unsafe-path rejection, empty-plan), but its safety
// primitives had no direct test: reasoning-block stripping, the brace-scan
// tier, and the exact path-rejection rules.
//
// WHAT THIS FILE PINS. stripThinkBlocks removes reasoning blocks before any
// parse tier; extractJsonObject walks all three tiers (direct JSON, fenced
// block, brace/bracket depth scan) and never throws; isUnsafePath rejects
// absolute paths, drive letters, '..' segments and non-strings while accepting
// ordinary relative paths; sanitizeManifestFiles drops unsafe/malformed/dupe
// entries, normalizes backslashes, caps the list and caps purpose text.
//
// Mutation probes (run 2026-12-21, files restored sha256-exact):
//   (a) isUnsafePath(): `if (/^[A-Za-z]:/.test(p)) return true;` removed =>
//       "isUnsafePath rejects absolute, drive-letter, traversal and non-string
//       paths" fails.
//   (b) extractJsonObject(): the brace-scan tier's JSON.parse changed to
//       `return null` => "extractJsonObject falls back to a brace scan..." fails.
//   (c) sanitizeManifestFiles(): `if (isUnsafePath(p) || seen.has(p)) continue;`
//       changed to `if (seen.has(p)) continue;` => "sanitizeManifestFiles drops
//       unsafe, malformed and duplicate entries" fails.
//   (d) stripThinkBlocks(): regex body disabled => "stripThinkBlocks removes
//       reasoning blocks and trims..." fails.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const prompts = require('../src/core/effectors/forge-prompts');

// Built by concatenation so no literal reasoning-tag sequence appears here.
const THINK_OPEN = '<' + 'think' + '>';
const THINK_CLOSE = '<' + '/think' + '>';

test('stripThinkBlocks removes reasoning blocks and trims; null input becomes empty', () => {
  assert.equal(prompts.stripThinkBlocks('main ' + THINK_OPEN + 'SECRET PLAN' + THINK_CLOSE + ' answer'),
    'main  answer');
  assert.equal(prompts.stripThinkBlocks('a<THINK>x</THINK>b'), 'ab',
    'the strip is case-insensitive');
  assert.equal(prompts.stripThinkBlocks(null), '');
  assert.equal(prompts.stripThinkBlocks(undefined), '');
});

test('extractJsonObject parses direct JSON and strips a reasoning block first', () => {
  assert.deepEqual(prompts.extractJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(prompts.extractJsonObject(THINK_OPEN + 'oops' + THINK_CLOSE + '{"a":2}'), { a: 2 });
  assert.deepEqual(prompts.extractJsonObject('[1,2,3]'), [1, 2, 3]);
  assert.equal(prompts.extractJsonObject('no json at all'), null);
  assert.equal(prompts.extractJsonObject(''), null);
});

test('extractJsonObject falls back to a fenced block when prose surrounds it', () => {
  const raw = 'Here is the plan:\n```json\n{"name":"X","kind":"website"}\n```\nDone.';
  assert.deepEqual(prompts.extractJsonObject(raw), { name: 'X', kind: 'website' });

  const plainFence = '```\n{"name":"Y"}\n```';
  assert.deepEqual(prompts.extractJsonObject(plainFence), { name: 'Y' });
});

test('extractJsonObject falls back to a brace scan when raw prose embeds the object', () => {
  assert.deepEqual(prompts.extractJsonObject('plan: {"name":"Z","files":[{"path":"index.html"}]} thanks'),
    { name: 'Z', files: [{ path: 'index.html' }] });
  assert.deepEqual(prompts.extractJsonObject('prefix [{"path":"a.js"}] suffix'), [{ path: 'a.js' }],
    'a top-level array is found too');
  assert.equal(prompts.extractJsonObject('{"unterminated": 1'), null,
    'an unbalanced object degrades to null, never throws');
  // Phase 7 gate note (2026-12-21): the probe's object has a brace in a string.
  assert.deepEqual(prompts.extractJsonObject('plan: {"name":"a } b","other":1} thanks'),
    { name: 'a } b', other: 1 }, 'a brace inside a JSON string does not end the object');
  assert.deepEqual(prompts.extractJsonObject('prefix ["a]b","c"] suffix'), ['a]b', 'c'],
    'a closing bracket inside a JSON string does not end the array');
  assert.deepEqual(prompts.extractJsonObject('plan: {"note":"say \\"}\\"","ok":true} thanks'),
    { note: 'say "}"', ok: true }, 'an escaped quote inside a JSON string is skipped correctly');
});

test('isUnsafePath rejects absolute, drive-letter, traversal and non-string paths', () => {
  assert.equal(prompts.isUnsafePath('../evil.js'), true);
  assert.equal(prompts.isUnsafePath('a/../../evil.js'), true);
  assert.equal(prompts.isUnsafePath('a\\..\\evil.js'), true, 'backslashes normalize to forward slashes before the .. check');
  assert.equal(prompts.isUnsafePath('/abs.js'), true);
  assert.equal(prompts.isUnsafePath('C:/Windows/evil.js'), true);
  assert.equal(prompts.isUnsafePath('c:\\evil.js'), true);
  assert.equal(prompts.isUnsafePath(''), true);
  assert.equal(prompts.isUnsafePath('   '), true);
  assert.equal(prompts.isUnsafePath(null), true);
  assert.equal(prompts.isUnsafePath(42), true);
  assert.equal(prompts.isUnsafePath('src/app.js'), false);
  assert.equal(prompts.isUnsafePath('file..name/x.txt'), false,
    'a segment containing dots is not a .. segment');
});

test('sanitizeManifestFiles drops unsafe, malformed and duplicate entries', () => {
  const out = prompts.sanitizeManifestFiles([
    { path: '../evil.js' },
    { path: '/abs.js' },
    { path: 'index.html', purpose: 'shell' },
    { path: 'index.html', purpose: 'dupe' },
    null,
    { purpose: 'no path' },
    'styles.css',
    'styles.css',
  ], 12);
  assert.deepEqual(out.map((f) => f.path), ['index.html', 'styles.css']);
  assert.deepEqual(out[0], {
    path: 'index.html',
    purpose: 'shell',
    status: 'pending',
    attempts: 0,
    error: null,
    summary: null,
  });
  assert.equal(out[1].purpose, '');
});

test('sanitizeManifestFiles normalizes backslashes, caps length and purpose, and rejects non-arrays', () => {
  assert.deepEqual(prompts.sanitizeManifestFiles(null, 5), []);
  assert.deepEqual(prompts.sanitizeManifestFiles('not-an-array', 5), []);

  const longPurpose = 'p'.repeat(400);
  const out = prompts.sanitizeManifestFiles([
    { path: 'a\\b\\c.js', purpose: longPurpose },
    { path: 'one.js' },
    { path: 'two.js' },
  ], 2);
  assert.equal(out.length, 2, 'the hard cap must bound the list');
  assert.equal(out[0].path, 'a/b/c.js', 'backslashes normalize to forward slashes');
  assert.equal(out[0].purpose.length, 300, 'purpose is capped at 300 characters');
  assert.deepEqual(out.map((f) => f.path), ['a/b/c.js', 'one.js']);
});
