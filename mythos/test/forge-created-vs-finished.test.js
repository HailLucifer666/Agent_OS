'use strict';

// Wave 1.5A item 3 (2026-12-20): Forge's build_project returns a project ID
// while background planning continues. The CREATED project and the FINISHED
// build must be reported separately, and the background settlement must be
// observable by project ID through the existing Forge status surface
// (project_status -> forge.getProject), not through a new scheduler.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { tempVaultDir, cleanupVaultDir, fakeBus } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createForge } = require('../src/core/effectors/forge');
const { buildTools } = require('../src/core/effectors/from-forge');

function fakeCheckpoints() {
  const created = [];
  return {
    create(opts) {
      const rec = Object.assign({ id: 'cp-' + (created.length + 1) }, opts);
      created.push(rec);
      return { id: rec.id, kind: rec.kind, projectId: rec.projectId };
    },
    _created: created,
  };
}

function waitFor(cond, ms) {
  ms = ms || 2000;
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function loop() {
      let v = false;
      try { v = cond(); } catch (_) { v = false; }
      if (v) return resolve(v);
      if (Date.now() - start > ms) return reject(new Error('waitFor timeout'));
      setTimeout(loop, 5);
    })();
  });
}

describe('Wave 1.5A — a created Forge project is not a finished build', () => {
  it('build_project reports the created project as planning while the background plan settles later by project ID', async () => {
    const dir = tempVaultDir();
    try {
      const bus = fakeBus();
      const fs = createFsStore(() => dir, bus);
      const cps = fakeCheckpoints();
      let releasePlan;
      const planGate = new Promise((r) => { releasePlan = r; });
      const runner = {
        async runPlan() {
          await planGate;
          return { ok: true, manifest: { name: 'Landing', kind: 'app', files: [{ path: 'index.html', purpose: 'shell' }] } };
        },
        async runBuild() { return { ok: true, files: ['index.html'], added: [] }; },
      };
      const forge = createForge({ config: {}, runner, bus, vault: fs, checkpoints: cps });
      const tools = buildTools({ forge });
      const build = tools.find((t) => t.name === 'build_project');
      const status = tools.find((t) => t.name === 'project_status');

      const created = build.fn({ spec: 'a landing page', kind: 'app' }, {});
      assert.equal(created.ok, true);
      assert.equal(created.result.status, 'planning',
        'the created project is reported as planning — NOT as a finished build');
      const id = created.result.projectId;
      assert.ok(id, 'a project id is returned immediately');

      // The background plan has not settled yet: the existing status surface
      // reports the SAME project id as still planning.
      let st = status.fn({ projectId: id }, {});
      assert.equal(st.ok, true);
      assert.equal(st.result.id, id);
      assert.equal(st.result.status, 'planning', 'still planning while the background run is unresolved');
      assert.equal(st.result.filesTotal, 0, 'no planned files exist yet');
      assert.equal(st.result.finishedAt, null, 'nothing finished yet');

      // Once the background plan settles, the SAME id observes the new stage.
      releasePlan();
      await waitFor(() => forge.getProject(id).status === 'awaiting-plan-approval');
      st = status.fn({ projectId: id }, {});
      assert.equal(st.result.status, 'awaiting-plan-approval', 'settlement is visible by project id');
      assert.equal(st.result.id, id);
      assert.equal(st.result.finishedAt, null, 'a created plan is still not a finished build');
      assert.equal(cps._created.filter((c) => c.kind === 'plan-approval').length, 1,
        'the plan checkpoint is the next gate the operator sees by project id');
    } finally { cleanupVaultDir(dir); }
  });

  it('a finished build is reported as done only after the build stage settles, by the same project id', async () => {
    const dir = tempVaultDir();
    try {
      const bus = fakeBus();
      const fs = createFsStore(() => dir, bus);
      const cps = fakeCheckpoints();
      let releaseBuild;
      const buildGate = new Promise((r) => { releaseBuild = r; });
      const runner = {
        async runPlan() {
          return { ok: true, manifest: { name: 'Landing', kind: 'app', files: [{ path: 'index.html', purpose: 'shell' }] } };
        },
        async runBuild() {
          await buildGate;
          fs.writeText('builds/forge/index.html', '<h1>done</h1>');
          return { ok: true, files: ['index.html'], added: ['index.html'] };
        },
      };
      const forge = createForge({ config: {}, runner, bus, vault: fs, checkpoints: cps });
      const tools = buildTools({ forge });
      const build = tools.find((t) => t.name === 'build_project');
      const status = tools.find((t) => t.name === 'project_status');

      const created = build.fn({ spec: 'a landing page', kind: 'app' }, {});
      const id = created.result.projectId;
      await waitFor(() => forge.getProject(id).status === 'awaiting-plan-approval');

      // Approve the plan checkpoint: generation starts and the build runs in
      // the background. onApprove awaits runBuildStage, so it is NOT awaited
      // here until the build gate is released below.
      const approving = cps._created[0].onApprove(cps._created[0]);
      await waitFor(() => forge.getProject(id).status === 'generating');
      let st = status.fn({ projectId: id }, {});
      assert.notEqual(st.result.status, 'done', 'generation in flight is not a finished build');
      assert.equal(st.result.finishedAt, null);

      releaseBuild();
      await approving;
      await waitFor(() => forge.getProject(id).status === 'awaiting-final-review');
      st = status.fn({ projectId: id }, {});
      assert.equal(st.result.status, 'awaiting-final-review', 'the built files are observed by id');
      assert.equal(st.result.filesDone, 1);
      assert.equal(st.result.filesTotal, 1);

      // Approve the final review: only now is the build DONE.
      const final = cps._created.filter((c) => c.kind === 'final-review')[0];
      assert.ok(final, 'a final-review checkpoint was armed');
      await final.onApprove(final);
      st = status.fn({ projectId: id }, {});
      assert.equal(st.result.status, 'done', 'a finished build is reported as done by the same project id');
      assert.ok(st.result.finishedAt, 'and only now carries a finishedAt');
    } finally { cleanupVaultDir(dir); }
  });
});
