'use strict';

// ocr-text-match.js — the ONE place OCR text is compared with wanted text.
//
// BUG-471 (2026-10-06). Pure, no I/O, on purpose: it is shared by
// see-and-click-match.js (finding the label), see-and-click-settle.js (checking
// `expect`, which click_at also reaches through click-at-evidence.js) and
// ui-target.js (the wording), and it is worth testing without a screen.
//
// Measured cause (2026-09-25): screen_look read "Tyga, Ariana Grande – Zoom Zoom"
// with an en dash, the query carried a hyphen, and the matchers only trimmed +
// lower-cased, so every tier missed ("I cannot see ... on screen") seconds after
// the text had been read aloud. Derived set (gate D): every compare of OCR text
// with wanted text in src/ goes through normalizeOcrText — matchRegions' three
// tiers and settleForChange's `expect` include; click_at's own compare IS the
// settle one.
//
// Slice 3 (2026-12-17): ported the OpenSky pointing.js matching rules (MIT,
// https://github.com/saadkamal/opensky — see THIRD_PARTY_NOTICES.md):
//  1. Normalise: fold visually equivalent dash/quote families and invisibles,
//     lowercase, replace every run of NON-alphanumerics with one space, trim.
//     This is OpenSky's `clean` (`replace(/[^a-z0-9]+/g, " ")`). It treats a
//     dash as a separator, so "Zoom–Zoom" and "Zoom-Zoom" both become
//     "zoom zoom" — the deliberate 2026-12-17 change from the earlier rule that
//     kept dashes distinct. The test `bug-471-click-text-match.test.js` was
//     updated for that one case; "AB" != "A B" still holds because nothing is
//     deleted, only turned into a separator.
//  2. Label names: strip a leading "the "; accept the full phrase OR the phrase
//     minus ONE trailing button/tab/link word ("the copy link" may name "Copy
//     link" or a "Copy" link).
//  3. Reject too-short targets (< 2 characters after the trailing-word rule)
//     and targets containing non-ASCII characters that REMAIN after folding the
//     visual dash/quote families (NFKC also folds fullwidth and ligature forms).
//     So an en-dash title still matches, while a script the comparator cannot
//     safely fold is refused instead of mangled by the `[^a-z0-9]` strip. The
//     same check applies to `expect` (see expectProblem below).
//  4. Windows.Media.Ocr has NO per-word confidence (unlike WinRT OCR's words on
//     other platforms), so OpenSky's 0.78 confidence gate is not ported and no
//     OCR dependency was added.
//
// ATTACK, 2026-10-06 (core.md §11), updated 2026-12-17:
//  1. What else matches? OCR text and page titles are untrusted. Nothing is
//     deleted — punctuation becomes a separator — so "A-B" (a b) never equals
//     "AB" (ab), "Zoom Zoom" never equals "ZoomZoom", and "Dont" (dont) never
//     equals "Don't" (don t). Non-ASCII targets are refused rather than
//     silently stripped into a shorter ASCII string that could match a
//     different label.
//  2. Hide evidence? No: the callers still report the ORIGINAL text of the
//     matched region; only the comparison key is folded.
//  8. Pinned disposition: a dash and a space are equivalent separators as of
//     Slice 3 (OpenSky rule). Looser than this (deleting punctuation) would
//     start merging real distinct strings, so it is deliberately NOT done.

const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032\u02BC]/g;
const DOUBLE_QUOTES = /[\u201C-\u201F\u2033]/g;
const INVISIBLES = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

// Fold only characters that are VISUALLY the same mark to their ASCII form,
// before the lowercase/non-alphanumeric clean. Used for both the comparison key
// and the target validity check (so an en-dash target is folded, not rejected;
// an accented/CJK target still has non-ASCII left and is refused).
function foldVisualEquivalents(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .replace(INVISIBLES, '')
    .replace(DASHES, '-')
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, '"');
}

function normalizeOcrText(value) {
  return foldVisualEquivalents(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// OpenSky matchLabel's target rules. Returns { names, problem } where names is
// null when the target must be refused:
//   problem 'empty'      — nothing to look for
//   problem 'non-ascii'  — characters remain that the comparator cannot fold
//   problem 'too-short'  — < 2 characters after dropping a trailing role word
function analyzeLabelQuery(query) {
  const folded = foldVisualEquivalents(query);
  if (!folded.trim()) return { names: null, problem: 'empty' };
  if (/[^\x00-\x7f]/.test(folded)) return { names: null, problem: 'non-ascii' };
  const full = normalizeOcrText(folded).replace(/^(?:the )/, '');
  // "the copy link" may name a "Copy link" control or a "Copy" link.
  const clipped = full.replace(/ (?:button|tab|link)$/, '');
  if (clipped.length < 2) return { names: null, problem: 'too-short' };
  return { names: clipped === full ? [full] : [full, clipped], problem: null };
}

function ocrLabelNames(query) {
  return analyzeLabelQuery(query).names;
}

function ocrLabelProblem(query) {
  return analyzeLabelQuery(query).problem;
}

// An `expect` is literal on-screen text too, so it follows the same non-ASCII
// safety rule as a label target: the `[^a-z0-9]` clean would truncate "Café"
// to "caf" (including-matching "Cafeteria menu") and turn "播放" into "", so a
// string that cannot be compared is reported as not checkable rather than
// silently matched as a fragment or skipped. Returns null when comparable.
function expectProblem(expect) {
  const folded = foldVisualEquivalents(expect);
  if (!folded.trim()) return null; // absent/blank expect is the caller's normal no-expect path
  if (/[^\x00-\x7f]/.test(folded)) return 'non-ascii';
  if (!normalizeOcrText(folded)) return 'empty';
  return null;
}

// An `expect` is checked as LITERAL text on screen. Some callers pass a
// description of the outcome instead ("Video starts playing", "Playing video…")
// — nothing on a screen reads that, so it can never match, and the old wording
// ("did not appear") blamed the screen.
//
// Deliberately narrow, and it only changes WORDING, never the verdict: a
// flagged expect that IS on screen still verifies; one that is not is reported
// as "not checkable" instead of "missing". No confidence value is invented.
// Needs two or more words so a one-word label ("Loading…", "Subscribe") is never
// flagged. A bare MODAL is weaker evidence than a verb of becoming: "Will Smith"
// is a contact and "Should work" is a label, so a modal only counts from three
// words up ("the app will open", "it should show"). Known blind spot: a
// description with none of these cues is just reported as "did not appear", as
// before.
const OUTCOME_CUE = /\b(starts?|starting|begins?|appears?)\b/i;
const MODAL_CUE = /\b(should|will)\b/i;
const TRAILING_ELLIPSIS = /(\u2026|\.{3})\s*$/;

function looksLikeOutcomeDescription(expect) {
  const text = String(expect == null ? '' : expect).trim();
  if (!text) return false;
  const words = text.split(/\s+/);
  if (words.length < 2) return false;
  if (TRAILING_ELLIPSIS.test(text) || OUTCOME_CUE.test(text)) return true;
  return words.length >= 3 && MODAL_CUE.test(text);
}

// Appended to an unverified/unconfirmed reason when `expect` was not found.
function expectMissNote(expect) {
  const problem = expectProblem(expect);
  if (problem === 'non-ascii') {
    return '. Note: "' + String(expect).trim() + '" contains characters the OCR matcher cannot compare '
      + 'safely (non-ASCII after folding dashes and quotes), so it was not checkable; pass ASCII text that '
      + 'literally appears on screen, or omit expect';
  }
  if (problem === 'empty') {
    return '. Note: "' + String(expect).trim() + '" has no letters or digits the OCR matcher can compare, '
      + 'so it was not checkable; pass words that literally appear on screen, or omit expect';
  }
  if (!looksLikeOutcomeDescription(expect)) return '';
  return '. Note: "' + String(expect).trim() + '" reads like a description of what should happen, '
    + 'not text that appears on screen, so it was not checkable; pass words that are literally '
    + 'visible afterwards (a title, a button label), or omit expect';
}

// BUG-488 (2026-12-18): an `expect` whose text was ALREADY on screen before the
// action cannot prove the action caused it. Returns the comparable key when it
// is present in the baseline text, else ''. One definition shared by
// settleForChange (desktop_click / click_at / see_and_click) and
// cua-act-evidence (cua_* acts) so the rule cannot drift between the paths.
// A non-comparable expect (non-ASCII / no letters) returns '' — callers report
// it as not checkable, never silently match it.
function baselineContainsExpect(beforeText, expect) {
  const key = expectProblem(expect) ? '' : normalizeOcrText(expect);
  return (key && normalizeOcrText(beforeText).includes(key)) ? key : '';
}

module.exports = {
  normalizeOcrText,
  ocrLabelNames,
  ocrLabelProblem,
  expectProblem,
  looksLikeOutcomeDescription,
  expectMissNote,
  baselineContainsExpect,
};
