'use strict';

// live-reasoning-strip.js — reasoning-leak stripping for Gemini Live transcripts,
// extracted from live-session.js (issue #218, 2026-12-21). live-session.js sat
// at its file-size-ratchet ceiling; the label filters and sentence peeler are a
// pure, state-free text-cleaning responsibility. live-session.js re-exports
// stripReasoningLead and REASONING_LABEL_RE, so callers and tests keep the same
// public surface.
// BUG-170: BUG-118 added a `p.thought === true` filter and deliberately did NOT
// regex-strip, on the reasoning that a "Reasoning:" prefix match is
// symptom-matching and would eat a legitimate reply that starts the same way.
// The 2026-08-07 session then leaked "Reasoning:" into the transcript three
// times with the thought flag never set — so the filter that was supposed to
// be the real fix does not fire on this model at all.
//
// This is narrower than the strip BUG-118 refused, on purpose:
//   - only at the START of a turn's assistant output (assistantText empty),
//     which is where a leaked reasoning block appears and where a real reply
//     almost never opens with a bare label;
//   - only a recognised label immediately followed by a colon;
//   - and it strips the LABEL, never the content behind it, so the worst case
//     for a false positive is a missing word, not a swallowed reply.
// Every strip is logged with its turn id, so a false positive is visible
// rather than silent.
//
// It cannot un-speak the audio. If the reasoning is inside the spoken stream
// (outputTranscription), the operator has already heard it by the time this
// runs — the escalation for that remains a thinkingConfig question in
// buildSetup(), which is not attempted here because the wire protocol is
// frozen (spine §3) and an unknown setup field risks killing voice outright.
const REASONING_LABEL_RE = /^[\s>*_#-]*(?:reasoning|thinking|thought|thoughts|chain[\s-]of[\s-]thought|internal(?:\s+monologue)?)[\s*_]*:[\s*_]*/i;

// 2026-08-12: two more leaks reached speech in a single live session, and the
// logs showed reasoningStripped: 0 on both turns — the label filter above
// never fires on this shape, because there is no bare "Reasoning:"-style
// label at all. Both leaks instead open with a third-person narration of the
// request ("The user is asking..." / "The user asked...") and, in one of
// them, a labelled correction/plan header before the real reply.
//
// The narration lead has no colon to stop at, so it consumes its own whole
// sentence rather than just a label. Self-Correction:/Correction plan: are
// colon-terminated labels like the ones above, so — same philosophy as
// REASONING_LABEL_RE — only the label itself is cut; they are found anywhere
// in the text (not anchored), matching the label BUG-118/BUG-170 already
// tolerate appearing after other reasoning content, not only at position 0.
const NARRATION_LEAD_RE = /^The user (?:is asking|asked)\b[^.?!]*[.?!]\s*/i;
// Widened 2026-08-14 against real leaked transcripts (BUGS.md — deferred
// fixtures, 2026-08-12/13 incident session): the model does not always spell
// this label the same way twice in one turn — "Self-Correction:" the first
// time, "Self-Correction during reasoning:" the second, in the SAME reply.
// The literal colon-right-after-the-word version below missed the second
// spelling entirely, so it kept reaching the operator verbatim. Still a
// labelled-header match only (bounded by requiring a colon within 60 chars),
// not a general "contains these words" search.
const SELF_CORRECTION_RE = /Self-Correction\b[^:\n]{0,60}:\s*/i;
const CORRECTION_PLAN_RE = /Correction plan:\s*/i;
// New 2026-08-14, same real-transcript evidence: "Reasoning after tool
// analysis:" / "Reasoning after tool consideration:" are the SAME class of
// labelled reasoning header as Self-Correction/Correction plan above — this
// model just varies the wording per turn. Bounded the same way.
const REASONING_AFTER_RE = /Reasoning after\b[^:\n]{0,60}:\s*/i;
// New 2026-08-14: an "Output:" header marking where the model's OWN answer
// begins is the mirror image of the labels above — everything before it is
// the model talking to itself, everything after is meant for the operator.
// Requires a preceding newline (never mid-sentence) specifically so this
// does not fire on a genuine reply that happens to discuss "output:" as a
// topic — narrower than the other three labels on purpose, since this one
// has no colon-adjacent keyword like "Correction"/"Reasoning" to anchor on.
const OUTPUT_LABEL_RE = /\n[ \t]*Output:\s*/i;

// A plan header is normally followed by its own numbered steps, and a
// narration lead is often followed by more first-person self-talk before the
// model finally addresses the operator — neither of which the labels above
// remove on their own. Peel one leading sentence at a time (a numbered step,
// or an "I ..." sentence).
//
// CRITICAL fix (2026-08-12 review): this used to stop ONLY when it found a
// sentence addressing the operator ("you") — an unbounded loop with a
// content-dependent exit. Most genuine replies never say "you" at all, so on
// real input (a numbered recipe, an opinion with no direct address, a single
// terse refusal) the loop ran off the end of the string and returned ''. The
// call sites gate on `if (onTranscript && cleanedText)`, so an empty result
// meant the reply never reached the operator — worse than the leak this
// exists to silence.
//
// The "you" check is now an OPTIMISATION on top of a hard structural bound,
// not the thing that makes this safe: this function is guaranteed to never
// return an empty/whitespace string when given a non-empty one, because it
// refuses to peel the last sentence remaining — whatever is left, once
// peeling would leave nothing behind it, is kept as-is. stripReasoningLead's
// own final check below is the second, independent layer of that guarantee.
function peelContinuationSentences(text) {
  let rest = text.replace(/^\s+/, '');
  for (;;) {
    const m = /^(\d+\.[^.?!]*[.?!]|I\b[^.?!]*[.?!])\s*/.exec(rest);
    if (!m) break;
    const remainder = rest.slice(m[0].length);
    if (!remainder.trim()) break; // hard bound: never peel the last remaining sentence
    if (/\byou\b/i.test(m[1])) break; // addresses the operator — treat this as the reply
    rest = remainder;
  }
  return rest;
}

function stripReasoningLead(text) {
  if (!text) return text;
  const str = String(text);

  // Unchanged BUG-170 behaviour: a bare label at the very start. Strips only
  // the label — the content behind it is trusted as-is, never peeled further.
  const labelStripped = str.replace(REASONING_LABEL_RE, '');
  let candidate = labelStripped;

  if (labelStripped === str) {
    // No bare label — find the LAST of the 2026-08-12/2026-08-14 markers and
    // cut everything up to it, then peel any leading plan steps/self-talk
    // that still haven't addressed the operator.
    //
    // "LAST" means the last OCCURRENCE across the whole string, not just the
    // last of the four regex TYPES — a real leaked turn (BUGS.md's
    // 2026-08-12/13 fixtures) repeated the Self-Correction header twice with
    // different wording in the same reply, and a non-global .exec() only
    // ever finds the FIRST occurrence, leaving the second one — and
    // everything after it — unstripped. lastMatchEnd scans with a global
    // flag and keeps the LAST match's end index instead.
    function lastMatchEnd(source, re) {
      const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
      let m, end = -1;
      while ((m = g.exec(source))) { end = m.index + m[0].length; if (m[0].length === 0) g.lastIndex++; }
      return end;
    }
    let lastEnd = -1;
    const narrationMatch = NARRATION_LEAD_RE.exec(str);
    if (narrationMatch) lastEnd = Math.max(lastEnd, narrationMatch[0].length);
    lastEnd = Math.max(lastEnd, lastMatchEnd(str, SELF_CORRECTION_RE));
    lastEnd = Math.max(lastEnd, lastMatchEnd(str, CORRECTION_PLAN_RE));
    lastEnd = Math.max(lastEnd, lastMatchEnd(str, REASONING_AFTER_RE));
    lastEnd = Math.max(lastEnd, lastMatchEnd(str, OUTPUT_LABEL_RE));
    candidate = lastEnd === -1 ? str : peelContinuationSentences(str.slice(lastEnd));
  }

  // CRITICAL fix (2026-08-12 review), second and independent layer of the
  // same invariant: even a single marker that happens to consume the WHOLE
  // string (e.g. the text is nothing but "Correction plan:") would otherwise
  // return ''. A false positive that eats the entire reply is worse than the
  // leak it was trying to silence, so fall back to the untouched original
  // rather than hand the caller nothing to speak.
  return candidate.trim() ? candidate : str;
}
module.exports = { stripReasoningLead, peelContinuationSentences, REASONING_LABEL_RE };
