'use strict';

// engagements/verify-repair.js — the terminal paths of a verification sweep.
//
// Split out of executor.js because that file sits at its 864-line file-size
// ratchet ceiling (which never rises). The behaviour belongs together: every
// catch here exists because a rejected transition used to be silent, and the
// record then disagreed with the event the UI had already received.

function createVerifyRepair(deps) {
  var store = deps.store;
  var engagementStore = deps.engagementStore;
  var events = deps.events;
  var bus = deps.bus;
  var anomaly = deps.anomaly;

  // Attempt one transition and return whether it committed. A rejection is not
  // fatal, but it is named, with the status the record is stuck in, because that
  // disagreement is the defect this module exposes. This function publishes NO
  // event: a caller that needs a terminal signal on refusal must call
  // blockEngagement, which emits the uncommitted fallback (existing direct
  // callers in executor.js do exactly that as of 2026-12-04).
  async function transitionOrAnomaly(engagementId, event, payload, kind, stageId) {
    try {
      await store.transition(engagementId, event, payload);
      return true;
    } catch (e) {
      var after = engagementStore.read(engagementId);
      anomaly(kind, {
        engagementId: engagementId,
        stageId: stageId,
        status: after && after.status,
        event: event,
        error: (e && e.message) || String(e)
      });
      return false;
    }
  }

  // One publisher per block. The manager's BLOCKED transition already emits
  // engagement.blocked, so publishing here as well sent the SAME block twice
  // (measured 2026-12-04: one failed repair produced two identical events), and
  // when the transition was refused it sent "blocked" for a record still in
  // EXECUTING. The event now states whether the persisted record holds the
  // block; when it does not, the anomaly names the record's real status.
  async function blockEngagement(engagementId, stageId, reason) {
    var before = null;
    try { before = engagementStore.read(engagementId); } catch (e) { before = null; }
    if (before && before.status === 'BLOCKED') {
      // The transition that reached BLOCKED already published the one event.
      // Emitting here made every second call a duplicate (reviewer probe,
      // 2026-12-04: two calls on a blocked record -> two events). The later
      // concurrent-block guard treats the same fact as silence; this branch
      // must agree with it.
      return;
    }
    var committed = false;
    try {
      var status = before && before.status;
      if (status === 'REPAIRING') {
        // REPAIRING → BLOCKED requires repairExhausted.
        committed = await transitionOrAnomaly(engagementId, 'repairExhausted', { reason: reason, stageId: stageId },
          'engagement-block-transition-failed', stageId);
      } else if (status === 'EXECUTING') {
        // The sweep re-runs a stage from EXECUTING (runRepair moved
        // REPAIRING→EXECUTING). If that re-run fails, the old single-branch block
        // persisted nothing, so the record stayed EXECUTING forever.
        // EXECUTING→REPAIRING→BLOCKED is the valid path.
        var stepped = await transitionOrAnomaly(engagementId, 'stageFailed', { reason: reason, stageId: stageId },
          'engagement-block-transition-failed', stageId);
        if (stepped) {
          committed = await transitionOrAnomaly(engagementId, 'repairExhausted', { reason: reason, stageId: stageId },
            'engagement-block-transition-failed', stageId);
        }
      }
    } catch (e) {
      // Best-effort — a read failure (EBUSY/EPERM) must not swallow the signal.
    }
    // The committed transition already published the one event. Returning on the
    // transition's own verdict (not a re-read) also keeps a read failure right
    // after a successful write from publishing a second, "uncommitted" copy.
    if (committed) return;
    var after = null;
    try { after = engagementStore.read(engagementId); } catch (e) { after = null; }
    // Another caller may have committed the block between our read and attempt.
    if (after && after.status === 'BLOCKED') return;
    // The block did not commit (or the record cannot be read): the UI still gets
    // a terminal signal, but the payload says so instead of claiming a state the
    // record does not have. `recordStatus` is deliberately not `status` so a
    // HUD that merges the payload does not overwrite the row's real status.
    events.createEngagementBlocked({
      engagementId: engagementId, reason: reason, stageId: stageId,
      committed: false,
      recordStatus: after && after.status ? after.status : undefined,
      bus: bus
    });
  }

  return { blockEngagement: blockEngagement, transitionOrAnomaly: transitionOrAnomaly };
}

module.exports = { createVerifyRepair: createVerifyRepair };
