'use strict';

// Wave 1A added a Retry verification affordance to the engagement HUD and gave
// it four behaviours with no test anywhere: re-entry refusal while a retry is
// pending, clearing the previous error text, keeping a stale response from
// re-rendering a different engagement, and restoring focus after the re-render.
//
// The HUD deliberately has no DOM harness (see engagement-detail-tabs.test.js),
// so — like the BUG-341 build-plan wiring — the wiring is asserted on the
// source and stated as such. These pin the exact fragments the behaviour needs;
// every one of them goes red when its fragment is deleted (probed 2026-12-04).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const VIEW = fs.readFileSync(
  path.join(__dirname, '..', 'ui', 'public', 'js', 'views', 'engagements.js'), 'utf8');

test('a VERIFYING engagement renders the retry action, disabled while pending', () => {
  assert.match(VIEW, /engagement\.status === 'VERIFYING' \? `[\s\S]*?data-action="retry-verification"/,
    'the button is rendered only for the one status where a retry can help');
  assert.match(VIEW, /data-action="retry-verification"\$\{retry\?\.pending \? ' disabled' : ''\}/,
    'a pending retry cannot be clicked twice');
  assert.match(VIEW, /\$\{retry\?\.pending \? 'Checking…' : 'Retry verification'\}/,
    'the label states that work is in progress');
  assert.match(VIEW, /Verification could not be retried\. Try again\./,
    'a refused retry is visible rather than a silent no-op');
});

test('the click handler routes the action to retryVerification and returns', () => {
  assert.match(VIEW,
    /const retryBtn = e\.target\.closest\('\[data-action="retry-verification"\]'\);\s*\n\s*if \(retryBtn\) \{\s*\n\s*await retryVerification\(retryBtn, detailPanel\);\s*\n\s*return;/,
    'a retry click must not fall through to the transition handlers below');
});

test('the retry posts the retryVerification event through the existing helper', () => {
  assert.match(VIEW, /await transitionEngagement\(id, 'retryVerification'\);/,
    'the retry path is the verification-only event, not a generic transition');
});

test('a pending retry refuses re-entry; a failed one is recorded as an error', () => {
  assert.match(VIEW, /if \(verificationRetries\.get\(id\)\?\.pending\) return;/,
    'double-clicking must not start two sweeps');
  assert.match(VIEW, /catch \{\s*\n\s*verificationRetries\.set\(id, \{ error: true \}\);/,
    'a failed retry must be remembered so the status line can say so');
  assert.match(VIEW, /await transitionEngagement\(id, 'retryVerification'\);\s*\n\s*verificationRetries\.delete\(id\);/,
    'a successful retry clears the pending entry (otherwise the button never re-enables)');
});

test('the previous status text is cleared before a new attempt', () => {
  assert.match(VIEW, /const status = detailPanel\.querySelector\('\[data-role="retry-status"\]'\);\s*\n\s*if \(status\) status\.textContent = '';/,
    'a stale failure message next to a fresh attempt is a lie');
});

test('a late response for a different engagement neither renders nor steals focus', () => {
  assert.match(VIEW,
    /if \(state\.selectedId !== id\) return;\s*\n\s*renderListAndDetail\(\);/,
    'a retry that finishes after the operator moved on must not repaint the new selection');
  assert.match(VIEW,
    /if \(document\.activeElement === document\.body\) restoreFocus\?\.focus\(\);/,
    'the clicked button is destroyed by the re-render, so focus must be restored deliberately');
});

test('retry error state is pruned once the engagement leaves VERIFYING', async () => {
  // Module-level state: an {error:true} entry for an engagement that finished
  // used to live for the page's lifetime. The pure pruner is imported and
  // exercised directly — the HUD has no DOM harness, but this piece is a
  // function, not markup.
  const { pruneVerificationRetries } = await import(pathToFileURL(
    path.join(__dirname, '..', 'ui', 'public', 'js', 'views', 'engagement-retry.js')).href);
  const retries = new Map([
    ['eng-a', { error: true }],
    ['eng-b', { pending: true }],
    ['eng-gone', { error: true }],
  ]);
  const engagements = [
    { id: 'eng-a', status: 'COMPLETED' },
    { id: 'eng-b', status: 'VERIFYING' },
  ];
  pruneVerificationRetries(retries, engagements);
  assert.equal(retries.has('eng-a'), false, 'a finished engagement keeps no retry state');
  assert.equal(retries.has('eng-gone'), false, 'a deleted engagement keeps no retry state');
  assert.equal(retries.get('eng-b').pending, true, 'a retry still in flight is preserved');
});
