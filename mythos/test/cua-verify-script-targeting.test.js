'use strict';

// test/cua-verify-script-targeting.test.js — 2026-11-10.
//
// THE DEFECT. scripts/verify-cua-tool-surface.js's --acts branch launched
// notepad.exe and then took the FIRST window whose title matched /notepad/i. On
// a desktop that already had Notepad open it therefore selected THAT window,
// wrote PROBE_TEXT into it, and `taskkill /F`d it. This machine had
// ".env - Notepad" open (pid 21364) while the branch was being written, so the
// first run would have typed a probe into a secrets file and then force-killed
// the process. The branch's own comment claimed "They never touch an existing
// document" — a comment that read as containment and was false.
//
// THE SECOND DEFECT, which is why the fix is not "match the pid I launched".
// Windows 11 Notepad is MSIX-packaged and single-instance with tab restore:
// measured live, `notepad.exe <file>` opened a TAB in the EXISTING process (the
// window title changed, the pid did not) and a bare launch restored the
// operator's previous session. Document identity there is a tab, and the UIA
// tree only shows the active one — so a pid diff cannot isolate a document in
// that application at all. The acts therefore run against an mshta HTA window
// this script writes and owns, whose title is a fixed marker.
//
// WHAT THESE TESTS PIN. The selector must (a) require the caller to say which
// marker-titled windows existed BEFORE the launch — omitting that snapshot is
// refused, because "assume none" is exactly the assumption that selected the
// operator's document; (b) never return a window carrying a pre-existing pid;
// (c) refuse when more than one fresh candidate exists rather than picking one;
// (d) refuse when there is no fresh candidate, instead of falling back to any
// title match.
//
// MUTATION PROBE (run 2026-11-10, recorded here for the next editor). The buggy
// selector — `filter(marker)[0]`, pre-existing pids ignored — was run against
// these same assertions BEFORE the fix and produced exactly FOUR failures:
// "THE DEFECT: a marker window that existed BEFORE the launch is never
// returned", "refuses when the ONLY marker window predates the launch",
// "refuses rather than picking one when two fresh candidates appear", and
// "refuses when the caller did not snapshot the pre-existing windows". The two
// cases that must not fire — "no window carries the marker" and the happy path —
// were GREEN under the buggy code and stayed green after the fix, which is what
// shows this file is not simply refusing everything.
//
// The adjacent case that must KEEP passing is the happy path: exactly one fresh
// marker window and no pre-existing one still resolves — a guard that refuses
// everything is not a guard.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const script = require(path.resolve(__dirname, '../scripts/verify-cua-tool-surface.js'));
const { pickScratchTarget, SCRATCH_TITLE } = script;

function win(pid, title, windowId) {
  return { pid: pid, window_id: windowId || pid * 10, title: title };
}

describe('verify-cua-tool-surface — the acts scratch target selector', () => {
  it('THE DEFECT: a marker window that existed BEFORE the launch is never returned', () => {
    // The exact shape that would have destroyed the operator's .env document:
    // a pre-existing marker-titled window sitting first in the list, and ours
    // appearing after it.
    const preexisting = new Set([21364]);
    const windows = [
      win(21364, SCRATCH_TITLE + ' (operator)'),
      win(9001, SCRATCH_TITLE),
    ];
    const picked = pickScratchTarget(windows, { marker: SCRATCH_TITLE, preexistingPids: preexisting });
    assert.equal(picked.ok, true, 'a fresh candidate exists, so the launch can proceed');
    assert.equal(picked.window.pid, 9001, 'an existing window must never be returned — it is not this run\'s document');
  });

  it('refuses when the ONLY marker window predates the launch', () => {
    // mshta is SINGLEINSTANCE="yes": a second launch reuses the existing window
    // and no fresh pid appears. That must end the run, not target the old one.
    const picked = pickScratchTarget([win(21364, SCRATCH_TITLE)], {
      marker: SCRATCH_TITLE, preexistingPids: new Set([21364]),
    });
    assert.equal(picked.ok, false, 'targeting the pre-existing window is the bug this test exists for');
    assert.match(picked.reason, /did not open|already carried|no isolated/i);
  });

  it('refuses rather than picking one when two fresh candidates appear', () => {
    const picked = pickScratchTarget(
      [win(9001, SCRATCH_TITLE), win(9002, SCRATCH_TITLE)],
      { marker: SCRATCH_TITLE, preexistingPids: new Set() },
    );
    assert.equal(picked.ok, false, 'two candidates is ambiguity, and guessing is how the wrong document gets typed into');
    assert.match(picked.reason, /ambiguous|more than one/i);
  });

  it('refuses when no window carries the marker at all', () => {
    const picked = pickScratchTarget([win(111, 'Untitled - Notepad'), win(222, 'Comet')], {
      marker: SCRATCH_TITLE, preexistingPids: new Set(),
    });
    assert.equal(picked.ok, false);
    assert.match(picked.reason, /no window titled/i);
  });

  it('refuses when the caller did not snapshot the pre-existing windows', () => {
    // Fail closed: "assume there were none" is the assumption that selected the
    // operator's document. Making the omission a refusal is the only version of
    // this that cannot be quietly wrong.
    const picked = pickScratchTarget([win(9001, SCRATCH_TITLE)], { marker: SCRATCH_TITLE });
    assert.equal(picked.ok, false, 'a missing pre-existing snapshot must refuse, not assume empty');
    assert.match(picked.reason, /pre-existing|preexisting|snapshot/i);
  });

  it('the happy path still resolves: one fresh marker window and nothing before it', () => {
    const picked = pickScratchTarget([win(9001, SCRATCH_TITLE)], {
      marker: SCRATCH_TITLE, preexistingPids: new Set(),
    });
    assert.equal(picked.ok, true, 'a guard that refuses everything is not a guard');
    assert.equal(picked.window.pid, 9001);
    assert.equal(picked.window.window_id, 90010);
  });
});
