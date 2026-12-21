'use strict';

// test/w6-rescore-fixtures.test.js
//
// Recovery baseline: 82e53099 deleted spike-dsh-build.js on the claim that
// nothing required it, but rescore-w6-fixtures.js still read the PROMPTS array
// from that file. The fixtures are deliberately kept as the W6 baseline, so the
// prompt specs moved to scripts/w6-spike-prompts.js and this test pins that the
// reader still finds every non-forge fixture's prompt.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadPromptTexts } = require('../scripts/rescore-w6-fixtures');

describe('W6 fixture rescore prompts survive the spike deletion', () => {
  test('loadPromptTexts returns the three preserved prompts without spike-dsh-build.js', () => {
    const prompts = loadPromptTexts();
    assert.deepEqual([...prompts.keys()].sort(), ['data-dashboard', 'dated-landing', 'interactive-snake']);
    assert.match(prompts.get('interactive-snake'), /single-file HTML snake game/);
    assert.match(prompts.get('dated-landing'), /weekly AI news digest/);
    assert.match(prompts.get('data-dashboard'), /seven days of CPU temperature/);
  });

  test('every committed non-forge W6 fixture has a matching prompt spec', () => {
    const dir = path.join(__dirname, 'fixtures', 'w6-spike');
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.txt'));
    assert.ok(files.length > 0, 'W6 fixtures must stay present');
    const prompts = loadPromptTexts();
    for (const file of files) {
      const parts = file.replace(/\.txt$/, '').split('--');
      assert.equal(parts.length, 3, 'unexpected W6 fixture name: ' + file);
      const promptId = parts[1];
      // forge-write is a separate Forge write-path sample, not one of PROMPTS.
      if (promptId === 'forge-write') continue;
      assert.ok(prompts.has(promptId), file + ' names an unknown prompt: ' + promptId);
    }
  });
});
