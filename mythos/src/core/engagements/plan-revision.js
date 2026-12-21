'use strict';

// engagements/plan-revision.js — Wave 1B (2026-12-04).
//
// DISTINCT FROM verification-evidence.js's `planRevision(record)`, which is a
// sha256 fingerprint of the WHOLE plan including `currentStageIndex`. That
// fingerprint answers "is this the same plan the verifier read?" and must
// change when the cursor moves. This module answers a different question:
// "is this the same plan the OPERATOR was shown when they were asked to
// approve a stage?" A cursor move is progress, not a plan change, so it must
// not invalidate an approval the human is still looking at.
//
// The revision is a server-minted identity, not a hash: a hash of identical
// content is identical, so "the plan was changed and then changed back" would
// silently re-validate an approval granted against the old content. The rules
// below mint a NEW revision on every material change, including a change that
// returns to earlier content.

const crypto = require('node:crypto');

function mintPlanRevision() {
  return 'plan-' + crypto.randomUUID();
}

// Key-order-independent so a plan serialised by a different writer is not
// mistaken for a different plan.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

// Authored content only. `revision` is the identity being derived, and
// `currentStageIndex` is execution progress — the same plan at a later stage is
// the same plan.
function planContent(plan) {
  if (!plan || typeof plan !== 'object') return null;
  const copy = Object.assign({}, plan);
  delete copy.revision;
  delete copy.currentStageIndex;
  return canonical(copy);
}

// Install a durable revision on `plan`, given what is already persisted.
//
//   1. unchanged content  -> carry the persisted revision forward. A caller
//      that minted one for a legacy record (no revision on disk yet) keeps it:
//      that is the stage-approval park path upgrading an old engagement.
//   2. changed content    -> mint a new revision, ALWAYS. Comparing against the
//      previous persisted content (not against a history of hashes) is what
//      makes "A -> B -> A" mint a third revision instead of reusing A's.
//   3. no previous plan   -> keep a caller-supplied revision, else mint one.
function installPlanRevision(plan, previousPlan) {
  if (!plan || typeof plan !== 'object') return plan;
  const content = planContent(plan);
  const previousContent = planContent(previousPlan);
  const unchanged = previousContent !== null && content === previousContent;

  if (unchanged) {
    const revision = previousPlan.revision || plan.revision || mintPlanRevision();
    return Object.assign({}, plan, { revision: revision });
  }
  if (!previousPlan && plan.revision) return plan;
  return Object.assign({}, plan, { revision: mintPlanRevision() });
}

module.exports = { mintPlanRevision, installPlanRevision, planContent };
