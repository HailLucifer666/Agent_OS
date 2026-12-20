'use strict';

// Issue #212 (red-team HA-M-5, 2026-12-17): build-runner shipped the artifact
// that failed verification when the retry generation came back offline.
//
// THE BUG. When verification fails on the first pass, build-runner regenerates
// once with the issue list. The retry result was handled only inside
// `if (retryResult && !retryResult.offline)`: an offline (or null/aborted)
// retry left `raw` pointing at the first artifact that had ALREADY failed
// verification, and execution fell through to the refine loop and run() —
// shipping the known-bad output as status:done.
//
// THE FIX. Any retry that does not produce a usable artifact fails the job
// through the same catch/onFailed path as a failed re-verification, naming the
// retry's own reason so the log does not hide why no second artifact existed.
//
// Mutation probes (run 2026-12-20; each mutation applied and diffed, each test
// went red for its own assertion, file restored sha256-exact = 617fbc39…):
//   P1  guard disabled (`if (false)`) — the offline, null and aborted tests
//       three-red: the job goes done and run() receives the failed artifact.
//   P2  `retryResult.offline` dropped — offline test red (error loses the
//       offline cause; raw falls back to null and re-verify fails).
//   P3  `!retryResult` dropped — null test red (TypeError reaches job.error
//       instead of the named retry failure).
//   P4  `retryResult.aborted` dropped — aborted test red (error no longer
//       names the abort).
//   P5  `retryResult.error` dropped from the message — offline test red (the
//       engine's own reason does not survive into job.error).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBuildRunner } = require('../src/core/effectors/build-runner');

function fakeVault() {
  return {
    readJSON() { return null; },
    readJSONStrict() { return { jobs: [] }; },
    writeJSON() {},
  };
}

function waitForFinished(runner, jobId) {
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    const check = (job) => {
      if (job && job.id === jobId && (job.status === 'done' || job.status === 'failed')) {
        unsubscribe();
        clearInterval(poll);
        resolve(job);
      }
    };
    unsubscribe = runner.onJobUpdate(check);
    const poll = setInterval(() => check(runner.getJob(jobId)), 5);
    check(runner.getJob(jobId));
  });
}

const FAILING_VERIFIER = { verify: async () => ({ pass: false, issues: ['missing cta'], warnings: [] }) };

test('#212: an offline retry fails the job and never runs run() with the failed artifact', async () => {
  let generations = 0;
  const engine = {
    generate: async () => {
      generations += 1;
      if (generations === 1) return { content: 'bad artifact', offline: false };
      return { content: null, offline: true, error: 'dsh not installed' };
    },
  };
  const runner = createBuildRunner({ config: {}, vault: fakeVault(), buildEngine: engine, verifier: FAILING_VERIFIER });
  let ran = false;
  let runArg = null;
  const job = runner.enqueue({
    kind: 'build',
    prompt: 'Build a page',
    run: async (raw) => { ran = true; runArg = raw; return { artifact: { path: '/vault/builds/x.html' } }; },
  });
  const finished = await waitForFinished(runner, job.id);
  assert.equal(generations, 2, 'first generation plus one retry must both happen');
  assert.equal(ran, false, 'run() must never be invoked for an artifact that failed verification');
  assert.equal(runArg, null);
  assert.equal(finished.status, 'failed');
  assert.equal(finished.stage, 'failed');
  assert.equal(finished.artifact, null);
  assert.match(finished.error, /verification/);
  assert.match(finished.error, /offline/i);
  assert.match(finished.error, /dsh not installed/, 'the offline reason must survive into the job error');
  assert.match(finished.error, /missing cta/, 'the first-pass verification issues must survive into the job error');
});

test('#212: a null retry result fails the job instead of shipping the failed artifact', async () => {
  let generations = 0;
  const engine = {
    generate: async () => {
      generations += 1;
      return generations === 1 ? { content: 'bad artifact', offline: false } : null;
    },
  };
  const runner = createBuildRunner({ config: {}, vault: fakeVault(), buildEngine: engine, verifier: FAILING_VERIFIER });
  let ran = false;
  const job = runner.enqueue({ kind: 'build', prompt: 'Build a page', run: async () => { ran = true; return {}; } });
  const finished = await waitForFinished(runner, job.id);
  assert.equal(ran, false);
  assert.equal(finished.status, 'failed');
  assert.match(finished.error, /verification/);
  assert.match(finished.error, /missing cta/);
});

test('#212: an aborted retry fails the job instead of shipping the failed artifact', async () => {
  let generations = 0;
  const engine = {
    generate: async () => {
      generations += 1;
      return generations === 1 ? { content: 'bad artifact', offline: false } : { content: null, aborted: true };
    },
  };
  const runner = createBuildRunner({ config: {}, vault: fakeVault(), buildEngine: engine, verifier: FAILING_VERIFIER });
  let ran = false;
  const job = runner.enqueue({ kind: 'build', prompt: 'Build a page', run: async () => { ran = true; return {}; } });
  const finished = await waitForFinished(runner, job.id);
  assert.equal(ran, false);
  assert.equal(finished.status, 'failed');
  assert.match(finished.error, /aborted/i);
});

test('#212 negative control: a successful online retry still ships the repaired artifact', async () => {
  let generations = 0;
  let verifies = 0;
  const engine = {
    generate: async () => {
      generations += 1;
      return { content: generations === 1 ? 'bad artifact' : 'fixed artifact', offline: false };
    },
  };
  const verifier = {
    verify: async () => {
      verifies += 1;
      return { pass: verifies > 1, issues: verifies > 1 ? [] : ['missing cta'], warnings: [] };
    },
  };
  const runner = createBuildRunner({ config: {}, vault: fakeVault(), buildEngine: engine, verifier });
  let runArg = null;
  const job = runner.enqueue({
    kind: 'build',
    prompt: 'Build a page',
    run: async (raw) => { runArg = raw; return { artifact: { path: '/vault/builds/fixed.html' } }; },
  });
  const finished = await waitForFinished(runner, job.id);
  assert.equal(finished.status, 'done');
  assert.equal(runArg, 'fixed artifact');
  assert.equal(finished.artifact.path, '/vault/builds/fixed.html');
});

test('#212: a retry that still fails re-verification fails the job with the reverify issues', async () => {
  let generations = 0;
  const engine = {
    generate: async () => {
      generations += 1;
      return { content: generations === 1 ? 'bad artifact' : 'still bad artifact', offline: false };
    },
  };
  const runner = createBuildRunner({ config: {}, vault: fakeVault(), buildEngine: engine, verifier: FAILING_VERIFIER });
  let ran = false;
  const job = runner.enqueue({ kind: 'build', prompt: 'Build a page', run: async () => { ran = true; return {}; } });
  const finished = await waitForFinished(runner, job.id);
  assert.equal(ran, false);
  assert.equal(finished.status, 'failed');
  assert.match(finished.error, /build failed verification after retry/);
});

test('#212: an online retry with no content fails the job instead of shipping the failed artifact', async () => {
  for (const empty of ['', null, undefined]) {
    let generations = 0;
    const engine = {
      generate: async () => {
        generations += 1;
        const content = generations === 1 ? 'bad artifact' : empty;
        return { content, offline: false };
      },
    };
    const runner = createBuildRunner({ config: {}, vault: fakeVault(), buildEngine: engine, verifier: FAILING_VERIFIER });
    let ran = false;
    const job = runner.enqueue({ kind: 'build', prompt: 'Build a page', run: async () => { ran = true; return {}; } });
    const finished = await waitForFinished(runner, job.id);
    assert.equal(ran, false, 'empty retry content must never reach run(): ' + JSON.stringify(empty));
    assert.equal(finished.status, 'failed');
    assert.match(finished.error, /retry returned no content/);
    assert.match(finished.error, /missing cta/);
  }
});
