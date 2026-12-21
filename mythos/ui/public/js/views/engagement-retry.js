'use strict';

// Retry state for the engagements HUD, extracted from engagements.js so that
// view stays under the repo's 800-line guard (it was 797 before Wave 1A's
// retry affordance and this helper's first version pushed it to 811).
//
// The map is keyed by engagement id. It is deliberately module-level so the
// detail re-render can show "Checking…" and the last failure without a second
// fetch; it is pruned on every successful refresh so an entry cannot outlive the
// engagement it describes (reviewer finding, 2026-12-04).

export const verificationRetries = new Map();

export function pruneVerificationRetries(retries, engagements) {
  for (const id of retries.keys()) {
    const rec = engagements.find((e) => e.id === id);
    if (!rec || rec.status !== 'VERIFYING') retries.delete(id);
  }
  return retries;
}
