'use strict';

// test/bug-490-typing-voice-honesty.test.js — BUG-490 (release-gate M2, 2026-12-18).
//
// THE BUG. cua_type_text was missing from both halves of the voice honesty
// layer: claim-check.js's sending.backingTools was ['ui_type', 'send_key'] and
// voice-agent.js's OUTCOME_CLAIMED_TOOLS included ui_type but not cua_type_text.
// A real cua_type_text into a compose box therefore did not back "I sent the
// text" (a false retraction), and an unverified caret-path write could be
// spoken as an outcome with no corrective brain call. browser_type sat in the
// same half-registered state in the same two sets.
//
// THE FIX. Every typing-class tool in TIER_TABLE (name contains 'type') is in
// both sets. The derived tests below fail the next half-registered write tool.
// cua_set_value is deliberately NOT here: it has no claim category of its own
// (recorded in BUG-490) and is outside the typing class.
//
// MUTATION PROBES — run 2026-12-19 (each verified applied, run alone, reverted
// byte-exact, sha256-checked):
//   (a) claim-check.js removes 'cua_type_text' from sending.backingTools -> 3 red.
//   (b) voice-agent.js removes 'cua_type_text' from OUTCOME_CLAIMED_TOOLS -> 2 red.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { CLAIM_CATEGORIES, detectUnbackedClaims } = require('../src/core/voice/claim-check');
const { TIER_TABLE } = require('../src/core/leash/tiers');
const { createVoiceAgent, _internal } = require('../src/core/voice/voice-agent');

const TYPING_TOOLS = Object.keys(TIER_TABLE).filter((name) => name.includes('type')).sort();

test('BUG-490: the typing class in TIER_TABLE is the three type-writing tools', () => {
  assert.ok(TYPING_TOOLS.includes('cua_type_text'), 'TIER_TABLE lost cua_type_text?');
  assert.ok(TYPING_TOOLS.includes('ui_type'), 'TIER_TABLE lost ui_type?');
  assert.ok(TYPING_TOOLS.length >= 3, 'TIER_TABLE lost typing tools? ' + TYPING_TOOLS.join(', '));
});

test('BUG-490: every typing-class tool in TIER_TABLE backs the sending claim', () => {
  const sending = CLAIM_CATEGORIES.find((c) => c.name === 'sending');
  assert.ok(sending, 'sending category must exist');
  const missing = TYPING_TOOLS.filter((name) => !(sending.backingTools || []).includes(name));
  assert.deepStrictEqual(missing, [],
    'typing tools missing from sending.backingTools: ' + missing.join(', '));
});

test('BUG-490: a successful cua_type_text backs "I sent the text"', () => {
  const rows = [{ tool: 'cua_type_text', ok: true, unverified: false, dispatchOk: true }];
  const claims = detectUnbackedClaims('I sent the text "Checking in, as requested" to that message box.', rows);
  assert.deepStrictEqual(claims, [], 'a real cua_type_text must back the sentence — flagging it injects a false correction');
});

test('BUG-490: an unverified (delivered) cua_type_text still backs the act itself, a failed one does not', () => {
  const delivered = detectUnbackedClaims('I sent the text "hi" to that message box.',
    [{ tool: 'cua_type_text', ok: true, unverified: true, dispatchOk: true }]);
  assert.deepStrictEqual(delivered, [], 'a delivered typing act backs the claim about the act');
  const failed = detectUnbackedClaims('I sent the text "hi" to that message box.',
    [{ tool: 'cua_type_text', ok: false, dispatchOk: false }]);
  assert.equal(failed.length, 1, 'a failed cua_type_text must not back "I sent"');
  assert.equal(failed[0].category, 'sending');
});

test('BUG-490: derived — every typing-class tool in TIER_TABLE is in OUTCOME_CLAIMED_TOOLS', () => {
  const missing = TYPING_TOOLS.filter((name) => !_internal.OUTCOME_CLAIMED_TOOLS[name]);
  assert.deepStrictEqual(missing, [],
    'an unverified typing tool outside OUTCOME_CLAIMED_TOOLS skips the corrective pass: ' + missing.join(', '));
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
