'use strict';

// effectors/from-desktop-pick.js — Slice 2 (2026-12-17): the model-facing half
// of the OpenSky controls-layer port (MIT, see THIRD_PARTY_NOTICES.md).
//
// desktop_controls (T0): ask pc-child's controls_snapshot for a bounded list of
// the active (or given) window's clickable UIA controls and return it as a
// compact NUMBERED list — no badge overlay (operator decision 2026-12-16).
// desktop_click (T3): click one number from that list. The snapshot is a
// single-use capability: a click consumes it, and the PS side re-validates the
// window, the hit-test, the element identity and enabled state before invoking
// through ui_click's existing UIA pattern ladder.
//
// EVIDENCE. The UIA oracle returned by the ladder is the default proof: a
// confirmed state change is verified (ui-pattern-state); a confirmed:false is
// UNVERIFIED, not a success (BUG-486's Chromium false-negative is handled
// honestly this way until Slice 4). Passing `expect` runs the same OCR
// settleForChange + clickVerdict as click_at, so proof can come from the
// screen when the accessibility provider lies. With no oracle and no expect
// the call reports unverified — the invoke call accepting is not proof the
// world changed.

const pcChild = require('../../../adapters/pc-child');
const { effectorFromTool } = require('./adapter');
const evidence = require('./evidence');
const { reasonText } = require('../util/reason-text');
const model = require('./desktop-pick-model');
const snapshotRegistry = require('./desktop-snapshot');
const { settleForChange } = require('./see-and-click-settle');
const { clickVerdict } = require('./ui-target');

function ok(result) { return { ok: true, result: result }; }
function fail(reason) { return { ok: false, result: reason }; }

function requireOnline() {
  const status = pcChild.getStatus();
  if (status.state !== 'ONLINE') {
    return fail('PC automation is ' + status.state + '. ' + (status.hint || 'Cannot execute commands.'));
  }
  return null;
}

async function delegate(cmdObj) {
  const guard = requireOnline();
  if (guard) return guard;
  try {
    const resp = await pcChild.sendCommand(cmdObj);
    if (resp && resp.ok) return ok(resp.result);
    return fail(reasonText(resp && (resp.error || 'PC automation command failed.')));
  } catch (err) {
    return fail(reasonText(err));
  }
}

// BUG-488 (2026-12-18): the OCR read is scoped to the snapshot window's pid
// when one is known — an unscoped whole-desktop read can match MYTHOS's own
// HUD or another window. Mirrors cua-act-evidence's readScreenText(pid).
// LIMIT (reviewer 2026-12-19): pc-child screen_read_text resolves a pid to
// that process's MAIN window (Resolve-TargetWindow -> MainWindowHandle) — it
// has no hwnd input. A snapshot taken of a secondary window by hwnd, or a
// click whose expect appears in a NEW window/process, reads the main window
// instead and comes back honestly unverified (never false-verified: the
// baseline refusal still applies to the same scoped read).
async function readScreenText(pid) {
  const cmd = { cmd: 'screen_read_text' };
  const n = Number(pid);
  if (Number.isInteger(n) && n > 0) cmd.pid = n;
  const res = await delegate(cmd);
  if (!res.ok) return { ok: false, error: res.result };
  const r = (res.result && typeof res.result === 'object') ? res.result : {};
  // BUG-488 (release-gate code audit, 2026-12-19): screen_read_text WIDENS a
  // dead pid to the whole desktop (BUG-126: scope='screen' + note). Accepting
  // that text as the settle read would let an expect match the HUD or another
  // window and falsely verify — refuse it as unreadable instead.
  if (cmd.pid !== undefined && (r.note || r.scope === 'screen')) {
    return { ok: false, error: 'the target window could not be read — the read widened to the whole screen' + (r.note ? ' (' + String(r.note) + ')' : '') };
  }
  return { ok: true, text: String(r.text || '') };
}

async function desktop_controls(params) {
  const p = params || {};
  const cmd = { cmd: 'controls_snapshot' };
  if (p.pid !== undefined && p.pid !== null && p.pid !== '') {
    const n = Number(p.pid);
    if (!Number.isInteger(n) || n <= 0) return fail('desktop_controls: pid must be a positive integer.');
    cmd.pid = n;
  }
  if (p.hwnd !== undefined && p.hwnd !== null && p.hwnd !== '') {
    const h = Number(p.hwnd);
    if (!Number.isFinite(h) || h <= 0) return fail('desktop_controls: hwnd must be a positive number.');
    cmd.hwnd = Math.trunc(h);
  }
  const res = await delegate(cmd);
  if (!res.ok) return fail('desktop_controls: ' + res.result);

  const parsed = model.validateSnapshotResult(res.result);
  if (!parsed.ok) {
    return fail('desktop_controls: pc-child returned an unusable controls snapshot — ' + parsed.error);
  }
  const numbered = model.numberControls(parsed.snapshot.controls);
  const record = snapshotRegistry.record({
    id: parsed.snapshot.id,
    window: parsed.snapshot.window,
    controls: numbered.items,
    total: numbered.total,
    omitted: numbered.omitted,
    truncated: parsed.snapshot.truncated,
    limitedBy: parsed.snapshot.limitedBy,
    ttlMs: parsed.snapshot.ttlMs,
  });

  const out = {
    snapshot: record.id,
    window: parsed.snapshot.window,
    // index is the number the model cites to desktop_click; the token stays
    // internal (the registry holds it) so the model-facing list is compact.
    controls: numbered.items.map((it) => ({ index: it.number, role: it.role, name: it.name, rect: it.rect })),
    count: numbered.items.length,
    total: numbered.total,
    omitted: numbered.omitted,
    truncated: parsed.snapshot.truncated,
  };
  const advice = model.truncationAdvice({ snapshot: parsed.snapshot, numbered });
  if (advice) out.note = advice;
  if (!numbered.items.length) {
    out.note = (out.note ? out.note + ' ' : '') +
      'No supported controls found in that window (buttons, links, tabs, checkboxes, radio buttons, menu items). ' +
      'ui_elements, see_and_click, or cua_get_window_state may find it.';
  }
  return ok(out);
}

async function desktop_click(params) {
  const p = params || {};
  if (typeof p.snapshot !== 'string' || !p.snapshot.trim()) {
    return fail('desktop_click: snapshot is required — run desktop_controls first.');
  }
  const snapshotId = p.snapshot.trim();
  const rec = snapshotRegistry.get(snapshotId);
  if (!rec) {
    return fail('stale-snapshot: snapshot ' + snapshotId + ' is not live (it expired after ' +
      Math.round(model.SNAPSHOT_TTL_MS / 1000) + ' s, was replaced by a newer snapshot, or was already used). ' +
      'desktop_controls again gives a fresh numbered list.');
  }
  if (!Number.isInteger(p.index) || p.index < 1 || p.index > rec.controls.length) {
    return fail('index-out-of-range: ' + String(p.index) + ' is not one of the ' + rec.controls.length +
      ' numbered controls in snapshot ' + snapshotId + '. desktop_controls again gives a fresh list.');
  }
  const item = rec.controls[p.index - 1];
  const check = model.validateClickRequest(rec, { index: p.index, token: item.token });
  if (!check.ok) return fail(check.error);

  const want = (typeof p.expect === 'string' && p.expect.trim()) ? p.expect.trim() : null;
  // BUG-488: baseline and settle reads are scoped to the snapshot window pid
  // (screen_read_text resolves it to the process's main window — see the LIMIT
  // note above readScreenText).
  const targetPid = rec.window && rec.window.pid;
  const before = want ? await readScreenText(targetPid) : null;

  const cmd = {
    cmd: 'controls_click',
    snapshot: rec.id,
    index: item.index,
    token: item.token,
    pid: rec.window.pid,
    hwnd: rec.window.hwnd,
  };
  const res = await delegate(cmd);
  snapshotRegistry.consume(rec.id);
  if (!res.ok) return fail('desktop_click: ' + res.result);
  if (!res.result || typeof res.result !== 'object') {
    return fail('desktop_click: pc-child returned no usable result for the click.');
  }

  const base = Object.assign({}, res, {
    result: Object.assign({}, res.result, { snapshot: rec.id, index: p.index, name: item.name, role: item.role }),
  });

  if (want) {
    if (!before || !before.ok) {
      return evidence.unverified(base,
        'the click was delivered, but the screen could not be read beforehand, so there is nothing to compare against and I cannot confirm the effect.');
    }
    const cx = item.rect.x + item.rect.width / 2;
    const cy = item.rect.y + item.rect.height / 2;
    const settled = await settleForChange({
      read: () => readScreenText(targetPid), beforeText: before.text, expect: want,
    });
    const verdict = clickVerdict(settled.kind, want, cx, cy);
    const withAttempts = Object.assign({}, base, {
      result: Object.assign({}, base.result, { attempts: settled.attempts }),
    });
    if (verdict.verified) {
      return evidence.verifiedOk(withAttempts, { oracle: 'ocr', expected: want, observed: verdict.observed });
    }
    return evidence.unverified(withAttempts, verdict.reason);
  }

  const oracle = res.result.oracle;
  if (oracle && oracle.name) {
    const moved = 'before ' + JSON.stringify(oracle.before) + ', after ' + JSON.stringify(oracle.after);
    if (oracle.confirmed === true) {
      if (oracle.alreadySelected === true) {
        // The control was already selected before the click: the click landed
        // but nothing observable changed. The tool promises verified only when
        // the element state actually changed (and BUG-488 refused a pre-existing
        // expect for the same reason), so this is unverified, never verifiedOk.
        return evidence.unverified(base,
          'the click was delivered to control ' + p.index + ' ("' + item.name + '"), but it was already selected (' +
          oracle.name + ' says ' + moved + '), so this click changed nothing observable and is not confirmed.');
      }
      return evidence.verifiedOk(base, {
        oracle: 'ui-pattern-state',
        expected: oracle.name + ' to change',
        observed: oracle.name + ': ' + moved,
      });
    }
    if (oracle.confirmed === false) {
      return evidence.unverified(base,
        'the ' + String(res.result.mechanism || 'click') + ' call returned cleanly but the element did not change — ' +
        oracle.name + ' says ' + moved + '. The control may have a broken accessibility provider; ' +
        'pass expect with words that appear afterwards to check the screen, or see_and_click.');
    }
  }

  return evidence.unverified(base,
    'the click was delivered to control ' + p.index + ' ("' + item.name + '") but nothing here read back a state change, ' +
    'so it is not confirmed — pass expect with words that appear afterwards to prove it on screen.');
}

const TOOLS = [
  {
    name: 'desktop_controls',
    description: 'List the clickable controls (buttons, links, tabs, checkboxes, radio buttons, menu items) of the foreground window — or of pid/hwnd when given — as a compact numbered list. Returns a short-lived snapshot id and numbered controls with their roles and rectangles. desktop_click with that snapshot id and a number clicks one. The list caps at 48 controls and says so when the UIA walk stopped early. Read-only: nothing is clicked. Pass pid or hwnd (from list_windows) to inspect a specific window; clicking needs it in front — bring it forward first (focus_window) and take a fresh snapshot.',
    params: {
      pid: 'number (optional) - window process ID; omit for the active foreground window',
      hwnd: 'number (optional) - exact window handle from ui_elements/list_windows',
    },
    danger: false, desktop: true, needs_result: true, fn: desktop_controls,
  },
  {
    name: 'desktop_click',
    description: 'Click one numbered control from desktop_controls: pass the snapshot id and the control index (the number shown in the list). The snapshot is consumed by one click and expires after 20 seconds — desktop_controls again gives another click. Re-validates the window and the exact control before invoking through the UIA pattern ladder. Reports verified only when the element state actually changed or when expect proves it on screen; pass expect with literal text visible afterwards (a title, a label) to have the click checked by OCR. Without confirmed state or expect the result is unverified.',
    params: {
      snapshot: 'string - snapshot id returned by desktop_controls',
      index: 'number - the numbered control to click (1-based, from the desktop_controls list)',
      expect: 'string (optional) - literal words visible on screen afterwards, used to verify the click via OCR; a description like "video starts playing" is not checkable',
    },
    danger: true, desktop: true, fn: desktop_click,
  },
];

function registerFromDesktopPick(hub) {
  for (const tool of TOOLS) hub.register(effectorFromTool(tool));
  return { count: TOOLS.length };
}

module.exports = {
  TOOLS,
  registerFromDesktopPick,
  desktop_controls,
  desktop_click,
};
