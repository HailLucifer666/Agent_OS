'use strict';
// w6-spike-prompts.js — the three W6 build prompts, preserved after the
// one-shot spike-dsh-build.js was deleted in 82e53099.
//
// rescore-w6-fixtures.js scores the committed test/fixtures/w6-spike replies
// against these exact texts. Keep this the single source for re-scoring; do
// not paste a copy into the rescore script.

const PROMPTS = [
  {
    id: 'interactive-snake',
    text: 'Build a single-file HTML snake game. Arrow keys to steer, score in the corner.',
  },
  {
    id: 'dated-landing',
    text: 'Build a single-file HTML landing page for a weekly AI news digest, '
      + 'covering the current week. Do not invent headlines you are not sure of.',
  },
  {
    id: 'data-dashboard',
    text: 'Build a single-file HTML page charting seven days of CPU temperature '
      + 'readings between 40 and 85 degrees on a canvas, with axis labels.',
  },
];

module.exports = { PROMPTS };
