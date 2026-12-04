'use strict';

// engagements/executor.js — Phase 1: the stage-execution engine.
//
// Closes the "approved→EXECUTE dead-end" gap: drives a plan's stages through
// the REAL dispatch path (leash-gated, breaker-protected, audited) and emits
// all 16 engagement progress events the UI subscribes to. Mirrors forge.js's
// structure: think() helper with try/catch→null, checkpoints re-armed in
// init(), honest-inert (never fakes resume of a half-done unit of work).
//
// Anti-drift invariants (see the Phase 1 anti-drift contract):
//  - EVERY action stage routes through dispatchAction (the shared fn) AFTER a
//    leash.check — NEVER raw effectors.invoke. This is the single discipline
//    that keeps the executor consistent with the cortex loop.
//  - Repair budget enforced — at exhaustion we transition repairExhausted→
//    BLOCKED, no infinite execution loop.
//  - Checkpoint closures re-armed in init() (they cannot survive a restart —
//    they hold live function refs).
//  - Command-type verification (Phase 3 / V7): runs via the run_command
//    effector when RUN_COMMAND_ALLOWLIST is set (leash-gated T3 + the
//    effector's 5-layer safety model).
//  - All emits use the events.js builders (this file makes events.js live).

const events = require('./events');
const { createVerifyRepair } = require('./verify-repair');
const { planRevision, canComplete } = require('./verification-evidence');
const { createStageApprovalGate, stageApprovalGranted } = require('./stage-approval');
const { createActionStageRunner } = require('./action-stage');

function createEngagementExecutor(deps) {
  if (!deps) throw new Error('createEngagementExecutor requires deps');
  const bus = deps.bus;
  const config = deps.config;
  const dispatchAction = deps.dispatchAction;
  const leash = deps.leash;
  const effectors = deps.effectors;                 // hub — required for dispatchAction (Phase 3 fix; was missing → NPE on action-stage dispatch)
  const brain = deps.brain;                       // optional — research stages degrade gracefully
  const buildEngine = deps.buildEngine;           // optional in tests; production wires it — the ONLY build-content generator (Hermes)
  const checkpoints = deps.checkpoints;           // optional — stage-approval gates
  const store = deps.store;                       // engagement module: { transition(id,event,payload), findById(id) }
  const engagementStore = deps.engagementStore;   // persistence: sync read/write/list
  const vault = deps.vault;                       // optional fs-store for build artifacts
  const logger = deps.logger;                     // optional

  if (!bus) throw new Error('createEngagementExecutor requires bus');
  if (!config) throw new Error('createEngagementExecutor requires config');
  if (!dispatchAction) throw new Error('createEngagementExecutor requires dispatchAction');
  if (!store || typeof store.transition !== 'function') throw new Error('createEngagementExecutor requires store.transition');
  if (!engagementStore || typeof engagementStore.read !== 'function') throw new Error('createEngagementExecutor requires engagementStore.read');

  const STAGE_TIMEOUT_MS = (config && config.ENGAGEMENT_STAGE_TIMEOUT_MS) || 300000;
  const MAX_REPAIRS = (config && config.ENGAGEMENT_MAX_REPAIRS) || 3;

  // Track engagements currently running so init() can avoid double-dispatch and
  // so a re-entrant approve (e.g. crash mid-execution) doesn't fork two runners.
  const inFlight = new Set();
  const verifying = new Set();

  // Track stage-level approvals granted this process. A stage marked
  // requiresApproval parks once; after approval the resumed run must NOT
  // re-park (it's already been approved). Keyed by engagementId:stageId.
  // In-memory only — a restart re-arms the checkpoint (init()), which on
  // approve will set this flag before resuming.
  const approvedStages = new Set();

  // ---- think helper (mirrors forge.js:142-146) ----
  // 12s-style timeout via the brain's own chain; try/catch→null. Never throws
  // to the caller — offline/aborted is a normal, non-fatal signal.
  async function think(prompt, schemaHint, tag, engagementId) {
    if (!brain || typeof brain.think !== 'function') return null;
    try {
      return await brain.think({
        lane: 'build',
        schemaHint: schemaHint,
        messages: [{ role: 'user', content: prompt }],
        source: 'engagement:' + engagementId + ':' + tag
      });
    } catch (_) { return null; }
  }

  function anomaly(kind, detail) {
    bus.emit('health.anomaly', Object.assign({ kind: kind }, detail || {}));
  }

  // Terminal verification paths live in their own module (extracted when this
  // file sat at the ratchet ceiling; Wave 1C moved the action receipts out).
  const verifyRepair = createVerifyRepair({
    store: store, engagementStore: engagementStore, events: events, bus: bus, anomaly: anomaly
  });
  const blockEngagement = verifyRepair.blockEngagement;

  // Stage-approval parking lives in its own module (Wave 1B, 2026-12-04): the
  // park, the durable proof and the restart re-arm are one state transition and
  // one owner. Measured, because the first version of this comment guessed:
  // 775 lines at 1c0ffa04 and 755 now, both under the 800-line house limit. The
  // extraction was for ownership and testability, not to fit under it.
  const stageApprovalGate = createStageApprovalGate({
    checkpoints: checkpoints,
    engagementStore: engagementStore,
    store: store,
    events: events,
    bus: bus,
    anomaly: anomaly,
    approvedStages: approvedStages,
    runEngagement: runEngagement,
    ttlMs: (config && config.CHECKPOINT_TTL_MS) || 1800000
  });

  // Wave 1C: the action stage's receipt flow lives in action-stage.js (the
  // stage loop, budget and transitions stay here); runStage delegates below.
  const actionStage = createActionStageRunner({
    dispatchAction: dispatchAction,
    effectors: effectors || null,
    engagementStore: engagementStore,
    anomaly: anomaly,
    verifyStage: verifyStage,
    makeDispatchCtx: makeDispatchCtx,
    leashRefusal: leashRefusal,
    maxRepairs: MAX_REPAIRS
  });

  // ---- public: fire-and-forget runner ----
  // Never throws to the caller. All errors become health.anomaly.
  function runEngagement(engagementId) {
    if (!engagementId) return Promise.resolve();
    if (inFlight.has(engagementId) || verifying.has(engagementId)) return Promise.resolve();
    inFlight.add(engagementId);
    // Unref-style: drop the inFlight flag regardless of outcome so a later
    // approve-after-crash can resume. Errors are non-fatal to the caller.
    var promise = runStages(engagementId).catch(function (err) {
      anomaly('engagement-execution-failed', {
        engagementId: engagementId, error: (err && err.message) || String(err)
      });
      // If the error left us in EXECUTING, move to FAILED (fatalError).
      try {
        var rec = engagementStore.read(engagementId);
        if (rec && rec.status === 'EXECUTING') {
          // Best-effort; transition emits engagement.failed via index.js.
          store.transition(engagementId, 'fatalError', {
            error: (err && err.message) || 'execution-failed'
          }).catch(function () {});
        }
      } catch (_) {}
    }).then(function () { inFlight.delete(engagementId); }, function () { inFlight.delete(engagementId); });
    return promise;
  }

  // ---- the stage loop ----
  async function runStages(engagementId) {
    var record = engagementStore.read(engagementId);
    if (!record) throw new Error('engagement not found: ' + engagementId);
    if (record.status !== 'EXECUTING') return; // nothing to do (e.g. AWAITING_STAGE_APPROVAL)

    var stages = (record.plan && record.plan.stages) || [];
    var idx = record.plan.currentStageIndex || 0;

    for (; idx < stages.length; idx++) {
      var stage = stages[idx];
      // Wave 1C (2026-12-05): a pending reconciliation stops the runner at the
      // stage it parked on, BEFORE the stage is announced or touched — so a
      // restart re-parks with zero calls, never reaching the repair loop. The
      // stage comparison is load-bearing: a park for stage 2 must not block a
      // different stage (the park names one operation, not the whole plan).
      // Refreshed from disk because the park may have been written by an
      // earlier entry of this same runner (runStage direct) or another one.
      var latest = engagementStore.read(engagementId);
      if (latest) record = latest;
      var reconcilePending = record.execution && record.execution.reconciliation;
      if (reconcilePending && reconcilePending.state === 'pending' &&
          reconcilePending.stageId === stage.id) return;
      // Respect prior progress: a stage already marked success/verified is skipped.
      var prior = findStageResult(record, stage.id);
      if (prior && (prior.status === 'success' || prior.status === 'verified')) continue;

      // (a) announce
      events.createEngagementStageStarted({
        engagementId: engagementId, stageId: stage.id, stageName: stage.name, bus: bus
      });

      // (b) approval gate — but only once per stage. The in-process cache is
      // seeded from the DURABLE approval record, because a restart loses the
      // cache: crash after the approval write and before the stage finished,
      // and an unseeded run would re-prompt for a stage the operator already
      // approved. Scoped to the stage id and the plan revision, so a revised
      // plan asks again.
      if (stage.requiresApproval && !approvedStages.has(engagementId + ':' + stage.id)) {
        if (stageApprovalGranted(record, stage)) {
          approvedStages.add(engagementId + ':' + stage.id);
        } else {
          var parked = parkForStageApproval(record, stage);
          if (parked) return; // parked with a durable proof, stopped
        }
      }

      // (c) execute the stage
      var outcome = await runStage(record, stage);

      // Wave 1C: an uncertain action parked the stage for a human. This is NOT
      // a stage failure — no stage_failed, no REPAIRING, no repair budget, no
      // block — and the ordinary repair loop must not be entered (it would
      // re-enter the same uncertain action and burn budget). The park write
      // already recorded the visible reason on the record.
      if (outcome && outcome.reconciliationRequired) return;

      // (d) record outcome + advance
      record = engagementStore.read(engagementId); // refresh after stage side-effects
      if (outcome.ok) {
        recordStageSuccess(engagementId, stage, outcome);
        if (idx === stages.length - 1) {
          // last stage done: EXECUTING→VERIFYING, then the verification sweep
          // (which will allVerified→COMPLETED or repair/block).
          await store.transition(engagementId, 'stageComplete', { stageId: stage.id });
          await runVerificationSweep(engagementId);
          return;
        }
        // Non-final stage: bump currentStageIndex directly (we stay in EXECUTING).
        // The state machine has no EXECUTING→EXECUTING transition, and going via
        // VERIFYING→? would be a misuse — inter-stage advancement is an internal
        // execution detail, not a state-machine event. The index is the progress
        // marker; status stays EXECUTING until the final stage completes.
        bumpStageIndex(engagementId);
        record = engagementStore.read(engagementId);
        continue;
      }

      // (e) failure → record, emit, then REPAIR-LOOP until success or budget
      // exhaustion. The loop is bounded by MAX_REPAIRS; each iteration either
      // succeeds (continue the outer stage loop) or burns a budget unit. When
      // the budget runs out we transition repairExhausted→BLOCKED and stop.
      upsertStageResult(engagementId, stage.id, 'failed');
      events.createEngagementStageFailed({
        engagementId: engagementId, stageId: stage.id, error: outcome.error || 'failed',
        repairCount: repairUsed(record) + 1, bus: bus
      });
      await store.transition(engagementId, 'stageFailed', { stageId: stage.id, error: outcome.error });

      var resolved = false;
      while (true) {
        // Budget check FIRST (before any re-run): if exhausted, block + stop.
        var cur = engagementStore.read(engagementId);
        if (repairUsed(cur) >= MAX_REPAIRS) {
          // REPAIRING→BLOCKED via repairExhausted (cur.status is REPAIRING here).
          await blockEngagement(engagementId, stage.id, 'repair budget exhausted');
          return;
        }
        // Spend a budget unit, emit repairing, transition REPAIRING→EXECUTING.
        var canRepair = await runRepair(engagementId, stage, outcome.error);
        if (!canRepair) { await blockEngagement(engagementId, stage.id, 'repair budget exhausted'); return; }
        // re-run the stage
        record = engagementStore.read(engagementId);
        var retry = await runStage(record, stage);
        // Wave 1C: the repair re-entry hit an action it may not repeat without
        // a human decision. Park (the reason is already on the record) without
        // another stage_failed, another REPAIRING transition or more budget.
        if (retry && retry.reconciliationRequired) return;
        if (retry.ok) {
          recordStageSuccess(engagementId, stage, retry);
          resolved = true;
          break;
        }
        // still failing — loop and check budget again before another repair
        upsertStageResult(engagementId, stage.id, 'failed');
        events.createEngagementStageFailed({
          engagementId: engagementId, stageId: stage.id, error: retry.error || 'failed',
          repairCount: repairUsed(record) + 1, bus: bus
        });
        // we're in EXECUTING now (from retryReady) — move back to REPAIRING so
        // the next budget check's repairExhausted→BLOCKED is a valid transition.
        // If the transition fails (e.g. already REPAIRING), it's harmless.
        try { await store.transition(engagementId, 'stageFailed', { stageId: stage.id, error: retry.error }); } catch (_) {}
        outcome = retry; // carry the latest error into the next repairing emit
      }

      if (!resolved) return; // blocked inside the loop

      // stage succeeded (possibly after repair) — advance
      if (idx === stages.length - 1) {
        await store.transition(engagementId, 'stageComplete', { stageId: stage.id });
        await runVerificationSweep(engagementId);
        return;
      }
      bumpStageIndex(engagementId);
      record = engagementStore.read(engagementId);
    }

    // all stages done (loop fell through without hitting a terminal return)
    await store.transition(engagementId, 'stageComplete', { stageId: (stages[stages.length - 1] || {}).id });
    await runVerificationSweep(engagementId);
  }

  // Record a successful stage outcome: stageResult + events.
  function recordStageSuccess(engagementId, stage, outcome) {
    upsertStageResult(engagementId, stage.id, outcome.verified ? 'verified' : 'success');
    events.createEngagementStageCompleted({
      engagementId: engagementId, stageId: stage.id,
      artifactIds: outcome.artifactIds || [], bus: bus
    });
    for (var a = 0; a < (outcome.artifacts || []).length; a++) {
      var art = outcome.artifacts[a];
      events.createEngagementArtifactCreated({
        engagementId: engagementId, artifactId: art.id, stageId: stage.id,
        type: art.type, path: art.path, bus: bus
      });
    }
  }

  // Bump plan.currentStageIndex by one, staying in EXECUTING. Used for
  // inter-stage advancement (not a state-machine event — see comment in loop).
  function bumpStageIndex(engagementId) {
    var rec = engagementStore.read(engagementId);
    if (!rec || !rec.plan) return;
    var plan = Object.assign({}, rec.plan);
    plan.currentStageIndex = (rec.plan.currentStageIndex || 0) + 1;
    var updated = Object.assign({}, rec, { plan: plan, updatedAt: Date.now() });
    engagementStore.write(updated);
  }

  // ---- run ONE stage ----
  async function runStage(record, stage) {
    var kind = stage.kind || stage.type || 'build';
    try {
      if (kind === 'action') return await actionStage.runActionStage(record, stage);
      if (kind === 'research') return await runResearchStage(record, stage);
      return await runBuildStage(record, stage);
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'stage-threw', verified: false };
    }
  }

  // Build stage: generates file content, written under the vault. Content
  // comes from buildEngine (Hermes-Agent) — the same single engine build-runner
  // uses — instead of this module's own brain.think call, which was a third,
  // independent generator with no queue, verifier or review gate behind it.
  // No fallback — for real this time: an absent engine HARD-FAILS the stage
  // with the same install-hint wording build-engine.js's hermesFailed() uses,
  // rather than substituting brain output or silently producing nothing. A
  // build with no engine must FAIL instead of shipping a plausible-but-wrong
  // artifact. The stage runner maps ok:false → stageFailed → bounded repair
  // loop → BLOCKED. (The engine-present-but-offline path below still degrades
  // to verify, and a vault-less build still skips generation and verifies —
  // both behavior-pinned and unchanged.)
  async function runBuildStage(record, stage) {
    var artifacts = [];
    var generator = buildEngine && typeof buildEngine.generate === 'function' ? buildEngine : null;
    if (!generator) {
      var noEngineError = 'the build engine is unavailable — DeepSeek Harness is the only build-content engine and there is no fallback. '
        + 'Install it with `node mythos/scripts/setup-dsh.js --install`.';
      // Distinct kind from the offline case below, deliberately: "no engine was
      // ever wired" and "the engine is wired but failed this call" have
      // different remedies (install it vs diagnose it) and one of them is not
      // fixable by retrying. Sharing one kind made the vault ledger unable to
      // tell them apart, which is the same shape as BUG-265's storm — a
      // diagnostic that cannot discriminate costs a session later. Nothing keys
      // on either string: the healer's build-engine-reprobe playbook triggers on
      // 'build-engine-failed', not on these, so splitting cannot orphan a
      // playbook or start a futile heal loop against an engine that is absent.
      anomaly('engagement-build-engine-missing', { engagementId: record.id, stageId: stage.id, error: noEngineError });
      return { ok: false, error: noEngineError, verified: false };
    }
    if (vault && typeof vault.writeText === 'function') {
      var prompt = (stage.prompt || stage.name || 'build') +
        '\n\nProduce the file content for this build stage. Respond with the file content as plain text.';
      var result = await generator.generate({ prompt: prompt, source: 'engagement:' + record.id + ':build:' + stage.id });
      if (result && result.offline && result.error) {
        anomaly('engagement-build-engine-offline', { engagementId: record.id, stageId: stage.id, error: result.error });
      }
      if (result && !result.offline && result.content) {
        var relPath = 'builds/engagements/' + record.id + '/' + (stage.id || 'stage') + '.txt';
        try {
          vault.writeText(relPath, String(result.content));
          artifacts.push({ id: relPath, type: 'file', path: relPath });
        } catch (err) {
          anomaly('engagement-build-write-failed', { engagementId: record.id, stageId: stage.id, error: err.message });
        }
      }
    }
    var v = await verifyStage(record, stage);
    return { ok: true, verified: v === 'passed', skipped: v === 'skipped-optional', artifacts: artifacts };
  }

  // Research stage: no file output, verification = research claims. Content
  // generation now goes through buildEngine (Hermes-Agent) when wired — same
  // single-engine discipline as runBuildStage above, applied here so research
  // stages don't stay the last brain.think-only generator in the executor.
  // brain.think remains the fallback when buildEngine is absent (tests that
  // wire brain only keep working; production always has buildEngine wired).
  async function runResearchStage(record, stage) {
    var generator = buildEngine && typeof buildEngine.generate === 'function' ? buildEngine : null;
    if (generator || brain) {
      var prompt = (stage.prompt || stage.name || 'research') +
        '\n\nProduce research findings as concise prose.';
      if (generator) {
        await generator.generate({ prompt: prompt, source: 'engagement:' + record.id + ':research:' + stage.id });
      } else {
        await think(prompt, null, 'research:' + stage.id, record.id);
      }
    }
    var v = await verifyStage(record, stage);
    return { ok: true, verified: v === 'passed', skipped: v === 'skipped-optional', artifacts: [] };
  }

  async function verifyStage(record, stage, checksOnly) {
    var v = stage.verification || {};
    var unavailable = v.required === false ? 'skipped-optional' : 'unavailable';
    if (v.type === 'file') {
      if (v.path && vault && typeof vault.exists === 'function') {
        try { return vault.exists(v.path) ? 'passed' : 'failed'; }
        catch (_) { return unavailable; }
      }
      anomaly('engagement-verification-skipped', { engagementId: record.id, stageId: stage.id, type: 'file', reason: 'no-vault' });
      return unavailable;
    }
    if (v.type === 'command') return runCommandVerification(record, stage, v, unavailable, checksOnly);
    if (v.type === 'research' && brain && Array.isArray(v.claims) && v.claims.length) {
      var prompt = 'Are these research claims plausible? Respond yes or no with a one-line reason.\nClaims: ' +
        JSON.stringify(v.claims);
      var result = await think(prompt, null, 'verify:' + stage.id, record.id);
      var verdict = !result?.offline && String(result?.content || '').trim().match(/^(yes|no)\b/i);
      if (verdict) return verdict[1].toLowerCase() === 'yes' ? 'passed' : 'failed';
    }
    return unavailable;
  }

  // Command checks use the same gated dispatch as actions.
  async function runCommandVerification(record, stage, v, unavailable, checksOnly) {
    var allowlist = config.RUN_COMMAND_ALLOWLIST ?? process.env.RUN_COMMAND_ALLOWLIST;
    if (!allowlist) {
      anomaly('engagement-command-verification-skipped', {
        engagementId: record.id, stageId: stage.id, cmd: v.cmd,
        reason: 'RUN_COMMAND_ALLOWLIST unset'
      });
      return unavailable;
    }
    // Parse v.cmd ("npm test" → command='npm', args=['test']). Whitespace-split,
    // preserve quoted substrings as single args via a minimal shell-like parse.
    var parsed = parseVerifyCmd(v.cmd);
    if (!parsed) {
      anomaly('engagement-command-verification-skipped', {
        engagementId: record.id, stageId: stage.id, cmd: v.cmd, reason: 'unparseable'
      });
      return unavailable;
    }
    var decision = {
      tool: 'run_command',
      args: {
        command: parsed.command,
        args: parsed.args,
        engagementId: record.id        // pins cwd to vault/builds/engagements/<id>
      }
    };
    // 1. Leash check (mandatory, fail-closed — cortex/action-stage pattern).
    if (leash && typeof leash.check === 'function') {
      var lr = leash.check(decision, { goalId: record.goalId });
      if (!lr.allow && lr.requireConfirm && !checksOnly) {
        // T3 confirm-once-per-goal: park until the operator accepts. The
        // stage result carries parked:true so the executor loop pauses.
        var parked = await parkActionForConfirm(record, stage, decision, lr, makeDispatchCtx(record));
        if (parked) return unavailable;
      }
      if (!lr.allow) {
        anomaly('engagement-command-verification-denied', {
          engagementId: record.id, stageId: stage.id, reason: lr.reason || 'leash'
        });
        return unavailable;
      }
    }
    // 2. Dispatch via the shared sequence (breaker→invoke→episodic→audit).
    var result;
    try {
      result = await dispatchAction(decision, makeDispatchCtx(record));
    } catch (err) {
      anomaly('engagement-command-verification-threw', {
        engagementId: record.id, stageId: stage.id, error: (err && err.message) || String(err)
      });
      return unavailable;
    }
    var exitCode = result?.result?.exitCode;
    var ranToExit = Number.isInteger(exitCode);
    if (!result?.notExecuted && ranToExit && exitCode === (v.expectedExitCode ?? 0)) return 'passed';
    anomaly('engagement-command-verification-failed', {
      engagementId: record.id, stageId: stage.id,
      error: result && result.result && result.result.error,
      exitCode: exitCode
    });
    if (result?.notExecuted || (!ranToExit && !result?.result?.timedOut)) return unavailable;
    return 'failed';
  }

  // Minimal shell-like split for v.cmd: respects single + double quotes,
  // backslash escapes. Returns null if the command parses to nothing.
  // (The run_command effector re-checks each arg for shell metachars and
  // allowlist compliance — this parser is just for splitting.)
  function parseVerifyCmd(cmd) {
    if (!cmd || typeof cmd !== 'string') return null;
    var tokens = [];
    var cur = '';
    var quote = null;
    for (var i = 0; i < cmd.length; i++) {
      var c = cmd[i];
      if (quote) {
        if (c === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; continue; }
        if (c === quote) { quote = null; continue; }
        cur += c;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (/\s/.test(c)) {
        if (cur) { tokens.push(cur); cur = ''; }
      } else {
        cur += c;
      }
    }
    if (cur) tokens.push(cur);
    if (quote) return null;          // unterminated quote → unparseable
    if (!tokens.length) return null;
    return { command: tokens[0], args: tokens.slice(1) };
  }

  // ---- repair ----
  // Budget-bounded. Emits engagement.repairing. On success transitions
  // retryReady→EXECUTING and returns true (caller re-runs the stage). On
  // exhaustion transitions repairExhausted→BLOCKED and returns false.
  async function runRepair(engagementId, stage, error) {
    var record = engagementStore.read(engagementId);
    if (!record) return false;
    var used = repairUsed(record);
    if (used >= MAX_REPAIRS) {
      await blockEngagement(engagementId, stage.id, 'repair budget exhausted');
      return false;
    }
    // bump budget
    bumpRepairUsed(engagementId);
    events.createEngagementRepairing({
      engagementId: engagementId, stageId: stage.id, attempt: used + 1,
      error: error || 'unknown', bus: bus
    });
    // Ask brain for a repair hint (best-effort — repair is the re-run itself).
    if (brain) {
      var prompt = 'A build stage failed. Original prompt: ' + (stage.prompt || stage.name) +
        '\nError: ' + (error || 'unknown') + '\nSuggest a one-line fix.';
      await think(prompt, null, 'repair:' + stage.id, engagementId);
    }
    // Move REPAIRING→EXECUTING so the caller's re-run is in a valid state.
    try {
      await store.transition(engagementId, 'retryReady', { stageId: stage.id });
    } catch (e) {
      // If already moved (e.g. test harness), ignore — the re-run still proceeds.
    }
    return true;
  }

  async function runVerificationSweep(engagementId, checksOnly = false) {
    if (verifying.has(engagementId) || (checksOnly && inFlight.has(engagementId))) {
      throw new Error('Engagement verification is already running');
    }
    verifying.add(engagementId);
    try {
      return await sweep(engagementId, checksOnly);
    } finally {
      verifying.delete(engagementId);
    }
  }

  async function sweep(engagementId, checksOnly) {
    const record = engagementStore.read(engagementId);
    if (record?.status !== 'VERIFYING') throw new Error('Engagement is not awaiting verification');
    const snapshot = { version: record.version, planRevision: planRevision(record) };
    const stages = record.plan.stages;
    const checks = [];
    for (const stage of stages) {
      checks.push({ stageId: stage.id, outcome: await verifyStage(record, stage, checksOnly) });
    }
    const report = canComplete(stages, checks) ? await completionReport(record) : '';
    const updated = await store.recordVerification(engagementId, snapshot, checks, report, checksOnly);
    if (!updated) throw new Error('Engagement changed during verification');
    if (checksOnly || checks.some(check => check.outcome === 'unavailable')) return updated;
    const failedIndex = checks.findIndex(check => check.outcome === 'failed');
    if (failedIndex !== -1) await repairVerification(updated, stages[failedIndex]);
    return updated;
  }

  async function repairVerification(record, stage) {
    const id = record.id;
    const current = engagementStore.read(id);
    if (current?.status !== 'VERIFYING' || current.version !== record.version ||
        planRevision(current) !== planRevision(record)) return;
    const step = { stageId: stage.id };
    if (repairUsed(current) >= MAX_REPAIRS) {
      await verifyRepair.transitionOrAnomaly(id, 'noRepairsRemaining', {
        ...step, reason: 'no repairs remaining'
      }, 'engagement-block-transition-failed', stage.id);
      return;
    }
    if (!await verifyRepair.transitionOrAnomaly(id, 'verificationFailed', step,
      'engagement-verification-repair-transition-failed', stage.id)) return;
    if (!await runRepair(id, stage, 'verification-failed')) return;
    const retry = await runStage(engagementStore.read(id), stage);
    // Wave 1C: an uncertain action parked the stage for a human. This is not
    // "the repair failed" — do not block the engagement on it (the park is
    // visible on the record and resolvable), and burn no further repair.
    if (retry.reconciliationRequired) return;
    if (!retry.ok) {
      await blockEngagement(id, stage.id, 'verification could not be repaired');
      return;
    }
    upsertStageResult(id, stage.id, retry.verified ? 'verified' : 'success');
    // HA-C-1: the repair leaves the record EXECUTING until the stage is re-completed.
    if (await verifyRepair.transitionOrAnomaly(id, 'stageComplete', step,
      'engagement-verification-recomplete-failed', stage.id)) {
      await sweep(id, false);
    }
  }

  async function completionReport(record) {
    const names = record.plan.stages.map(stage => stage.name);
    const fallback = 'Engagement completed. ' + names.length + ' stages run.';
    const prompt = 'Summarize the completion of an engagement with these stages:\n' + JSON.stringify(names);
    const result = await think(prompt, null, 'completion-report', record.id);
    return result && !result.offline && result.content ? String(result.content).slice(0, 4000) : fallback;
  }

  // ---- stage-approval parking (Wave 1B: see stage-approval.js) ----
  // The old body here published a checkpoint whose continuation only resumed
  // the runner, then wrote AWAITING_STAGE_APPROVAL by hand — and the runner
  // returns unless the status is already EXECUTING, so acceptance was a no-op.
  function parkForStageApproval(record, stage) {
    return stageApprovalGate.park(record, stage);
  }

  // 1. Leash check (mandatory, fail-closed — cortex pattern). Shared by the
  // action stage's loops via the module seam; gates every stage kind. Kept
  // here because a source-pinned test asserts its per-call-approval rule.
  async function leashRefusal(record, stage, decision, ctx) {
    if (!leash || typeof leash.check !== 'function') return null;
    if (leash.prepare) await leash.prepare(decision); // B2a
    var lr = leash.check(decision, { goalId: record.goalId });
    if (!lr.allow && lr.requireConfirm && !lr.perCallApproval) { // B2a: a 'system' confirm above tier 2 can never be accepted — denied below
      // Park on a checkpoint — same connectionId:'system' discipline as forge.
      var parked = await parkActionForConfirm(record, stage, decision, lr, ctx || makeDispatchCtx(record));
      if (parked) return { ok: false, error: 'awaiting-confirm', verified: false, parked: true };
      // No confirm registry: parkActionForConfirm returned false, and the
      // refusal falls through to the deny below — never to a dispatch.
    }
    if (!lr.allow) {
      return { ok: false, error: 'leash-denied:' + (lr.reason || 'unknown') + (lr.perCallApproval ? ' (' + lr.detail + ')' : ''), verified: false };
    }
    return null;
  }

  // Wave 1C: the receipt transaction is the action stage's; the runner is
  // this module's, so the resolve's resume is fired from here.
  function resolveReconciliation(engagementId, operationId, decision, note) {
    return actionStage.resolveReconciliation(engagementId, operationId, decision, note, runEngagement);
  }

  // Action-level confirm parking (tier-3 leash). Mirrors cortex/index.js:202-209.
  async function parkActionForConfirm(record, stage, decision, leashResult, ctx) {
    if (!leash || !leash.confirm || typeof leash.confirm.create !== 'function') {
      // No confirm registry — deny honestly rather than auto-approve a gated action.
      return false;
    }
    var summary = decision.tool + ' (' + JSON.stringify(decision.args || {}).slice(0, 80) + ')';
    var confirmId = leash.confirm.create(summary, {
      decision: decision, goalId: record.goalId, tier: leashResult.tier
    }, 'system');
    bus.emit('confirm-request', Object.assign({}, decision, {
      confirmId: confirmId, summary: summary, tier: leashResult.tier,
      engagementId: record.id, stageId: stage.id
    }));
    // We do not await resolution here — the cortex/server confirm-accept path
    // resumes via leash.confirm.accept. For the executor we treat this as a
    // "parked" outcome: the stage reports parked:true and the loop stops.
    return true;
  }

  // ---- helpers ----
  function makeDispatchCtx(record, operationId) {
    return {
      // Phase 3 fix: this was `null`, which NPE'd at dispatch-action.js's
      // `effectors.breakers.allow` on any action-stage dispatch in production
      // (the unit tests' fake dispatchAction never dereferenced ctx.effectors,
      // so the bug was latent). Now the manager threads the real hub through
      // (engagements/index.js -> createEngagementExecutor deps.effectors).
      // Tests that inject their own dispatchAction fake can omit effectors
      // and still work — their fake doesn't read ctx.effectors.
      effectors: effectors || null,
      bus: bus,
      goals: null,
      memory: null,
      config: config,
      goalId: record.goalId,
      tier: 0,
      channel: 'engagement',
      // Wave 1C: forwarded by dispatch-action.js to the effector so a producer
      // that declares dedupesOperation can absorb a replay of the same action.
      // Null for the legacy path and for checks-only command verification.
      operationId: operationId || null
    };
  }

  function findStageResult(record, stageId) {
    if (!record.execution || !record.execution.stageResults) return null;
    for (var i = 0; i < record.execution.stageResults.length; i++) {
      if (record.execution.stageResults[i].stageId === stageId) return record.execution.stageResults[i];
    }
    return null;
  }

  function upsertStageResult(engagementId, stageId, status) {
    var rec = engagementStore.read(engagementId);
    if (!rec) return;
    var exec = rec.execution || { stageResults: [], currentStageId: stageId, repairBudget: { used: 0, max: MAX_REPAIRS } };
    exec = Object.assign({}, exec);
    exec.stageResults = (exec.stageResults || []).slice();
    var found = false;
    for (var i = 0; i < exec.stageResults.length; i++) {
      if (exec.stageResults[i].stageId === stageId) {
        exec.stageResults[i] = Object.assign({}, exec.stageResults[i], { status: status });
        found = true;
        break;
      }
    }
    if (!found) exec.stageResults.push({ stageId: stageId, status: status });
    exec.currentStageId = stageId;
    var now = Date.now();
    var updated = Object.assign({}, rec, { execution: exec, updatedAt: now });
    engagementStore.write(updated);
  }

  function repairUsed(record) {
    return (record.execution && record.execution.repairBudget && record.execution.repairBudget.used) || 0;
  }

  function bumpRepairUsed(engagementId) {
    var rec = engagementStore.read(engagementId);
    if (!rec) return;
    var exec = Object.assign({}, rec.execution || { stageResults: [], repairBudget: { used: 0, max: MAX_REPAIRS } });
    exec.repairBudget = Object.assign({}, exec.repairBudget || { used: 0, max: MAX_REPAIRS });
    exec.repairBudget.used = (exec.repairBudget.used || 0) + 1;
    var updated = Object.assign({}, rec, { execution: exec, updatedAt: Date.now() });
    engagementStore.write(updated);
  }

  // ---- init(): crash recovery (forge pattern) ----
  // Re-arms stage-approval checkpoints for AWAITING_STAGE_APPROVAL records.
  // For an EXECUTING record mid-stage-at-crash: resumes the runner. Wave 1C: an
  // action that already dispatched is skipped (confirmed) or parked (unclear,
  // not resumable) from its durable receipt; a receipt with no revision to key
  // it is the legacy path and still re-runs the stage from its start, which is
  // exactly the pre-1C behaviour. The plan revision is minted lazily by the
  // first action dispatch, so init() is not — and must not be — the only mint
  // point (a REST approve/unblock resume reaches the same code). Returns counts.
  function init() {
    var rearmed = 0;
    var retried = 0;
    var ids = [];
    try { ids = engagementStore.list(); } catch (_) { ids = []; }
    for (var i = 0; i < ids.length; i++) {
      var rec = null;
      try { rec = engagementStore.read(ids[i]); } catch (_) { rec = null; }
      if (!rec) continue;
      if (rec.status === 'AWAITING_STAGE_APPROVAL') {
        // Re-arm from the persisted descriptor: same checkpoint identity, same
        // plan revision, same expiry. A legacy or expired record is prompted
        // afresh against its current plan (stage-approval.js).
        if (stageApprovalGate.rearm(rec)) rearmed += 1;
      } else if (rec.status === 'EXECUTING') {
        // Honest retry: reset the in-flight stage's result so it re-runs cleanly.
        // currentStageIndex is preserved — completed stages are NOT re-run.
        retried += 1;
        // Fire-and-forget resume. Deduped by `inFlight`.
        runEngagement(rec.id).catch(function () {});
      }
    }
    if (logger && typeof logger.info === 'function') {
      try { logger.info('engagement-executor.init', { rearmed: rearmed, retried: retried }); } catch (_) {}
    }
    return { rearmed: rearmed, retried: retried };
  }

  function currentStage(rec) {
    var stages = (rec.plan && rec.plan.stages) || [];
    return stages[rec.plan.currentStageIndex || 0] || null;
  }

  return {
    runEngagement: runEngagement,
    runStages: runStages,
    runStage: runStage,
    runRepair: runRepair,
    runVerificationSweep: runVerificationSweep,
    retryVerification: id => runVerificationSweep(id, true),
    resolveReconciliation: resolveReconciliation,
    init: init
  };
}

module.exports = { createEngagementExecutor };
