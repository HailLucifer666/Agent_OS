'use strict';

// test/bug-485-ps-input-struct.test.js — Slice 3 of the desktop/CUA parity plan
// (2026-12-17). Pins the fix for BUG-485: click_at / see_and_click / scroll_at /
// right_click_at / drag and the Send-VkKey* family reported success while
// injecting NOTHING.
//
// MEASURED (Slice 0, 2026-12-16, live): click_at({x:172,y:376}) returned
// ok:true, clicked:true while the cursor stayed at 500,500 and OCR was
// unchanged. PowerShell 5.1 copies value types on array indexing and on nested
// member access, so `$inputs[0].type = ...` and `$inputs[0].u.mi.dx = ...` never
// persisted; a readback was type=0 flags=0 dx=0. SendInput accepted three
// all-zero INPUT structs and returned 3, Click-AtScreenCoords discarded the
// return, and Handle-ClickAt returned clicked:true.
//
// THE FIX. The NativeInput C# type exposes MakeMouse / MakeKey factories that
// populate the struct on the C# side (where a local struct variable is
// addressable). PowerShell only builds arrays of returned structs. Every mouse
// SendInput handler records the injected count and returns an honest failure
// string when it is short; the key callers already treat a 0 $script:LastVkSent
// as failure (partial key injection below the full count is not checked here).
//
// NEGATIVE CONTROL: the executable probe below also reproduces the old
// PowerShell nested-field construction in the SAME PowerShell 5.1 process and
// asserts its nested union fields still read zero — so the positive assertions
// prove the factory works, not merely that the shell is new.
//
// MUTATION PROBES — run 2026-12-17 on this branch (each applied as one exact
// replacement, sha256-verified before and restored byte-exact, named test red,
// results in .cache/desktop-audit-2026-12-16/slice3-mutation-results.json):
//   P-a Click-AtScreenCoords `return $sent` -> `return 3` -> reds "Click-AtScreenCoords returns SendInput's injected count..."
//   P-b Handle-ClickAt short-count check `-lt 3` disabled -> reds the same test
//   P-c Send-VkKey MakeKey replaced with `New-Object 'NativeInput+INPUT'` -> reds "no PowerShell field-by-field INPUT construction remains..."
//   P-d MakeMouse `mi.dx = dx` deleted -> reds the executable PowerShell 5.1 probe (dx read back 0, not 17696)
//   P-e Handle-ScrollAt `-lt 2` -> `-lt 0` -> reds "scroll, right-click and drag also fail honestly..."
//   P-f Handle-Drag `-lt $inputs.Count` -> `-lt 0` -> reds the same test
//   P-g Click-AtScreenCoords gate refusal `return [uint32]0` -> `return` -> reds "Click-AtScreenCoords returns..."
//   P-h Handle-ClickAt drops `$null -eq $sent` -> reds the same test
// Adjacent cases that stayed green: the eight SendInput call sites / input-gate
// count and the other handlers under each single-site mutation.
//
// Run: cd mythos && node --test test/bug-485-ps-input-struct.test.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PS_PATH = path.resolve(__dirname, '../adapters/pc-child/ps-automation.ps1');
const SOURCE = fs.readFileSync(PS_PATH, 'utf8').replace(/\r\n/g, '\n');

function codeLines(text) {
  // # and // comments only — C# block comments explain the old pattern by name
  // and must not trip the "no nested assignment" check.
  return text.split('\n').filter((line) => !/^\s*(#|\/\/)/.test(line));
}

function psFunctionBody(fnName) {
  const start = SOURCE.indexOf('function ' + fnName);
  assert.notEqual(start, -1, fnName + ' not found — fix the extraction, do not delete the assertion');
  const nextFn = SOURCE.indexOf('\nfunction ', start + 10);
  const endMark = SOURCE.indexOf('\n# Read JSON lines from stdin', start + 10);
  const readerMark = SOURCE.indexOf('\n$reader = [Console]::In', start + 10);
  const candidates = [nextFn, endMark, readerMark].filter((n) => n > start);
  const next = candidates.length ? Math.min(...candidates) : SOURCE.length;
  return SOURCE.slice(start, next);
}

function nativeInputCode() {
  const marker = 'public static class NativeInput';
  const classAt = SOURCE.indexOf(marker);
  assert.notEqual(classAt, -1, 'NativeInput C# type not found in ps-automation.ps1');
  const openAt = SOURCE.lastIndexOf("Add-Type -TypeDefinition @'", classAt);
  assert.notEqual(openAt, -1, 'the Add-Type block holding NativeInput was not found');
  const bodyStart = SOURCE.indexOf('\n', openAt) + 1;
  const closeAt = SOURCE.indexOf("\n'@", bodyStart);
  assert.notEqual(closeAt, -1, 'the NativeInput here-string terminator was not found');
  return SOURCE.slice(bodyStart, closeAt);
}

describe('BUG-485 — NativeInput construction is C#-owned, not PowerShell-nested', () => {
  it('NativeInput exposes MakeMouse and MakeKey factories', () => {
    const csharp = nativeInputCode();
    assert.match(csharp, /public\s+static\s+INPUT\s+MakeMouse\s*\(/, 'MakeMouse factory missing');
    assert.match(csharp, /public\s+static\s+INPUT\s+MakeKey\s*\(/, 'MakeKey factory missing');
    // mouseData is signed in Win32 (wheel delta can be negative); the factory
    // must store it as the raw uint32 bit pattern.
    assert.match(csharp, /unchecked\s*\(\s*\(uint\)\s*mouseData\s*\)/, 'wheel delta must be bit-cast to uint32');
  });

  it('no PowerShell field-by-field INPUT construction remains anywhere in the script', () => {
    const code = codeLines(SOURCE).join('\n');
    assert.doesNotMatch(code, /NativeInput\+INPUT/,
      'no PowerShell INPUT construction may bypass MakeMouse/MakeKey (New-Object, [NativeInput+INPUT]::new, etc.)');
    assert.doesNotMatch(code, /\.u\.mi\.(dx|dy|mouseData|dwFlags)\s*=/,
      'nested .u.mi field assignment does not persist on PowerShell 5.1');
    assert.doesNotMatch(code, /\.u\.ki\.(wVk|wScan|dwFlags)\s*=/,
      'nested .u.ki field assignment does not persist on PowerShell 5.1');
    assert.ok((code.match(/\[NativeInput\]::MakeMouse\(/g) || []).length >= 4,
      'all mouse INPUT constructions must go through MakeMouse');
    assert.ok((code.match(/\[NativeInput\]::MakeKey\(/g) || []).length >= 4,
      'all keyboard INPUT constructions must go through MakeKey');
    // Property-based guard (reviewer finding 5): every SendInput site must build
    // its structs with the C# factories, not merely avoid one New-Object spelling.
    for (const fn of ['Send-VkKey', 'Send-UnicodeText', 'Send-VkKeyDown', 'Send-VkKeyUp', 'Click-AtScreenCoords', 'Handle-ScrollAt', 'Handle-RightClickAt', 'Handle-Drag']) {
      const body = psFunctionBody(fn);
      const makeAt = body.search(/\[NativeInput\]::Make(?:Mouse|Key)\(/);
      const sendAt = body.indexOf('[NativeInput]::SendInput(');
      assert.ok(makeAt > -1, fn + ' must build INPUTs with MakeMouse/MakeKey');
      assert.ok(sendAt > -1, fn + ' must call SendInput');
      assert.ok(makeAt < sendAt, fn + ' must build the structs before SendInput');
    }
  });

  it('Click-AtScreenCoords returns SendInput\'s injected count and Handle-ClickAt fails on a short count', () => {
    const click = psFunctionBody('Click-AtScreenCoords');
    assert.match(click, /Test-InputLandingAllowed 'point' \$x \$y\)\) \{ return \[uint32\]0 \}/,
      'a gate refusal must return 0 so the handler cannot report clicked:true');
    assert.match(click, /\$sent\s*=\s*\[NativeInput\]::SendInput\(\s*3\s*,/, 'click must capture SendInput\'s return');
    assert.match(click, /\breturn\s+\$sent\b/, 'click must return the injected count to its handler');

    const handler = psFunctionBody('Handle-ClickAt');
    assert.match(handler, /\$sent\s*=\s*Click-AtScreenCoords/, 'handler must read the injected count');
    assert.match(handler, /\$null\s+-eq\s+\$sent/, 'handler must fail when Click-AtScreenCoords returned nothing');
    assert.match(handler, /SendInput injected/, 'handler must surface a short injection instead of clicked:true');
    assert.match(handler, /-lt\s+3\b/, 'three INPUT events are required for the click');
  });

  it('scroll, right-click and drag also fail honestly when SendInput injects short', () => {
    const scroll = psFunctionBody('Handle-ScrollAt');
    assert.match(scroll, /\$sent\s*=\s*\[NativeInput\]::SendInput\(\s*2\s*,/, 'scroll captures the return');
    assert.match(scroll, /SendInput injected/, 'scroll reports a short injection');
    assert.match(scroll, /-lt\s+2\b/, 'scroll needs move + wheel');

    const right = psFunctionBody('Handle-RightClickAt');
    assert.match(right, /\$sent\s*=\s*\[NativeInput\]::SendInput\(\s*3\s*,/, 'right-click captures the return');
    assert.match(right, /SendInput injected/, 'right-click reports a short injection');
    assert.match(right, /-lt\s+3\b/, 'right-click needs move + down + up');

    const drag = psFunctionBody('Handle-Drag');
    assert.match(drag, /\$sent\s*=\s*\[NativeInput\]::SendInput\(\s*\$inputs\.Count\s*,/, 'drag captures the return');
    assert.match(drag, /SendInput injected/, 'drag reports a short injection');
    assert.match(drag, /\$sent\s*-lt\s+\$inputs\.Count/, 'drag checks every queued event');
  });

  it('the eight SendInput call sites stay exactly eight (input-gate counts them)', () => {
    const sends = (SOURCE.match(/\[NativeInput\]::SendInput\(/g) || []).length;
    assert.equal(sends, 8, 'a new SendInput call site must also ask the input gate and check its return');
  });
});

describe('BUG-485 — executable PowerShell 5.1 probe', () => {
  it('factories populate INPUT structs through array elements; the old nested pattern still zeroes', {
    skip: process.platform !== 'win32' ? 'windows-only' : false,
  }, () => {
    const csharp = nativeInputCode();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-bug485-'));
    const script = path.join(dir, 'probe.ps1');
    const body = [
      "$bad = @((New-Object 'NativeInput+INPUT'))",
      '  $bad[0].type = [NativeInput]::INPUT_KEYBOARD',
      '  $bad[0].u.mi.dx = 1234',
      '  $bad[0].u.mi.dwFlags = [NativeInput]::MOUSEEVENTF_ABSOLUTE',
      '  $m = [NativeInput]::MakeMouse(17696, 2819, -360, [NativeInput]::MOUSEEVENTF_MOVE -bor [NativeInput]::MOUSEEVENTF_ABSOLUTE)',
      '  $k = [NativeInput]::MakeKey(65, 0, [NativeInput]::KEYEVENTF_KEYUP)',
      '  $u = [NativeInput]::MakeKey(0, 0x41, [NativeInput]::KEYEVENTF_UNICODE)',
      '  $arr = @($m, $k, $u)',
      '  $result = @{',
      '    old = @{ type = $bad[0].type; dx = $bad[0].u.mi.dx; flags = $bad[0].u.mi.dwFlags }',
      '    mouse = @{ type = $arr[0].type; dx = $arr[0].u.mi.dx; dy = $arr[0].u.mi.dy; flags = $arr[0].u.mi.dwFlags; data = $arr[0].u.mi.mouseData }',
      '    key = @{ type = $arr[1].type; vk = $arr[1].u.ki.wVk; flags = $arr[1].u.ki.dwFlags }',
      '    unicode = @{ type = $arr[2].type; scan = $arr[2].u.ki.wScan; flags = $arr[2].u.ki.dwFlags }',
      '  }',
      '  $result | ConvertTo-Json -Compress',
    ].join('\n');
    fs.writeFileSync(script, "Add-Type -TypeDefinition @'\n" + csharp + "\n'@\n" + body + '\n', 'utf8');
    try {
      const res = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
      const line = String(res.stdout || '').split(/\r?\n/).find((l) => l.trim().startsWith('{'));
      assert.ok(line, 'probe produced no JSON; stderr: ' + String(res.stderr || '').slice(0, 500));
      const got = JSON.parse(line);

      // Negative control: in this same shell the old construction loses its
      // NESTED union fields (the actual BUG-485 mechanism): assigning dx/flags
      // on an array element reads back 0 (top-level .type can persist when
      // assigned non-zero — INPUT_MOUSE is 0, so the old type=0 readback was
      // not by itself evidence of loss).
      assert.equal(Number(got.old.type), 1, 'top-level .type persists when assigned INPUT_KEYBOARD');
      assert.equal(Number(got.old.dx), 0, 'negative control: nested dx assignment is lost');
      assert.equal(Number(got.old.flags), 0, 'negative control: nested dwFlags assignment is lost');

      // Positive: factory-built structs survive array indexing with every field intact.
      assert.equal(Number(got.mouse.type), 0, 'mouse type must be INPUT_MOUSE');
      assert.equal(Number(got.mouse.dx), 17696);
      assert.equal(Number(got.mouse.dy), 2819);
      assert.equal(Number(got.mouse.flags), 32769, 'MOVE | ABSOLUTE');
      assert.equal(Number(got.mouse.data), 4294966936, '-360 as the raw uint32 wheel delta');
      assert.equal(Number(got.key.type), 1, 'key type must be INPUT_KEYBOARD');
      assert.equal(Number(got.key.vk), 65);
      assert.equal(Number(got.key.flags), 2, 'KEYEVENTF_KEYUP');
      assert.equal(Number(got.unicode.type), 1);
      assert.equal(Number(got.unicode.scan), 65);
      assert.equal(Number(got.unicode.flags), 4, 'KEYEVENTF_UNICODE');
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* temp cleanup */ }
    }
  });
});
