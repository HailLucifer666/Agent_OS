'use strict';

// test/bug-490-typing-voice-honesty.test.js — BUG-490 (release-gate M2, 2026-12-18).
//
// THE BUG. cua_type_text was missing from both halves of the voice honesty
// layer: claim-check.js's sending.backingTools was ['ui_type', 'send_key'] and
// voice-agent.js's OUTCOME_CLAIMED_TOOLS included ui_type but not cua_type_text.
// A real cua_type_text into a compose box therefore did not back "I sent the
// text" (a false retraction), and an unverified caret-path write could be
// spoken as an outcome with no corrective brain call.
//
// THE FIX. Every value-write tool in TIER_TABLE is in both sets. Reviewer
// finding 2026-12-19: the first draft derived the class by `name.includes('type')`
// and missed browser_fill_form and cua_set_value — the same value-into-control
// siblings (tiers.js groups all five as value-writes) that still flagged "I sent
// the text hi to that box." as unbacked. The class is now derived by the three
// write verbs this repo's tool names use (type / fill_form / set_value), the
// same naming-convention derivation as the clicking category's *click* guard;
// non-control writes (browser_select_option, clipboard_write, write_file,
// write_note) are pinned OUT. cua_set_value's own description confirms it can
// return unverified without a read-back, so it belongs in OUTCOME_CLAIMED_TOOLS.
//
// MUTATION PROBES — run 2026-12-19 (each verified applied, run alone, reverted
// byte-exact, sha256-checked):
//   (a) claim-check.js removes 'cua_type_text' from sending.backingTools -> 2 red
//       (the derived value-write test + the per-tool backing test; was 3 red
//       before the real-wire fixture fix below — code-audit re-audit LOW).
//   (b) voice-agent.js removes 'cua_type_text' from OUTCOME_CLAIMED_TOOLS -> 2 red.
//   (c) claim-check.js removes 'browser_fill_form' from sending.backingTools ->
//       reds the derived value-write test + the per-tool backing test.
//   (d) voice-agent.js removes 'cua_set_value' from OUTCOME_CLAIMED_TOOLS ->
//       reds the derived OUTCOME_CLAIMED_TOOLS test.
//   (e) fixture-shape probe (release-gate code audit 2026-12-19): restoring the
//       old {ok:true, unverified:true} fixture made the suite pass on a row
//       shape live-tool-adapter never emits; the test now pins the real wire
//       shape and ui_type parity.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { CLAIM_CATEGORIES, detectUnbackedClaims } = require('../src/core/voice/claim-check');
const { TIER_TABLE } = require('../src/core/leash/tiers');
const { createVoiceAgent, _internal } = require('../src/core/voice/voice-agent');

// Value-write class derived from TIER_TABLE by the repo's three write verbs —
// not a hand-typed list (gate D). See header: a `type` substring missed two.
const WRITE_VERB_RE = /(?:^|_)(?:type|fill_form|set_value)(?:_|$)/;
const VALUE_WRITE_TOOLS = Object.keys(TIER_TABLE).filter((name) => WRITE_VERB_RE.test(name)).sort();
const EXCLUDED_NON_CONTROL_WRITES = ['browser_select_option', 'clipboard_write', 'write_file', 'write_note'];

test('BUG-490: the value-write class in TIER_TABLE is the five text-into-control tools', () => {
  for (const tool of ['ui_type', 'cua_type_text', 'browser_type', 'browser_fill_form', 'cua_set_value']) {
    assert.ok(VALUE_WRITE_TOOLS.includes(tool), tool + ' must be in the value-write class; got ' + VALUE_WRITE_TOOLS.join(', '));
  }
  assert.ok(VALUE_WRITE_TOOLS.length >= 5, 'TIER_TABLE lost value-write tools? ' + VALUE_WRITE_TOOLS.join(', '));
});

test('BUG-490: every value-write tool in TIER_TABLE backs the sending claim', () => {
  const sending = CLAIM_CATEGORIES.find((c) => c.name === 'sending');
  assert.ok(sending, 'sending category must exist');
  const missing = VALUE_WRITE_TOOLS.filter((name) => !(sending.backingTools || []).includes(name));
  assert.deepStrictEqual(missing, [],
    'value-write tools missing from sending.backingTools: ' + missing.join(', '));
});

test('BUG-490: non-control writes stay OUT of the sending backing set', () => {
  const sending = CLAIM_CATEGORIES.find((c) => c.name === 'sending');
  for (const tool of EXCLUDED_NON_CONTROL_WRITES) {
    assert.ok(!(sending.backingTools || []).includes(tool),
      tool + ' does not put text into the focused control and must not back "I sent the text"');
  }
});

test('BUG-490: a successful value-write backs "I sent the text"', () => {
  for (const tool of VALUE_WRITE_TOOLS) {
    const rows = [{ tool, ok: true, unverified: false, dispatchOk: true }];
    const claims = detectUnbackedClaims('I sent the text "Checking in, as requested" to that message box.', rows);
    assert.deepStrictEqual(claims, [], 'a real ' + tool + ' must back the sentence — flagging it injects a false correction');
  }
});

test('BUG-490: only a PROVEN value-write backs "I sent the text"; the real-wire unverified row is not proof', () => {
  // Release-gate code audit finding (2026-12-19, HIGH, fixed): the first draft
  // asserted a delivered-unverified row backs the claim using
  // {ok:true, unverified:true} — a shape live-tool-adapter evaluateOutcome never
  // emits (a real unverified row is {ok:false, unverified:true, dispatchOk:true}).
  // claim-backing.js STRENGTH rule: an effect claim ("I sent the text") needs a
  // PROVEN row (ok:true); a delivered-but-unverified row backs act claims
  // ("I clicked") only. ui_type behaves identically (parity assertion), and the
  // unverified result is handled by OUTCOME_CLAIMED_TOOLS -> the corrective pass
  // (the test at the bottom of this file).
  const realWireUnverified = { tool: 'cua_type_text', ok: false, unverified: true, dispatchOk: true };
  const unverifiedClaim = detectUnbackedClaims('I sent the text "hi" to that message box.', [realWireUnverified]);
  assert.equal(unverifiedClaim.length, 1, 'an unverified row is not proof the text was sent (STRENGTH rule)');
  assert.equal(unverifiedClaim[0].category, 'sending');
  const uiTypeUnverified = detectUnbackedClaims('I sent the text "hi" to that message box.',
    [{ tool: 'ui_type', ok: false, unverified: true, dispatchOk: true }]);
  assert.equal(uiTypeUnverified.length, 1, 'parity: ui_type has the same STRENGTH rule; do not diverge the two typing tools');
  const failed = detectUnbackedClaims('I sent the text "hi" to that message box.',
    [{ tool: 'cua_type_text', ok: false, dispatchOk: false }]);
  assert.equal(failed.length, 1, 'a failed cua_type_text must not back "I sent"');
  assert.equal(failed[0].category, 'sending');
});

test('BUG-490: derived — every value-write tool in TIER_TABLE is in OUTCOME_CLAIMED_TOOLS', () => {
  const missing = VALUE_WRITE_TOOLS.filter((name) => !_internal.OUTCOME_CLAIMED_TOOLS[name]);
  assert.deepStrictEqual(missing, [],
    'an unverified value-write tool outside OUTCOME_CLAIMED_TOOLS skips the corrective pass: ' + missing.join(', '));
});

describe('BUG-490 — unverified cua_type_text triggers the corrective pass', () => {
  test('an unverified cua_type_text is not spoken as an outcome', async () => {
    const reason = 'the driver accepted the request, but nothing here reads back what it did';
    const firstReply = {
      say: 'Typing it now.',
      actions: [{ tool: 'cua_type_text', args: { pid: 55, text: 'hello' } }],
      needs_result: false,
    };
    const correctiveReply = { say: 'I typed hello into the box.', actions: [], needs_result: false };
    let calls = 0;
    const brain = {
      think: async ({ messages }) => {
        const isCorrective = String(messages[0].content || '').includes('CORRECTIVE PASS');
        calls += 1;
        const reply = isCorrective ? correctiveReply : firstReply;
        return { content: JSON.stringify(reply), parsed: reply, offline: false };
      },
    };
    const leash = { check: () => ({ allow: true, requireConfirm: false, tier: 0 }) };
    const dispatch = async () => ({ ok: true, unverified: true, reason, result: {} });
    const hub = {
      catalog: () => [{
        name: 'cua_type_text', description: 'type text into the focused control',
        params: { pid: 'number', text: 'string' },
      }],
    };
    const agent = createVoiceAgent({ brain, leash, dispatch, bus: { emit: () => {} }, config: {}, hub });
    const result = await agent.handleUtterance({ text: 'type hello into the box', ctx: {} });

    assert.equal(calls, 2, 'an unverified cua_type_text must force the corrective brain call');
    assert.doesNotMatch(result.say, /^Typing it now\.$/, 'the first claim is not spoken unqualified');
    assert.equal(result.say, correctiveReply.say, 'the corrective reply is what reaches the operator');
  });
});
