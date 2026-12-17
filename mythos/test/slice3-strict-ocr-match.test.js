'use strict';

// test/slice3-strict-ocr-match.test.js — Slice 3 of the desktop/CUA parity plan
// (2026-12-17): the OpenSky pointing.js label-matching rules, ported into
// ocr-text-match.js / see-and-click-match.js, and the 2026-09-25 BUG-471
// scenario as a regression suite.
//
// OpenSky rules ported (MIT — see THIRD_PARTY_NOTICES.md):
//   1. Normalise: lowercase, every non-alphanumeric run -> one space, trim.
//   2. Target names: strip a leading "the "; accept the full phrase OR the
//      phrase minus a trailing button/tab/link word.
//   3. Reject too-short targets (< 2 chars after the trailing-word rule) and
//      targets with non-ASCII characters that remain after folding the visual
//      dash/quote families (those fold to ASCII, so an en-dash title still
//      matches; a script OCR cannot compare is refused rather than mangled).
//   4. Match a FULL OCR line first; fall back to normalised prefix, then
//      includes. Exact beats looser tiers.
//   5. Exactly one line must match, or the caller must resolve it explicitly.
//      MYTHOS keeps its occurrence contract: see_and_click refuses >1 hit and
//      lists them; occurrence picks one.
//   6. Windows.Media.Ocr has no per-word confidence, so OpenSky's 0.78 word
//      gate is NOT ported and adds no OCR dependency.
//
// Mutation probes — run 2026-12-17 on this branch (each applied as one exact
// replacement, sha256-verified applied and restored byte-exact, named test red;
// results in .cache/desktop-audit-2026-12-16/slice3-mutation-results.json):
//   O-a normaliser punctuation -> '' (delete) instead of space -> 7 reds incl. normalize cases
//   O-b leading "the" strip disabled                           -> reds "strips a leading \"the\""
//   O-c trailing button/tab/link rule disabled                 -> reds role-suffix cases
//   O-d too-short rejection disabled                           -> reds "rejects too-short targets"
//   O-e non-ASCII rejection disabled                           -> reds the non-ASCII cases (incl. matchRegions)
//   O-f empty-query branch disabled                            -> reds "empty / whitespace query is invalid without throwing"
//   O-g expect non-ASCII guard disabled                        -> reds "a non-ASCII expect is not stripped..."
//   O-h expect no-comparable-content guard disabled            -> reds "expectMissNote covers non-ASCII..."
//   O-i expect blank guard disabled                            -> reds "expectMissNote covers non-ASCII..."
//   O-j expectMissNote non-ASCII wording branch disabled       -> reds clickVerdict/expectMissNote notes
//   O-k expectMissNote empty wording branch disabled           -> reds "expectMissNote covers non-ASCII..."
//   M-a exact full-line tier disabled                          -> reds exact/role cases
//   M-b prefix tier disabled                                   -> reds "prefix tier beats a deeper substring"
//   M-c includes fallback disabled                             -> reds "prefix fallback then includes fallback..."
//   M-d labelMissReason disabled                               -> reds the too-short/non-ASCII refusal wording
//   M-e matchRegions null-names guard disabled                 -> reds "rejects non-ASCII targets..."
//   M-f labelMissReason null-problem guard disabled            -> see-and-click.test.js: "a label that is not on screen fails honestly..."
//   M-g empty wording branch disabled                          -> reds "empty / whitespace query is invalid without throwing"
//   M-h too-short wording branch disabled                      -> reds "rejects too-short targets"
//   M-i full-phrase exact preference disabled                  -> reds "full-phrase exact match beats the clipped..."
//   F-a ambiguity refusal in from-pc.js disabled               -> reds "an ambiguous title is refused..."
//   F-b early invalid-query refusal disabled                   -> reds "a too-short or non-ASCII query is refused..."
// Adjacent cases that stayed green: the tests not named by each single mutation;
// the exact tier still won under M-b/M-c, and the old tests in
// bug-471-click-text-match.test.js / see-and-click.test.js stayed green.
//
// Run: cd mythos && node --test test/slice3-strict-ocr-match.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const {
  normalizeOcrText, ocrLabelNames, ocrLabelProblem, expectMissNote,
} = require('../src/core/effectors/ocr-text-match.js');
const { matchRegions, labelMissReason } = require('../src/core/effectors/see-and-click-match.js');
const { settleForChange } = require('../src/core/effectors/see-and-click-settle.js');
const { clickVerdict } = require('../src/core/effectors/ui-target.js');

const region = (text, x = 10, y = 10, width = 100, height = 20) => ({ text, x, y, width, height });
const noWait = async () => {};

const PC_CHILD_PATH = require.resolve('../adapters/pc-child');
const FROM_PC = require.resolve('../src/core/effectors/from-pc');

function withStubbedChild(script, run, opts) {
  const calls = [];
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    const resolved = (() => { try { return require.resolve(request, { paths: [parent.path] }); } catch { return null; } })();
    if (resolved === PC_CHILD_PATH) {
      return {
        getStatus: () => ({ state: 'ONLINE' }),
        sendCommand: async (cmd) => {
          calls.push(cmd);
          const reply = script(cmd, calls.length);
          if (reply === undefined) return { ok: true, result: {} };
          return reply;
        },
      };
    }
    return original.apply(this, arguments);
  };
  try {
    delete require.cache[FROM_PC];
    const fromPc = require(FROM_PC);
    return run(fromPc, calls);
  } finally {
    Module._load = original;
    delete require.cache[FROM_PC];
  }
}

const asOcr = (regions) => ({
  ok: true,
  result: { text: regions.map((r) => r.text).join('\n'), lineCount: regions.length, regions },
});

describe('normalizeOcrText — OpenSky clean rule', () => {
  test('lowercases, replaces non-alphanumeric runs with one space, trims', () => {
    assert.equal(normalizeOcrText('  Tyga, Ariana Grande – Zoom Zoom  '), 'tyga ariana grande zoom zoom');
    assert.equal(normalizeOcrText('India’s   Got Latent'), 'india s got latent');
    assert.equal(normalizeOcrText('1:02 / 58:14'), '1 02 58 14');
    assert.equal(normalizeOcrText('Say “Hello” now!'), 'say hello now');
    assert.equal(normalizeOcrText('Zoom‑Zoom'), 'zoom zoom');
    assert.equal(normalizeOcrText(''), '');
    assert.equal(normalizeOcrText(null), '');
  });
});

describe('ocrLabelNames / ocrLabelProblem — OpenSky target rules', () => {
  test('strips a leading "the"', () => {
    assert.deepEqual(ocrLabelNames('the copy link'), ['copy link', 'copy']);
    assert.deepEqual(ocrLabelNames('The Save'), ['save']);
  });
  test('accepts the full phrase or the phrase minus a trailing button/tab/link', () => {
    assert.deepEqual(ocrLabelNames('Save button'), ['save button', 'save']);
    assert.deepEqual(ocrLabelNames('Settings tab'), ['settings tab', 'settings']);
    assert.deepEqual(ocrLabelNames('Help link'), ['help link', 'help']);
    assert.deepEqual(ocrLabelNames('Watch video'), ['watch video']);
  });
  test('rejects too-short targets', () => {
    assert.equal(ocrLabelNames('a'), null);
    assert.equal(ocrLabelNames('a button'), null, 'after dropping "button" it is one character');
    assert.equal(ocrLabelProblem('a'), 'too-short');
    assert.match(labelMissReason('a'), /too short/i);
    assert.match(labelMissReason('a'), /Nothing was clicked/i);
  });
  test('rejects non-ASCII targets, but folds en/em dashes and smart quotes first', () => {
    assert.equal(ocrLabelNames('Café'), null);
    assert.equal(ocrLabelProblem('Café'), 'non-ascii');
    assert.match(labelMissReason('播放'), /Nothing was clicked/i);
    // Folding-first keeps the BUG-471 dash/quote case working.
    assert.deepEqual(ocrLabelNames('Zoom — official'), ['zoom official']);
    assert.deepEqual(ocrLabelNames("India’s Got Latent"), ['india s got latent']);
  });
  test('empty / whitespace query is invalid without throwing', () => {
    assert.equal(ocrLabelNames('   '), null);
    assert.equal(ocrLabelProblem('   '), 'empty');
    // Preflight P2 (2026-12-17): the empty-query wording branch must be pinned
    // by a test that fails without it; previously nothing exercised it.
    assert.match(labelMissReason('   '), /empty/i);
    assert.match(labelMissReason(''), /Nothing was clicked/i);
  });
});

describe('matchRegions — full OCR line first, then prefix, then includes', () => {
  test('exact full-line match beats a prefix or substring line (title vs thumbnail text)', () => {
    const regs = [
      region('Watch video later', 1),
      region('Watch video', 200),
      region('How to watch video tonight', 400),
    ];
    const hits = matchRegions(regs, 'Watch video');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].x, 200, 'the exact line must win');
  });
  test('en-dash title matches a hyphen query (BUG-471)', () => {
    const hits = matchRegions([region('Tyga, Ariana Grande – Zoom Zoom')], 'Tyga, Ariana Grande - Zoom Zoom');
    assert.equal(hits.length, 1);
  });
  test('leading "the" and trailing role words both resolve to the visible label', () => {
    assert.equal(matchRegions([region('Copy link')], 'the copy link').length, 1);
    assert.equal(matchRegions([region('Copy')], 'the copy link').length, 1);
    assert.equal(matchRegions([region('Save')], 'Save button').length, 1);
    assert.equal(matchRegions([region('Settings')], 'Settings tab').length, 1);
    assert.equal(matchRegions([region('Help')], 'Help link').length, 1);
    assert.equal(matchRegions([region('Watch video')], 'Watch video button').length, 1);
  });
  test('prefix fallback then includes fallback still work', () => {
    assert.deepEqual(matchRegions([region('Mousumi')], 'Mou').map((r) => r.text), ['Mousumi']);
    assert.deepEqual(matchRegions([region('Search or start a new chat')], 'start a new').map((r) => r.text),
      ['Search or start a new chat']);
  });
  test('prefix tier beats a deeper substring (the tiers are distinct, not both includes)', () => {
    const regs = [region('Mousumi Das', 10), region('Call Mousumi now', 200)];
    const hits = matchRegions(regs, 'Mousumi');
    assert.deepEqual(hits.map((r) => r.x), [10], 'startsWith must win over includes');
  });
  // Reviewer finding 1 (2026-12-17): the clipped trailing-role name ("watch
  // video" from "Watch video button") must be EXACT-tier only. Before this fix
  // it leaked into prefix/includes and matched a different line.
  test('a trailing-role query does not match a different line by its clipped stem', () => {
    assert.deepEqual(matchRegions([region('Watch video later')], 'Watch video button'), []);
    assert.deepEqual(matchRegions([region('Save changes')], 'Save button'), []);
    assert.deepEqual(matchRegions([region('Google')], 'Go tab'), []);
  });
  test('full-phrase exact match beats the clipped bare-label exact match', () => {
    const regs = [region('Copy', 10), region('Copy link', 200)];
    const hits = matchRegions(regs, 'the copy link');
    assert.deepEqual(hits.map((r) => r.text), ['Copy link'],
      '"the copy link" must pick Copy link over the clipped bare Copy');
  });
  test('rejects non-ASCII targets and does not match them by accident', () => {
    assert.deepEqual(matchRegions([region('Café')], 'Café'), []);
    assert.deepEqual(matchRegions([region('播放')], '播放'), []);
  });
  test('rejects one-character targets even when the character is on screen', () => {
    assert.deepEqual(matchRegions([region('a')], 'a'), []);
  });
  // Deliberate OpenSky-clean disposition, pinned so it cannot drift silently:
  // screen text accents become separators just like query accents, so an ASCII
  // query can match the ASCII stem of an accented line ("caf" → "Café menu").
  // This is the ported clean rule; non-ASCII QUERY/TARGETS are refused above.
  test('an ASCII query may match the ASCII stem of an accented screen line (pinned disposition)', () => {
    const hits = matchRegions([region('Café menu')], 'caf');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].text, 'Café menu');
  });
  test('multiple exact lines are all returned so the caller can refuse or use occurrence', () => {
    const regs = [region('Watch video', 100), region('Watch video', 400)];
    assert.equal(matchRegions(regs, 'Watch video').length, 2);
  });
});

describe('settleForChange — expect uses the same normaliser (colon vs period OCR)', () => {
  const reading = (text) => async () => ({ ok: true, text, regions: [] });
  test('a colon in expect matches the period Windows OCR reads', async () => {
    const r = await settleForChange({
      read: reading('Now watching. Zoom Zoom'), beforeText: 'old', expect: 'Now watching: Zoom Zoom', wait: noWait,
    });
    assert.equal(r.kind, 'expected');
  });
  test('an en-dash expect still matches a hyphen screen', async () => {
    const r = await settleForChange({
      read: reading('Tyga - Zoom Zoom'), beforeText: 'old', expect: 'Tyga – Zoom Zoom', wait: noWait,
    });
    assert.equal(r.kind, 'expected');
  });
  // Reviewer finding 2 (2026-12-17): the `[^a-z0-9]` clean turned "Café" into
  // "caf", which includes-matched "Cafeteria menu" and falsely confirmed.
  test('a non-ASCII expect is not stripped into an ASCII fragment that matches another word', async () => {
    const r = await settleForChange({
      read: reading('Cafeteria menu'), beforeText: 'old', expect: 'Café', wait: noWait,
    });
    assert.notEqual(r.kind, 'expected', '"Café" must not confirm on "Cafeteria menu"');
  });
  test('clickVerdict explains a non-ASCII expect was not checkable', () => {
    const v = clickVerdict('changed', 'Café', 10, 20);
    assert.equal(v.verified, false);
    assert.match(v.reason, /not checkable/i);
    assert.match(v.reason, /cannot compare/i);
  });
  test('expectMissNote covers non-ASCII and no-comparable-content expects', () => {
    assert.match(expectMissNote('Café'), /not checkable/i);
    assert.match(expectMissNote('Café'), /cannot compare/i);
    assert.match(expectMissNote('播放'), /cannot compare/i);
    assert.match(expectMissNote('+++'), /no letters or digits/i);
    assert.equal(expectMissNote(''), '');
    assert.equal(expectMissNote('   '), '');
  });
});

describe('see_and_click — the 2026-09-25 scenario, end to end', () => {
  const HOME = [
    region('MYTHOS CUA Probe Page', 100, 20),
    region('Tyga, Ariana Grande – Zoom Zoom', 100, 80, 500, 42),
    region('Watch video', 100, 150, 160, 36),
    region('Watch video later', 100, 220, 200, 30),
    region('Deep Chromium Action', 100, 300, 220, 30),
  ];

  test('en-dash title + expect with OCR colon->period: finds the title, clicks its centre, verifies the expected text', async () => {
    let reads = 0;
    await withStubbedChild((cmd) => {
      if (cmd.cmd === 'screen_read_text') {
        reads += 1;
        return reads === 1 ? asOcr(HOME) : asOcr(HOME.concat([region('Now watching. Zoom Zoom', 100, 400, 300, 30)]));
      }
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
    }, async (fromPc, calls) => {
      const res = await fromPc.see_and_click({
        text: 'Tyga, Ariana Grande - Zoom Zoom', expect: 'Now watching: Zoom Zoom',
      });
      const click = calls.find((c) => c.cmd === 'click_at');
      assert.ok(click, 'the title must be clicked');
      assert.equal(click.x, 350, 'centre of the matched title line');
      assert.equal(click.y, 101);
      assert.equal(res.ok, true);
      assert.equal(res.result.evidence, 'ocr');
      assert.equal(res.result.confirmed, 'Now watching: Zoom Zoom');
    });
  });

  test('smart quotes in the OCR text match a straight-quote query', async () => {
    const regions = [region('India’s Got Latent', 50, 80, 300, 30)];
    await withStubbedChild((cmd) => {
      if (cmd.cmd === 'screen_read_text') return asOcr(regions);
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
    }, async (fromPc, calls) => {
      const res = await fromPc.see_and_click({ text: "India's Got Latent" });
      assert.equal(res.ok, true, JSON.stringify(res));
      const click = calls.find((c) => c.cmd === 'click_at');
      assert.ok(click);
      assert.equal(click.x, 200);
      assert.equal(click.y, 95);
    });
  });

  test('an ambiguous title is refused, not guessed; occurrence chooses the named one', async () => {
    const regions = [
      region('Xiaomi made an iPhone Duo', 100, 100, 300, 30),
      region('Xiaomi made an iPhone Duo', 500, 700, 300, 30),
    ];
    await withStubbedChild((cmd) => {
      if (cmd.cmd === 'screen_read_text') return asOcr(regions);
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
    }, async (fromPc, calls) => {
      const refused = await fromPc.see_and_click({ text: 'Xiaomi made an iPhone Duo' });
      assert.equal(refused.ok, false);
      assert.match(String(refused.result), /matches 2 things/i);
      assert.equal(calls.filter((c) => c.cmd === 'click_at').length, 0, 'must not click an ambiguous title');

      const res = await fromPc.see_and_click({ text: 'Xiaomi made an iPhone Duo', occurrence: 2 });
      assert.equal(res.ok, true);
      const click = calls.find((c) => c.cmd === 'click_at');
      assert.equal(click.x, 650);
      assert.equal(click.y, 715);
    });
  });

  test('a too-short or non-ASCII query is refused with the real reason, never clicked', async () => {
    await withStubbedChild((cmd) => {
      if (cmd.cmd === 'screen_read_text') return asOcr(HOME);
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
    }, async (fromPc, calls) => {
      const short = await fromPc.see_and_click({ text: 'a' });
      assert.equal(short.ok, false);
      assert.match(String(short.result), /too short/i);
      const nonAscii = await fromPc.see_and_click({ text: 'Café' });
      assert.equal(nonAscii.ok, false);
      assert.match(String(nonAscii.result), /Nothing was clicked/i);
      assert.equal(calls.filter((c) => c.cmd === 'click_at').length, 0);
      assert.equal(calls.length, 0, 'an invalid target must be refused before any focus/OCR/list_windows call');
    });
  });

  test('trailing role suffix finds the bare label and does not fall into the looser "…later" line', async () => {
    await withStubbedChild((cmd) => {
      if (cmd.cmd === 'screen_read_text') return asOcr(HOME);
      if (cmd.cmd === 'click_at') return { ok: true, result: { clicked: true } };
    }, async (fromPc, calls) => {
      const res = await fromPc.see_and_click({ text: 'Watch video button' });
      assert.equal(res.ok, true, JSON.stringify(res));
      const click = calls.find((c) => c.cmd === 'click_at');
      assert.equal(click.x, 180, 'exact "Watch video" line, not "Watch video later"');
      assert.equal(click.y, 168);
    });
  });
});
