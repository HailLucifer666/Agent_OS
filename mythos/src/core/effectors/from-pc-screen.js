'use strict';

// effectors/from-pc-screen.js — screen-reading tools extracted from from-pc.js
// (issue #218, 2026-12-21): screen_look (screenshot + vision description,
// OCR-grounding) and screen_read_text (Windows.Media.Ocr literal text) with
// their helpers.
//
// WHY THIS MODULE. from-pc.js sat at its 1,390-line file-size-ratchet ceiling
// with one line of headroom, and this capture/OCR cluster is one cohesive
// responsibility. It keeps no state of its own: the from-pc helpers
// (ok/fail/delegate/coercePid) and the registerFromPc-installed vision runtime
// are injected by createScreenTools(), so the module stays a leaf (no
// circular require back into from-pc.js).

const { visionThink } = require('./vision-call');
const { cutEvidence } = require('../util/cut-evidence');

function createScreenTools(deps) {
  const { ok, fail, delegate, coercePid, runtime } = deps;
  // The vision description's share of the model's view of the screen (BUG-275).
  var SCREEN_DESCRIPTION_CHARS = 600;
  async function screen_look({ query }) {
    var shot = await delegate({ cmd: 'screen_look' });
    if (!shot.ok) return shot;
    // PS adapter returns { base64, width, height, format }
    var b64 = shot.result && (shot.result.image || shot.result.base64 || shot.result.png);
    if (typeof b64 !== 'string') return fail('Screenshot data not received from PC automation.');
    // Read the runtime AFTER the screenshot await — the pre-extraction closure
    // read these module vars at their use sites, so a registerFromPc() during an
    // in-flight look applies to this call too (reviewer finding, 2026-12-21).
    var rt = runtime();
    if (!rt.brain || typeof rt.brain.think !== 'function') {
      return fail('Screenshot captured but no vision brain is available to describe it.');
    }
    // The prompt states WHAT THE IMAGE IS, every time, regardless of what was
    // asked. On 2026-08-10 the model called this tool with query "What is the user
    // holding in the webcam frame?" — because camera_look was withheld from the
    // voice allowlist and this was the only pair of eyes it could reach. A vision
    // model handed a desktop screenshot and a leading question about a webcam
    // answers the question: it said "a black smartphone", then "a small dog".
    // Naming the image first is what makes that unanswerable instead of plausible.
    var SCREEN_FRAMING =
      'This image is a screenshot of the operator\'s COMPUTER SCREEN. It is not a '
      + 'webcam or camera image: it does not show the operator, their face, their '
      + 'hands, or anything they are holding. If the question asks about the '
      + 'operator or the room rather than the screen, say that this is the screen '
      + 'and you cannot see them in it. ';
    var result = await visionThink(rt.brain, {
      prompt: SCREEN_FRAMING + (query
        ? 'Question about the screen: ' + String(query).slice(0, 300)
        : 'Describe what is on this screen, briefly and concretely.'),
      b64: b64,
      source: 'screen-look',
      timeoutMs: rt.visionTimeoutMs,
      attemptTimeoutMs: rt.visionAttemptTimeoutMs,
      logger: rt.pcLogger,
      chainFor: rt.visionChainForOverride,
    });
    if (result.timedOut) {
      return fail('The vision model did not answer in time, so the screen was not read. '
        + 'Say that you could not see it; do not describe anything.');
    }
    // Wave 5 (2026-08-13): laneEmpty is the preflight failing fast — name the
    // real cause instead of the generic "offline" every other cause also sets.
    if (result.laneEmpty) return fail(result.reason || 'Vision lane is empty — cannot describe the screen.');
    if (result.offline || !result.content) return fail('Vision providers are offline — cannot describe the screen.');

    // WAVE 4 — the tool that is supposed to catch the lie was itself lying.
    //
    // 11:21:51 on 2026-07-31: screen_look returned
    //   {"description":"https://i.imgur.com/SYP5Cfi.png"}
    // a bare, almost certainly hallucinated URL. At 11:28:36, asked to confirm the
    // Notepad text, it returned a generic tutorial paragraph ("When you type text in
    // Notepad, it immediately appears...") — describing how Notepad works in general
    // rather than what was on screen, which was an EMPTY document. MYTHOS relayed
    // that as visual confirmation that the typing had worked. This function passed
    // the model's reply through with zero validation.
    //
    // OCR is the ground truth; the vision model's prose is commentary. A cheap token
    // overlap is enough to catch the two real failure modes (a URL, and generic prose
    // about the app rather than the screen) without a second model call.
    var description = String(result.content).trim();

    if (!description) {
      return fail('The vision model returned an empty description — nothing about the screen was actually observed.');
    }
    if (/^https?:\/\/\S+$/i.test(description)) {
      return fail('The vision model returned a bare URL instead of a description ("' +
        description.slice(0, 120) + '"). That is a fabrication, not an observation of your screen.');
    }

    // OCR the screen for ground truth. This is a second capture a few hundred ms
    // later, not the same frame — a deliberate simplification, and the window for
    // the screen to change materially is small. It never blocks: no OCR language
    // pack is a legitimate degrade, and then there is simply nothing to check against.
    var ocrText = '';
    var ocrLines = [];
    try {
      var ocr = await delegate({ cmd: 'screen_read_text' });
      if (ocr.ok && ocr.result && typeof ocr.result.text === 'string') {
        ocrText = ocr.result.text;
        ocrLines = ocrText.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
      }
    } catch (_) { /* OCR is best-effort ground truth, never a hard dependency */ }

    var ocrTokens = tokenSet(ocrText);
    var descTokens = tokenSet(description);
    var grounded = false;

    // Only meaningful when the screen actually HAS readable text. A screen that is
    // all imagery gives OCR nothing, and then overlap proves nothing either way.
    if (ocrTokens.size >= 5) {
      var shared = 0;
      descTokens.forEach(function (t) { if (ocrTokens.has(t)) shared++; });
      grounded = shared > 0;
      if (!grounded && descTokens.size >= 5) {
        return fail('The vision description does not match the screen. OCR reads ' + ocrTokens.size +
          ' words from the display and the description shares none of them, which is what a generic ' +
          'or invented answer looks like. Raw reply: "' + description.slice(0, 200) + '"');
      }
    }

    // BUG-275 (2026-09-23): 600 is what the model sees and what the vault keeps; a
    // plain slice ended mid-sentence, so both held half a fact. See cut-evidence.js.
    var shown = cutEvidence(description, SCREEN_DESCRIPTION_CHARS);
    return ok({
      description: shown.text,
      descriptionTruncated: shown.truncated,
      // Literal screen text, so the voice layer can quote what is actually there
      // instead of paraphrasing a model's guess about it.
      ocrSample: ocrLines.slice(0, 12),
      ocrLineCount: ocrLines.length,
      grounded: grounded,
    });
  }

  // Words of 4+ characters, lowercased. Long enough to be meaningful, short enough
  // that a real description of a text-bearing screen will share several.
  function tokenSet(s) {
    var out = new Set();
    String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').forEach(function (w) {
      if (w.length >= 4) out.add(w);
    });
    return out;
  }

  // BUG-108 — optional window scoping for the whole OCR path.
  //
  // Handle-ScreenReadText used to capture the entire desktop, always. Asked to
  // click something on a YouTube results page, MYTHOS OCR'd MYTHOS itself
  // ("MYTHOS | File Edit View | Window | Help | Voice: …") and matched inside its
  // own window. Passing a pid now scopes the capture to that window's rectangle;
  // passing nothing keeps the full-desktop read exactly as it was, because that
  // one has callers (screen_look's OCR grounding, from-app-reply.js, the Electron
  // OCR hotkey).
  //
  // COORDINATE CONTRACT — the part that is easy to get silently wrong.
  // Windows.Media.Ocr reports word boxes relative to the BITMAP it was handed, so
  // a window-scoped capture comes back with WINDOW-relative boxes while click_at
  // consumes screen-absolute ones. The PowerShell side therefore leaves the boxes
  // relative to the capture and reports that rectangle's top-left as `origin`
  // ((0,0) for a full-desktop capture, which is why that path is unchanged);
  // toAbsoluteRegions() below is the ONE place origin is added back on. Everything
  // downstream — matchRegions, centreOf, click_at, the coordinates quoted back to
  // the operator — therefore stays in the single screen-absolute space it has
  // always assumed. Offset it twice, or not at all, and a window-scoped click
  // lands somewhere else on screen while the OCR text match still looks perfect.
  function screenReadCmd(target) {
    const cmdObj = { cmd: 'screen_read_text' };
    // Same coercion every other pid in this file gets: the planning LLM sometimes
    // emits a placeholder string, which must count as "no target" rather than
    // reaching PowerShell's Get-Process -Id as garbage.
    const targetPid = coercePid(target && target.pid);
    if (targetPid) cmdObj.pid = targetPid;
    return cmdObj;
  }

  function toAbsoluteRegions(result) {
    const regions = (result && Array.isArray(result.regions)) ? result.regions : null;
    if (!regions) return null;
    const origin = (result && result.origin) || null;
    const ox = origin && typeof origin.x === 'number' ? origin.x : 0;
    const oy = origin && typeof origin.y === 'number' ? origin.y : 0;
    // A full-desktop capture (and any older adapter that reports no origin at all)
    // is already absolute — return the same array so the result shape is untouched.
    if (!ox && !oy) return regions;
    return regions.map(function (r) {
      return Object.assign({}, r, { x: r.x + ox, y: r.y + oy });
    });
  }

  // §7.1 (step 5, desktop gaps) — real screen OCR via Windows.Media.Ocr
  // (ps-automation.ps1's Handle-ScreenReadText, through the existing
  // Await-WinRTOperation helper). No caption/vision-model round trip like
  // screen_look — this returns literal recognized text. Honest degrade: no
  // OCR language pack installed -> ok:false with the real reason, never an
  // empty string presented as "no text on screen".
  async function screen_read_text(args) {
    const res = await delegate(screenReadCmd(args));
    if (!res.ok) return res;
    const result = res.result || {};
    const regions = toAbsoluteRegions(result);
    const shaped = (!regions || regions === result.regions)
      ? result
      : Object.assign({}, result, { regions: regions });
    // BUG-126: the adapter sets `note` only when the requested PID was gone and
    // the read widened to the whole screen. The OCR itself succeeded, so this is
    // not a failure — but it answered a WIDER question than the one asked, and a
    // bare ok would let the model report a whole-screen read as a read of the
    // window. unverified + the adapter's own sentence is exactly the evidence
    // contract's case for "it ran, say what could not be confirmed".
    if (shaped.note) {
      return { ok: true, unverified: true, reason: String(shaped.note), result: shaped };
    }
    if (shaped === result) return res;
    return ok(shaped);
  }
  return { screen_look, screen_read_text, screenReadCmd, toAbsoluteRegions };
}

module.exports = { createScreenTools };
