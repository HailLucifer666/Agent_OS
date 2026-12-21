'use strict';

// test/desktop-pick-ps-source.test.js — Slice 2 (2026-12-17): source-shape and
// dispatch guards for the PowerShell half of the OpenSky controls port
// (controls_snapshot / controls_click in adapters/pc-child/ps-automation.ps1).
//
// CI has no desktop, so the bounded-walk constants, role allowlist, TTL,
// hit-test revalidation and consume-before-invoke ordering are pinned by
// reading the real script's CODE (comments stripped), plus one real spawned
// PowerShell check that the dispatcher classifies a missing-snapshot refusal
// as ok:false rather than a string success.
//
// MUTATION PROBES — run 2026-12-17 on this branch (exact single replacement,
// sha256-verified, restored byte-exact):
//   (n) ps-automation.ps1: remove "controls_click" from InputPidCmds — reds
//       "the input gate covers controls_click ..." here and input-gate's
//       forward guard (injecting arm outside the gate).
//   (p) ps-automation.ps1: add `-and ($t -ne 'ControlType.Window')` back to
//       Walk-ControlSnapshotNodes — reds "excludes ... but recurses through
//       Window containers" (the live WinUI3/Calculator regression).
//   (q) ps-automation.ps1: drop `$ResolvedElement = $null` from Handle-UiClick
//       — reds "Handle-UiClick accepts a pre-resolved element ...".
// Other probes over the JS wiring: (l) tiers.js desktop_click entry renamed —
// reds tier-table-conformance; (m) live-tools.js desktop_controls/desktop_click
// removed from DEFAULT_ALLOWLIST — reds allowlist-reachability; (o)
// see-and-click-settle.js expect-polling branch reverted to early `changed` —
// reds bug-396's "expect keeps polling past an unrelated change".
// Adjacent cases that stayed green: source-shape assertions not named by the
// mutation and the real-dispatch success/refusal tests.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PS_PATH = path.resolve(__dirname, '../adapters/pc-child/ps-automation.ps1');
const SOURCE = fs.readFileSync(PS_PATH, 'utf8').replace(/\r\n/g, '\n');

function psFunctionBody(fnName) {
  const start = SOURCE.indexOf('function ' + fnName);
  assert.notEqual(start, -1, fnName + ' not found — fix the extraction, do not delete the assertion');
  const nextFn = SOURCE.indexOf('\nfunction ', start + 10);
  const endMark = SOURCE.indexOf('\n# Read JSON lines from stdin', start + 10);
  const readerMark = SOURCE.indexOf('\n$reader = [Console]::In', start + 10);
  const candidates = [nextFn, endMark, readerMark].filter((n) => n > start);
  const next = candidates.length ? Math.min(...candidates) : SOURCE.length;
  return SOURCE.slice(start, next)
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

describe('PowerShell controls snapshot: bounded walk and identity', () => {
  it('declares the measured bounds and the 20 s lifetime', () => {
    assert.match(SOURCE, /\$[Ss]cript:CONTROL_SNAPSHOT_TIME_BUDGET_MS\s*=\s*600\b/);
    assert.match(SOURCE, /\$[Ss]cript:CONTROL_SNAPSHOT_NODE_BUDGET\s*=\s*512\b/);
    assert.match(SOURCE, /\$[Ss]cript:CONTROL_SNAPSHOT_MAX_DEPTH\s*=\s*32\b/);
    assert.match(SOURCE, /\$[Ss]cript:CONTROL_SNAPSHOT_MAX_CONTROLS\s*=\s*96\b/);
    assert.match(SOURCE, /\$[Ss]cript:CONTROL_SNAPSHOT_TTL_MS\s*=\s*20000\b/);
    assert.match(SOURCE, /\$[Ss]cript:CONTROL_SNAPSHOT_MAX_NAME\s*=\s*96\b/);
  });

  it('keeps the OpenSky role allowlist — Button/Hyperlink/TabItem/CheckBox/RadioButton/MenuItem, Button+Toggle -> switch', () => {
    const body = psFunctionBody('Get-ControlSnapshotRoleName');
    for (const t of ['ControlType.Button', 'ControlType.Hyperlink', 'ControlType.TabItem', 'ControlType.CheckBox', 'ControlType.RadioButton', 'ControlType.MenuItem']) {
      assert.ok(body.includes(t), 'role allowlist missing ' + t);
    }
    for (const r of ["'button'", "'link'", "'tab'", "'checkbox'", "'radio'", "'menuitem'", "'switch'"]) {
      assert.ok(body.includes(r), 'role name missing ' + r);
    }
    assert.match(body, /IsTogglePatternAvailableProperty/, 'a toggleable Button is reported as switch');
  });

  it('excludes disabled, offscreen, password and Edit/ComboBox/Spinner nodes from the walk, but recurses through Window containers', () => {
    const walk = psFunctionBody('Walk-ControlSnapshotNodes');
    assert.match(walk, /IsEnabled/);
    assert.match(walk, /IsOffscreen/);
    assert.match(walk, /IsPassword/);
    for (const t of ['ControlType.Edit', 'ControlType.ComboBox', 'ControlType.Spinner']) {
      assert.ok(walk.includes(t), 'exclusion missing ' + t);
    }
    // Live 2026-12-17: WinUI3 Notepad/Calculator and Chromium nest their content
    // under a child ControlType.Window. The Window type must NOT be a subtree
    // stop, or the snapshot sees only the titlebar buttons. It is still never
    // recorded because RoleName has no Window role.
    assert.ok(!/\(\$t -ne 'ControlType\.Window'\)/.test(walk),
      'ControlType.Window must not stop the walk — WinUI3 content lives under one');
    assert.match(walk, /Get-ControlSnapshotRoleName/);
    assert.match(walk, /Read-ControlSnapshotControl/);
  });

  it('stops on the time/node/control/depth bounds and records what stopped it', () => {
    const done = psFunctionBody('Test-ControlSnapshotDone');
    assert.match(done, /CONTROL_SNAPSHOT_MAX_CONTROLS/);
    assert.match(done, /CONTROL_SNAPSHOT_NODE_BUDGET/);
    assert.match(done, /CONTROL_SNAPSHOT_TIME_BUDGET_MS/);
    assert.match(done, /limitedBy\s*=\s*'controls'/);
    assert.match(done, /limitedBy\s*=\s*'nodes'/);
    assert.match(done, /limitedBy\s*=\s*'time'/);
    const walk = psFunctionBody('Walk-ControlSnapshotNodes');
    assert.match(walk, /CONTROL_SNAPSHOT_MAX_DEPTH/);
    assert.match(walk, /limitedBy\s*=\s*'depth'/);
  });

  it('hashes a stable control identity from the runtime id, lowercase 64-hex, and rejects empty ids', () => {
    const body = psFunctionBody('Get-ControlSnapshotToken');
    assert.match(body, /GetRuntimeId/);
    assert.match(body, /SHA256|ControlSnapshotHash/);
    assert.match(body, /ToLowerInvariant/);
    assert.match(body, /-eq 0|Count -eq 0/, 'an empty runtime id must refuse rather than hash nothing');
  });

  it('hit-tests the window at the point and compares the UIA element before recording it', () => {
    const hit = psFunctionBody('Find-ControlSnapshotHit');
    assert.match(hit, /WindowFromPoint/);
    assert.match(hit, /GetAncestor/);
    assert.match(hit, /FromPoint/);
    assert.match(hit, /ControlType\.Text/);
    assert.match(hit, /ControlType\.Image/);
    const read = psFunctionBody('Read-ControlSnapshotControl');
    assert.match(read, /Automation\]::Compare/, 'the hit element must be the same element being recorded');
    assert.match(read, /Get-ControlSnapshotToken/);
    assert.match(read, /IsNullOrWhiteSpace/);
    assert.match(read, /CONTROL_SNAPSHOT_MAX_NAME/);
    assert.match(read, /BoundingRectangle/);
  });

  it('Handle-ControlsSnapshot resolves the foreground/given window through Find-UIAWindow and refuses MYTHOS itself', () => {
    const body = psFunctionBody('Handle-ControlsSnapshot');
    assert.match(body, /Resolve-ControlSnapshotWindow/);
    assert.match(body, /[Gg]uid|NewGuid/, 'each snapshot gets its own id');
    assert.match(body, /ControlSnapshot\s*=\s*\$snap/, 'a new snapshot supersedes the old one');
    assert.match(body, /truncated\s*=/);
    assert.match(body, /limitedBy\s*=/);
    const resolve = psFunctionBody('Resolve-ControlSnapshotWindow');
    assert.match(resolve, /Find-UIAWindow/);
    assert.match(resolve, /GetForegroundWindow/);
    assert.match(resolve, /Get-InputWindowKind/);
    assert.match(resolve, /own/);
    assert.match(resolve, /controls_snapshot:/);
  });
});

describe('PowerShell controls click: revalidate, consume, invoke through the existing ladder', () => {
  it('validates snapshot id, TTL, index and token with distinct structured refusals', () => {
    const body = psFunctionBody('Handle-ControlsClick');
    assert.match(body, /stale-snapshot:/);
    assert.match(body, /index-out-of-range:/);
    assert.match(body, /token-mismatch:/);
    assert.match(body, /'\^\[a-f0-9\]\{64\}\$'/, 'token shape is checked, lowercase 64 hex');
    assert.match(body, /ElapsedMilliseconds/);
    assert.match(body, /ttlMs/);
  });

  it('re-checks window foreground/owner and re-validates the control by fresh hit-test before invoking', () => {
    const body = psFunctionBody('Handle-ControlsClick');
    assert.match(body, /Test-ControlSnapshotWindowActive/);
    assert.match(body, /window-changed:/);
    assert.match(body, /control-changed:/);
    assert.match(body, /control-disabled:/);
    assert.match(body, /Find-ControlSnapshotHit/);
    const active = psFunctionBody('Test-ControlSnapshotWindowActive');
    assert.match(active, /GetForegroundWindow/);
    assert.match(active, /GetWindowThreadProcessId/);
    assert.match(active, /IsWindowVisible/);
    assert.match(active, /IsWindowEnabled/);
    assert.match(active, /IsIconic/);
  });

  it('consumes the snapshot before the invoke, and reuses Handle-UiClick with the fresh hit element', () => {
    const body = psFunctionBody('Handle-ControlsClick');
    const consumeAt = body.indexOf('ControlSnapshot = $null');
    const invokeAt = body.indexOf('Handle-UiClick $window.uiaPid');
    assert.ok(consumeAt > 0 && invokeAt > 0, 'both the consume and the ladder call must be present');
    assert.ok(consumeAt < invokeAt, 'the snapshot is consumed BEFORE the element is invoked');
    assert.match(body, /Handle-UiClick\s+\$window\.uiaPid\s+\$null\s+\$null\s+\$null\s+\$window\.hwnd\s+\$hit/,
      'Handle-UiClick is called with the already-validated fresh element as its 6th argument');
    assert.match(body, /oracle/, 'the UIA oracle from the ladder is returned as-is');
    assert.match(body, /\$TargetPid|\$Hwnd/, 'the window the gate judged is cross-checked against the snapshot window');
  });

  it('Handle-UiClick accepts a pre-resolved element without losing its existing path/name resolution', () => {
    const body = psFunctionBody('Handle-UiClick');
    assert.match(body, /function Handle-UiClick\(.*\$ResolvedElement\s*=\s*\$null\)/);
    assert.match(body, /if \(\$null -ne \$ResolvedElement\)/);
    assert.match(body, /Resolve-UIAElement -TargetPid \$TargetPid -ElementPath \$elementPath -Hwnd \$Hwnd/,
      'the existing resolution still runs when no element is supplied');
  });

  it('the input gate covers controls_click, and the dispatcher has both arms with string-is-failure guards', () => {
    assert.match(SOURCE, /\$script:InputPidCmds\s*=\s*@\([^)]*"controls_click"/);
    const snapArm = /'controls_snapshot'\s*\{([\s\S]*?)(?=^\s{8}'[a-z_]+'\s*\{|^\s{8}default\s*\{)/m.exec(SOURCE);
    assert.ok(snapArm, 'controls_snapshot dispatch arm');
    assert.match(snapArm[1], /Handle-ControlsSnapshot/);
    const clickArm = /'controls_click'\s*\{([\s\S]*?)(?=^\s{8}'[a-z_]+'\s*\{|^\s{8}default\s*\{)/m.exec(SOURCE);
    assert.ok(clickArm, 'controls_click dispatch arm');
    assert.match(clickArm[1], /Handle-ControlsClick/);
    assert.match(clickArm[1], /if \(\$result -is \[string\]\) \{ \$err = \$result; \$result = \$null \}/);
  });
});

// One real spawn: the whole script parses with the new block, reaches the
// dispatcher, and a controls_click with no snapshot is ok:false (a string
// failure, never ok:true with the refusal as payload).
function sendOneCommand(cmdObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS_PATH,
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill();
      reject(new Error('timed out waiting for a response line'));
    }, timeoutMs || 60000);
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        let parsed;
        try { parsed = JSON.parse(trimmed); } catch { continue; }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { proc.stdin.end(); } catch { /* best-effort */ }
        proc.kill();
        resolve(parsed);
        return;
      }
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.stdin.write(JSON.stringify(cmdObj) + '\n');
  });
}

describe('real ps-automation.ps1 dispatch for the new commands', () => {
  it('a controls_click with no snapshot is ok:false and says to call desktop_controls', {
    skip: process.platform !== 'win32' ? 'windows-only' : false,
  }, async () => {
    const r = await sendOneCommand({ cmd: 'controls_click', id: 901 });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(String(r.error || ''), /snapshot/i);
    assert.match(String(r.error || ''), /desktop_controls/);
  });

  it('a controls_snapshot for a pid that does not exist is ok:false, not an empty success', {
    skip: process.platform !== 'win32' ? 'windows-only' : false,
  }, async () => {
    const r = await sendOneCommand({ cmd: 'controls_snapshot', pid: 99999999, id: 902 });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(String(r.error || ''), /controls_snapshot/);
  });
});
