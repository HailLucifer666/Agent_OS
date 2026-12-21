'use strict';

// engagements/verification-checks.js — how ONE stage's verification is evaluated.
//
// Extracted from executor.js because that file sits at the 800-line house limit
// and this is the part with its own ownership: the four outcomes (passed /
// failed / unavailable / skipped-optional), the gated command dispatch, and the
// file/research evaluators. The stage loop and the repair/block policy stay in
// executor.js. Every dependency is passed in once by the executor factory.

// The command splitter lives in verify-cmd.js (moved out of executor.js for the
// size ratchet); one implementation, re-exported below so the module keeps the
// surface its own unit test expects.
const { parseVerifyCmd } = require('./verify-cmd');

function createVerificationChecks({ config, vault, brain, think, leash, dispatchAction, parkActionForConfirm, makeDispatchCtx, anomaly }) {
  async function verifyStage(record, stage, checksOnly) {
    var v = stage.verification || {};
    var unavailable = v.required === false ? 'skipped-optional' : 'unavailable';
    if (v.type === 'file') {
      if (v.path && vault && typeof vault.exists === 'function') {
        try { return vault.exists(v.path) ? 'passed' : 'failed'; }
        catch (_) { return unavailable; }
      }
      anomaly('engagement-verification-skipped', { engagementId: record.id, stageId: stage.id, type: 'file', reason: 'no-vault' });
      return unavailable;
    }
    if (v.type === 'command') return runCommandVerification(record, stage, v, unavailable, checksOnly);
    if (v.type === 'research') {
      var hasClaims = Array.isArray(v.claims) && v.claims.length > 0;
      if (!hasClaims) {
        // Nothing to evaluate. A research check with no claims used to fall
        // through to `unavailable`, which is retryable by definition — but no
        // number of retries or repairs can invent claims, so a REQUIRED one
        // bricked the engagement in VERIFYING forever (reviewer probe,
        // 2026-12-04). Optional means an honest skip; required is a plan defect
        // and is reported as failed so sweep can block it with a named reason.
        return v.required === false ? 'skipped-optional' : 'failed';
      }
      if (brain) {
        var prompt = 'Are these research claims plausible? Respond yes or no with a one-line reason.\nClaims: ' +
          JSON.stringify(v.claims);
        var result = await think(prompt, null, 'verify:' + stage.id, record.id);
        var verdict = !result?.offline && String(result?.content || '').trim().match(/^(yes|no)\b/i);
        if (verdict) return verdict[1].toLowerCase() === 'yes' ? 'passed' : 'failed';
      }
    }
    return unavailable;
  }

  // Command checks use the same gated dispatch as actions.
  async function runCommandVerification(record, stage, v, unavailable, checksOnly) {
    var allowlist = config.RUN_COMMAND_ALLOWLIST ?? process.env.RUN_COMMAND_ALLOWLIST;
    if (!allowlist) {
      anomaly('engagement-command-verification-skipped', {
        engagementId: record.id, stageId: stage.id, cmd: v.cmd,
        reason: 'RUN_COMMAND_ALLOWLIST unset'
      });
      return unavailable;
    }
    // Parse v.cmd ("npm test" → command='npm', args=['test']). Whitespace-split,
    // preserve quoted substrings as single args via a minimal shell-like parse.
    var parsed = parseVerifyCmd(v.cmd);
    if (!parsed) {
      anomaly('engagement-command-verification-skipped', {
        engagementId: record.id, stageId: stage.id, cmd: v.cmd, reason: 'unparseable'
      });
      return unavailable;
    }
    var decision = {
      tool: 'run_command',
      args: {
        command: parsed.command,
        args: parsed.args,
        engagementId: record.id        // pins cwd to vault/builds/engagements/<id>
      }
    };
    // 1. Leash check (mandatory, fail-closed — cortex/action-stage pattern).
    // prepare() runs first for the same reason as the action path: a decision
    // that needs a prepared target is refused unprepared, and the source-shape
    // guard requires every check site to show it. Moving this function out of
    // executor.js dropped the old file-level exemption and the guard caught it
    // (2026-12-04).
    if (leash && typeof leash.check === 'function') {
      if (leash.prepare) await leash.prepare(decision);
      var lr = leash.check(decision, { goalId: record.goalId });
      if (!lr.allow && lr.requireConfirm && !checksOnly) {
        // T3 confirm-once-per-goal: park until the operator accepts. The check
        // is committed as `unavailable` (not passed) and the sweep ends; nothing
        // in this path resumes the engagement when the confirm is accepted, so
        // the operator's next move is an explicit Retry. An explicit retry is
        // checks-only by design and therefore never parks again (Wave 1A).
        var parked = await parkActionForConfirm(record, stage, decision, lr, makeDispatchCtx(record));
        if (parked) return unavailable;
      }
      if (!lr.allow) {
        anomaly('engagement-command-verification-denied', {
          engagementId: record.id, stageId: stage.id, reason: lr.reason || 'leash'
        });
        return unavailable;
      }
    }
    // 2. Dispatch via the shared sequence (breaker→invoke→episodic→audit).
    var result;
    try {
      result = await dispatchAction(decision, makeDispatchCtx(record));
    } catch (err) {
      anomaly('engagement-command-verification-threw', {
        engagementId: record.id, stageId: stage.id, error: (err && err.message) || String(err)
      });
      return unavailable;
    }
    var exitCode = result?.result?.exitCode;
    var ranToExit = Number.isInteger(exitCode);
    if (!result?.notExecuted && ranToExit && exitCode === (v.expectedExitCode ?? 0)) return 'passed';
    anomaly('engagement-command-verification-failed', {
      engagementId: record.id, stageId: stage.id,
      error: result && result.result && result.result.error,
      exitCode: exitCode
    });
    if (result?.notExecuted || (!ranToExit && !result?.result?.timedOut)) return unavailable;
    return 'failed';
  }

  return { verifyStage: verifyStage };
}

module.exports = { createVerificationChecks, parseVerifyCmd };
