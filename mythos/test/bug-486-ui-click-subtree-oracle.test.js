'use strict';

// test/bug-486-ui-click-subtree-oracle.test.js — BUG-486 (Slice 4, 2026-12-18).
//
// THE DEFECT. `ui_click` on a deep Chromium control invoked the element (OCR
// after the click read "Deep Chromium Action Activated" / "Now watching: Zoom
// Zoom") but returned ok:true, unverified:true because the invoke rung's oracle
// watched only top-level window count, the window's direct child count,
// foreground window and ExpandCollapseState. An in-page DOM update changes none
// of those — it changes the UIA SUBTREE under the window (a label appears, a
// panel swaps). That was a false NEGATIVE: a working click reported as an
// unconfirmed one.
//
// THE FIX (ps-automation.ps1): a bounded UIA subtree signature
// (Get-UiaSubtreeSignature — depth 16, 240 nodes, 600 ms) read before and after
// InvokePattern.Invoke(). The first read warms Chromium's lazily-built a11y
// tree; the second is the baseline. After the existing signals, if none moved,
// a changed signature adds 'uia-subtree' to the oracle's changed list and
// confirmed becomes true. A read that hits any bound is marked partial and is
// never compared (a truncated-baseline vs full-after diff would fabricate a
// change).
//
// WHAT THIS FILE COVERS: the PowerShell source shape (CI has no desktop), and
// the from-pc.js mapping of the resulting oracle shape into the evidence
// contract. Live verification against a Chromium page is in the slice evidence
// (mythos/.cache/desktop-audit-2026-12-16/) and recorded in the plan.
//
// MUTATION PROBES — run 2026-12-18 on branch feat/cua-action-loop with
// .cache/slice4/mutate.js (exact replacement asserted + sha256 diffed, named
// file run, restored byte-exact):
//   O1 ps-automation.ps1 `$changed += 'uia-subtree'` -> `... 'uia-subtree-x'` ->
//      1 red: the source-shape "the invoke rung warms and baselines ..." test;
//      the other 4 stayed green.
//   O2 ps-automation.ps1 `if ($null -ne $subtreeBefore.limitedBy -or $null -ne
//      $subtreeAfter.limitedBy) {` -> `if ($false) {` (partial reads compared)
//      -> 1 red: same source-shape test (the partial guard regex).
//   O4 from-pc.js `if (elementOracle.confirmed === true) {` -> `if (false) {`
//      -> 2 red: this file's "confirmed:true from a subtree change is
//      verifiedOk" and bug-397's "an invoke that opened a window IS a confirmed
//      click"; the confirmed:false test stayed green (adjacent).
// See the block at the bottom of this file for the full transcript.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const FROM_PC_PATH = path.resolve(__dirname, '../src/core/effectors/from-pc.js');
const PS_PATH = path.resolve(__dirname, '../adapters/pc-child/ps-automation.ps1');
const PID = 4242;

const originalRequire = Module.prototype.require;
function withMockedPcChild(mock, fn) {
  Module.prototype.require = function (id) {
    if (id === '../../../adapters/pc-child') return mock;
    return originalRequire.apply(this, arguments);
  };
  delete require.cache[FROM_PC_PATH];
  try {
    return fn(require(FROM_PC_PATH));
  } finally {
    Module.prototype.require = originalRequire;
    delete require.cache[FROM_PC_PATH];
  }
}

function pcChild(clickResult, opts) {
  const o = opts || {};
  return {
    adapter: {
      getStatus: () => ({ state: 'ONLINE' }),
      sendCommand: async (cmd) => {
        if (cmd.cmd === 'focus_window') return { ok: true, result: { focused: true, pid: cmd.pid } };
        if (cmd.cmd === 'get_foreground_window') {
          return { ok: true, result: { pid: o.foregroundPid === undefined ? cmd.pid || PID : o.foregroundPid, title: 'Target' } };
        }
        if (cmd.cmd === 'ui_click') return clickResult;
        return { ok: true, result: {} };
      },
    },
  };
}

// Mirrors test/bug-397-ui-click-path-fabrication.test.js: comment-stripped code
// so prose quoting the old behaviour cannot satisfy a guard.
function psFunctionBody(fnName) {
  const src = fs.readFileSync(PS_PATH, 'utf8');
  const start = src.indexOf('function ' + fnName);
  assert.notEqual(start, -1, fnName + ' not found — fix the extraction, do not delete the assertion');
  const next = src.indexOf('\nfunction ', start + 10);
  assert.notEqual(next, -1);
  return src.slice(start, next)
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

describe('BUG-486 — the invoke oracle reads a bounded UIA subtree signature (source shape)', () => {
  it('Get-UiaSubtreeSignature is bounded, says when a read was partial, and hashes names', () => {
    const body = psFunctionBody('Get-UiaSubtreeSignature');
    assert.match(body, /Add-UiaSignatureNodes \$found\.element 0 \$state/,
      'the signature must walk from the window root through the shared bounded walker');
    assert.match(body, /UIA_SUBTREE_SIG_BUDGET_MS/);
    assert.match(body, /if \(\$state\.Aborted\) \{ \$limitedBy = 'time' \}/,
      'a time-limited read must be distinguishable');
    assert.match(body, /elseif \(\$state\.Truncated\) \{ \$limitedBy = 'nodes' \}/,
      'a node-capped read must be distinguishable');
    assert.match(body, /elseif \(\$state\.Unreadable\) \{ \$limitedBy = 'unreadable' \}/,
      'an unreadable child set must not look complete');
    assert.match(body, /SHA256\]::Create\(\)/, 'the signature is a digest, not an unbounded string in the oracle');
    assert.match(body, /Update|Append|ComputeHash/);
    assert.match(body, /if \(\$found\.error\) \{ return @\{ ok = \$false/,
      'a missing window is an honest failure, never an empty signature');
    assert.match(body, /catch \{\s*return @\{ ok = \$false/);
  });

  it('Add-UiaSignatureNodes enforces depth, node cap, time budget, and unreadable marking', () => {
    const body = psFunctionBody('Add-UiaSignatureNodes');
    assert.match(body, /UIA_SUBTREE_SIG_MAX_DEPTH/);
    assert.match(body, /UIA_SUBTREE_SIG_MAX_NODES/);
    assert.match(body, /UtcNow -gt \$State\.Deadline/);
    assert.match(body, /\$State\.Truncated = \$true/);
    assert.match(body, /\$State\.Aborted = \$true/);
    assert.match(body, /\$State\.Unreadable = \$true/, 'a FindAll throw must be marked, not silently skipped');
    assert.match(body, /Append\(\$childName/, 'every visited node contributes its visible name');
  });

  it('the invoke rung warms and baselines before Invoke, and compares only when both reads were complete', () => {
    const body = psFunctionBody('Handle-UiClick');
    const rung = body.slice(0, body.indexOf('$togglePattern'));
    // warm-up + baseline BEFORE the invoke; order matters.
    const warmIdx = rung.indexOf('$null = Get-UiaSubtreeSignature $TargetPid $Hwnd');
    assert.ok(warmIdx > -1, 'the warm-up read is missing (Chromium builds its tree lazily)');
    const baseIdx = rung.indexOf('$subtreeBefore = Get-UiaSubtreeSignature $TargetPid $Hwnd');
    const invokeIdx = rung.indexOf('$invokePattern.Invoke()');
    assert.ok(baseIdx > warmIdx, 'the baseline must follow the warm-up read');
    assert.ok(invokeIdx > baseIdx, 'baseline must be read before the element is invoked');
    assert.match(rung, /\$subtreeAfter = Get-UiaSubtreeSignature \$TargetPid \$Hwnd/);
    assert.match(rung, /if \(\$changed\.Count -eq 0\) \{/,
      'the subtree read only runs when the cheap signals did not already confirm the click');
    assert.match(rung, /if \(\$null -ne \$subtreeBefore\.limitedBy -or \$null -ne \$subtreeAfter\.limitedBy\) \{\s*\$limitedMark = ' \(partial\)'/);
    assert.match(rung, /elseif \(\$subtreeBefore\.hash -ne \$subtreeAfter\.hash\) \{\s*\$changed \+= 'uia-subtree'/,
      'a digest change is the new signal — and only when neither read was partial');
    assert.match(rung, /confirmed = \(\$changed\.Count -gt 0\)/);
    // The old signals must all still be here.
    assert.match(rung, /\$windowsBefore = Get-TopLevelWindowCount/);
    assert.match(rung, /\$childrenBefore = Get-WindowChildCount/);
    assert.match(rung, /\$fgBefore = \[int\]\[NativeInput\]::GetForegroundWindow\(\)/);
  });
});

describe('BUG-486 — from-pc maps the uia-subtree signal into the evidence contract', () => {
  it('confirmed:true from a subtree change is verifiedOk (ui-pattern-state) and names both digests', async () => {
    const child = pcChild({
      ok: true,
      result: {
        clicked: true, invoked: true, mechanism: 'invoke', path: ['1', '0'],
        oracle: {
          name: 'invoke-side-effect',
          before: 'windows 1, children 2, fg 10, expand n/a, subtree 12 nodes 1111aaaa',
          after: 'windows 1, children 2, fg 10, expand n/a, subtree 13 nodes 2222bbbb',
          confirmed: true,
          changed: ['uia-subtree'],
        },
      },
    });
    await withMockedPcChild(child.adapter, async (fromPc) => {
      const res = await fromPc.ui_click({ pid: PID, name: 'Deep Chromium Action' });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, false, 'a changed UIA subtree is real evidence: ' + JSON.stringify(res));
      assert.equal(res.evidence.oracle, 'ui-pattern-state');
      assert.match(res.evidence.observed, /subtree 12 nodes 1111aaaa/);
      assert.match(res.evidence.observed, /subtree 13 nodes 2222bbbb/, 'both digests are reported');
    });
  });

  it('confirmed:false (subtree unchanged or partial) stays unverified, never a bare ok', async () => {
    const child = pcChild({
      ok: true,
      result: {
        clicked: true, invoked: true, mechanism: 'invoke', path: ['1', '0'],
        oracle: {
          name: 'invoke-side-effect',
          before: 'windows 1, children 2, fg 10, expand n/a, subtree 12 nodes 1111aaaa (partial)',
          after: 'windows 1, children 2, fg 10, expand n/a, subtree 12 nodes 1111aaaa (partial)',
          confirmed: false,
        },
      },
    });
    await withMockedPcChild(child.adapter, async (fromPc) => {
      const res = await fromPc.ui_click({ pid: PID, elementPath: ['1', '0'] });
      assert.equal(res.ok, true);
      assert.equal(res.unverified, true);
      assert.equal(res.evidence, undefined);
      assert.match(res.reason, /did not change/);
      assert.match(res.reason, /partial/, 'the reason must show the read was partial');
    });
  });
});
