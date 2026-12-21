'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { createPlanBuilder } = require('../../src/core/engagements/plan-builder');

describe('engagements/plan-builder', () => {
  let planBuilder;

  beforeEach(function() {
    planBuilder = createPlanBuilder({ config: {} });
  });

  describe('build', () => {
    it('rejects spec without markdown', async () => {
      await assert.rejects(
        async () => planBuilder.build({}),
        /Spec with markdown required/
      );
    });

    it('builds plan from spec', async () => {
      var spec = { markdown: '# CLI Tool\n\nBuild a weather CLI' };
      var result = await planBuilder.build(spec);
      assert.ok(Array.isArray(result.stages));
      assert.ok(result.stages.length > 0);
      assert.equal(result.currentStageIndex, 0);
    });

    it('creates stages with required fields', async () => {
      var spec = { markdown: '# Test', recommendations: [{ type: 'build' }] };
      var result = await planBuilder.build(spec);
      var stage = result.stages[0];
      assert.ok(stage.id);
      assert.ok(stage.name);
      // Type may be build or research depending on spec
      assert.ok(['build', 'research'].indexOf(stage.type) !== -1);
      assert.ok(stage.prompt);
      assert.ok(stage.verification);
    });

    it('marks only the canned empty research check optional', async () => {
      const plan = await planBuilder.build({ markdown: '# Research', recommendations: [{ type: 'research' }] });
      const checks = plan.stages.map(stage => [stage.verification.type, stage.verification.required]);
      assert.deepEqual(checks, [['file', true], ['research', false], ['command', true], ['command', true]]);
    });
  });

  describe('createStage', () => {
    it('creates stage with all fields', () => {
      var stage = planBuilder.createStage('test-1', 'Test Stage', 'build', 'Do something', { type: 'file' });
      assert.equal(stage.id, 'test-1');
      assert.equal(stage.name, 'Test Stage');
      assert.equal(stage.type, 'build');
      assert.equal(stage.prompt, 'Do something');
      assert.deepEqual(stage.verification, { type: 'file', required: true });
    });
  });

  describe('addApprovalGate', () => {
    it('adds approval requirement to stage', () => {
      var stage = { id: 's-1', name: 'Test', type: 'build' };
      var gated = planBuilder.addApprovalGate(stage, true);
      assert.equal(gated.requiresApproval, true);
    });

    it('makes requiresApproval false when set', () => {
      var stage = { id: 's-1', name: 'Test', type: 'build', requiresApproval: true };
      var gated = planBuilder.addApprovalGate(stage, false);
      assert.equal(gated.requiresApproval, false);
    });
  });
});

describe('engagements/plan-builder verification normalisation', () => {
  it('a brain stage with no verification becomes a required research check', async () => {
    const planBuilder = createPlanBuilder({ config: {} });
    const engine = {
      generate: async () => ({
        content: JSON.stringify([
          { id: 's1', name: 'no verification', kind: 'build', prompt: 'do it' }
        ])
      })
    };
    const plan = await planBuilder.build({ markdown: '# x' }, { buildEngine: engine });
    assert.deepEqual(plan.stages[0].verification, { type: 'research', claims: [], required: true },
      'a model stage that states no verification cannot become a silently optional one');
  });

  it('an explicit optional flag survives brain normalisation', async () => {
    const planBuilder = createPlanBuilder({ config: {} });
    const engine = {
      generate: async () => ({
        content: JSON.stringify([
          { id: 's1', name: 'optional', kind: 'build', prompt: 'x', verification: { type: 'command', cmd: 'node --version', required: false } }
        ])
      })
    };
    const plan = await planBuilder.build({ markdown: '# x' }, { buildEngine: engine });
    assert.equal(plan.stages[0].verification.required, false);
  });
});
