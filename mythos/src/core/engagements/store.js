'use strict';

// Engagement store with atomic persistence and mutex protection
// ENGAGEMENT-SPEC section 2.1 + fs-store patterns

const { installPlanRevision } = require('./plan-revision');

function createEngagementStore({ fs, config, bus }) {
  if (!fs) throw new Error('fs required');
  if (!config) throw new Error('config required');
  // bus is optional but recommended

  // Per-record promise mutex for concurrent writes
  var mutexes = {};

  function vaultPath() {
    return 'Engagements';
  }

  // Async init creates vault/Engagements directory
  async function init() {
    try {
      // BUG: vaultPath() returns the bare relative string 'Engagements', and
      // fs-store's ensureDir() (unlike its readJSON/writeJSON/listFiles,
      // which resolve internally) takes its argument literally — every other
      // fs-store caller resolves via fs.vaultPath() first, then calls
      // ensureDir on the absolute path. This call site skipped that step, so
      // mkdirSync('Engagements') created the directory relative to
      // process.cwd() instead of inside the vault — engagementStore.init()
      // "succeeded" every boot while vault/Engagements/ silently never
      // existed (the dishonest-ok this whole handoff targets).
      fs.ensureDir(fs.vaultPath(vaultPath()));
      if (bus) bus.emit('engagement.store.init', { ok: true });
    } catch (err) {
      if (bus) bus.emit('health.anomaly', {
        kind: 'engagement-store-init-failed',
        error: err.message
      });
      throw err;
    }
  }

  // Wave 1B (2026-12-04): every durable plan gets a server-minted revision at
  // the one point where it becomes durable. Doing it here rather than at each
  // author covers every writer — plan-builder, a transition, a repair rewrite —
  // and cannot be forgotten by the next one. The comparison is against what is
  // ALREADY on disk, so progress writes (stage index, receipts, an approval
  // descriptor) carry the revision forward while any authored change mints a
  // new one. See plan-revision.js for why this is an identity and not a hash.
  function write(record) {
    if (!record || !record.id) {
      throw new Error('Valid engagement record with id required');
    }
    var relPath = vaultPath() + '/' + record.id + '.json';
    var previous = null;
    if (typeof fs.readJSON === 'function') {
      try { previous = fs.readJSON(relPath, null); } catch (_) { previous = null; }
    }
    var persistedPlan = installPlanRevision(
      withRequiredChecks(record.plan),
      previous ? withRequiredChecks(previous.plan) : null
    );
    return fs.writeJSON(relPath, { ...record, plan: persistedPlan });
  }

  function withRequiredChecks(plan) {
    if (!Array.isArray(plan?.stages)) return plan;
    return {
      ...plan,
      stages: plan.stages.map(stage => stage && ({
        ...stage,
        verification: { ...stage.verification, required: stage.verification?.required !== false }
      }))
    };
  }

  // H9: validateEngagement() only ever ran from create() — read/get/list/
  // update never validated, and engagements/index.js reaches into
  // record.interview/spec/plan/execution/completion with no defaulting, so
  // any future required nested field (or a legacy/corrupt file missing one)
  // throws a bare TypeError deep in a transition instead of degrading.
  // Mirrors goals/index.js's load-time back-fill (its init(), around
  // :750-763): every record read from disk gets its known nested sections
  // defaulted to the same empty shape create() would have written, so old
  // data never crashes new code.
  function backfillRecord(record) {
    if (!record) return record;
    record.interview = record.interview || { questions: [] };
    record.spec = record.spec || { markdown: '', schema: {}, recommendations: [], selectedRecommendation: null };
    record.plan = withRequiredChecks(record.plan) || { stages: [], currentStageIndex: 0 };
    record.execution = record.execution || { stageResults: [], currentStageId: null, repairBudget: { used: 0, max: 3 } };
    record.completion = record.completion || { reportMarkdown: '', artifactRefs: [], verificationSummary: { passed: 0, failed: 0, repaired: 0 }, completedAt: null };
    return record;
  }

  function read(id) {
    var relPath = vaultPath() + '/' + id + '.json';
    return backfillRecord(fs.readJSON(relPath, null));
  }

  function list() {
    var files = fs.listFiles(vaultPath(), '.json');
    return files.map(function(f) {
      return f.name.replace('.json', '');
    });
  }

  function acquireMutex(id) {
    var promise = new Promise(function(resolve) {
      if (!mutexes[id]) {
        mutexes[id] = { queue: [], locked: false };
      }

      if (!mutexes[id].locked) {
        mutexes[id].locked = true;
        resolve(createReleaseFunction(id));
      } else {
        mutexes[id].queue.push(resolve);
      }
    });
    return promise;
  }

  function createReleaseFunction(id) {
    return function release() {
      if (!mutexes[id]) return;

      var next = mutexes[id].queue.shift();
      if (next) {
        next(createReleaseFunction(id));
      } else {
        mutexes[id].locked = false;
      }
    };
  }

  function emitEvent(event, payload) {
    if (bus) bus.emit(event, payload);
  }

  // Get engagement by id with validation
  async function get(id) {
    var record = read(id);
    return record;
  }

  // Save engagement record (update version and timestamp)
  async function save(id, patch) {
    var acquired = await acquireMutex(id);
    try {
      var record = read(id);
      if (!record) throw new Error('Engagement not found: ' + id);
      var now = Date.now();
      var updated = Object.assign({}, record, patch, {
        version: record.version + 1,
        updatedAt: now
      });
      write(updated);
      if (bus) bus.emit('engagement.saved', { id: id, version: updated.version });
      return updated;
    } finally {
      acquired();
    }
  }

  // Create new engagement
  async function create(record) {
    var id = record.id;
    if (!id) {
      throw new Error('Engagement must have id');
    }

    // Validate before write
    var validation = require('./schema').validateEngagement(record);
    if (!validation.ok) {
      throw new Error('Invalid engagement: ' + validation.errors.join(', '));
    }

    write(record);
    return record;
  }

  // Delete engagement
  async function remove(id) {
    var acquired = await acquireMutex(id);
    try {
      fs.removeFile(vaultPath() + '/' + id + '.json');
      if (bus) bus.emit('engagement.removed', { id: id });
    } finally {
      acquired();
    }
  }

  // Update engagement (atomic with mutex)
  async function update(id, patch) {
    var acquired = await acquireMutex(id);
    try {
      var record = read(id);
      if (!record) {
        throw new Error('Engagement not found: ' + id);
      }
      // Monotonic updatedAt: a versioned, immutable-history record must never
      // carry an equal-or-older timestamp than the version it replaces. Two
      // updates inside the same wall-clock millisecond (or clock skew) could
      // produce that, and it raced a test on CI (2026-08-16: "updates record
      // immutably" asserts strict >). Nudge to old+1 rather than wait — the
      // ordering property is what matters, not clock fidelity.
      var now = Math.max(Date.now(), (record.updatedAt || 0) + 1);
      var updated = Object.assign({}, record, patch, {
        version: record.version + 1,
        updatedAt: now
      });
      write(updated);
      return updated;
    } finally {
      acquired();
    }
  }

  return {
    init: init,
    write: write,
    read: read,
    list: list,
    acquireMutex: acquireMutex,
    emitEvent: emitEvent,
    get: get,
    save: save,
    create: create,
    remove: remove,
    update: update,
    vaultPath: vaultPath
  };
}

module.exports = { createEngagementStore };
