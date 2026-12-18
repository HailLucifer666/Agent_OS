'use strict';

// effectors/from-cua-pointer.js — Phase 3 (2026-12-17) of the cua-driver tool
// surface: the four pointer acts beyond `click` — double_click, right_click,
// drag and scroll (BUG-483's "scheduled next" class).
//
// WHY ITS OWN MODULE. from-cua.js sits at 783 lines against the 800-line
// ratchet in test/file-size-guard.test.js and is not an exception; four tool
// declarations plus their argument builders would have pushed it over. The
// factory takes its collaborators from from-cua.js instead of requiring the
// adapter itself: test/cua-tool-surface-expansion.test.js swaps the adapter by
// deleting from-cua.js from the require cache, so a second module holding its
// own require-time adapter binding would keep the real adapter and the mock
// would never reach these tools.
//
// EVIDENCE. Each act here returns evidence.unverified(ok(...), reason): the
// driver accepting the request proves delivery to the driver, not a changed
// world, and there is no oracle for a pointer act in this module. (Slice 4
// adds an optional expect that runs an OCR settleForChange.)
//
// ARGUMENT SCHEMA comes from `cua-driver describe <tool>` on 0.12.6, not from
// memory. pid is absent from drag/scroll's driver-required sets (they accept a
// desktop scope), but the adapter's input gate refuses every non-read tool
// without a pid — exposing a pid-less mode here would only produce a refusal
// one layer down, with a worse sentence.
//
// Fields deliberately NOT exposed: `session` (MYTHOS has no session concept),
// `from_zoom` (the driver's `zoom` tool is deferred, so no caller can produce
// the zoom image those flags refer to), `scope: 'desktop'` (pid-less; the input
// gate refuses it), and on scroll `element_index` (the driver's own schema
// documents it as a no-op on Windows) and `element_token` (not part of the
// scroll addressing contract — no consumer here).

function makeCuaPointerTools(deps) {
  var cuaDriver = deps.cuaDriver;
  var waitForReads = deps.waitForReads || function () { return Promise.resolve(); };
  var actEvidence = deps.actEvidence || { wrap: function (fn) { return fn; } };
  var evidence = deps.evidence;
  var coerceWindowId = deps.coerceWindowId;
  var windowGuidance = deps.windowGuidance;
  var fetchAndCacheWindows = deps.fetchAndCacheWindows;
  var formatWindowList = deps.formatWindowList;
  var cuaErrText = deps.cuaErrText;
  var offlineFail = deps.offlineFail;
  var requireOnline = deps.requireOnline;

  function ok(result) { return { ok: true, result: result }; }
  function fail(result) { return { ok: false, result: result }; }
  function isAbsent(v) { return v === undefined || v === null || v === ''; }
  function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }

  var DRAG_BUTTONS = ['left', 'right', 'middle'];
  var SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'];

  // Common fields every pointer act carries. `pid` is validated by each caller
  // before this runs; window_id is coerced the same way cua_click does so the
  // numeric string "854628" becomes an integer (BUG-109).
  function baseArgs(p) {
    var args = { pid: p.pid };
    if (p.window_id !== undefined && p.window_id !== null) args.window_id = coerceWindowId(p.window_id);
    if (p.delivery_mode) args.delivery_mode = p.delivery_mode;
    return args;
  }

  function missingPid(toolName) {
    return fail(toolName + ' requires pid — the window has to be identified before pointer input goes into it. ' + windowGuidance());
  }

  // double_click and right_click share one addressing contract from the
  // driver: EITHER element_index (plus window_id; element_token takes
  // precedence when both are given) OR x and y in window-local screenshot
  // pixels — never both. Validating here turns a driver round-trip into a
  // sentence the model can act on before any input is sent.
  function clickArgs(toolName, p) {
    var args = baseArgs(p);
    var hasIndex = p.element_index !== undefined && p.element_index !== null;
    var hasToken = typeof p.element_token === 'string' && p.element_token !== '';
    var hasX = p.x !== undefined && p.x !== null;
    var hasY = p.y !== undefined && p.y !== null;
    if ((hasIndex || hasToken) && (hasX || hasY)) {
      return { error: toolName + ' takes either element_index/element_token or x and y, not both.' };
    }
    if (hasIndex || hasToken) {
      if (hasIndex && !hasToken && (p.window_id === undefined || p.window_id === null)) {
        return { error: toolName + ' requires window_id when element_index is used without element_token.' };
      }
      if (hasIndex) args.element_index = p.element_index;
      if (hasToken) args.element_token = p.element_token;
      return { args: args };
    }
    if (hasX || hasY) {
      if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y)) {
        return { error: toolName + ' requires both x and y as numbers (window-local screenshot pixels).' };
      }
      args.x = p.x;
      args.y = p.y;
      return { args: args };
    }
    return { error: toolName + ' requires element_index (from cua_get_window_state, with window_id), element_token, or both x and y (window-local screenshot pixels).' };
  }

  // The driver's documented background -> foreground ladder (same shape as
  // cua_click / from-spotify.js): Chromium/Electron drop posted background
  // input, surfacing either as a background_unavailable-shaped error (0.12.6
  // words it "Background delivery is not available ... on this event kind")
  // or as an ok response whose structuredContent says verified:false.
  function backgroundUnavailable(r) {
    if (!r || r.ok) return false;
    return /background_unavailable|background delivery is not available/i.test(cuaErrText(r.result, ''));
  }
  function driverSaysUnverified(r) {
    if (!r || !r.ok || !r.result || typeof r.result !== 'object') return false;
    var sc = r.result.structuredContent;
    return !!sc && sc.verified === false;
  }

  // The one door for a pointer act's driver call: escalate once when the driver
  // refuses background delivery with a background-unavailable error (only when
  // the caller left delivery_mode at the default — an explicit 'background' is
  // respected), unwrap errors with live-window guidance, then evidence.unverified.
  // An ok response carrying structuredContent.verified:false is NOT retried —
  // that shape is only mocked for these four acts, and a retry could double-fire
  // if the driver reported it after a partial delivery. The unverified reason
  // names the foreground re-issue instead.
  async function sendPointer(driverTool, args, didWhat) {
    await waitForReads(); // BUG-439 (Slice 4): never dispatch before an in-flight window read
    var r = await cuaDriver.invoke(driverTool, args);
    if (backgroundUnavailable(r) && args.delivery_mode === undefined) {
      r = await cuaDriver.invoke(driverTool, Object.assign({}, args, { delivery_mode: 'foreground' }));
    }
    if (!r || !r.ok) {
      var guidanceWindows = await fetchAndCacheWindows();
      return fail(cuaErrText(r && r.result, 'cua-driver ' + driverTool + ' failed')
        + (guidanceWindows ? ' ' + formatWindowList(guidanceWindows) : ''));
    }
    if (driverSaysUnverified(r)) {
      return evidence.unverified(ok(r.result),
        didWhat + ' — the driver reported verified:false, so it did not confirm the input was delivered; '
        + 're-issue with delivery_mode "foreground" if the call used the default background mode');
    }
    return evidence.unverified(ok(r.result),
      didWhat + ' — the driver accepted the request, but nothing here reads back what it did');
  }

  async function cua_double_click(params) {
    if (!requireOnline()) return offlineFail();
    var p = params || {};
    if (p.pid === undefined || p.pid === null) return missingPid('cua_double_click');
    var built = clickArgs('cua_double_click', p);
    if (built.error) return fail(built.error);
    var where = built.args.element_token
      ? 'element ' + built.args.element_token
      : (built.args.element_index !== undefined
        ? 'element ' + built.args.element_index
        : '(' + built.args.x + ',' + built.args.y + ')');
    return sendPointer('double_click', built.args, 'double-clicked ' + where + ' in pid ' + p.pid);
  }

  async function cua_right_click(params) {
    if (!requireOnline()) return offlineFail();
    var p = params || {};
    if (p.pid === undefined || p.pid === null) return missingPid('cua_right_click');
    var built = clickArgs('cua_right_click', p);
    if (built.error) return fail(built.error);
    var where = built.args.element_token
      ? 'element ' + built.args.element_token
      : (built.args.element_index !== undefined
        ? 'element ' + built.args.element_index
        : '(' + built.args.x + ',' + built.args.y + ')');
    return sendPointer('right_click', built.args, 'right-clicked ' + where + ' in pid ' + p.pid);
  }

  async function cua_drag(params) {
    if (!requireOnline()) return offlineFail();
    var p = params || {};
    if (p.pid === undefined || p.pid === null) return missingPid('cua_drag');
    if (!isFiniteNumber(p.from_x) || !isFiniteNumber(p.from_y)
      || !isFiniteNumber(p.to_x) || !isFiniteNumber(p.to_y)) {
      return fail('cua_drag requires from_x, from_y, to_x and to_y as numbers (window-local screenshot pixels).');
    }
    if (!isAbsent(p.button) && DRAG_BUTTONS.indexOf(p.button) === -1) {
      return fail('cua_drag button must be "left", "right" or "middle".');
    }
    if (!isAbsent(p.duration_ms)
      && (!Number.isInteger(p.duration_ms) || p.duration_ms < 0 || p.duration_ms > 10000)) {
      return fail('cua_drag duration_ms must be an integer from 0 to 10000.');
    }
    if (!isAbsent(p.steps)
      && (!Number.isInteger(p.steps) || p.steps < 1 || p.steps > 200)) {
      return fail('cua_drag steps must be an integer from 1 to 200.');
    }
    var args = baseArgs(p);
    args.from_x = p.from_x;
    args.from_y = p.from_y;
    args.to_x = p.to_x;
    args.to_y = p.to_y;
    if (!isAbsent(p.button)) args.button = p.button;
    if (typeof p.duration_ms === 'number') args.duration_ms = p.duration_ms;
    if (typeof p.steps === 'number') args.steps = p.steps;
    return sendPointer('drag', args,
      'dragged from (' + p.from_x + ',' + p.from_y + ') to (' + p.to_x + ',' + p.to_y + ') in pid ' + p.pid);
  }

  async function cua_scroll(params) {
    if (!requireOnline()) return offlineFail();
    var p = params || {};
    if (p.pid === undefined || p.pid === null) return missingPid('cua_scroll');
    if (SCROLL_DIRECTIONS.indexOf(p.direction) === -1) {
      return fail('cua_scroll requires direction: up, down, left or right.');
    }
    if (!isAbsent(p.by) && p.by !== 'line' && p.by !== 'page') {
      return fail('cua_scroll by must be "line" or "page".');
    }
    if (!isAbsent(p.amount)
      && (!Number.isInteger(p.amount) || p.amount < 1 || p.amount > 50)) {
      return fail('cua_scroll amount must be an integer from 1 to 50.');
    }
    var hasX = p.x !== undefined && p.x !== null;
    var hasY = p.y !== undefined && p.y !== null;
    if ((hasX || hasY) && (!isFiniteNumber(p.x) || !isFiniteNumber(p.y))) {
      return fail('cua_scroll requires both x and y as numbers (window-local screenshot pixels) when either is given.');
    }
    var args = baseArgs(p);
    args.direction = p.direction;
    if (typeof p.amount === 'number') args.amount = p.amount;
    if (!isAbsent(p.by)) args.by = p.by;
    if (hasX) {
      args.x = p.x;
      args.y = p.y;
    }
    return sendPointer('scroll', args, 'scrolled ' + p.direction + ' in pid ' + p.pid);
  }

  // Params use the repo's param-spec convention: "(optional)" marks a field
  // the voice layer omits from `required`; everything else is required there
  // and presence-checked by adapter.validate().
  var TOOLS = [
    {
      name: 'cua_double_click',
      description: 'Double-click a control in a named window via the cua-driver. Address it with element_index from cua_get_window_state (with window_id, or the snapshot-scoped element_token), or with x and y in the window\'s screenshot pixels. pid is required: the window has to be identified before input goes into it. Reports unverified — nothing here reads back the effect of a double-click.',
      params: {
        pid: 'number - window process ID',
        window_id: 'string (optional) - window identifier; required by the driver when element_index is given',
        element_index: 'number (optional) - element index from cua_get_window_state',
        element_token: 'string (optional) - snapshot-scoped element handle from cua_get_window_state; carries its own window_id',
        x: 'number (optional) - window-local screenshot x coordinate; pair with y instead of element_index',
        y: 'number (optional) - window-local screenshot y coordinate; pair with x',
        delivery_mode: 'string (optional) - background (default) or foreground, for surfaces that drop posted input',
        expect: 'string (optional) - literal words visible on screen afterwards, used to verify via OCR',
      },
      danger: true, desktop: true, driver_tool: 'double_click', read_only: false, injects_input: true, fn: actEvidence.wrap(cua_double_click, 'cua_double_click'),
    },
    {
      name: 'cua_right_click',
      description: 'Right-click a control in a named window via the cua-driver. Address it with element_index from cua_get_window_state (with window_id, or the snapshot-scoped element_token), or with x and y in the window\'s screenshot pixels. pid is required: the window has to be identified before input goes into it. Reports unverified — nothing here reads back the effect of a right-click.',
      params: {
        pid: 'number - window process ID',
        window_id: 'string (optional) - window identifier; required by the driver when element_index is given',
        element_index: 'number (optional) - element index from cua_get_window_state',
        element_token: 'string (optional) - snapshot-scoped element handle from cua_get_window_state; carries its own window_id',
        x: 'number (optional) - window-local screenshot x coordinate; pair with y instead of element_index',
        y: 'number (optional) - window-local screenshot y coordinate; pair with x',
        delivery_mode: 'string (optional) - background (default) or foreground, for surfaces that drop posted input',
        expect: 'string (optional) - literal words visible on screen afterwards, used to verify via OCR',
      },
      danger: true, desktop: true, driver_tool: 'right_click', read_only: false, injects_input: true, fn: actEvidence.wrap(cua_right_click, 'cua_right_click'),
    },
    {
      name: 'cua_drag',
      description: 'Press-drag-release gesture inside one named window via the cua-driver, from (from_x, from_y) to (to_x, to_y) in window-local screenshot pixels. pid is required. Optional button (left, right, middle), duration_ms (0-10000), steps (1-200), window_id and delivery_mode. Reports unverified — nothing here reads back where the drag ended.',
      params: {
        pid: 'number - window process ID',
        from_x: 'number - drag-start x in window-local screenshot pixels',
        from_y: 'number - drag-start y in window-local screenshot pixels',
        to_x: 'number - drag-end x in window-local screenshot pixels',
        to_y: 'number - drag-end y in window-local screenshot pixels',
        window_id: 'string (optional) - window identifier',
        button: 'string (optional) - left (default), right or middle',
        duration_ms: 'number (optional) - integer 0 to 10000, default 500',
        steps: 'number (optional) - integer 1 to 200, default 20',
        delivery_mode: 'string (optional) - background (default) or foreground, for surfaces that drop posted input',
        expect: 'string (optional) - literal words visible on screen afterwards, used to verify via OCR',
      },
      danger: true, desktop: true, driver_tool: 'drag', read_only: false, injects_input: true, fn: actEvidence.wrap(cua_drag, 'cua_drag'),
    },
    {
      name: 'cua_scroll',
      description: 'Scroll the focused region of a named window via the cua-driver. direction is required: up, down, left or right. Optional amount (ticks, 1 to 50, default 3), by (line or page), x and y in window-local screenshot pixels to target a nested scroll surface in foreground mode, window_id and delivery_mode. pid is required. Reports unverified — nothing here reads back that the content moved.',
      params: {
        pid: 'number - window process ID',
        direction: 'string - up, down, left or right',
        window_id: 'string (optional) - window identifier',
        amount: 'number (optional) - integer 1 to 50, default 3',
        by: 'string (optional) - line (default) or page',
        x: 'number (optional) - window-local screenshot x coordinate of a nested scroll surface (foreground); pair with y',
        y: 'number (optional) - window-local screenshot y coordinate; pair with x',
        delivery_mode: 'string (optional) - background (default) or foreground, for surfaces that drop posted input',
        expect: 'string (optional) - literal words visible on screen afterwards, used to verify via OCR',
      },
      danger: false, desktop: true, driver_tool: 'scroll', read_only: false, injects_input: true, fn: actEvidence.wrap(cua_scroll, 'cua_scroll'),
    },
  ];

  return TOOLS;
}

module.exports = { makeCuaPointerTools };
