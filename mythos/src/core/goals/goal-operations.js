'use strict';

// goals/goal-operations.js — Wave 1.5A completion (2026-12-20).
//
// DURABLE GOAL-LEVEL OPERATION IDENTITY. Wave 1.5A recorded an aborted-in-flight
// dispatch on a persisted PLAN STEP (markPlanStepDone -> 'aborted-in-flight'),
// which resolves the queue. A brain single-step decision has no persisted plan
// step at all (goals/index.js plan() returns it fresh each tick), so after a
// deadline fires while work may already have landed, the next tick can re-plan
// the SAME action and dispatch it again — the duplicate-effect hazard BUG-398
// measured on whatsapp_send, one layer up.
//
// The rule here mirrors Wave 1C's engagement receipts:
//   * every autonomous goal dispatch gets a durable receipt keyed by the
//     LOGICAL operation — `gop1:<goalId>:<tool>:<sha256(canonical args)[:16]>` —
//     written as `attempted` BEFORE the effector is invoked and settled after
//     it with 1C's evidence vocabulary and the goal-path outcome table below
//     (classifyForGoal: only an aborted-in-flight dispatch is uncertain);
//   * a still-open (`attempted`) or `uncertain` receipt BLOCKS dispatching the
//     same action again (dispatch-action refuses with notExecuted; the goal is
//     paused with reason 'operation-uncertain' so it is visible, not silently
//     stalled);
//   * the operator's existing RESUME is the retry decision: activating a paused
//     goal marks each settled `uncertain` receipt `resolution: {decision:'retry'}`
//     and authorises exactly ONE more attempt — spent once attemptCount advances,
//     after which a still-uncertain outcome blocks again (same algebra as 1C);
//   * a receipt left `attempted` by a process crash becomes `uncertain` on
//     load, and an active goal holding one is paused for the operator.
// `confirmed` and `proven-not-applied` receipts are resolved history: they do
// not block a later legitimate repeat of the same action.
//
// The module owns the policy and record transforms only; goals/index.js owns
// persistence and the map, and dispatch-action.js owns the execution boundary.

const crypto = require('crypto');
const receipts = require('../engagements/receipts');

const ATTEMPT_LIMIT = 20;
const RECEIPT_LIMIT = 40;
const UNCERTAIN_REASON = 'operation-uncertain';

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function operationIdFor(goalId, decision) {
  const tool = String((decision && decision.tool) || '');
  const args = (decision && decision.args) || {};
  const hash = crypto.createHash('sha256').update(stableStringify(args)).digest('hex').slice(0, 16);
  return 'gop1:' + goalId + ':' + tool + ':' + hash;
}

function attemptNumber(receipt) {
  if (!receipt) return 0;
  return Number.isInteger(receipt.attemptCount) ? receipt.attemptCount : (receipt.attempts || []).length;
}

function findReceipt(ops, operationId) {
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i] && ops[i].operationId === operationId) return ops[i];
  }
  return null;
}

// May this logical operation be dispatched for the goal? Only an unresolved
// receipt blocks — and only until the operator's resume-issued retry is spent.
function mayAttempt(receipt) {
  if (!receipt) return true;
  if (receipt.state !== 'uncertain' && receipt.state !== 'attempted') return true;
  const r = receipt.resolution;
  return !!(r && r.decision === 'retry' && r.attemptsAtDecision === attemptNumber(receipt));
}

// The goal-path outcome table (1C's vocabulary, 1.5A's distinctions — review
// finding 1, 2026-12-20). `receipts.classify` is the ENGAGEMENT policy, where
// every unproven outcome parks; a goal is not an engagement, and Wave 1.5A
// deliberately keeps three different non-success lanes:
//   uncertain          only an ABORTED-IN-FLIGHT dispatch (`effectMayHaveLanded`)
//                      — the one outcome that may already have landed, so the
//                      goal pauses and the same action is blocked. (A
//                      contradictory ok:true+notExecuted also proves nothing.)
//   proven-not-applied `notExecuted:true` on a failure — nothing ran; retryable.
//   unverified         ok:true, unverified:true — BUG-137's lane: safe to
//                      retry, NOT an abort; never pauses the goal.
//   failed             ok:false with no notExecuted marker — a proven failure;
//                      the ordinary failCount/repair policy owns it.
//   confirmed          ok:true proven — resolved history.
function classifyForGoal(result) {
  if (!result || typeof result !== 'object') return 'uncertain';
  if (result.effectMayHaveLanded === true) return 'uncertain';
  if (result.ok === true) {
    if (result.notExecuted === true) return 'uncertain';
    return result.unverified === true ? 'unverified' : 'confirmed';
  }
  if (result.notExecuted === true) return 'proven-not-applied';
  return 'failed';
}

// Drop resolved history beyond the cap; unresolved receipts are never dropped.
function prune(ops) {
  while (ops.length > RECEIPT_LIMIT) {
    let idx = -1;
    for (let i = 0; i < ops.length; i += 1) {
      if (ops[i] && ops[i].state !== 'uncertain' && ops[i].state !== 'attempted') { idx = i; break; }
    }
    if (idx === -1) break;
    ops.splice(idx, 1);
  }
}

function createGoalOperations({ goals, saveGoal, bus }) {
  function begin(goalId, decision) {
    const goal = goals.get(goalId);
    if (!goal || !decision || !decision.tool) return null;
    const operationId = operationIdFor(goalId, decision);
    if (!Array.isArray(goal.operations)) goal.operations = [];
    const ops = goal.operations;
    let receipt = findReceipt(ops, operationId);
    if (receipt && !mayAttempt(receipt)) {
      return { blocked: true, operationId: operationId, tool: decision.tool, state: receipt.state };
    }
    const now = Date.now();
    if (!receipt) {
      receipt = { operationId: operationId, tool: String(decision.tool), state: 'attempted', attemptCount: 0, attempts: [], resolution: null, createdAt: now };
      ops.push(receipt);
    }
    receipt.attemptCount = attemptNumber(receipt) + 1;
    receipt.state = 'attempted';
    receipt.resolution = null; // a retry resolution authorises ONE attempt; this is it
    receipt.updatedAt = now;
    receipt.attempts.push({ at: now, state: 'attempted' });
    if (receipt.attempts.length > ATTEMPT_LIMIT) receipt.attempts.splice(0, receipt.attempts.length - ATTEMPT_LIMIT);
    prune(ops);
    saveGoal(goalId);
    return { blocked: false, operationId: operationId, tool: decision.tool, attemptCount: receipt.attemptCount };
  }

  function settle(goalId, operationId, result) {
    const goal = goals.get(goalId);
    if (!goal || !Array.isArray(goal.operations)) return null;
    const receipt = findReceipt(goal.operations, operationId);
    if (!receipt) return null;
    const state = classifyForGoal(result);
    receipt.state = state;
    receipt.evidence = receipts.evidenceOf(result);
    receipt.updatedAt = Date.now();
    receipt.resolution = null;
    let paused = false;
    if (state === 'uncertain' && goal.status === 'active') {
      goal.status = 'paused';
      goal.reason = UNCERTAIN_REASON;
      paused = true;
    }
    saveGoal(goalId);
    if (paused && bus) {
      bus.emit('goal.operation-uncertain', { id: goalId, operationId: operationId, tool: receipt.tool });
      bus.emit('health.anomaly', {
        kind: 'goal-operation-uncertain', target: goalId, operationId: operationId, tool: receipt.tool,
        reason: 'the dispatch was abandoned in flight; its effect may have landed — resume the goal to retry it, or leave it paused'
      });
    }
    return { state: state, paused: paused, operationId: operationId };
  }

  // goals.update(): activating a paused goal is the operator's retry decision.
  // Review finding 2 (2026-12-20): ONLY a settled `uncertain` receipt may be
  // retried — an `attempted` receipt is an attempt still IN FLIGHT in this
  // process, and authorising a second one while it runs is the exact duplicate
  // effect this module exists to prevent. And the crash-recovery auto-resume
  // is not the operator asking; it must not retry an unknown outcome.
  function onStatusChange(prev, updated) {
    if (!updated || updated.status !== 'active' || !prev || prev.status === 'active') return;
    if (updated.reason === 'crash-recovery-resumed') return;
    const ops = Array.isArray(updated.operations) ? updated.operations : [];
    for (let i = 0; i < ops.length; i += 1) {
      const r = ops[i];
      if (r && r.state === 'uncertain') {
        r.resolution = { decision: 'retry', attemptsAtDecision: attemptNumber(r), at: Date.now() };
      }
    }
  }

  // goals.init(): a receipt left `attempted` by a dead process is the crash
  // case of an uncertain operation; an active goal holding one is paused.
  function onLoad(goal) {
    let changed = false;
    if (goal.operations !== undefined && !Array.isArray(goal.operations)) { goal.operations = []; changed = true; }
    const ops = Array.isArray(goal.operations) ? goal.operations : [];
    for (let i = 0; i < ops.length; i += 1) {
      const r = ops[i];
      if (!r || typeof r !== 'object') continue;
      if (r.state === 'attempted') { r.state = 'uncertain'; changed = true; }
      if (r.state === 'uncertain' && goal.status === 'active') {
        goal.status = 'paused';
        goal.reason = UNCERTAIN_REASON;
        changed = true;
        if (bus) {
          bus.emit('health.anomaly', {
            kind: 'goal-operation-uncertain', target: goal.id, operationId: r.operationId, tool: r.tool,
            reason: 'the process stopped mid-dispatch; the outcome is unknown — resume the goal to retry it, or leave it paused'
          });
        }
      }
    }
    return changed;
  }

  return { begin: begin, settle: settle, onStatusChange: onStatusChange, onLoad: onLoad, operationIdFor: operationIdFor };
}

module.exports = { createGoalOperations, operationIdFor, stableStringify, mayAttempt, classifyForGoal, UNCERTAIN_REASON };
