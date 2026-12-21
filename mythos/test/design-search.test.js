'use strict';

// test/design-search.test.js — Phase 7 / #230 coverage gap verification.
//
// The 2026-12-17 audit heuristic found design/bm25.js and design/data-loader.js
// absent from every test file. Both are used by design/system.js (the
// ui-ux-pro-max fallback resolver) and neither had a behavioural test:
// bm25.js is a self-contained Okapi BM25 implementation with its own tokenizer,
// and data-loader.js carries a hand-written quoted-field CSV parser plus the
// domain-to-file map.
//
// WHAT THIS FILE PINS. Tokenization rules (lowercase, punctuation split, words
// shorter than 2 dropped), BM25 ranking (matching docs only, best match first,
// original doc object returned), the CSV parser's quoting/CRLF/blank-row rules,
// and the honest-degrade path when the vault CSV data is absent from the clone.
//
// Mutation probes (run 2026-12-21, files restored sha256-exact):
//   (a) bm25.js score(): `if (s > 0) results.push(...)` changed to `if (s >= 0)`
//       => "non-matching documents are not returned" fails.
//   (b) data-loader.js parseCsv(): the embedded-quote branch
//       `if (csvText[i + 1] === '"') { field += '"'; i += 2; continue; }`
//       disabled => "quoted fields keep commas and doubled quotes" fails.
//   (c) data-loader.js loadCsv(): the catch's `return []` changed to `return null`
//       => "a missing data file degrades to an empty list" fails.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { tokenize, createBM25Index } = require('../src/core/design/bm25');
const loader = require('../src/core/design/data-loader');

// ---- design/bm25.js -------------------------------------------------------

test('tokenize lowercases, splits punctuation and drops 1-character words', () => {
  assert.deepEqual(tokenize('Hello, World! 2 x'), ['hello', 'world']);
  assert.deepEqual(tokenize('A/B-test_2'), ['test_2'],
    'underscore is a word character in \\w, so test_2 survives whole; A, B and 2 are dropped by the >=2 length rule');
  assert.deepEqual(tokenize(null), []);
  assert.deepEqual(tokenize('   '), []);
});

test('createBM25Index reports its document count and ranks the best match first', () => {
  const docs = [
    { title: 'dark minimal dashboard', body: 'analytics widgets' },
    { title: 'bright playful landing page', body: 'hero call to action' },
    { title: 'dashboard layout', body: 'charts and tables' },
  ];
  const index = createBM25Index(docs, ['title', 'body']);
  assert.equal(index.size, 3);

  const results = index.score('dark dashboard');
  assert.ok(results.length >= 1, 'a matching query must return at least one result');
  assert.equal(results[0].index, 0,
    'the doc whose title carries both query terms must rank first');
  assert.equal(results[0].doc, docs[0],
    'the result carries the original document object');
});

test('non-matching documents are not returned and an empty index scores nothing', () => {
  const index = createBM25Index([{ text: 'alpha beta' }], ['text']);
  assert.deepEqual(index.score('gamma'), []);
  assert.deepEqual(index.score(''), []);

  const empty = createBM25Index([], ['text']);
  assert.equal(empty.size, 0);
  assert.deepEqual(empty.score('anything'), []);
});

test('documents are indexed over every search field', () => {
  const docs = [
    { title: 'one', body: 'unique-needle here' },
    { title: 'two', body: 'something else' },
  ];
  const index = createBM25Index(docs, ['title', 'body']);
  const results = index.score('unique-needle');
  assert.equal(results.length, 1);
  assert.equal(results[0].index, 0);
});

// ---- design/data-loader.js ------------------------------------------------

test('parseCsv parses headers and rows, trimming header and cell values', () => {
  const out = loader.parseCsv(' a , b \n 1 , 2 \n3,4\n');
  assert.deepEqual(out, [
    { a: '1', b: '2' },
    { a: '3', b: '4' },
  ]);
});

test('quoted fields keep commas and doubled quotes', () => {
  const csv = 'name,desc\n"x, y","say ""hi"""\n';
  assert.deepEqual(loader.parseCsv(csv), [{ name: 'x, y', desc: 'say "hi"' }]);
});

test('quoted fields may contain newlines and CRLF is tolerated', () => {
  const csv = 'a,b\r\n1,"line1\nline2"\r\n';
  assert.deepEqual(loader.parseCsv(csv), [{ a: '1', b: 'line1\nline2' }]);
});

test('blank rows are skipped and a final row without a newline still parses', () => {
  const csv = 'a,b\n\n   \n1,2';
  assert.deepEqual(loader.parseCsv(csv), [{ a: '1', b: '2' }]);
});

test('an empty CSV yields no records', () => {
  assert.deepEqual(loader.parseCsv(''), []);
});

test('a missing data file degrades to an empty list', () => {
  assert.deepEqual(loader.loadCsv('phase7-no-such-data-file.csv'), [],
    'the loader must never throw for an absent optional data file');
});

test('searchDomain refuses an unknown domain without touching the CSVs', () => {
  assert.deepEqual(loader.searchDomain('phase7-no-such-domain', 'anything'), []);
  assert.deepEqual(loader.searchDomain('constructor', 'anything'), [],
    'an inherited Object.prototype key is not a domain');
  assert.deepEqual(loader.searchDomain('toString', 'anything'), []);
  assert.deepEqual(loader.searchDomain('__proto__', 'anything'), []);
  // Deliberately NOT asserting searchDomain('product', ...) -> []: DATA_DIR is
  // the untracked mythos/vault/Design/data, which is populated on a developer
  // machine and absent in a fresh clone, so that assertion would be a
  // clone-state-dependent fixture rather than a test of the degrade path
  // (reviewer finding, 2026-12-21). The missing-file degrade is pinned above
  // with a filename that cannot exist anywhere.
});

test('DOMAIN_CONFIG maps every supported domain to a csv file and search columns', () => {
  assert.deepEqual(Object.keys(loader.DOMAIN_CONFIG).sort(),
    ['chart', 'color', 'landing', 'product', 'reasoning', 'style', 'typography', 'ux']);
  for (const [domain, cfg] of Object.entries(loader.DOMAIN_CONFIG)) {
    assert.match(cfg.file, /\.csv$/, domain + ' must name a CSV file');
    assert.ok(Array.isArray(cfg.searchCols) && cfg.searchCols.length > 0,
      domain + ' must declare at least one search column');
  }
});
