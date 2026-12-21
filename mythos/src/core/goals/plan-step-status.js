'use strict';

// goals/plan-step-status.js — Wave 1.5A (2026-12-05). The plan-step resolution
// vocabulary, extracted so `goals/index.js` stays inside the line ceiling the
// pre-commit ratchet enforces on it (that number is a ceiling, not a suggestion).
//
// THE FOURTH RESOLUTION. `hub.raceSignal` stops WAITING for an effector; it does
// not cancel it, and on that path the hub returns
// `{ ok:false, result:'tool-timeout', effectMayHaveLanded:true }` — the effect
// may already have landed. Such a dispatch must resolve its plan step, because
// `plan()` returns the first 'pending' step every tick and a step left pending
// re-sends a world-changing action forever. It must NOT resolve as 'failed': a
// failure charges failCount and, at 2, fires distillFailureIntoLesson — teaching
// the entity a lesson about something nobody observed failing.
//
// Kept distinct from 'unverified' for BUG-398's reason: the claim is the same
// ("no proof either way") while the permitted next MOVE is not. An unverified
// launch_app is safe to retry; an aborted whatsapp_send is not.

const ABORTED_IN_FLIGHT = 'aborted-in-flight';

// Everything that counts as "this step needs no more ticks".
const RESOLVED = new Set(['done', 'failed', 'unverified', ABORTED_IN_FLIGHT]);

function statusFor(success, unverified, abortedInFlight) {
  if (abortedInFlight) return ABORTED_IN_FLIGHT;
  if (unverified) return 'unverified';
  return success ? 'done' : 'failed';
}

// Only a PROVEN failure charges failCount and can feed the lesson loop.
function scoresFailure(success, unverified, abortedInFlight) {
  return !success && !unverified && !abortedInFlight;
}

function isResolved(step) {
  return RESOLVED.has(step && step.status);
}

module.exports = {
  ABORTED_IN_FLIGHT: ABORTED_IN_FLIGHT,
  RESOLVED: RESOLVED,
  statusFor: statusFor,
  scoresFailure: scoresFailure,
  isResolved: isResolved,
};
