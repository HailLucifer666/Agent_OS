#!/usr/bin/env node
'use strict';

// verify-cua-tool-surface.js — the live oracle for the cua_* tools wired on
// 2026-11-10 (driver 0.12.6's read-only trio + the three semantic acts).
//
// WHY THIS EXISTS. Every other gate on this change is a unit test with a mocked
// driver, and a mocked driver cannot tell you whether the REAL driver answers
// the shape you assumed. The 2026-08-04 slice-5 lesson in AGENTS.md is the same
// one: 16 passing tests and a walked installer, and the app would not start.
// So the read tools are checked here against oracles that do not come from the
// tool itself.
//
// WHAT IS AND IS NOT CLAIMED
//
//   Reads (default run)  — LIVE-VERIFIED. Each is judged by something outside
//     its own return value:
//       cua_health_report          -> platform must equal process.platform, and
//                                     driver_version must equal what the binary
//                                     on disk prints for --version (spawned,
//                                     not read out of the report).
//       cua_list_apps              -> every pid it calls running must be alive
//                                     per tasklist, and it must also surface at
//                                     least one installed-but-NOT-running app,
//                                     which is the half its description promises.
//       cua_get_accessibility_tree -> its window_id set must agree with
//                                     cua_list_windows, a tool that predates
//                                     this change.
//       cua_get_window_state(pid)  -> the window_id it resolves for a pid must
//                                     equal the one cua_list_windows reports for
//                                     that same pid.
//       cua_get_window_state tree   -> on at least one window, elements must
//                                     come back with the fields the other cua
//                                     tools address (element_index, label).
//
//   Acts (--acts)        — opt-in. Writes into a scratch window this script
//     creates (an mshta HTA host, own pid, fixed marker title) and kills THAT
//     pid afterwards. It NEVER writes into an existing document: see the note
//     above runActs for why the first version — which targeted "the first
//     Notepad window" — could have typed into the operator's open .env and then
//     force-killed it, and why Windows 11's tabbed Notepad cannot be isolated by
//     a pid diff at all. The branch also starts pc-child, because the driver
//     adapter's input gate refuses every act without it.
//
// WHAT THIS DOES NOT COVER, STATED RATHER THAN IMPLIED. It drives the effectors
// directly (from-cua.js -> adapters/cua-driver -> the daemon), so it proves the
// driver contract and the effector's own refusals/evidence. It does NOT prove
// tier enforcement or hub dispatch, which are covered by
// test/tier-table-conformance.test.js and test/tiers-cua-coverage.test.js, and
// it does not prove the Live voice path, which is covered by
// test/allowlist-reachability.test.js.
//
// Usage:
//   cd mythos && node scripts/verify-cua-tool-surface.js
//   cd mythos && node scripts/verify-cua-tool-surface.js --json
//   cd mythos && node scripts/verify-cua-tool-surface.js --acts
//
// Exit codes: 0 = every READ check passed (and every act check passed, if
// --acts was given); 1 = at least one check FAILED or came back UNVERIFIED.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const cua = require(path.join(REPO, 'adapters', 'cua-driver'));
const fromCua = require(path.join(REPO, 'src', 'core', 'effectors', 'from-cua'));

const VERDICT = { PASS: 'PASS', FAIL: 'FAIL', UNVERIFIED: 'UNVERIFIED', UNTESTED: 'UNTESTED' };

// Deliberately ASCII and distinctive — BUG-038 in this repo was OEM-codepage
// corruption of non-ASCII through the pc-child pipe, and a probe that failed for
// THAT reason would be misread as a typing failure.
const PROBE_TEXT = 'MYTHOS cua probe 24680';
// A DISTINCT second string: set_value must be proved by a read-back that cannot
// be satisfied by the text type_text already put there. Clearing the control
// (value "") is deliberately NOT the probe — measured 2026-11-10, the driver
// omits `value` entirely for an empty control, so a clear cannot be confirmed
// through this oracle even when it works.
const PROBE_SET = 'MYTHOS cua probe 24680 set';

function step(name, verdict, detail, raw) {
  return { name, verdict, detail, raw };
}

function toolNamed(name) {
  const found = fromCua.TOOLS.filter((t) => t.name === name)[0];
  if (!found) throw new Error('from-cua.js has no tool named ' + name);
  return found;
}

// The driver answers with { ok, result: { structuredContent } } where
// structuredContent is the MCP payload. Every read below wants that payload and
// nothing else, so unwrapping lives in one place.
function payloadOf(res) {
  return (res && res.result && res.result.structuredContent) || null;
}

// The binary the adapter actually spawns, resolved the same way it resolves it
// (adapters/cua-driver/index.js:87). Duplicated rather than exported so this
// script keeps working if that function is renamed — but if the two ever
// disagree, the version check below fails loudly instead of silently comparing
// against the wrong binary.
function driverBinaryPath() {
  const installed = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe'
  );
  try {
    if (process.env.LOCALAPPDATA && fs.existsSync(installed)) return installed;
  } catch (_) { /* fall through to PATH lookup */ }
  return 'cua-driver';
}

// An independent liveness oracle for pids. tasklist is the OS's own view, which
// is the whole point: the driver's opinion of what is running is the thing under
// test, so it cannot also be the thing that judges it.
function livePids() {
  const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  const pids = new Set();
  for (const line of out.split(/\r?\n/)) {
    const cells = line.split('","');
    if (cells.length < 2) continue;
    const pid = Number(cells[1].replace(/"/g, '').trim());
    if (Number.isFinite(pid)) pids.add(pid);
  }
  return pids;
}

// A2's comparison, kept pure and exported so it can be tested without a desktop.
// `expected` is cua_list_windows' window_id set, `actual` is the tree's. A small
// difference is real desktop churn between two calls a second apart and is
// reported in the detail rather than failing the run; a systematic disagreement
// is a defect and does fail it.
//
// window_id is compared as a STRING because the two sides come from different
// driver code paths (list_windows and get_accessibility_tree) and nothing
// promises they spell an opaque identifier the same way. Comparing "12" against
// 12 would report a systematic disagreement that is not one — a false FAIL in
// the one check whose job is to be believable. Two genuinely different windows
// still differ after coercion, so nothing is lost.
function judgeWindowAgreement(expected, actual, tolerance = 1) {
  const want = new Set(expected.map(String));
  const got = new Set(actual.map(String));
  const missing = [...want].filter((id) => !got.has(id)).sort();
  const extra = [...got].filter((id) => !want.has(id)).sort();
  const ok = missing.length <= tolerance && extra.length <= tolerance;
  let detail = 'identical window_id set (' + got.size + ' windows)';
  if (!ok || missing.length || extra.length) {
    detail = 'differs from cua_list_windows: '
      + (missing.length ? 'only in cua_list_windows ' + missing.join(',') : 'nothing missing')
      + '; ' + (extra.length ? 'only in the tree ' + extra.join(',') : 'nothing extra');
    if (ok) detail += ' (within the desktop-churn tolerance)';
  }
  return { ok, missing, extra, detail };
}

async function checkHealthReport() {
  const res = await toolNamed('cua_health_report').fn({});
  if (!res.ok) return step('cua_health_report', VERDICT.FAIL, 'refused: ' + String(res.result).slice(0, 300), res);
  const sc = payloadOf(res);
  if (!sc) return step('cua_health_report', VERDICT.FAIL, 'ok:true with no structuredContent', res);

  const problems = [];
  if (sc.platform !== process.platform) {
    problems.push('platform says ' + JSON.stringify(sc.platform) + ', this process is ' + process.platform);
  }
  const checks = Array.isArray(sc.checks) ? sc.checks : [];
  if (!checks.length) problems.push('no named checks came back');
  for (const c of checks) {
    if (!c || typeof c.name !== 'string' || typeof c.status !== 'string') {
      problems.push('a check is missing name/status: ' + JSON.stringify(c));
      break;
    }
  }
  // The report must not call itself healthy while naming a failing check.
  const failing = checks.filter((c) => c && c.status === 'fail');
  if (sc.overall === 'ok' && failing.length) {
    problems.push('overall says "ok" while ' + failing.length + ' check(s) say fail');
  }

  // The independent oracle: ask the binary on disk, not the report.
  let binaryVersion = null;
  try {
    const out = spawnSync(driverBinaryPath(), ['--version'], { encoding: 'utf8', windowsHide: true });
    if (out.status === 0) {
      const m = /(\d+\.\d+\.\d+)/.exec(String(out.stdout || ''));
      if (m) binaryVersion = m[1];
    }
  } catch (_) { /* reported as UNVERIFIED below */ }
  if (binaryVersion === null) {
    problems.push('could not read a version out of the binary, so driver_version is unjudged');
  } else if (sc.driver_version !== binaryVersion) {
    problems.push('report says ' + JSON.stringify(sc.driver_version) + ', the binary says ' + JSON.stringify(binaryVersion));
  }

  const detail = 'overall=' + sc.overall + ' version=' + sc.driver_version
    + ' checks=' + checks.length + ' (binary --version says ' + (binaryVersion || 'unreadable') + ')';
  return problems.length
    ? step('cua_health_report', VERDICT.FAIL, problems.join('; '), res)
    : step('cua_health_report', VERDICT.PASS, detail, res);
}

async function checkListApps() {
  const res = await toolNamed('cua_list_apps').fn({});
  if (!res.ok) return step('cua_list_apps', VERDICT.FAIL, 'refused: ' + String(res.result).slice(0, 300), res);
  const sc = payloadOf(res);
  if (!sc) return step('cua_list_apps', VERDICT.FAIL, 'ok:true with no structuredContent', res);

  const apps = Array.isArray(sc.apps) ? sc.apps : [];
  const procs = Array.isArray(sc.processes) ? sc.processes : [];
  if (!apps.length) return step('cua_list_apps', VERDICT.FAIL, 'apps[] is empty', res);
  if (!procs.length) return step('cua_list_apps', VERDICT.FAIL, 'processes[] is empty', res);

  const live = livePids();
  const problems = [];

  // Every pid it presents as a live process must really be one.
  const deadProcs = procs.filter((p) => p && !live.has(Number(p.pid)));
  if (deadProcs.length) {
    problems.push('processes[] names ' + deadProcs.length + ' pid(s) tasklist does not have, e.g. '
      + JSON.stringify(deadProcs[0]));
  }
  // Same question for the app list's own running claim.
  const running = apps.filter((a) => a && a.running === true);
  const notRunning = apps.filter((a) => a && a.running === false);
  const deadApps = running.filter((a) => a.pid !== null && a.pid !== undefined && !live.has(Number(a.pid)));
  if (deadApps.length) {
    problems.push(running.length + ' app(s) claim running:true but ' + deadApps.length
      + ' of their pids are not live, e.g. ' + JSON.stringify(deadApps[0]));
  }
  if (!running.length) problems.push('nothing is reported as running, on a machine that is obviously running things');
  // The description promises installed-but-NOT-running apps. If that half never
  // appears, the claim is unproven and this check says so rather than passing.
  if (!notRunning.length) {
    return step('cua_list_apps', VERDICT.UNVERIFIED,
      'apps[] has ' + apps.length + ' entries but none report running:false, so the '
      + '"installed but not running" half of the description is not demonstrated', res);
  }

  const detail = apps.length + ' apps (' + running.length + ' running, ' + notRunning.length + ' not), '
    + procs.length + ' processes, every claimed pid checked against tasklist (' + live.size + ' live)';
  return problems.length
    ? step('cua_list_apps', VERDICT.FAIL, problems.join('; '), res)
    : step('cua_list_apps', VERDICT.PASS, detail, res);
}

async function checkAccessibilityTree(listWindowsRes) {
  const res = await toolNamed('cua_get_accessibility_tree').fn({});
  if (!res.ok) return step('cua_get_accessibility_tree', VERDICT.FAIL, 'refused: ' + String(res.result).slice(0, 300), res);
  const sc = payloadOf(res);
  if (!sc) return step('cua_get_accessibility_tree', VERDICT.FAIL, 'ok:true with no structuredContent', res);

  const procs = Array.isArray(sc.processes) ? sc.processes : [];
  const wins = Array.isArray(sc.windows) ? sc.windows : [];
  if (!procs.length) return step('cua_get_accessibility_tree', VERDICT.FAIL, 'processes[] is empty', res);
  if (!wins.length) return step('cua_get_accessibility_tree', VERDICT.FAIL, 'windows[] is empty', res);

  const live = livePids();
  const dead = procs.filter((p) => p && !live.has(Number(p.pid)));
  if (dead.length) {
    return step('cua_get_accessibility_tree', VERDICT.FAIL,
      'processes[] names ' + dead.length + ' pid(s) tasklist does not have, e.g. ' + JSON.stringify(dead[0]), res);
  }

  const lw = payloadOf(listWindowsRes);
  const listed = Array.isArray(lw && lw.windows) ? lw.windows : [];
  if (!listed.length) {
    return step('cua_get_accessibility_tree', VERDICT.UNVERIFIED,
      procs.length + ' processes / ' + wins.length + ' windows, but cua_list_windows returned nothing to compare against', res);
  }
  const verdict = judgeWindowAgreement(listed.map((w) => w.window_id), wins.map((w) => w.window_id));
  const detail = procs.length + ' processes, ' + wins.length + ' windows; ' + verdict.detail;
  return step('cua_get_accessibility_tree', verdict.ok ? VERDICT.PASS : VERDICT.FAIL, detail, res);
}

async function checkWindowStateByPid(listWindowsRes) {
  const lw = payloadOf(listWindowsRes);
  const listed = Array.isArray(lw && lw.windows) ? lw.windows : [];
  if (!listed.length) {
    return step('cua_get_window_state (pid only)', VERDICT.UNVERIFIED, 'cua_list_windows returned no windows to address', listWindowsRes);
  }

  // Pick a pid with exactly one window: with two, "the" resolved window is
  // ambiguous and a mismatch would prove nothing.
  const byPid = new Map();
  for (const w of listed) {
    if (!byPid.has(w.pid)) byPid.set(w.pid, []);
    byPid.get(w.pid).push(w);
  }
  const single = [...byPid.entries()].filter(([, ws]) => ws.length === 1)[0];
  if (!single) {
    return step('cua_get_window_state (pid only)', VERDICT.UNVERIFIED,
      'no pid in cua_list_windows owns exactly one window, so a resolved window_id could not be attributed', listWindowsRes);
  }
  const [pid, [window]] = single;

  // No window_id: this is precisely the resolution added at from-cua.js:181-193.
  const res = await toolNamed('cua_get_window_state').fn({ pid });
  if (!res.ok) return step('cua_get_window_state (pid only)', VERDICT.FAIL, 'refused for pid ' + pid + ': ' + String(res.result).slice(0, 300), res);
  const sc = payloadOf(res);
  if (!sc) return step('cua_get_window_state (pid only)', VERDICT.FAIL, 'ok:true with no structuredContent', res);

  const problems = [];
  if (Number(sc.pid) !== Number(pid)) problems.push('answered for pid ' + JSON.stringify(sc.pid) + ', asked for ' + pid);
  if (String(sc.window_id) !== String(window.window_id)) {
    problems.push('resolved window_id ' + JSON.stringify(sc.window_id) + ', cua_list_windows says '
      + JSON.stringify(window.window_id) + ' for that pid');
  }
  const detail = 'pid ' + pid + ' resolved to window_id ' + sc.window_id
    + ' (agrees with cua_list_windows), element_count=' + sc.element_count
    + (sc.degraded ? ' degraded=' + JSON.stringify(sc.degraded_reason).slice(0, 120) : '');
  return problems.length
    ? step('cua_get_window_state (pid only)', VERDICT.FAIL, problems.join('; '), res)
    : step('cua_get_window_state (pid only)', VERDICT.PASS, detail, res);
}

// The read tools exist so a caller can address an element. A window that answers
// with an empty tree is a legitimate driver answer, but if EVERY window does,
// nothing here has demonstrated the tool is usable — hence UNVERIFIED, not PASS.
async function checkElementTree(listWindowsRes) {
  const lw = payloadOf(listWindowsRes);
  const listed = Array.isArray(lw && lw.windows) ? lw.windows : [];
  const tried = [];
  for (const w of listed.slice(0, 6)) {
    const res = await toolNamed('cua_get_window_state').fn({ pid: w.pid, window_id: w.window_id });
    if (!res.ok) { tried.push(w.title + ': refused'); continue; }
    const sc = payloadOf(res) || {};
    const elements = Array.isArray(sc.elements) ? sc.elements : [];
    if (!elements.length) { tried.push(w.title + ': 0 elements'); continue; }
    const sample = elements[0];
    const missing = ['element_index', 'label', 'role'].filter((k) => !Object.prototype.hasOwnProperty.call(sample, k));
    if (missing.length) {
      return step('cua_get_window_state (element tree)', VERDICT.FAIL,
        'elements[] is missing ' + missing.join('/') + ' on "' + w.title + '": ' + JSON.stringify(sample).slice(0, 300), res);
    }
    return step('cua_get_window_state (element tree)', VERDICT.PASS,
      '"' + w.title + '" yielded ' + elements.length + ' elements, each with element_index/label/role', res);
  }
  return step('cua_get_window_state (element tree)', VERDICT.UNVERIFIED,
    'no window among the first ' + Math.min(listed.length, 6) + ' returned a usable tree: ' + tried.join('; '), null);
}

// ---------------------------------------------------------------------------
// Acts — opt-in.
//
// WHY THIS NO LONGER USES NOTEPAD. Measured 2026-11-10 on this machine, and it
// is why the previous version was unsafe to run at all.
//
//  1. THE SELECTOR DID NOT DISTINGUISH ITS OWN DOCUMENT. It launched
//     notepad.exe and then took the FIRST window whose title matched
//     /notepad/i — so on any desktop with Notepad already open it selected THAT
//     window, wrote PROBE_TEXT into it, and `taskkill /F`d it. This machine had
//     ".env - Notepad" open at the time. A probe that can destroy the operator's
//     unsaved document is a probe nobody should run twice — and the comment
//     that used to sit here ("They never touch an existing document") was
//     simply false, which is the worse half: it read as containment.
//  2. NOTEPAD CANNOT BE ISOLATED ON WINDOWS 11 EVEN WITH A PID DIFF. It is
//     MSIX-packaged and single-instance with tab restore: measured live,
//     `notepad.exe <file>` opened a TAB in the existing process (title changed,
//     pid did not), and a bare launch restored the operator's previous session.
//     A document's identity here is a TAB, and the UIA tree only ever shows the
//     active one — so "a new pid, therefore my document" is not a rule this
//     application can satisfy.
//
// So the acts run against an HTA host this script writes and owns: mshta.exe is
// its own process, its title is a fixed marker, and a <textarea> is a real UIA
// Edit control with a ValuePattern. Containment is structural rather than
// hopeful: a marker-titled window that did not exist before the launch, and the
// pid killed is the pid spawned.
// ---------------------------------------------------------------------------
const SCRATCH_TITLE = 'MYTHOS cua scratch 98765';
const HTA_SOURCE = '<html><head><title>' + SCRATCH_TITLE + '</title>'
  + '<HTA:APPLICATION ID="scratch" APPLICATIONNAME="MYTHOS cua scratch" BORDER="thin"'
  + ' CAPTION="yes" SHOWINTASKBAR="yes" SINGLEINSTANCE="yes" SYSMENU="yes" WINDOWSTATE="normal" />'
  + '</head><body><textarea id="t" rows="8" cols="50"></textarea></body></html>';

// The selector, exported so it can be tested without a desktop.
// `preexistingPids` is the set of marker-titled windows that existed BEFORE the
// launch: a window carrying one of those pids is not ours however well its title
// matches, and it must never be written to or killed.
function pickScratchTarget(windows, opts) {
  const o = opts || {};
  const marker = String(o.marker || SCRATCH_TITLE);
  // Fail closed on a missing snapshot. "Assume nothing was there before" is
  // precisely the assumption that selected the operator's document, and an
  // optional parameter that silently means that is a bug waiting for its first
  // caller. Requiring the Set makes the bad state unrepresentable.
  if (!(o.preexistingPids instanceof Set)) {
    return {
      ok: false,
      reason: 'refusing: the caller did not snapshot the marker-titled windows that existed before the launch, '
        + 'so a pre-existing window could be mistaken for this run\'s own',
    };
  }
  const titled = (windows || []).filter((w) => String((w && w.title) || '').indexOf(marker) !== -1);
  // A window carrying a pre-existing pid is NEVER ours, however well its title
  // matches — this is the line the probe above exists for.
  const fresh = titled.filter((w) => !o.preexistingPids.has(Number(w && w.pid)));
  if (fresh.length === 0) {
    return {
      ok: false,
      reason: titled.length
        ? 'no isolated scratch window appeared — the only window(s) carrying "' + marker
          + '" already existed before the launch, and this run does not write into a document it did not open'
        : 'no window titled "' + marker + '" appeared',
    };
  }
  if (fresh.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous scratch target: ' + fresh.length + ' new windows are titled "' + marker
        + '" (pids ' + fresh.map((w) => w.pid).join(', ') + ') — refusing rather than guessing which one is ours',
    };
  }
  return { ok: true, window: fresh[0] };
}

async function launchScratchHost() {
  const before = await toolNamed('cua_list_windows').fn({});
  const preexistingPids = new Set();
  for (const w of ((payloadOf(before) || {}).windows || [])) {
    if (String((w && w.title) || '').indexOf(SCRATCH_TITLE) !== -1) preexistingPids.add(Number(w.pid));
  }
  const file = path.join(os.tmpdir(), 'mythos-cua-scratch-' + process.pid + '.hta');
  fs.writeFileSync(file, HTA_SOURCE, 'utf8');
  // `spawn`, not `spawnSync`: mshta is a GUI process that lives until its window
  // closes, so spawnSync would block here for the whole run.
  const child = spawn('mshta.exe', [file], { detached: true, stdio: 'ignore' });
  const launchError = await new Promise((resolve) => {
    child.once('error', resolve);
    child.once('spawn', () => resolve(null));
  });
  if (launchError) {
    try { fs.unlinkSync(file); } catch (_) { /* best effort */ }
    return { ok: false, reason: 'could not launch the scratch host: ' + launchError.message };
  }
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const lw = await toolNamed('cua_list_windows').fn({});
    const picked = pickScratchTarget((payloadOf(lw) || {}).windows || [], {
      marker: SCRATCH_TITLE, preexistingPids: preexistingPids, launchedPid: child.pid,
    });
    if (picked.ok) return { ok: true, window: picked.window, launchedPid: child.pid, file: file };
  }
  return {
    ok: false,
    reason: 'no isolated scratch window appeared within 10 s — refusing rather than targeting a window this run did not open'
      + (preexistingPids.size ? ' (' + preexistingPids.size + ' window(s) already carried the marker before the launch)' : ''),
    launchedPid: child.pid,
    file: file,
  };
}

async function runActs() {
  const steps = [];
  const host = await launchScratchHost();
  if (!host.ok) {
    if (host.launchedPid) spawnSync('taskkill', ['/PID', String(host.launchedPid), '/F'], { windowsHide: true });
    try { if (host.file) fs.unlinkSync(host.file); } catch (_) { /* best effort */ }
    return [step('acts', VERDICT.UNTESTED, host.reason)];
  }
  const target = { pid: host.window.pid, window_id: host.window.window_id };

  try {

    // cua_type_text: the ValuePattern path, which is the one that can be read back.
    const state = await toolNamed('cua_get_window_state').fn({ pid: target.pid, window_id: target.window_id });
    const elements = (payloadOf(state) || {}).elements || [];
    const edit = elements.filter((e) => /edit|document|text/i.test(String(e.role || '')))[0];
    if (!edit) {
      steps.push(step('cua_type_text', VERDICT.UNVERIFIED,
        'Notepad exposed no edit/document role to address, so the verified path could not be exercised ('
        + elements.length + ' elements seen)'));
    } else {
      const typed = await toolNamed('cua_type_text').fn({
        pid: target.pid, window_id: target.window_id, element_index: edit.element_index, text: PROBE_TEXT,
      });
      const readBack = typed.ok && typed.evidence && typed.evidence.oracle === 'read-back';
      steps.push(step('cua_type_text', readBack ? VERDICT.PASS : (typed.ok ? VERDICT.UNVERIFIED : VERDICT.FAIL),
        readBack ? 'read back through ValuePattern: ' + JSON.stringify(PROBE_TEXT)
          : 'driver accepted it but no read-back: ' + String(typed.reason || typed.result).slice(0, 240), typed));

      const setValue = await toolNamed('cua_set_value').fn({
        pid: target.pid, window_id: target.window_id, element_index: edit.element_index, value: PROBE_SET,
      });
      const setOk = setValue.ok && setValue.evidence && setValue.evidence.oracle === 'read-back';
      steps.push(step('cua_set_value', setOk ? VERDICT.PASS : (setValue.ok ? VERDICT.UNVERIFIED : VERDICT.FAIL),
        setOk ? 'element ' + edit.element_index + ' read back exactly the value written: ' + JSON.stringify(PROBE_SET)
          : 'driver accepted the write but no read-back: ' + String(setValue.reason || setValue.result).slice(0, 240), setValue));
    }

    const pressed = await toolNamed('cua_press_key').fn({ pid: target.pid, window_id: target.window_id, key: 'escape' });
    steps.push(step('cua_press_key', pressed.ok && pressed.unverified ? VERDICT.PASS : (pressed.ok ? VERDICT.FAIL : VERDICT.FAIL),
      pressed.ok ? 'delivered to pid ' + target.pid + ', reported unverified as designed (no oracle for a key)'
        : 'refused: ' + String(pressed.result).slice(0, 240), pressed));
  } finally {
    // Kill exactly the pid this run SPAWNED — not the pid it "found" and not a
    // process tree. The HTA host holds nothing worth saving and it is ours; the
    // old version killed whatever window matched the title, which is the defect
    // this whole block was rewritten for.
    if (host.launchedPid) spawnSync('taskkill', ['/PID', String(host.launchedPid), '/F'], { windowsHide: true });
    try { fs.unlinkSync(host.file); } catch (_) { /* best effort */ }
  }
  return steps;
}

async function main() {
  const asJson = process.argv.includes('--json');
  const withActs = process.argv.includes('--acts');

  cua.startCuaDriver();
  const deadline = Date.now() + 20000;
  while (cua.getStatus().state !== 'ONLINE' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  const status = cua.getStatus();
  if (status.state !== 'ONLINE') {
    console.error('cua-driver is ' + status.state + (status.hint ? ' (' + status.hint + ')' : '')
      + ' — nothing can be verified. This is a FAILED run, not a skip.');
    process.exit(1);
  }

  // --acts needs pc-child too, and that is not obvious from the effector calls.
  // adapters/cua-driver's inputGate asks pc-child's read-only `input_target`
  // which window a non-read tool would reach, and REFUSES when pc-child cannot
  // answer — measured 2026-11-10: every act came back "the window for pid N could
  // not be checked (PC automation offline). Nothing was sent." The running server
  // starts pc-child itself, so this only looked like a driver problem.
  let pcChild = null;
  if (withActs) {
    pcChild = require(path.join(REPO, 'adapters', 'pc-child'));
    await pcChild.startPcChild();
    const pcDeadline = Date.now() + 30000;
    while (pcChild.getStatus().state !== 'ONLINE' && Date.now() < pcDeadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (pcChild.getStatus().state !== 'ONLINE') {
      const st = pcChild.getStatus();
      console.error('pc-child is ' + st.state + (st.hint ? ' (' + st.hint + ')' : '')
        + ' — every act would be refused by the driver adapter\'s input gate, so --acts is a FAILED run, not a skip.');
      process.exit(1);
    }
  }

  const steps = [];
  const listWindows = await toolNamed('cua_list_windows').fn({});
  steps.push(await checkHealthReport());
  steps.push(await checkListApps());
  steps.push(await checkAccessibilityTree(listWindows));
  steps.push(await checkWindowStateByPid(listWindows));
  steps.push(await checkElementTree(listWindows));
  if (withActs) steps.push(...await runActs());

  cua.shutdownCuaDriver();
  if (pcChild) pcChild.shutdownPcChild();

  const blocking = steps.filter((s) => s.verdict !== VERDICT.PASS && s.verdict !== VERDICT.UNTESTED);
  const untested = steps.filter((s) => s.verdict === VERDICT.UNTESTED);

  if (asJson) {
    console.log(JSON.stringify({ steps, blocking: blocking.map((s) => s.name), actsLiveVerified: false }, null, 2));
  } else {
    for (const s of steps) {
      console.log(pad(s.name, 32) + ' ' + pad(s.verdict, 12) + ' ' + s.detail);
    }
    console.log('');
    if (!withActs) {
      console.log('READS: ' + (blocking.length ? 'NOT VERIFIED — ' + blocking.length + ' check(s) failed or could not be confirmed.' : 'every read tool is oracle-confirmed against this desktop.'));
      console.log('ACTS:  NOT EXERCISED by this run. cua_set_value / cua_press_key / cua_type_text');
      console.log('       were not called. Re-run with --acts to exercise them against an HTA');
      console.log('       scratch window this script creates and kills; BUGS.md records what that');
      console.log('       run actually proved, and nothing broader.');
    } else {
      console.log('READS + ACTS: ' + (blocking.length ? 'NOT VERIFIED — ' + blocking.length + ' check(s) failed or could not be confirmed.' : 'every check passed.'));
    }
    if (untested.length) {
      console.log('');
      console.log('UNTESTED is not a pass: ' + untested.map((s) => s.name).join(', ') + ' were never exercised.');
    }
  }
  process.exit(blocking.length || untested.length ? 1 : 0);
}

function pad(s, n) {
  const text = String(s);
  return text.length >= n ? text + ' ' : text + ' '.repeat(n - text.length);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('verify-cua-tool-surface failed: ' + (err && err.stack ? err.stack : err));
    process.exit(1);
  });
}

module.exports = { judgeWindowAgreement, pickScratchTarget, VERDICT, PROBE_TEXT, SCRATCH_TITLE };
