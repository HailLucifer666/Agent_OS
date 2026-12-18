'use strict';

// effectors/from-cua.js — exposes the cua-driver (native Rust CUA binary,
// trycua/cua project) as general brain tools, complementing from-pc.js.
//
// WHY THIS EXISTS alongside from-pc.js. pc-child's `ui_click` matches UIA
// elements by name substring (findPlayControl filters name.indexOf('play')).
// Chromium/CEF-rendered apps (Spotify desktop, Electron, YouTube in a browser
// tab) expose no named UIA leaf element for their buttons, so pc-child's match
// returns null and the click never lands. cua-driver instead UIA-hit-tests the
// exact pixel and invokes whatever control sits there (InvokePattern), which
// succeeds even when the element has no matching name — the documented reason
// it exists (adapters/cua-driver/index.js header). This module gives the brain
// that Chromium-capable click path as first-class tools, not just the private
// helper from-spotify.js used to drive Spotify's play button.
//
// OFFLINE HONESTY: cua-driver is optional (the binary may be absent on a given
// machine). Every tool checks getStatus().state === 'ONLINE' and returns a
// clear { ok:false } with the adapter's hint instead of fabricating success.
// The brain can then fall back to from-pc.js's ui_click/click_at.

const { effectorFromTool } = require('./adapter');
const cuaDriver = require('../../../adapters/cua-driver');
const { reasonText } = require('../util/reason-text');
const evidence = require('./evidence');
const { makeCuaPointerTools } = require('./from-cua-pointer');
const readLatch = require('./cua-read-latch'); // BUG-439 (Slice 4): acts wait for in-flight reads
const cuaActs = require('./cua-act-evidence').createCuaActEvidence({ evidence: evidence }); // Slice 4: expect + honest evidence
// Bound at module scope so every refusal below can carry `remedy: remedy(...)`
// in the literal shape BUG-425's ratchet looks for (test/remedy-prose-ratchet).
const remedy = evidence.remedy;

function ok(result) { return { ok: true, result: result }; }
function fail(result) { return { ok: false, result: result }; }

// cua-driver failures observed live 2026-08-02: the driver returns MCP-shaped
// errors ({ content:[{type:'text', text:'...'}], isError:true }), and passing
// that object straight to fail() means the model literally reads back
// "[object Object]" (confirmed twice in one operator session). Unwrap to the
// driver's own text before it ever reaches fail().
function cuaErrText(result, fallback) {
  if (result === null || result === undefined) return fallback || 'unknown cua-driver error';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) {
    var texts = result.content
      .filter(function (c) { return c && c.type === 'text' && typeof c.text === 'string'; })
      .map(function (c) { return c.text; });
    if (texts.length) return texts.join(' ').slice(0, 300);
  }
  // BUG-443 (2026-09-18): both were String(), so a structured error or message
  // rendered as the literal "[object Object]" — the same defect the ticket was
  // filed for, in a second private normalizer. reasonText() handles the object
  // case and the empty-object case that would otherwise trail off mid-sentence.
  if (result.error) return reasonText(result.error);
  if (result.message) return reasonText(result.message);
  try {
    var s = JSON.stringify(result);
    return s ? s.slice(0, 300) : (fallback || 'unknown cua-driver error');
  } catch (_) {
    return fallback || 'unknown cua-driver error';
  }
}

// BUG-109 (audit 2026-08-05): the model passed window_id:"854628" (a numeric
// string) and cua-driver answered "Missing required integer field window_id"
// -- the truthy-string check below let it through untyped instead of taking
// the pid-resolution path meant for a missing window_id. Coerce ONLY a
// clean numeric string to a real number; an opaque non-numeric id (e.g. the
// 'w-1234' ids cua-window-state-resolution.test.js exercises) is a valid id,
// not a malformed integer, and is left untouched rather than nulled out.
function coerceWindowId(raw) {
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    var n = Number.parseInt(raw, 10);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

function offlineFail() {
  var st = cuaDriver.getStatus();
  return fail('cua-driver is ' + st.state + (st.hint ? ' — ' + st.hint : '') + '. Use ui_click/click_at from pc-child instead, or install cua-driver (see BUGS.md).');
}

// Require ONLINE for every cua_* tool — a silent no-op when offline would be
// the exact "reported success it didn't earn" failure this codebase rejects.
function requireOnline() {
  return cuaDriver.getStatus().state === 'ONLINE';
}

var cua_list_windows = readLatch.wrap(async function () {
  if (!requireOnline()) return offlineFail();
  var r = await cuaDriver.invoke('list_windows', {});
  if (!r || !r.ok) return fail(cuaErrText(r && r.result, 'cua-driver list_windows failed'));
  return ok(r.result);
});

// bring_to_front takes a window identifier. cua-driver accepts {pid} or
// {window_id}; from-spotify.js passes both (pid + window_id from list_windows),
// so forward whatever the brain provides.
async function cua_bring_to_front(params) {
  if (!requireOnline()) return offlineFail();
  await readLatch.wait();
  var p = params || {};
  var r = await cuaDriver.invoke('bring_to_front', { pid: p.pid, window_id: coerceWindowId(p.window_id) });
  if (!r || !r.ok) return fail(cuaErrText(r && r.result, 'cua-driver bring_to_front failed'));
  return ok(r.result);
}

// DEFECT (observed live 2026-08-02): cua_get_window_state forwarded {pid,
// window_id} straight to the driver, which answers "Missing required integer
// field window_id" — but the brain only ever holds a pid (from launch_app /
// list_windows), never a window_id, so the tool failed 100% of the time.
// Resolve window_id from pid via the same cua_list_windows path this file
// already exposes, rather than adding a new driver call shape.
var SEE_AND_CLICK_HINT = ' If this keeps failing, use see_and_click — it finds a control by its on-screen text and clicks it, with no window_id or element path needed.';

// Live session 2026-08-12: pid 1738 matched no live process, and the fabricated
// window_id "artifact-window-1738" (numbers borrowed from the same bogus pid)
// matched no live window either. Both failures just said "not found" -- nothing
// the model could act on. The follow-up call then omitted pid entirely, which
// the FIRST error had explicitly required, and that "missing pid" error said
// only "missing pid", dropping the live-pid guidance the first error had
// already surfaced.
//
// Fix: every "target not found" / "target missing" failure below names the
// live windows (pid + title) so the model can pick a real one, capped at
// WINDOW_LIST_CAP so a machine with hundreds of windows never dumps them all
// into the model's context. lastKnownWindows is a module-level cache of the
// most recent live-window snapshot (from any cua_list_windows call, direct or
// internal) specifically so that guidance survives into a LATER call's error
// even when that later call is a local validation failure with no driver call
// of its own to fetch a fresh list from.
var WINDOW_LIST_CAP = 10;
var lastKnownWindows = null;

function formatWindowList(windows) {
  var list = windows || [];
  if (!list.length) return 'No live windows were found.';
  var shown = list.slice(0, WINDOW_LIST_CAP);
  var text = shown.map(function (w) { return 'pid ' + w.pid + ' ("' + (w.title || '') + '")'; }).join(', ');
  var extra = list.length - shown.length;
  return 'Live windows: ' + text + (extra > 0 ? (', +' + extra + ' more') : '') + '.';
}

// Guidance for a LOCAL validation failure (no driver call happened this time) --
// falls back to whatever live-window snapshot a previous call already cached,
// rather than silently dropping the guidance a prior error surfaced.
function windowGuidance() {
  if (lastKnownWindows && lastKnownWindows.length) return formatWindowList(lastKnownWindows);
  return 'Call cua_list_windows to see what is currently open.';
}

async function fetchAndCacheWindows() {
  var lw = await cua_list_windows();
  if (!lw.ok) return null;
  var sc = (lw.result && typeof lw.result === 'object' && lw.result.structuredContent) || {};
  var windows = sc.windows || [];
  lastKnownWindows = windows;
  return windows;
}

async function resolveWindowIdForPid(pid) {
  var lw = await cua_list_windows();
  if (!lw.ok) {
    return { ok: false, errText: cuaErrText(lw.result, 'cua-driver list_windows failed') };
  }
  var sc = (lw.result && typeof lw.result === 'object' && lw.result.structuredContent) || {};
  var windows = sc.windows || [];
  lastKnownWindows = windows;
  var candidates = windows.filter(function (w) { return w && Number(w.pid) === Number(pid); });
  if (!candidates.length) return { ok: true, window: null, windows: windows };
  // list_windows only ever returns top-level windows (see file header), so
  // there is no separate visible/top-level flag to prefer on — the tie-break
  // that remains is a non-empty title, per the recorded incident.
  var withTitle = candidates.filter(function (w) { return w.title; });
  return { ok: true, window: withTitle[0] || candidates[0], windows: windows };
}

// get_window_state returns the UIA accessibility tree as structured elements —
// the Chromium-capable equivalent of pc-child's ui_elements. The brain uses it
// to find an element_index for cua_click when no named element matches.
var cua_get_window_state = readLatch.wrap(async function (params) {
  if (!requireOnline()) return offlineFail();
  var p = params || {};
  var windowId = coerceWindowId(p.window_id);
  var resolvedWindows = null; // reused for failure-message guidance so a failed call never fetches list_windows twice

  if (!windowId && p.pid !== undefined && p.pid !== null) {
    var resolved = await resolveWindowIdForPid(p.pid);
    if (!resolved.ok) {
      return fail('cua_get_window_state: could not resolve a window for pid ' + p.pid +
        ' — ' + resolved.errText + '.' + SEE_AND_CLICK_HINT);
    }
    if (!resolved.window) {
      return fail('cua_get_window_state: no cua window found for pid ' + p.pid + '.' + SEE_AND_CLICK_HINT +
        ' ' + formatWindowList(resolved.windows));
    }
    windowId = resolved.window.window_id;
    resolvedWindows = resolved.windows;
  }

  if ((windowId === undefined || windowId === null) && (p.pid === undefined || p.pid === null)) {
    return fail('cua_get_window_state requires pid or window_id to identify which window to read. ' + windowGuidance());
  }

  var r = await cuaDriver.invoke('get_window_state', { pid: p.pid, window_id: windowId });
  if (!r || !r.ok) {
    var guidanceWindows = resolvedWindows || await fetchAndCacheWindows();
    return fail(cuaErrText(r && r.result, 'cua-driver get_window_state failed') + SEE_AND_CLICK_HINT +
      (guidanceWindows ? ' ' + formatWindowList(guidanceWindows) : ''));
  }
  return ok(r.result);
});

// Live session 2026-08-12: cua_click({pid: 2736, element_index: 10}) fired
// twice and hit "What's New" both times, after the operator said the first
// click was wrong — the model just retried the exact same args. Guard against
// that by remembering the resolved label of the last click at a given
// (pid/window, element_index) and refusing an identical repeat unless a fresh
// resolve shows the index now maps to something else (UI moved on).
//
// Cache lives module-level, keyed by pid (falling back to window_id when no
// pid is given) plus element_index — deliberately not per-turn, since this
// effector has no visibility into turn boundaries. Bounded by a simple FIFO
// size cap (CLICK_LABEL_CACHE_MAX) rather than any close/turn-based eviction,
// per the "keep it simple" guidance — a size cap alone is enough to stop
// unbounded growth across a long-running session.
var CLICK_LABEL_CACHE_MAX = 200;
var clickLabelCache = new Map(); // key -> label (string) | null

function clickCacheKey(p) {
  var winPart = (p.pid !== undefined && p.pid !== null)
    ? ('pid:' + p.pid)
    : ('wid:' + coerceWindowId(p.window_id));
  return winPart + ':idx:' + p.element_index;
}

function cacheClickLabel(key, label) {
  if (!clickLabelCache.has(key) && clickLabelCache.size >= CLICK_LABEL_CACHE_MAX) {
    var oldestKey = clickLabelCache.keys().next().value;
    clickLabelCache.delete(oldestKey);
  }
  clickLabelCache.set(key, label);
}

// Re-reads the live element tree via the same pid/window_id resolution
// cua_get_window_state already does, and returns the label currently at
// element_index (or null if nothing resolves there anymore).
async function resolveClickedLabel(p) {
  var stateRes = await cua_get_window_state({ pid: p.pid, window_id: p.window_id });
  // BUG-439: `errText` and `found` added so the stale-index path below can say
  // WHY the refresh failed and whether the index still exists at all. Callers
  // that only read ok/label are unchanged.
  if (!stateRes.ok) return { ok: false, found: false, label: null, errText: String(stateRes.result || '') };
  var sc = (stateRes.result && typeof stateRes.result === 'object' && stateRes.result.structuredContent) || {};
  var elements = sc.elements || [];
  var match = elements.filter(function (e) { return e && Number(e.element_index) === Number(p.element_index); })[0];
  if (!match) return { ok: true, found: false, label: null };
  var label = match.label !== undefined ? match.label : match.name;
  return { ok: true, found: true, label: label === undefined ? null : label };
}

// BUG-439 (2026-09-11 11:12Z, attended session). cua_click failed twice with
// the driver's text "Element 100 not in cache for hwnd=329782. Call
// get_window_state first." The model HAD called cua_get_window_state — 3 s
// earlier, in a separate Live batch, and that call took 14.3 s — so the click
// went out 11.4 s before the tree it depended on landed. Nothing orders calls
// across batches, and the driver's advice is unactionable from the model's
// side (it did, and cannot know when the result arrives).
//
// So on this shape cua_click refreshes the window state ONCE itself and then
// FAILS with what element_index resolves to now. The refresh warms the driver's
// cache, so the model's next cua_click with the same index needs no separate
// cua_get_window_state. It does NOT click again by itself: after a refresh,
// index N may be a different control, and cua-driver's index-stability
// contract is documented nowhere in this repo — without it no automatic retry
// is safe (2026-09-16 review). The model decides, with the fresh label in front
// of it. The foreground-escalation retry is skipped for this shape: a stale
// index is deterministic, and the incident's second click hit the same wall.
//
// ponytail: string match — the driver has no error code (adapters/cua-driver
// returns MCP {content, isError}); the regex is the only handle it gives us.
var STALE_INDEX_RE = /not in cache/i;
function staleIndexText(r) {
  if (!r || r.ok || r.timedOut) return null;
  var text = cuaErrText(r.result, '');
  return STALE_INDEX_RE.test(text) ? text : null;
}

//
// Each refusal carries the next call as a structured `remedy` (BUG-425) beside
// the prose (src/core/CLAUDE.md "Refusals": the message is the channel the
// model reads, the structure is what it can copy without re-typing arguments).
async function refreshAfterStaleIndex(p, driverText) {
  var fresh = await resolveClickedLabel(p);
  var where = {};
  if (p.pid !== undefined && p.pid !== null) where.pid = p.pid;
  if (p.window_id !== undefined && p.window_id !== null) where.window_id = p.window_id;
  var head = 'cua_click: element_index ' + p.element_index + ' was stale — the driver said "' + driverText + '". This click was NOT made. ';
  if (!fresh.ok) {
    return { ok: false, result: head + 'The window state refresh also failed: ' + (fresh.errText || 'unknown cua-driver error') +
      ' Call cua_get_window_state yourself, then cua_click with an element_index from that tree.', remedy: remedy('cua_get_window_state', where, 'the refresh inside cua_click failed; read the tree yourself before clicking again') };
  }
  if (!fresh.found) {
    return { ok: false, result: head + 'The window state has been refreshed: no element ' + p.element_index +
      ' exists in the refreshed tree. Call cua_get_window_state and pick a new element_index from it.', remedy: remedy('cua_get_window_state', where, 'element_index ' + p.element_index + ' no longer exists; pick a new one from the fresh tree') };
  }
  var label = fresh.label === null ? '' : String(fresh.label);
  return { ok: false, result: head + 'The window state has been refreshed and is now cached: element_index ' + p.element_index +
    ' now resolves to "' + label + '". If that is the control you meant, call cua_click again with the same arguments; otherwise call cua_get_window_state and pick a new element_index.', remedy: remedy('cua_click', Object.assign({ element_index: p.element_index }, where), 'the driver cache is warm now; element_index ' + p.element_index + ' resolves to "' + label + '" — call again only if that is the control you meant') };
}

// Element-addressed click — the load-bearing tool. element_index points into
// the tree cua_get_window_state returns. delivery_mode:'foreground' escalates a
// background click to a foreground one if the first attempt didn't land (mirrors
// from-spotify.js's two-attempt pattern at from-spotify.js:267-276).
async function cua_click(params) {
  if (!requireOnline()) return offlineFail();
  await readLatch.wait(); // BUG-439: never dispatch before an in-flight window read
  var p = params || {};
  if (p.element_index === undefined && p.element_index !== null) {
    return fail('cua_click requires element_index (from cua_get_window_state). For a raw coordinate click use click_at instead.');
  }
  if ((p.pid === undefined || p.pid === null) && !p.window_id) {
    return fail('cua_click requires pid or window_id to identify which window to click in. ' + windowGuidance());
  }

  var key = clickCacheKey(p);
  if (clickLabelCache.has(key)) {
    var cachedLabel = clickLabelCache.get(key);
    var resolved = await resolveClickedLabel(p);
    if (resolved.ok && resolved.label !== null && resolved.label === cachedLabel) {
      return fail('cua_click refused: element_index ' + p.element_index + ' still resolves to "' + cachedLabel +
        '" — the same control your previous click already hit there. Re-check cua_get_window_state and pick a different element_index.');
    }
    // Label changed (or could not be resolved) — not the same wrong click. Let it through
    // and refresh the cache so the NEXT repeat compares against current reality.
    cacheClickLabel(key, resolved.ok ? resolved.label : cachedLabel);
  }

  var clickArgs = { pid: p.pid, window_id: coerceWindowId(p.window_id), element_index: p.element_index };
  var r = await cuaDriver.invoke('click', clickArgs);
  // BUG-354: NOT on a timeout. The escalation was written for Chromium dropping a
  // background click, which the driver reports fast and structured
  // (background_unavailable). A 15-second silence is a different animal: the first
  // click may still be executing inside the wedged driver, so a second one is a
  // guaranteed double-fire rather than a recovery. `timedOut` is how the adapter
  // tells the two apart - before it existed both arrived as a bare ok:false and
  // this line answered a timeout by clicking again.
  // BUG-439: a stale-index refusal skips this escalation too — see
  // refreshAfterStaleIndex above for why a second click is the wrong answer.
  if ((!r || !r.ok) && !(r && r.timedOut) && !staleIndexText(r) && p.foreground !== false) {
    // Retry in foreground delivery mode — Chromium sometimes drops background clicks.
    r = await cuaDriver.invoke('click', Object.assign({}, clickArgs, { delivery_mode: 'foreground' }));
  }
  var stale = staleIndexText(r);
  if (stale) return refreshAfterStaleIndex(p, stale);
  if (!r || !r.ok) {
    var guidanceWindows = await fetchAndCacheWindows();
    return fail(cuaErrText(r && r.result, 'cua-driver click failed') + (guidanceWindows ? ' ' + formatWindowList(guidanceWindows) : ''));
  }

  // First time this key has ever been clicked — seed the cache once so a
  // future repeat has a real label to compare against.
  if (!clickLabelCache.has(key)) {
    var seeded = await resolveClickedLabel(p);
    cacheClickLabel(key, seeded.ok ? seeded.label : null);
  }
  return ok(r.result);
}

// ===========================================================================
// PHASE 1 — READ-ONLY (2026-11-10). No physical effect: a mistake in this block
// reads the wrong window, it never clicks or types into one. All three are T0.
//
// Costs measured live against driver 0.12.6 on this machine, 2026-11-10:
//   get_accessibility_tree   0.06 s
//   health_report            0.30 s
//   list_apps                3.81 s   <- the one to warn about
// list_apps enumerates installed-but-not-running apps alongside the running
// ones, which is where the 3.8 s goes. It still fits inside COMMAND_TIMEOUT_MS
// (15 s) with room to spare, so the BUG-354 timeout budget is untouched — but a
// caller that only needs the windows should use cua_list_windows (1.1 s) and a
// caller that needs one app's tree should use cua_get_window_state.
// ===========================================================================

async function cua_list_apps() {
  if (!requireOnline()) return offlineFail();
  var r = await cuaDriver.invoke('list_apps', {});
  if (!r || !r.ok) return fail(cuaErrText(r && r.result, 'cua-driver list_apps failed'));
  return ok(r.result);
}

// The driver's own end-to-end diagnostics. Worth having as a tool rather than a
// note in a doc: when desktop automation misbehaves the first question is
// "is the driver healthy or is my call wrong", and this answers it in 0.3 s
// instead of the model guessing at a retry.
async function cua_health_report() {
  if (!requireOnline()) return offlineFail();
  var r = await cuaDriver.invoke('health_report', {});
  if (!r || !r.ok) return fail(cuaErrText(r && r.result, 'cua-driver health_report failed'));
  return ok(r.result);
}

// Desktop-wide inventory: every process and every on-screen window the driver
// can see. Distinct from cua_list_windows, which returns only top-level windows
// with the identifiers the other tools address — this one is the "what is even
// running" view, and it is the cheap one (0.06 s).
async function cua_get_accessibility_tree() {
  if (!requireOnline()) return offlineFail();
  var r = await cuaDriver.invoke('get_accessibility_tree', {});
  if (!r || !r.ok) return fail(cuaErrText(r && r.result, 'cua-driver get_accessibility_tree failed'));
  return ok(r.result);
}

// ===========================================================================
// PHASE 2 — SEMANTIC ACTS (2026-11-10). These change the world.
//
// THE EVIDENCE RULE (see evidence.js's header). "The driver accepted the call"
// is not "the world changed" — that is the BUG-397 / ui_type class this repo
// has paid for three times. Each tool below either reads its effect back from
// the window or says `unverified` out loud. None returns a bare ok:true.
// ===========================================================================

// The read-back oracle for a ValuePattern write. Needs pid + window_id +
// element_index: without all three we cannot say WHICH element to re-read, and
// guessing is how a write gets "verified" against the wrong control.
//
// LIMIT, STATED RATHER THAN HIDDEN: this re-reads a FRESH snapshot, and element
// indices are snapshot-scoped (each element carries element_token
// "s0004:0" = snapshot_id:index). If the tree was re-indexed between the write
// and the read, index N may now address a different control. So a MISMATCH IS
// NOT REPORTED AS A FAILURE — it comes back unverified with both strings,
// because "the write failed" and "the element moved" are different claims and
// this oracle cannot tell them apart. A MATCH is still real evidence: the value
// we just wrote is present in the window, which is what was asked for.
// VALUE FIRST, LABEL ONLY AS A FALLBACK (measured 2026-11-10, driver 0.12.6).
// The driver's elements carry BOTH `label` and `value`, and they answer
// different questions: `label` is the control's name ("scratchbox"), `value` is
// its content. An earlier revision compared `label` alone. It happened to agree
// on a WinForms/WinUI Edit after a SetValue, so it passed against that one
// control while reading the wrong field on every ComboBox and list, where the
// label stays the control's name forever. Measured on a real Edit before and
// after a write: label "scratchbox" -> "PROBE_ONE_ALPHA", value absent ->
// "PROBE_ONE_ALPHA". Ask for the value; fall back to the label only when the
// driver reports no value at all.
async function readBackValue(p) {
  var stateRes = await cua_get_window_state({ pid: p.pid, window_id: p.window_id });
  if (!stateRes.ok) return { ok: false, errText: String(stateRes.result || '') };
  var sc = (stateRes.result && stateRes.result.structuredContent) || {};
  var elements = sc.elements || [];
  var match = elements.filter(function (e) {
    return e && Number(e.element_index) === Number(p.element_index);
  })[0];
  if (!match) return { ok: true, found: false };
  // MEASURED 2026-11-10, and it is why `hasValue` exists rather than a
  // label fallback. The driver OMITS `value` entirely for an empty control, so
  // after `set_value(pid, value:"")` the element came back as
  // {label:"t"} — "t" being the textarea's id attribute. Comparing the label to
  // the empty string reported a MISMATCH for a write that had worked: an
  // honest-looking failure with the wrong cause. "The content is not observable"
  // and "the content is different" are different claims, so they are now
  // different branches.
  var hasValue = match.value !== undefined && match.value !== null;
  return {
    ok: true,
    found: true,
    hasValue: hasValue,
    value: hasValue ? match.value : null,
    label: match.label === undefined ? null : match.label,
  };
}

function canReadBack(p) {
  return p.pid !== undefined && p.pid !== null
    && p.window_id !== undefined && p.window_id !== null
    && p.element_index !== undefined && p.element_index !== null;
}

async function evidenceForWrite(res, p, wanted, what) {
  if (!canReadBack(p)) {
    return evidence.unverified(res, what + ' — the driver accepted it, but nothing reads back what landed. '
      + 'Pass pid, window_id AND element_index to get a read-back.');
  }
  var rb = await readBackValue(p);
  if (!rb.ok) {
    return evidence.unverified(res, what + ' — the driver accepted it, but the read-back failed: '
      + (rb.errText || 'unknown cua-driver error'));
  }
  if (!rb.found) {
    return evidence.unverified(res, what + ' — the driver accepted it, but element ' + p.element_index
      + ' is not in the refreshed tree, so nothing could be read back.');
  }
  if (!rb.hasValue) {
    // No value reported at all: the label is the control's NAME (an id, a
    // programmatic name), never its content — so it cannot stand in for one.
    return evidence.unverified(res, what + ' — the driver accepted it, but reports no value for element '
      + p.element_index + ' (its label is ' + JSON.stringify(rb.label === null ? '' : String(rb.label))
      + ', which is the control\'s name, not its content), so the write cannot be confirmed.');
  }
  var observed = rb.value === null ? '' : String(rb.value);
  if (observed === String(wanted)) {
    return evidence.verifiedOk(res, {
      oracle: 'read-back',
      expected: String(wanted),
      observed: 'element ' + p.element_index + ' now reads ' + JSON.stringify(observed),
    });
  }
  // A mismatch carries a structured remedy: the next call is "re-read the
  // window", and the model should not have to re-type pid/window_id to make it.
  // Attached with Object.assign rather than folded into evidence.unverified,
  // which takes a reason string and nothing else — the evidence contract is
  // deliberately not widened for this.
  var where = {};
  if (p.pid !== undefined && p.pid !== null) where.pid = p.pid;
  if (p.window_id !== undefined && p.window_id !== null) where.window_id = p.window_id;
  return Object.assign(
    evidence.unverified(res, what + ' — the driver accepted it, but element ' + p.element_index
      + ' reads ' + JSON.stringify(observed) + ' rather than ' + JSON.stringify(String(wanted))
      + '. The write may not have landed, or the tree was re-indexed between the write and the read.'
      + ' Re-read the window and look before trying again.'),
    { remedy: remedy('cua_get_window_state', where, 'the tree may have been re-indexed between the write and the read') });
}

// set_value writes through UIA's ValuePattern — no focus change, no keystrokes.
// Addressed by element_index or element_token, so its blast radius is one
// control rather than "whatever holds the caret" (that is cua_type_text's
// problem).
//
// TIER 3, NOT 2 — and the plan this was built from said 2. Its own reasoning
// was "same class as ui_type but narrower", but ui_type is T3, and so is every
// other value-write in TIER_TABLE (browser_type, browser_fill_form,
// browser_select_option). The repo already decided this class. Narrower aim
// makes a write better targeted, not safer — the same argument TIER_TABLE makes
// about see_and_click at T3.
async function cua_set_value(params) {
  if (!requireOnline()) return offlineFail();
  await readLatch.wait();
  var p = params || {};
  if (p.pid === undefined || p.pid === null) {
    return fail('cua_set_value requires pid — the write is addressed to one window. ' + windowGuidance());
  }
  if (p.value === undefined || p.value === null) {
    return fail('cua_set_value requires value (a string; pass "" to clear the control).');
  }
  var args = { pid: p.pid, value: String(p.value) };
  if (p.window_id !== undefined && p.window_id !== null) args.window_id = coerceWindowId(p.window_id);
  if (p.element_index !== undefined && p.element_index !== null) args.element_index = p.element_index;
  if (p.element_token) args.element_token = p.element_token;

  var r = await cuaDriver.invoke('set_value', args);
  if (!r || !r.ok) {
    var guidanceWindows = await fetchAndCacheWindows();
    return fail(cuaErrText(r && r.result, 'cua-driver set_value failed')
      + (guidanceWindows ? ' ' + formatWindowList(guidanceWindows) : ''));
  }
  var where = p.element_index !== undefined && p.element_index !== null
    ? 'element ' + p.element_index : 'the element_token target';
  return evidenceForWrite(ok(r.result), p, p.value,
    'set ' + where + ' to ' + JSON.stringify(String(p.value)));
}

// press_key delivers through PostMessage(WM_KEYDOWN/WM_KEYUP) to the pid's
// window — it does not need focus, and it does not go to whatever happens to be
// frontmost. Mirrors send_key's contract, including its tier (2) and its
// honesty: a keystroke has no oracle for what it DID, so this returns unverified
// in the same words send_key uses.
//
// PID IS REQUIRED HERE, AND THAT IS NOT THIS FILE'S RULE. adapters/cua-driver's
// inputGate refuses any non-read tool that cannot name its window, because the
// window has to be identified (MYTHOS's own, a command window, an unknown one)
// before input goes into it. The driver would happily resolve a pid-less key to
// "the pid's first visible window"; the gate will not, so accepting a pid-less
// call here would only produce a refusal one layer down. Failing locally says
// the same thing sooner and names the reason.
//
// It deliberately does NOT mirror send_key's "ctrl+n" combo string. The driver
// takes `key` and `modifiers` as separate fields, so a combo is refused WITH the
// exact call shape to use instead of being silently reinterpreted — silent
// argument rewriting is how a caller presses something it never asked for.
var CUA_NAMED_KEYS = ['return', 'tab', 'escape', 'up', 'down', 'left', 'right', 'space',
  'delete', 'home', 'end', 'pageup', 'pagedown',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'];
var CUA_MODIFIERS = ['ctrl', 'shift', 'alt', 'win'];

// Returns { text } for a plain refusal, or { text, remedy } where a specific
// corrected call exists. The combo case used to return the corrected arguments
// as JSON inside the prose, which is exactly the "copy the shape out of a
// sentence" pattern BUG-425's ratchet exists to stop — the arguments are now
// carried structurally, so the model cannot transpose them.
function cuaKeyProblem(raw) {
  var k = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
  if (!k) return { text: 'key is required' };
  if (k.indexOf('+') !== -1) {
    var parts = k.split('+').map(function (s) { return s.trim(); }).filter(Boolean);
    var base = parts.pop();
    return {
      text: 'cua_press_key takes one key plus a separate modifiers array, so a "'
        + String(raw) + '" string is refused rather than reinterpreted.',
      remedy: remedy('cua_press_key', { key: base, modifiers: parts },
        'press ' + String(raw) + ' as one key plus modifiers'),
    };
  }
  if (CUA_NAMED_KEYS.indexOf(k) !== -1) return null;
  if (/^[a-z0-9]$/.test(k)) return null;
  return { text: 'unknown key ' + JSON.stringify(String(raw)) + ' — valid: ' + CUA_NAMED_KEYS.join(', ')
    + ', or a single letter or digit.' };
}

async function cua_press_key(params) {
  if (!requireOnline()) return offlineFail();
  await readLatch.wait();
  var p = params || {};
  if (p.pid === undefined || p.pid === null) {
    return {
      ok: false,
      result: 'cua_press_key requires pid — the window has to be identified before a key goes into it. '
        + windowGuidance(),
      remedy: remedy('send_key', { key: String(p.key === undefined || p.key === null ? '' : p.key) },
        'press a key in whatever is focused, when there is no window to name'),
    };
  }
  var problem = cuaKeyProblem(p.key);
  if (problem) {
    var refused = fail(problem.text);
    return problem.remedy ? Object.assign(refused, { remedy: problem.remedy }) : refused;
  }

  var args = { key: String(p.key).trim().toLowerCase(), pid: p.pid };
  if (p.window_id !== undefined && p.window_id !== null) args.window_id = coerceWindowId(p.window_id);
  if (p.element_index !== undefined && p.element_index !== null) args.element_index = p.element_index;
  if (p.element_token) args.element_token = p.element_token;
  if (p.delivery_mode) args.delivery_mode = p.delivery_mode;
  if (Array.isArray(p.modifiers) && p.modifiers.length) {
    var mods = p.modifiers.map(function (m) { return String(m).toLowerCase(); });
    var bad = mods.filter(function (m) { return CUA_MODIFIERS.indexOf(m) === -1; });
    if (bad.length) {
      return fail('unknown modifier ' + JSON.stringify(bad[0]) + ' — valid: ' + CUA_MODIFIERS.join(', ') + '.');
    }
    args.modifiers = mods;
  }

  var r = await cuaDriver.invoke('press_key', args);
  if (!r || !r.ok) {
    var guidanceWindows = await fetchAndCacheWindows();
    return fail(cuaErrText(r && r.result, 'cua-driver press_key failed')
      + (guidanceWindows ? ' ' + formatWindowList(guidanceWindows) : ''));
  }
  return evidence.unverified(ok(r.result),
    'pressed ' + args.key + (args.modifiers ? ' with ' + args.modifiers.join('+') : '')
    + ' - the keystroke was delivered to pid ' + p.pid
    + ', but nothing here reads back what it did');
}

// type_text is the SendInput-class one. Its own description says the pid-less
// form targets "the focused window", which is exactly the class of action that
// typed into the wrong app before — from-pc.js's ui_type ladder exists for it.
// So pid is required: the adapter's inputGate will not let a non-read tool run
// without one anyway (it has to identify the window first), and a pid-less
// type_text is precisely the "whatever has the caret" call ui_type already
// covers with a read-back ladder and foreground repair.
//
// NO SELF-WINDOW CHECK HERE, DELIBERATELY. from-pc.js carries SELF_WINDOW_RE
// because its typing never passes a gate that knows whose window it is. This
// one does: inputGate refuses w.kind === 'own' before the driver is ever asked,
// with a message naming MYTHOS's own window. A second check here would be a
// second source of truth for the same rule, and the weaker of the two — it would
// only consult the cached window snapshot, so it could pass a call the gate then
// refuses, reading as coverage that is not there.
async function cua_type_text(params) {
  if (!requireOnline()) return offlineFail();
  await readLatch.wait();
  var p = params || {};
  if (typeof p.text !== 'string' || p.text === '') {
    return {
      ok: false,
      result: 'cua_type_text requires text (a non-empty string). To empty a control, cua_set_value takes value "".',
      remedy: remedy('cua_set_value', { pid: p.pid, value: '' },
        'clear the control rather than typing into it'),
    };
  }
  if (p.pid === undefined || p.pid === null) {
    return {
      ok: false,
      result: 'cua_type_text requires pid — the window has to be identified before characters go into it. '
        + windowGuidance(),
      remedy: remedy('ui_type', { text: p.text },
        'type into whatever is focused, when there is no window to name'),
    };
  }

  var args = { text: p.text, pid: p.pid };
  if (p.window_id !== undefined && p.window_id !== null) args.window_id = coerceWindowId(p.window_id);
  if (p.element_index !== undefined && p.element_index !== null) args.element_index = p.element_index;
  if (p.element_token) args.element_token = p.element_token;
  if (p.delivery_mode) args.delivery_mode = p.delivery_mode;
  if (typeof p.delay_ms === 'number') args.delay_ms = p.delay_ms;

  var r = await cuaDriver.invoke('type_text', args);
  if (!r || !r.ok) {
    var guidanceWindows = await fetchAndCacheWindows();
    return fail(cuaErrText(r && r.result, 'cua-driver type_text failed')
      + (guidanceWindows ? ' ' + formatWindowList(guidanceWindows) : ''));
  }

  // PREFLIGHT P5 — ASK WHETHER THE WRITE CAN RETURN IT (measured 2026-11-10,
  // driver 0.12.6). type_text ALREADY verifies. With an element_index the driver
  // re-reads that element by handle and returns structuredContent
  // {verify:"confirmed", verified:true, path:"ax"}; on the caret path it returns
  // {verify:"unreadable", verified:false, escalation:{recommended:"foreground"}}.
  // The driver's read-back is therefore the oracle, and our own extra tree walk
  // was a second route to a WORSE answer: measured live, a confirmed
  // ValuePattern write APPENDED to the field, so an equality comparison against
  // the requested text reported a successful write as unverified. Two routes,
  // one answer — the driver's (FIX-PROTOCOL STAGE 4.8).
  var sc = (r.result && typeof r.result === 'object' && r.result.structuredContent) || {};
  if (sc.verify === 'confirmed') {
    return evidence.verifiedOk(ok(r.result), {
      oracle: 'read-back',
      expected: String(p.text),
      observed: 'the driver re-read element ' + p.element_index + ' by handle after the write: verify=confirmed (path='
        + (sc.path || 'unknown') + ', characters=' + (sc.characters === undefined ? '?' : sc.characters) + ')',
    });
  }
  if (sc.verify) {
    return evidence.unverified(ok(r.result),
      'typed ' + JSON.stringify(p.text) + ' into pid ' + p.pid + ' via ' + (sc.path || 'the driver')
      + ' — the driver could not confirm it (verify=' + sc.verify
      + (sc.escalation && sc.escalation.reason ? '; ' + sc.escalation.reason : '') + ')');
  }
  // A driver too old to report `verify` at all: fall back to our own read-back,
  // which is strictly weaker and says so through the same contract.
  if (canReadBack(p)) {
    return evidenceForWrite(ok(r.result), p, p.text,
      'typed ' + JSON.stringify(p.text) + ' into element ' + p.element_index);
  }
  return evidence.unverified(ok(r.result),
    'typed ' + JSON.stringify(p.text) + ' into pid ' + p.pid
    + ' - the driver accepted the characters, but nothing here reads back where they landed');
}

// Phase 3 (2026-12-17) pointer acts live in their own module to keep this file
// under the 800-line ratchet; the factory receives its collaborators from here
// so the mocked-adapter require seam in the tests reaches them. Named
// `makeCuaPointerTools` (not build*/create*Tools) on purpose: sync-test-count's
// effector discovery calls every build*Tools/create* export as a factory, which
// would double-count these four on top of the copy already in TOOLS below.
var POINTER_TOOLS = makeCuaPointerTools({
  cuaDriver: cuaDriver,
  waitForReads: readLatch.wait,
  actEvidence: cuaActs,
  evidence: evidence,
  coerceWindowId: coerceWindowId,
  windowGuidance: windowGuidance,
  fetchAndCacheWindows: fetchAndCacheWindows,
  formatWindowList: formatWindowList,
  cuaErrText: cuaErrText,
  offlineFail: offlineFail,
  requireOnline: requireOnline,
});

const TOOLS = [
  { name: 'cua_list_windows', description: 'List all open windows via the cua-driver (native CUA binary). Use this instead of list_windows when you will follow with cua_click — the window identifiers it returns are what cua_click needs. Offline if cua-driver is not installed (falls back to list_windows).', params: {}, danger: false, driver_tool: 'list_windows', read_only: true, injects_input: false, desktop: true, fn: cua_list_windows, needs_result: true },
  { name: 'cua_bring_to_front', description: 'Bring a window to the foreground via the cua-driver. Pass pid or window_id from cua_list_windows. Use when a Chromium/Electron app needs foreground focus before a cua_click (background clicks are dropped by Chromium).', params: { pid: 'number (optional) - window process ID', window_id: 'string (optional) - window identifier' }, danger: false, driver_tool: 'bring_to_front', read_only: false, injects_input: false, desktop: true, fn: cua_bring_to_front },
  { name: 'cua_get_window_state', description: 'Read the UI Automation tree of a window via the cua-driver, returning structured elements with element_index values. Use this to find the element_index for cua_click when pc-child ui_elements returns no usable named element (common for Chromium/CEF/Electron apps like Spotify desktop, YouTube web, Electron overlays).', params: { pid: 'number (optional) - window process ID', window_id: 'string (optional) - window identifier' }, danger: false, driver_tool: 'get_window_state', read_only: true, injects_input: false, desktop: true, fn: cua_get_window_state, needs_result: true },
  { name: 'cua_click', description: 'Click a UI element by element_index via the cua-driver. This is the Chromium-capable click: it UIA-hit-tests the exact pixel and invokes the control there, succeeding where pc-child ui_click (name-substring match) fails on apps that expose no named UIA leaf (Spotify, YouTube web, Electron panels). Get element_index from cua_get_window_state. NEVER invent element_index.', params: { element_index: 'number - element index from cua_get_window_state', pid: 'number (optional) - window process ID', window_id: 'string (optional) - window identifier', expect: 'string (optional) - literal words visible on screen afterwards, used to verify the click via OCR' }, danger: true, driver_tool: 'click', read_only: false, injects_input: true, desktop: true, fn: cuaActs.wrap(cua_click, 'cua_click') },

  // ---- Phase 1 (2026-11-10): read-only ----
  { name: 'cua_list_apps', description: 'List every Windows app the cua-driver can see — running AND installed-but-not-running — with per-app state. Answers "is this app installed, or already running?" before deciding to launch it or attach to it. This is the SLOW cua read (measured 3.8 s, versus 1.1 s for cua_list_windows and 0.06 s for cua_get_accessibility_tree): when only the open windows matter, cua_list_windows is the cheaper answer.', params: {}, danger: false, driver_tool: 'list_apps', read_only: true, injects_input: false, desktop: true, fn: cua_list_apps, needs_result: true },
  { name: 'cua_health_report', description: 'Ask the cua-driver for its own end-to-end health report (driver version, platform, schema version, and a list of named checks with pass/fail). The first thing to reach for when desktop automation misbehaves — it separates "the driver is unhealthy" from "my call was wrong" in about 0.3 s, instead of guessing at a retry.', params: {}, danger: false, driver_tool: 'health_report', read_only: true, injects_input: false, desktop: true, fn: cua_health_report, needs_result: true },
  { name: 'cua_get_accessibility_tree', description: 'Return the cua-driver\'s desktop-wide inventory: every process and every on-screen window it can see. The cheapest cua read (0.06 s). Answers "what is running / what is on screen at all"; cua_list_windows carries the window identifiers the other cua tools address, and cua_get_window_state carries one window\'s UIA tree.', params: {}, danger: false, driver_tool: 'get_accessibility_tree', read_only: true, injects_input: false, desktop: true, fn: cua_get_accessibility_tree, needs_result: true },

  // ---- Phase 2 (2026-11-10): semantic acts ----
  { name: 'cua_set_value', description: 'Set the value of a UI Automation control through its ValuePattern — no focus change and no keystrokes, so it works on a window that is behind another one. Addressed by element_index (or element_token) from cua_get_window_state. Pass pid, window_id AND element_index together and the write is READ BACK and verified; pass only pid+value and it returns unverified, because nothing can say which control changed. To clear a field pass value "".', params: { pid: 'number - window process ID', value: 'string - the new value ("" clears the control)', window_id: 'string (optional) - window identifier; required by the driver when element_index is used', element_index: 'number (optional) - element index from cua_get_window_state; needed for a read-back', element_token: 'string (optional) - snapshot-scoped element handle from cua_get_window_state, carries its own window_id', expect: 'string (optional) - literal words visible on screen afterwards, used to verify via OCR' }, danger: true, driver_tool: 'set_value', read_only: false, injects_input: false, desktop: true, fn: cuaActs.wrap(cua_set_value, 'cua_set_value') },
  { name: 'cua_press_key', description: 'Press one key, delivered straight to the target pid\'s window via PostMessage — it does not need focus and does not go to whatever is frontmost. pid is required: the window has to be identified before a key goes into it, so "press escape in whatever is focused" belongs to send_key, the pid-less form. For a combination pass key and modifiers separately: {key:"n", modifiers:["ctrl"]}. A "ctrl+n" string is refused with a structured remedy rather than reinterpreted. The keystroke is reported unverified: nothing reads back what a key did.', params: { key: 'string - one key: return, tab, escape, up, down, left, right, space, delete, home, end, pageup, pagedown, f1-f12, or a single letter or digit', pid: 'number - window process ID', window_id: 'string (optional) - window identifier', modifiers: 'array (optional) - held during the press: ctrl, shift, alt, win', element_index: 'number (optional) - focus this UIA element first', delivery_mode: 'string (optional) - background (default) or foreground, for surfaces that drop posted keys', expect: 'string (optional) - literal words visible on screen afterwards, used to verify via OCR' }, danger: true, driver_tool: 'press_key', read_only: false, injects_input: true, desktop: true, fn: cuaActs.wrap(cua_press_key, 'cua_press_key') },
  { name: 'cua_type_text', description: 'Type text into a NAMED window via the cua-driver. pid is required — the window has to be identified before characters go into it, and "type into whatever is focused" belongs to ui_type, which carries a read-back ladder. With element_index the driver writes through ValuePattern, so the text is read back and verified; without it the characters are posted at the caret and the result comes back unverified. Refuses MYTHOS\'s own window and command windows through the adapter\'s input gate.', params: { text: 'string - the text to insert', pid: 'number - window process ID', window_id: 'string (optional) - window identifier', element_index: 'number (optional) - element index from cua_get_window_state; enables the verified ValuePattern path', element_token: 'string (optional) - snapshot-scoped element handle from cua_get_window_state', delivery_mode: 'string (optional) - background (default) or foreground, for surfaces that drop posted characters', delay_ms: 'number (optional) - milliseconds between characters, default 30', expect: 'string (optional) - literal words visible on screen afterwards, used to verify via OCR' }, danger: true, driver_tool: 'type_text', read_only: false, injects_input: true, desktop: true, fn: cuaActs.wrap(cua_type_text, 'cua_type_text') },

  // ---- Phase 3 (2026-12-17): pointer acts (from-cua-pointer.js) ----
  ...POINTER_TOOLS,
];

function registerFromCua(hub) {
  for (var i = 0; i < TOOLS.length; i++) {
    hub.register(effectorFromTool(TOOLS[i]));
  }
  return { count: TOOLS.length };
}

module.exports = {
  registerFromCua,
  TOOLS,
};
