'use strict';

// effectors/cua-act-evidence.js — Slice 4 (2026-12-18): the one honest action
// loop for cua-driver input acts (BUG-441 family).
//
// THE CONTRACT (effectors/evidence.js). "The driver accepted the request" is
// not "the world changed". Every cua_* input act therefore returns either:
//   - evidence.verifiedOk(..., {oracle:'read-back' | 'ocr', ...}) when an
//     independent oracle saw the effect — set_value/type_text already read the
//     control back, and an optional OCR `expect` proves a visible outcome; or
//   - evidence.unverified(..., reason) when nothing read back what happened.
// Never a bare ok:true on a delivered input act, and never ok:false for a
// delivered-but-unproven action (evidence.js: unverified is not failure).
//
// `expect` is OPT-IN and runs the same OCR before/after settle as click_at and
// desktop_click (see-and-click-settle.js + ocr-text-match.js). A caller that
// passes no expect pays no OCR read. A refusal or failed delivery returns the
// raw failure unchanged and never becomes unverified.
//
// Pure factory: collaborators are injected so tests can drive it without a
// desktop. The default screen read lazily requires pc-child at call time so the
// mocked-adapter require seam in the cua tests keeps working.
function createCuaActEvidence(deps) {
  const evidence = (deps && deps.evidence) || require('./evidence');
  const settleForChange = (deps && deps.settleForChange) || require('./see-and-click-settle').settleForChange;
  const { expectMissNote, baselineContainsExpect } = require('./ocr-text-match');
  const readScreenText = (deps && deps.readScreenText) || defaultReadScreenText;

  async function defaultReadScreenText(pid) {
    let pcChild;
    try {
      pcChild = require('../../../adapters/pc-child');
    } catch (err) {
      return { ok: false, error: 'pc-child is unavailable (' + String((err && err.message) || err) + ')' };
    }
    const st = pcChild.getStatus && pcChild.getStatus();
    if (!st || st.state !== 'ONLINE') {
      return { ok: false, error: 'PC automation is ' + ((st && st.state) || 'unavailable')
        + (st && st.hint ? ' — ' + st.hint : '') };
    }
    try {
      // Scope the OCR read to the target window when pid is known (BUG-108's
      // lesson: an unscoped whole-desktop read can match MYTHOS's own HUD or an
      // unrelated window and "verify" an action that changed nothing).
      const cmd = { cmd: 'screen_read_text' };
      const n = Number(pid);
      if (Number.isInteger(n) && n > 0) cmd.pid = n;
      const resp = await pcChild.sendCommand(cmd);
      if (!resp || !resp.ok) return { ok: false, error: String((resp && (resp.error || resp.result)) || 'screen OCR failed') };
      const r = (resp.result && typeof resp.result === 'object') ? resp.result : {};
      // BUG-488 (release-gate code audit, 2026-12-19): a dead pid widens to the
      // whole desktop (BUG-126: scope='screen' + note); refuse so a settle read
      // cannot match the HUD/another window and falsely verify.
      if (cmd.pid !== undefined && (r.note || r.scope === 'screen')) {
        return { ok: false, error: 'the target window could not be read — the read widened to the whole screen' + (r.note ? ' (' + String(r.note) + ')' : '') };
      }
      return { ok: true, text: String(r.text || '') };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  }

  function priorReason(res) {
    return (res.unverified === true && typeof res.reason === 'string' && res.reason.trim())
      ? res.reason.trim() + ' — ' : '';
  }

  // Wording for a settle outcome. Deliberately parallel to ui-target.js's
  // clickVerdict, but not coordinate-specific: these acts are not all clicks.
  function verdict(kind, want, didWhat) {
    if (kind === 'expected') {
      return { verified: true, observed: '"' + want + '" is on screen after ' + didWhat };
    }
    if (kind === 'changed') {
      return { verified: false, reason: didWhat + ' was delivered and the screen changed, but "' + want
        + '" did not appear, so the change may not be the one you wanted' + expectMissNote(want) };
    }
    // kee-preflight: allow deliberate backstop — wrap()'s baseline pre-check makes this kind unreachable on the cua_* path today
    if (kind === 'baseline') {
      // Backstop only: the wrap()-level baselineContainsExpect pre-check makes
      // this kind unreachable on the cua_* path today; kept so a future caller
      // of verdict() cannot mis-word a pre-existing expect as "unchanged".
      return { verified: false, reason: didWhat + ' was delivered, but "' + want + '" was already on screen beforehand, '
        + 'so its presence afterwards cannot prove the action caused it' + expectMissNote(want) };
    }
    if (kind === 'unreadable') {
      return { verified: false, reason: didWhat + ' was delivered but the screen could not be re-read afterwards, '
        + 'so nothing is confirmed' + expectMissNote(want) };
    }
    return { verified: false, reason: didWhat + ' was delivered and the screen reads exactly the same afterwards, '
      + 'so I cannot confirm it had the effect you expected' + expectMissNote(want) };
  }

  // Wraps an act fn. Every delivered input act goes through here exactly once.
  function wrap(fn, toolName) {
    const didWhat = toolName.replace(/^cua_/, '').replace(/_/g, ' ');
    return async function (params) {
      const p = params || {};
      const want = (typeof p.expect === 'string' && p.expect.trim()) ? p.expect.trim() : '';
      // Read the screen BEFORE the action only when an expect needs a baseline.
      // (The read runs before the act's own local validation, so a refused call
      // that carried an expect has paid one read-only OCR pass; it still returns
      // the refusal unchanged and never triggers a post-action settle.)
      const before = want ? await readScreenText(p.pid) : null;
      const res = await fn(p);
      if (!res || !res.ok) return res; // refusal/failure: never unverified, never read after

      // A read-back oracle already proved the outcome (set_value / type_text);
      // the OCR settle is skipped so a weaker oracle cannot replace a stronger
      // one with its wording. (The baseline read above was already paid only
      // when the caller passed expect.)
      if (res.unverified === false && res.evidence) return res;

      if (want) {
        if (!before || !before.ok) {
          return evidence.unverified(res, priorReason(res) +
            'the action was delivered, but the screen could not be read beforehand, so there is nothing to compare against '
            + 'and I cannot confirm the effect' + expectMissNote(want));
        }
        // Reviewer finding 1 (2026-12-18): settleForChange only checks that
        // `want` is on screen AFTER. If it was already there before the action,
        // a no-op click would be "proven" by text it did not cause. Shared rule
        // (BUG-488): the same baseline refusal now lives inside settleForChange
        // for desktop_click / click_at / see_and_click, and this pre-check
        // keeps cua_* acts from spending an after-read at all.
        if (baselineContainsExpect(before.text, want)) {
          return evidence.unverified(res, priorReason(res) + didWhat + ' was delivered, but "' + want
            + '" was already on screen beforehand, so its presence afterwards cannot prove the action caused it'
            + expectMissNote(want));
        }
        const settled = await settleForChange({
          read: () => readScreenText(p.pid),
          beforeText: before.text,
          expect: want,
        });
        const v = verdict(settled.kind, want, didWhat);
        const withAttempts = (res.result && typeof res.result === 'object' && !Array.isArray(res.result))
          ? Object.assign({}, res, { result: Object.assign({}, res.result, { attempts: settled.attempts }) })
          : res;
        if (v.verified) {
          return evidence.verifiedOk(withAttempts, { oracle: 'ocr', expected: want, observed: v.observed });
        }
        return evidence.unverified(withAttempts, priorReason(res) + v.reason);
      }

      // Each act's own unverified wording (pointer / press_key / type_text) is
      // preserved; a bare ok:true like cua_click used to return gets the
      // contract's sentence here.
      if (res.unverified === true || res.evidence) return res;
      return evidence.unverified(res,
        toolName + ' — the driver accepted the request, but nothing here reads back what it did. '
        + 'Pass expect:"<literal words visible on screen afterwards>" to have OCR verify it.');
    };
  }

  return { wrap, readScreenText };
}

module.exports = { createCuaActEvidence };
