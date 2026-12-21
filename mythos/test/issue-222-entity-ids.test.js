'use strict';

// Issue #222 (red-team HA-L-1, 2026-12-17): generated entity ids used
// Date.now() + Math.floor(Math.random() * 1000). Two entities created in the
// same millisecond collide with ~1/1000 odds; under a frozen clock (and a
// constant Math.random, which is how the tests below reproduce it) they collide
// every time — addCards() produced a list of identical ids, and enqueue()
// overwrote the first job record with the second.
//
// THE FIX. Every listed site now uses crypto.randomUUID(), the same generator
// already used by forge/orchestrator/from-documents. Prefixes and id shapes are
// preserved.
//
// Mutation probes (run 2026-12-20; each of the 9 listed sites reverted to its
// old Date.now()+Math.floor(Math.random()*1000) line, mutation diffed, test run
// under the frozen Date.now + constant Math.random fixture, file restored
// sha256-exact = calendar 79dda072…, pipeline df9b5bf6…, kanban 87954b68…,
// build-runner 21e09476…, server/index.js c9045fe7…):
//   P1 calendar nextId        -> calendar test red (two colliding rem- ids)
//   P2 pipeline capture       -> pipeline test red (identical pipe- ids, one file)
//   P3 kanban addCard         -> kanban test red (two single cards collide)
//   P4 kanban addCards        -> kanban test red (batch cards collide)
//   P5 build-runner enqueue   -> build test red (two job- ids, record overwritten)
//   P6 server frame id        -> server test red (camera-frame ids collide)
//   P7 server campower id     -> server test red (camera-power ids collide)
//   P8 server openweb id      -> server test red (open-web ids collide)
//   P9 server closepanel id   -> server test red (close-panel ids collide)
// P3's first fixture only made one addCard call and survived the addCard-only
// mutation; the fixture now calls addCard twice, so the probe goes red.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const WebSocket = require('ws');
const { tempVaultDir, cleanupVaultDir, fakeBus, waitForJobFinished } = require('./helpers');
const { createFsStore } = require('../src/core/memory/fs-store');
const { createCalendarEffector } = require('../src/core/effectors/from-calendar');
const { createPipelineEffector } = require('../src/core/effectors/pipeline');
const { createKanbanEffector } = require('../src/core/effectors/kanban');
const { createBuildRunner } = require('../src/core/effectors/build-runner');
const { createBus } = require('../src/core/bus');
const { createServer } = require('../server');

function withFrozenClock(fn) {
  const realNow = Date.now;
  const realRandom = Math.random;
  Date.now = () => 1800000000000;
  Math.random = () => 0.5;
  try { return fn(); } finally { Date.now = realNow; Math.random = realRandom; }
}

test('#222: two calendar reminders created in the same frozen millisecond get distinct ids', () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    const cal = createCalendarEffector({ fs, bus: null });
    const [a, b] = withFrozenClock(() => ([
      cal.addReminder({ text: 'first', when: 'in 30 minutes' }),
      cal.addReminder({ text: 'second', when: 'in 30 minutes' }),
    ]));
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(b.ok, true, JSON.stringify(b));
    const ida = a.result.reminder.id;
    const idb = b.result.reminder.id;
    assert.match(ida, /^rem-/);
    assert.match(idb, /^rem-/);
    assert.notEqual(ida, idb, 'same-millisecond reminders collided on ' + ida);
    const stored = fs.readJSON('Calendar/reminders.json', []);
    assert.equal(stored.length, 2, 'both reminders must be persisted, not one overwriting the other');
    assert.notEqual(stored[0].id, stored[1].id);
  } finally { cleanupVaultDir(dir); }
});

test('#222: two pipeline cards captured in the same frozen millisecond get distinct ids and files', () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    const pipeline = createPipelineEffector({ fs });
    const [a, b] = withFrozenClock(() => ([
      pipeline.capture('first card'),
      pipeline.capture('second card'),
    ]));
    assert.match(a.id, /^pipe-/);
    assert.match(b.id, /^pipe-/);
    assert.notEqual(a.id, b.id, 'same-millisecond pipeline cards collided on ' + a.id);
    const files = fs.listFiles('Pipeline/capture', '.json');
    assert.equal(files.length, 2, 'each captured card must have its own file');
  } finally { cleanupVaultDir(dir); }
});

test('#222: kanban addCards/addCard in the same frozen millisecond get distinct ids', () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    const kanban = createKanbanEffector({ fs, bus: null });
    const created = withFrozenClock(() => {
      const batch = kanban.addCards([{ title: 'one' }, { title: 'two' }]);
      const singleA = kanban.addCard('three');
      const singleB = kanban.addCard('four');
      return [...batch, singleA, singleB];
    });
    const ids = created.map((c) => c.id);
    for (const id of ids) assert.match(id, /^card-/);
    assert.equal(new Set(ids).size, 4, 'kanban card ids collided: ' + ids.join(', '));
    const board = kanban.listBoard();
    assert.equal(board.cards.length, 4);
    assert.equal(new Set(board.cards.map((c) => c.id)).size, 4);
  } finally { cleanupVaultDir(dir); }
});

test('#222: two build jobs enqueued in the same frozen millisecond get distinct ids', async () => {
  const dir = tempVaultDir();
  try {
    const fs = createFsStore(() => dir, null);
    const brain = { think: async () => ({ content: 'ok', offline: false }) };
    const runner = createBuildRunner({ config: {}, brain, bus: fakeBus(), vault: fs });
    const [j1, j2] = withFrozenClock(() => ([
      runner.enqueue({ kind: 'test', prompt: 'first job', run: async () => ({}) }),
      runner.enqueue({ kind: 'test', prompt: 'second job', run: async () => ({}) }),
    ]));
    assert.match(j1.id, /^job-/);
    assert.match(j2.id, /^job-/);
    assert.notEqual(j1.id, j2.id, 'same-millisecond build jobs collided on ' + j1.id);
    assert.equal(runner.listJobs().length, 2, 'the second enqueue must not overwrite the first job record');
    await waitForJobFinished(runner, j1.id);
    await waitForJobFinished(runner, j2.id);
  } finally { cleanupVaultDir(dir); }
});

function serverBaseDeps(bus) {
  return {
    bus,
    config: { MYTHOS_PORT: 0, MYTHOS_BIND: '127.0.0.1', MYTHOS_NAME: 'TEST', MYTHOS_IDLE_SALIENCE: 0.3, ACTION_TIMEOUT_MS: 30000 },
    logger: { info() {}, warn() {}, error() {} },
    memory: { working: { tick: 0, activeGoalId: null }, episodic: { write: async () => {} }, fs: { vaultPath: (...s) => path.join('/test-vault', ...s) } },
    goalsEffector: { listGoals: () => [], stats: () => ({ total: 0, done: 0, active: 0 }) },
    kanbanEffector: { listBoard: () => ({ cards: [] }) },
    pipelineEffector: { listAll: () => ({}) },
    effectors: { breakers: new Map(), invoke: async () => ({ ok: true }), effectors: new Map() },
    leash: { confirm: { create: () => 'cf-1', accept: () => null, reject: () => true } },
    goals: { debitBudget: () => {} },
    probes: { getStatus: async () => ({}) },
    agentActions: {},
    buildRunner: { getJob: () => null, onJobUpdate: () => () => {} },
  };
}

function waitFor(fn, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function check() {
      let ok;
      try { ok = fn(); } catch { ok = false; }
      if (ok) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor: condition never became true'));
      setTimeout(check, 10);
    })();
  });
}

test('#222: server request ids are distinct for same-millisecond calls (frame, camera power, widget render, close panel)', async () => {
  const bus = createBus({ historySize: 50 });
  const server = createServer(serverBaseDeps(bus));
  await server.ready;
  const { port } = server.httpServer.address();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const seen = { 'camera-frame-request': [], 'camera-power-request': [], 'open-web': [], 'close-panel': [] };
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg && Object.prototype.hasOwnProperty.call(seen, msg.type)) seen[msg.type].push(msg);
  });
  try {
    const promises = withFrozenClock(() => ([
      server.requestCameraFrame(),
      server.requestCameraFrame(),
      server.requestCameraPower(),
      server.requestCameraPower(),
      server.requestWidgetRender({ widgetType: 'clock', title: 'Clock' }),
      server.requestWidgetRender({ widgetType: 'clock', title: 'Clock' }),
      server.requestClosePanel(false),
      server.requestClosePanel(false),
    ]));
    await waitFor(() => seen['camera-frame-request'].length === 2 && seen['camera-power-request'].length === 2
      && seen['open-web'].length === 2 && seen['close-panel'].length === 2);
    const frameIds = seen['camera-frame-request'].map((m) => m.frameReqId);
    const powerIds = seen['camera-power-request'].map((m) => m.reqId);
    const webIds = seen['open-web'].map((m) => m.reqId);
    const closeIds = seen['close-panel'].map((m) => m.reqId);
    // Ack every observed id so the server's pending timers are cleared on the
    // green path (and as many as possible on the red path).
    for (const id of frameIds) ws.send(JSON.stringify({ type: 'camera-frame', frameReqId: id, image: 'x' }));
    for (const id of powerIds) ws.send(JSON.stringify({ type: 'camera-power-ack', reqId: id, on: true, state: 'watching' }));
    for (const id of webIds) ws.send(JSON.stringify({ type: 'open-web-ack', reqId: id, mounted: true }));
    for (const id of closeIds) ws.send(JSON.stringify({ type: 'close-panel-ack', reqId: id, overlaysClosed: 0, widgetsClosed: 0 }));
    await Promise.race([Promise.all(promises), new Promise((r) => setTimeout(r, 500))]);

    assert.equal(new Set(frameIds).size, 2, 'camera-frame ids collided: ' + frameIds.join(', '));
    assert.equal(new Set(powerIds).size, 2, 'camera-power ids collided: ' + powerIds.join(', '));
    assert.equal(new Set(webIds).size, 2, 'open-web ids collided: ' + webIds.join(', '));
    assert.equal(new Set(closeIds).size, 2, 'close-panel ids collided: ' + closeIds.join(', '));
    for (const id of frameIds) assert.match(id, /^frame-/);
    for (const id of powerIds) assert.match(id, /^campower-/);
    for (const id of webIds) assert.match(id, /^openweb-/);
    for (const id of closeIds) assert.match(id, /^closepanel-/);
  } finally {
    ws.close();
    await server.stop();
  }
});
