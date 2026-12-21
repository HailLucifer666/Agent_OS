'use strict';

// Pure OCR-hit matcher + geometry for see_and_click, extracted from
// from-pc.js (file-size-ratchet ceiling; BUG-349 needed the room).
//
// Slice 3 (2026-12-17): matching rules adapted from OpenSky pointing.js
// (MIT, https://github.com/saadkamal/opensky — see THIRD_PARTY_NOTICES.md).
// Progressively looser so an exact full OCR line always beats a prefix or a
// coincidental substring — "Mou" must not win over "Mousumi" when both are
// present, and an exact "Watch video" button must win over "Watch video later".
//
// Windows.Media.Ocr has no per-word confidence, so OpenSky's word-level 0.78
// gate is not portable without a new OCR dependency (deliberately not added).
// OpenSky requires exactly one line match; MYTHOS's see_and_click enforces that
// at the effector layer — it refuses >1 hit and lists them, and the caller can
// resolve an ambiguity explicitly with `occurrence` (BUG-099's contract).

const { normalizeOcrText, ocrLabelNames, ocrLabelProblem } = require('./ocr-text-match.js');

function matchRegions(regions, query) {
  const names = ocrLabelNames(query); // null for empty / too-short / non-ASCII targets
  if (!names) return [];
  const full = names[0];
  const usable = (regions || []).filter((r) =>
    r && typeof r.x === 'number' && typeof r.y === 'number' &&
    r.width > 0 && r.height > 0 && String(r.text || '').trim());
  const norm = (r) => normalizeOcrText(r.text);

  // 1. Full OCR line exact match (OpenSky's rule; regions are line-level boxes
  //    from screen_read_text). The accepted names include the query minus a
  //    trailing button/tab/link word, and the leading "the" is stripped.
  //    Full-phrase exact hits win over clipped bare-label hits: "the copy link"
  //    must pick "Copy link" over a separate "Copy".
  const fullExact = usable.filter((r) => norm(r) === full);
  if (fullExact.length) return fullExact;
  const exact = usable.filter((r) => names.includes(norm(r)));
  if (exact.length) return exact;
  // 2. Prefix/includes use the FULL phrase only. A clipped trailing-role stem
  //    ("watch video" from "Watch video button") must not turn a looser tier
  //    into a wrong-target match on a different line ("Watch video later").
  const startsWith = usable.filter((r) => norm(r).startsWith(full));
  if (startsWith.length) return startsWith;
  return usable.filter((r) => norm(r).includes(full));
}

// Refusal wording for a target the OpenSky rules reject outright — fail loud
// with the reason instead of claiming the text is not on screen. Returns null
// when the query is valid (so the caller keeps its normal miss message).
function labelMissReason(query) {
  const problem = ocrLabelProblem(query);
  if (!problem) return null;
  const want = String(query == null ? '' : query).trim();
  if (problem === 'empty') return 'Nothing was clicked: the label is empty.';
  if (problem === 'too-short') {
    return 'Nothing was clicked: "' + want + '" is too short to target safely '
      + '(at least 2 letters or digits are needed after dropping a trailing button/tab/link word).';
  }
  return 'Nothing was clicked: "' + want + '" contains characters the OCR matcher cannot compare '
    + 'safely (only ASCII letters and digits, after folding dashes, quotes and other visually '
    + 'equivalent Unicode forms, are supported).';
}

function centreOf(r) {
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
}

module.exports = { matchRegions, centreOf, labelMissReason };
