'use strict';

// Slice 5 — live screen burst (opt-in + burst).
//
// Contract under test:
//   - schema.js exposes LIVE_SCREEN_BURST_FPS (number, default 2, 1..4) and
//     LIVE_SCREEN_BURST_TAIL_MS (number, default 3000, 0..30000); bad config is
//     rejected by validate(), and every consumer clamps defensively anyway.
//   - Desktop membership is derived from hub catalog metadata: tool declarations
//     carry desktop:true, adapter.js describeMeta() exposes it, hub.catalog()
//     returns it, and server dispatch never checks a hand-typed tool list.
//   - The server burst state machine starts on desktop-tool dispatch, tails for
//     TAIL_MS after the last in-flight desktop tool ends, stops on tail expiry,
//     and only sends {type:'live-screen-rate', active, fps, tailMs} when the
//     connection's Live session is open and sharing is enabled.
//   - live-session's sendVideoFrame rate limit uses the burst interval while
//     active and still never arms idle (video is not speech).
//   - The renderer's pure rate timer accepts live-screen-rate, clamps values to
//     schema bounds, and auto-reverts to base fps after tailMs even if a stop
//     message is lost.
//
// Mutation probes — run 2026-12-18; every probe was applied, the named test run
// alone, confirmed RED for the stated reason, and the file restored byte-exact.
//   P1  schema default burst fps 2→3        → "schema defines bounded burst fps/tail" RED
//   P2  schema bound min/max 1..4→0..9       → "validate rejects out-of-range burst values" RED
//   P3  adapter drops desktop in describeMeta→ "describeMeta exposes desktop…" RED
//   P4  from-pc ui_click loses desktop:true  → "desktop tool families declare…" RED
//   P5  burst end stops immediately (ms>=0)  → "start → tail → stop…" RED
//   P6  begin() no longer clears tail timer  → "a new begin during the tail…" RED
//       (first attempt SURVIVED because inFlight>0 made the stale timer a no-op;
//        added pending()===0 assertion, P6b RED.)
//   P7  registry ignores catalog desktop flag→ "run() bursts only for catalog tools" RED
//       (first run's --test-name-pattern escaping selected no tests — false green;
//        rerun with a plain substring pattern, P7b RED.)
//   P8  registry drops .finally(end)         → "ends the burst even when the tool throws" RED
//   P9  server removes screenBursts.attach   → "server sends rate frames around desktop-tool dispatch" RED
//   P10 video gate ignores burstActive       → "gate accepts frames at burst rate…" RED
//   P11 clampNumber returns raw number       → "tail 0 stops immediately; malformed values clamp" RED
//   P12 live-session setState reset removed  → "live-session exposes setScreenBurst…" RED
//   P13 renderer MAX_SCREEN_FPS 4→10         → "clamps fps and tail…" RED
//   P14 renderer tail callback no revert     → "accepts live-screen-rate…auto-reverts" RED
//   P15 screen-share drops onFpsChange       → "screen-share.js wires the rate message…" RED
//   P16 bridge closed→stopScreenShare (retired in f44feda4 for BUG-059 auto-reopen; replaced by the follow-up closed/disabled pin)
//   P17 /api/config/s2s stops clamping burst → "Slice 5: screen-share burst values are clamped" RED
//   P18 .env.example burst fps line removed  → "every burst key is documented" RED
//   P19 registry notify ignores sharing flag → "never sends a rate message when no Live session…" RED
//   P20 handleConfirmReply drops connectionId → confirm-accept path in "server sends rate frames…" RED
// Adjacent cases that stayed green throughout: non-desktop dispatch sends nothing;
// burst fps/tail default values; screen-share disabled refusal still beats an active burst.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

const MYTHOS_DIR = path.join(__dirname, '..');
const { SCHEMA } = require('../src/core/config/schema');
const { validate } = require('../src/core/config');
const burst = require('../src/core/voice/live-screen-burst');
const { createLiveVideoGate } = require('../src/core/voice/live-video-gate');
const { effectorFromTool } = require('../src/core/effectors/adapter');
const { createEffectorHub } = require('../src/core/effectors/hub');
const { createLiveSession } = require('../src/core/voice/live-session');

function readSource(...segs) { return fs.readFileSync(path.join(...segs), 'utf8'); }

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      const handle = { id, unref() {} };
      timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0), handle });
      return handle;
    },
    clearTimer(handle) { if (handle && handle.id) timers.delete(handle.id); },
    advance(ms) {
      now += ms;
      let fired = true;
      while (fired) {
        fired = false;
        for (const [id, timer] of [...timers]) {
          if (timer.at <= now) {
            timers.delete(id);
            fired = true;
            timer.fn();
          }
        }
      }
    },
    pending: () => timers.size,
  };
}

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.OPEN = 1;
    this.CLOSED = 3;
    this.readyState = 0;
    this.sent = [];
  }
  send(json) { this.sent.push(JSON.parse(json)); }
  close() { this.closed = true; this.readyState = this.CLOSED; this.emit('close', 1000, 'test-close'); }
  simulateOpen() { this.readyState = this.OPEN; this.emit('open'); }
  serverFrame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
}

async function openFakeSession(config) {
  const sockets = [];
  process.env.GOOGLE_API_KEY = 'test-key-slice5';
  const session = createLiveSession({
    config,
    bus: { emit() {} },
    logger: { warn() {}, info() {} },
    spend: { recordCall() {} },
    breakers: { allow: () => true, fail() {}, success() {} },
    systemInstruction: 'test',
    functionDeclarations: [],
    onAudioOut() {}, onTranscript() {}, onState() {}, onTurnComplete() {},
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
  });
  const pending = session.open();
  sockets[0].simulateOpen();
  sockets[0].serverFrame({ setupComplete: {} });
  assert.equal(await pending, true, 'fake session must reach open');
  sockets[0].sent.length = 0;
  return { session, socket: sockets[0], sockets };
}

function videoFrames(socket) {
  return socket.sent.filter((m) => m && m.realtimeInput && m.realtimeInput.video);
}

describe('Slice 5 — config schema and /api/config/s2s exposure', () => {
  it('schema defines bounded burst fps/tail and keeps screen share opt-in', () => {
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_FPS.type, 'number');
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_FPS.default, 2);
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_FPS.min, 1);
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_FPS.max, 4);
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_TAIL_MS.type, 'number');
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_TAIL_MS.default, 3000);
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_TAIL_MS.min, 0);
    assert.equal(SCHEMA.LIVE_SCREEN_BURST_TAIL_MS.max, 30000);
    assert.equal(SCHEMA.LIVE_SCREEN_SHARE_ENABLED.default, false);
    assert.equal(SCHEMA.LIVE_SCREEN_FPS.default, 0.5);
  });

  it('validate rejects out-of-range burst values and accepts defaults', () => {
    const badHigh = validate({ LIVE_SCREEN_BURST_FPS: '5' }, SCHEMA);
    assert.equal(badHigh.ok, false);
    assert.ok(badHigh.errors.some((e) => /LIVE_SCREEN_BURST_FPS=5 above maximum 4/.test(e)));
    const badLow = validate({ LIVE_SCREEN_BURST_FPS: '0.5' }, SCHEMA);
    assert.equal(badLow.ok, false);
    assert.ok(badLow.errors.some((e) => /LIVE_SCREEN_BURST_FPS=0.5 below minimum 1/.test(e)));
    const badTail = validate({ LIVE_SCREEN_BURST_TAIL_MS: '-1' }, SCHEMA);
    assert.equal(badTail.ok, false);
    assert.ok(badTail.errors.some((e) => /LIVE_SCREEN_BURST_TAIL_MS=-1 below minimum 0/.test(e)));
    const badTailHigh = validate({ LIVE_SCREEN_BURST_TAIL_MS: '30001' }, SCHEMA);
    assert.equal(badTailHigh.ok, false);
    assert.ok(badTailHigh.errors.some((e) => /above maximum 30000/.test(e)));
    const good = validate({}, SCHEMA);
    assert.equal(good.ok, true);
    assert.equal(good.config.LIVE_SCREEN_BURST_FPS, 2);
    assert.equal(good.config.LIVE_SCREEN_BURST_TAIL_MS, 3000);
  });

  it('every burst key is documented in .env.example', () => {
    const env = readSource(MYTHOS_DIR, '.env.example');
    for (const key of ['LIVE_SCREEN_BURST_FPS', 'LIVE_SCREEN_BURST_TAIL_MS']) {
      assert.ok(env.includes(key), key + ' must be documented');
    }
  });
});

describe('Slice 5 — desktop membership is derived through adapter/hub metadata', () => {
  it('describeMeta exposes desktop and hub.catalog carries it', () => {
    const eff = effectorFromTool({ name: 'x_desktop', description: 'd', params: {}, desktop: true, fn: async () => ({ ok: true }) });
    assert.equal(eff.describeMeta().desktop, true);
    const plain = effectorFromTool({ name: 'x_plain', description: 'd', params: {}, fn: async () => ({ ok: true }) });
    assert.equal(plain.describeMeta().desktop, false);
    const hub = createEffectorHub({ bus: { emit() {} }, config: {} });
    hub.register(eff);
    hub.register(plain);
    const meta = hub.catalog();
    assert.equal(meta.find((t) => t.name === 'x_desktop').desktop, true);
    assert.equal(meta.find((t) => t.name === 'x_plain').desktop, false);
  });

  it('desktop tool families declare desktop:true; non-desktop pc tools do not', () => {
    const fromCua = require('../src/core/effectors/from-cua').TOOLS;
    assert.ok(fromCua.length > 0);
    for (const tool of fromCua) assert.equal(tool.desktop, true, tool.name + ' must be desktop:true');
    const { makeCuaPointerTools } = require('../src/core/effectors/from-cua-pointer');
    const pointer = makeCuaPointerTools({
      cuaDriver: {}, evidence: { unverified: (v) => v }, coerceWindowId: (v) => v,
      windowGuidance: () => '', fetchAndCacheWindows: async () => [], formatWindowList: () => '',
      cuaErrText: () => '', offlineFail: () => null, requireOnline: () => true,
    });
    for (const tool of pointer) assert.equal(tool.desktop, true, tool.name + ' must be desktop:true');
    const pick = require('../src/core/effectors/from-desktop-pick').TOOLS;
    for (const tool of pick) assert.equal(tool.desktop, true, tool.name + ' must be desktop:true');
    const { buildTools } = require('../src/core/effectors/from-desktop');
    for (const tool of buildTools({})) assert.equal(tool.desktop, true, tool.name + ' must be desktop:true');

    const pc = require('../src/core/effectors/from-pc').TOOLS;
    const nonDesktop = new Set(['media_key', 'get_volume', 'set_volume', 'set_app_volume', 'get_app_volume', 'set_app_mute', 'write_note', 'ambient_awareness', 'media_status', 'set_wallpaper']);
    for (const tool of pc) assert.equal(tool.desktop === true, !nonDesktop.has(tool.name), tool.name + ' desktop classification');
    const computer = require('../src/core/effectors/from-computer').TOOLS;
    for (const name of ['open_file', 'open_folder']) {
      const tool = computer.find((t) => t.name === name);
      assert.equal(tool.desktop, true, name + ' opens a desktop app window');
    }
  });

  it('desktopToolNames reads the catalog and degrades safely without one', () => {
    assert.deepEqual([...burst.desktopToolNames({ catalog: () => [{ name: 'a', desktop: true }, { name: 'b' }, null, { desktop: true }, { name: 7, desktop: true }] })], ['a']);
    assert.deepEqual([...burst.desktopToolNames(null)], []);
    assert.deepEqual([...burst.desktopToolNames({ catalog: () => { throw new Error('no hub'); } })], []); assert.deepEqual([...burst.desktopToolNames({ catalog: () => null })], []);
  });
});

describe('Slice 5 — burst state machine', () => {
  it('start → tail → stop sends clamped rates and resets on tail expiry', () => {
    const timers = fakeTimers();
    const rates = [];
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rates.push(r),
    });
    const t = c.begin();
    assert.equal(c.isActive(), true);
    assert.deepEqual(rates, [{ active: true, fps: 2, tailMs: 100, holding: true }]);
    c.end(t);
    assert.equal(c.isActive(), true, 'tail keeps the burst active after the tool returns');
    assert.deepEqual(rates[1], { active: true, fps: 2, tailMs: 100 });
    timers.advance(99);
    assert.equal(c.isActive(), true);
    timers.advance(1);
    assert.equal(c.isActive(), false);
    assert.deepEqual(rates, [
      { active: true, fps: 2, tailMs: 100, holding: true },
      { active: true, fps: 2, tailMs: 100 },
      { active: false, fps: 0.5, tailMs: 100 },
    ]);
    assert.equal(timers.pending(), 0);
  });

  it('a new begin during the tail cancels the old timer with no duplicate start', () => {
    const timers = fakeTimers();
    const rates = [];
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rates.push(r),
    });
    const t1 = c.begin(); c.end(t1);
    timers.advance(60);
    const t2 = c.begin();
    assert.equal(timers.pending(), 0, 'begin must clear the pending tail timer');
    timers.advance(100); // old timer would have fired here
    assert.equal(c.isActive(), true, 'old tail timer must be cancelled by the new begin');
    assert.equal(rates.length, 3, 'tail-grab re-sends a holding rate after the earlier tail-start');
    assert.equal(rates[2].holding, true);
    c.end(t2);
    timers.advance(100);
    assert.equal(c.isActive(), false);
    assert.equal(rates.filter((r) => r.active === false).length, 1);
  });

  it('parallel in-flight tools keep the burst active until the last one ends', () => {
    const timers = fakeTimers();
    const rates = [];
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rates.push(r),
    });
    const t1 = c.begin(); const t2 = c.begin(); c.end(t1);
    assert.equal(c.isActive(), true);
    assert.equal(timers.pending(), 0, 'one tool still in flight means no tail timer yet');
    c.end(t2);
    assert.equal(timers.pending(), 1);
    timers.advance(100);
    assert.equal(c.isActive(), false);
  });

  it('tail 0 stops immediately on end; malformed values clamp to schema bounds', () => {
    const timers = fakeTimers();
    const rates = [];
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 99, LIVE_SCREEN_BURST_FPS: 99, LIVE_SCREEN_BURST_TAIL_MS: 0 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rates.push(r),
    });
    const t = c.begin(); c.end(t);
    assert.equal(c.isActive(), false);
    assert.deepEqual(rates, [
      { active: true, fps: 4, tailMs: 0, holding: true },
      { active: false, fps: 4, tailMs: 0 },
    ]);
    const timers2 = fakeTimers();
    const low = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: -2, LIVE_SCREEN_BURST_FPS: 0, LIVE_SCREEN_BURST_TAIL_MS: -5 },
      setTimer: timers2.setTimer, clearTimer: timers2.clearTimer,
    });
    assert.deepEqual(low.currentRate(), { active: false, fps: 0.1, tailMs: 0 });
    const bad = burst.createLiveScreenBurst({ config: { LIVE_SCREEN_FPS: 'nope', LIVE_SCREEN_BURST_FPS: 'nope', LIVE_SCREEN_BURST_TAIL_MS: 'nope' } });
    assert.deepEqual(bad.currentRate(), { active: false, fps: 0.5, tailMs: 3000 });
  });

  it('reset cancels the tail and notifies stop; dispose cancels silently', () => {
    const timers = fakeTimers();
    const rates = [];
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rates.push(r),
    });
    const t = c.begin(); c.end(t); c.reset(); c.reset(); c.end(t);
    assert.equal(c.isActive(), false);
    assert.equal(timers.pending(), 0);
    assert.equal(rates.length, 3);
    rates.length = 0;
    c.begin();
    c.dispose();
    assert.equal(c.isActive(), false);
    assert.equal(timers.pending(), 0);
    assert.equal(rates.length, 1, 'dispose does not send a final rate after teardown');
  });
});

describe('Slice 5 — burst registry around dispatch', () => {
  function makeRegistry(overrides = {}) {
    const timers = fakeTimers();
    const sent = [];
    const live = { open: true, burst: [], isOpen() { return this.open; }, setScreenBurst(v) { this.burst.push(v); } };
    const config = Object.assign({ LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 }, overrides.config || {});
    const effectors = overrides.effectors || {
      catalog: () => [{ name: 'cua_click', desktop: true }, { name: 'set_volume', desktop: false }, { name: 'desktop_click', desktop: true }],
    };
    const registry = burst.createLiveScreenBursts({ effectors, config, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    const controller = registry.attach('conn-1', { send: (m) => sent.push(m), getLiveSession: () => live });
    return { timers, sent, live, config, registry, controller };
  }

  it('run() bursts only for catalog tools with desktop:true on the matching connection', async () => {
    const { timers, sent, live, registry } = makeRegistry();
    assert.equal(await registry.run('conn-1', 'set_volume', async () => 'plain'), 'plain');
    assert.equal(sent.length, 0);

    const result = await registry.run('conn-1', 'cua_click', async () => {
      assert.equal(registry.isActive('conn-1'), true);
      return 'clicked';
    });
    assert.equal(result, 'clicked');
    assert.deepEqual(live.burst, [true, true]);
    assert.deepEqual(sent[0], { type: 'live-screen-rate', active: true, fps: 2, tailMs: 100, holding: true });
    assert.deepEqual(sent[1], { type: 'live-screen-rate', active: true, fps: 2, tailMs: 100 });
    assert.equal(registry.isActive('conn-1'), true, 'tail timer keeps burst active');
    timers.advance(100);
    assert.deepEqual(live.burst, [true, true, false]);
    assert.deepEqual(sent[2], { type: 'live-screen-rate', active: false, fps: 0.5, tailMs: 100 });
    assert.equal(registry.isActive('conn-1'), false);

    await registry.run('other-conn', 'cua_click', async () => 'no-controller');
    assert.equal(sent.length, 3, 'a different connection must not receive rate frames');
  });

  it('ends the burst even when the tool throws or rejects', async () => {
    const timers = fakeTimers();
    const sent = [];
    const live = { isOpen: () => true, burst: [], setScreenBurst(v) { this.burst.push(v); } };
    const registry = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'cua_click', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 50 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    });
    registry.attach('c', { send: (m) => sent.push(m), getLiveSession: () => live });
    await assert.rejects(registry.run('c', 'cua_click', async () => { throw new Error('boom'); }), /boom/);
    assert.equal(registry.isActive('c'), true);
    // synchronous throw path
    assert.throws(() => registry.run('c', 'cua_click', () => { throw new Error('sync-boom'); }), /sync-boom/);
    timers.advance(50);
    assert.equal(registry.isActive('c'), false);
    assert.equal(sent.filter((m) => m.active === false).length, 1);
  });

  it('never sends a rate message when no Live session is open or sharing is disabled', async () => {
    const { sent, live, registry } = makeRegistry();
    live.open = false;
    await registry.run('conn-1', 'cua_click', async () => 'closed-live');
    assert.equal(sent.length, 0);
    assert.equal(live.burst.length, 0);
    live.open = true;

    const disabled = makeRegistry({ config: { LIVE_SCREEN_SHARE_ENABLED: false } });
    await disabled.registry.run('conn-1', 'cua_click', async () => 'disabled');
    assert.equal(disabled.sent.length, 0);
    disabled.timers.advance(100);
    assert.equal(disabled.sent.length, 0);
  });

  it('detach cancels a pending tail without sending; reset stops an active burst', async () => {
    const { timers, sent, registry } = makeRegistry();
    await registry.run('conn-1', 'cua_click', async () => 'done');
    assert.equal(sent.length, 2);
    registry.detach('conn-1');
    timers.advance(100);
    assert.equal(sent.length, 2, 'detached connection must not receive a late stop');

    const second = makeRegistry();
    await second.registry.run('conn-1', 'cua_click', async () => 'done');
    second.registry.reset('conn-1'); assert.equal(second.sent.length, 3, 'reset sends stop immediately');
    second.timers.advance(100);
    assert.equal(second.sent.length, 3);
    assert.equal(second.sent[2].active, false);
  });
});

describe('Slice 5 — live-session video gate uses burst interval and never arms idle', () => {
  function withFakeNow(fn) {
    const realNow = Date.now;
    let t = 1000000;
    Date.now = () => t;
    try { return fn({ advance: (ms) => { t += ms; }, now: () => t }); }
    finally { Date.now = realNow; }
  }

  it('gate accepts frames at burst rate only while burst is active, with clamped config', () => {
    withFakeNow(({ advance }) => {
      let state = 'open';
      const sent = [];
      const gate = createLiveVideoGate({
        config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2 },
        logger: { warn() {}, info() {} },
        sendRaw: (f) => { sent.push(f); return true; },
        getState: () => state,
      });
      assert.equal(gate.sendVideoFrame('A'), true);
      advance(300);
      assert.equal(gate.sendVideoFrame('A'), false, 'base 0.5 fps interval is 1000 ms');
      advance(700);
      assert.equal(gate.sendVideoFrame('A'), true);
      gate.setBurst(true);
      advance(249);
      assert.equal(gate.sendVideoFrame('A'), false, 'burst 2 fps interval is 250 ms');
      advance(1);
      assert.equal(gate.sendVideoFrame('A'), true);
      gate.setBurst(false);
      advance(300);
      assert.equal(gate.sendVideoFrame('A'), false, 'after burst, 0.5 fps applies again');
      advance(700);
      assert.equal(gate.sendVideoFrame('A'), true);
      advance(1000); state = 'closed';
      assert.equal(gate.sendVideoFrame('A'), false, 'closed session still refuses');
      assert.ok(sent.length >= 4);
    });
  });

  it('burst fps is clamped to 1..4 and base fps to 0.1..4', () => {
    const make = (cfg) => createLiveVideoGate({ config: Object.assign({ LIVE_SCREEN_SHARE_ENABLED: true }, cfg), logger: { warn() {} }, sendRaw: () => true, getState: () => 'open' });
    const highBurst = make({ LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 99 });
    assert.equal(highBurst.isBurst(), false, 'burst is off until setBurst(true)');
    highBurst.setBurst(true);
    assert.equal(highBurst.isBurst(), true);
    assert.equal(highBurst.minVideoFrameIntervalMs(), 125, 'burst fps clamps to 4 → 125ms');
    const lowBurst = make({ LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 0 });
    lowBurst.setBurst(true);
    assert.equal(lowBurst.minVideoFrameIntervalMs(), 500, 'burst fps clamps to 1 → 500ms');
    const highBase = make({ LIVE_SCREEN_FPS: 99 });
    assert.equal(highBase.minVideoFrameIntervalMs(), 125, 'base fps clamps to 4 → 125ms');
    const lowBase = make({ LIVE_SCREEN_FPS: -5 });
    assert.equal(lowBase.minVideoFrameIntervalMs(), 5000, 'base fps clamps to 0.1 → 5000ms');
  });

  it('refuses frames while screen share is disabled even when burst is active', () => {
    const warnings = [];
    const gate = createLiveVideoGate({
      config: { LIVE_SCREEN_SHARE_ENABLED: false, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2 },
      logger: { warn: (...a) => warnings.push(a.join(' ')) }, sendRaw: () => { throw new Error('must not send'); }, getState: () => 'open',
    });
    gate.setBurst(true);
    assert.equal(gate.sendVideoFrame('AAAA'), false); assert.equal(gate.sendVideoFrame('AAAA'), false);
    assert.equal(warnings.length, 1, 'refusal warning is logged once per session, not per frame');
  });

  it('live-session exposes setScreenBurst, resets burst on close, and keeps the idle guard', async () => {
    const config = { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 };
    const realNow = Date.now;
    const origKey = process.env.GOOGLE_API_KEY;
    let t = 1000000;
    Date.now = () => t;
    process.env.GOOGLE_API_KEY = 'test-key-slice5';
    try {
      const { session, socket, sockets } = await openFakeSession(config);
      assert.equal(typeof session.setScreenBurst, 'function');
      assert.equal(session.sendVideoFrame('AAAA'), true);
      session.setScreenBurst(true);
      t += 300;
      assert.equal(session.sendVideoFrame('AAAA'), true, 'burst interval 250ms allows a frame at +300ms');
      assert.equal(videoFrames(socket).length, 2);
      session.close('test');
      // Reopen: leaving open cleared the burst, so the base 0.5 fps interval
      // (1000ms) refuses a frame only 300ms after the last accepted one.
      const reopened = session.open();
      assert.equal(sockets.length, 2, 'reopen creates a new fake socket');
      sockets[1].simulateOpen();
      sockets[1].serverFrame({ setupComplete: {} });
      assert.equal(await reopened, true);
      t += 300;
      assert.equal(session.sendVideoFrame('AAAA'), false, 'close must clear an active burst');
      t += 700;
      assert.equal(session.sendVideoFrame('AAAA'), true, 'base rate applies again after close/reopen');
      session.close('test');
    } finally {
      Date.now = realNow;
      if (origKey === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = origKey;
    }
    const src = readSource(MYTHOS_DIR, 'src', 'core', 'voice', 'live-session.js');
    const fnStart = src.indexOf('function sendVideoFrame');
    const body = src.slice(fnStart, src.indexOf('\n  }', fnStart));
    assert.ok(!/armIdle\s*\(/.test(body), 'sendVideoFrame must never arm the idle timer');
    assert.match(src, /if \(next !== 'open'\) videoGate\.setBurst\(false\)/, 'leaving open must clear an active burst');
  });
});

describe('Slice 5 — renderer pure rate timer (screen-rate.js)', () => {
  let screenRate;
  async function load() {
    if (!screenRate) screenRate = await import(pathToFileURL(path.join(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 'screen-rate.js')).href);
    return screenRate;
  }
  function timers() {
    let now = 0, id = 1;
    const map = new Map();
    return {
      setTimeoutFn(fn, ms) { const h = { id: id++ }; map.set(h.id, { fn, at: now + ms }); return h; },
      clearTimeoutFn(h) { if (h) map.delete(h.id); },
      advance(ms) {
        now += ms;
        let once = true;
        while (once) {
          once = false;
          for (const [k, t] of [...map]) if (t.at <= now) { map.delete(k); once = true; t.fn(); }
        }
      },
      pending: () => map.size,
    };
  }

  it('clamps fps and tail to the schema bounds', async () => {
    const { clampScreenFps, clampBurstFps, clampBurstTailMs, fpsToIntervalMs } = await load();
    assert.equal(clampScreenFps(0), 0.1);
    assert.equal(clampScreenFps(99), 4);
    assert.equal(clampScreenFps('nope'), 0.5);
    assert.equal(clampBurstFps(0), 1);
    assert.equal(clampBurstFps(99), 4);
    assert.equal(clampBurstFps(undefined), 2);
    assert.equal(clampBurstTailMs(-1), 0);
    assert.equal(clampBurstTailMs(999999), 30000);
    assert.equal(clampBurstTailMs('nope'), 3000);
    assert.equal(fpsToIntervalMs(2), 500);
    assert.equal(fpsToIntervalMs(0.5), 2000);
  });

  it('accepts live-screen-rate, changes fps, and auto-reverts after tailMs', async () => {
    const { createScreenRate } = await load();
    const t = timers();
    const changes = [];
    const rate = createScreenRate({
      baseFps: 0.5, burstFps: 2, burstTailMs: 100,
      setTimeoutFn: t.setTimeoutFn, clearTimeoutFn: t.clearTimeoutFn,
      onFpsChange: (f) => changes.push(f),
    });
    assert.equal(rate.getFps(), 0.5);
    assert.equal(rate.applyMessage({ type: 'other', active: true, fps: 4 }), 0.5); assert.equal(rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 2, tailMs: 100 }), 2);
    assert.equal(rate.getIntervalMs(), 500);
    assert.deepEqual(changes, [2]);
    assert.equal(rate.isBursting(), true);
    t.advance(50);
    assert.equal(rate.getFps(), 2);
    t.advance(50);
    assert.equal(rate.getFps(), 0.5, 'tail timer reverts when no stop message arrives');
    assert.equal(rate.getIntervalMs(), 2000);
    assert.deepEqual(changes, [2, 0.5]);
  });

  it('a stop message reverts immediately and cancels the tail timer; repeated active resets tail', async () => {
    const { createScreenRate } = await load();
    const t = timers();
    const rate = createScreenRate({ baseFps: 0.5, burstFps: 2, burstTailMs: 100, setTimeoutFn: t.setTimeoutFn, clearTimeoutFn: t.clearTimeoutFn });
    rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 2, tailMs: 100 });
    t.advance(60);
    rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 2, tailMs: 100 });
    t.advance(60);
    assert.equal(rate.getFps(), 2, 'second active message restarted the tail');
    rate.applyMessage({ type: 'live-screen-rate', active: false, fps: 0.5, tailMs: 100 });
    assert.equal(rate.getFps(), 0.5);
    assert.equal(t.pending(), 0);
    // malformed values clamp: fps 99 → 4, tail -1 → 0 (reverts immediately)
    assert.equal(rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 99, tailMs: -1 }), 4);
    assert.equal(rate.getFps(), 4);
    t.advance(0);
    assert.equal(rate.getFps(), 0.5);
    rate.stop();
    assert.equal(t.pending(), 0);
  });

  it('screen-share.js wires the rate message and cleans up on stop; bridge forwards burst config and stops on live close', () => {
    const share = readSource(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 'screen-share.js');
    assert.match(share, /from '\.\/screen-rate\.js'/, 'screen-share must consume the pure rate controller');
    assert.match(share, /onBroadcast\('live-screen-rate'/, 'screen-share must accept the live-screen-rate message');
    assert.match(share, /offBroadcast\('live-screen-rate'/, 'stop() must unsubscribe the rate handler');
    assert.match(share, /rateHandler = \(msg\) => \{ if \(active && rate\) rate\.applyMessage\(msg\); \}/, 'rate handler forwards messages to the controller');
    assert.match(share, /if \(rate\) \{ try \{ rate\.stop\(\); \}/, 'stop() cancels the burst tail timer via rate.stop()');
    assert.match(share, /function reschedule\(intervalMs\) \{\s*if \(timer\) \{ clearInterval\(timer\); timer = null; \}[\s\S]*?if \(active\) timer = setInterval\(captureFrame, intervalMs\);/, 'reschedule clears the old interval and re-arms only while active');
    assert.match(share, /onFpsChange:\s*\(nextFps\) => reschedule\(fpsToIntervalMs\(nextFps\)\)/,
      'the capture timer must be rescheduled on fps change');
    assert.match(share, /reschedule\(fpsToIntervalMs\(rate\.getFps\(\)\)\)/,
      'the initial timer must use the clamped base rate');
    const bridge = readSource(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 's2s-bridge.js');
    assert.match(bridge, /burstFps: screenShare\.burstFps, burstTailMs: screenShare\.burstTailMs/,
      'bridge must pass burst config to screen-share.start');
    const app = readSource(MYTHOS_DIR, 'ui', 'public', 'js', 'app.js');
    assert.match(app, /_screenShareCfg = s2s\.value\?\.screenShare\?\.enabled \? s2s\.value\.screenShare : null/,
      'app.js must forward the whole screenShare block so burstFps/burstTailMs reach the bridge');
  });
});

// ---------------------------------------------------------------------------
// Server wiring: a real HUD websocket + fake Gemini socket + patched uuid so
// the test knows the connectionId the server generated.
// ---------------------------------------------------------------------------

function fakeFs() { return { vaultPath: (...s) => path.join('/test-vault', ...s) }; }

function serverBaseDeps(bus, configOverrides, effectors) {
  const config = Object.assign({
    MYTHOS_PORT: 0, MYTHOS_BIND: '127.0.0.1', MYTHOS_NAME: 'TEST',
    MYTHOS_IDLE_SALIENCE: 0.3, ACTION_TIMEOUT_MS: 30000, MYTHOS_AUTH_TOKEN: '',
    VOICE_S2S_ENABLED: true,
  }, configOverrides || {});
  return {
    bus,
    config,
    logger: { info() {}, warn() {}, error() {} },
    memory: {
      working: { tick: 0, activeGoalId: null },
      episodic: { write: async () => {} },
      fs: fakeFs(),
      audit: { write: () => ({ ok: true }) },
    },
    goalsEffector: { listGoals: () => [], stats: () => ({ total: 0, done: 0, active: 0 }) },
    kanbanEffector: { listBoard: () => ({ cards: [] }) },
    pipelineEffector: { listAll: () => ({}) },
    effectors: effectors || {
      breakers: { allow: () => true },
      invoke: async () => ({ ok: true }),
      effectors: new Map(),
      catalog: () => [],
      get: () => undefined,
    },
    leash: {
      check: () => ({ allow: true, requireConfirm: false, tier: 0, reason: 'within-autonomous-max' }),
      confirm: { create: () => 'cf-1', accept: () => null, reject: () => true },
    },
    goals: { debitBudget: () => {} },
    probes: { getStatus: async () => ({ ok: true }) },
    agentActions: {
      assembleKanbanPlan: () => ({ job: { id: 'j1', status: 'queued' } }),
      buildKanbanCard: () => ({ job: { id: 'j1', status: 'queued' }, board: { cards: [] } }),
      reviewKanbanCard: () => ({ job: { id: 'j1', status: 'queued' } }),
    },
    buildRunner: { getJob: () => null, onJobUpdate: () => () => {} },
  };
}

function waitFor(fn, timeoutMs = 4000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function check() {
      let ok;
      try { ok = fn(); } catch { ok = false; }
      if (ok) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor: ' + label + ' never became true'));
      setTimeout(check, 10);
    })();
  });
}

describe('Slice 5 — server sends rate frames around desktop-tool dispatch', () => {
  it('burst starts for a desktop tool, tails, stops; non-desktop tool sends nothing', async () => {
    const crypto = require('node:crypto');
    const { createBus } = require('../src/core/bus');
    const { createServer } = require('../server');
    const origUuid = crypto.randomUUID;
    const origKey = process.env.GOOGLE_API_KEY;
    process.env.GOOGLE_API_KEY = 'test-key-slice5-server';
    crypto.randomUUID = () => 'slice5-conn';
    const bus = createBus({ historySize: 50 });
    const gemini = [];
    const createLiveSocket = () => { const s = new FakeSocket(); gemini.push(s); return s; };
    const invoked = [];
    let holdToolPromise = null; let releaseHeld = null;
    const effectors = {
      breakers: { allow: () => true },
      invoke: async (tool) => { invoked.push(tool); if (holdToolPromise) await holdToolPromise; return { ok: true, result: 'ok' }; },
      effectors: new Map(),
      catalog: () => [
        { name: 'cua_click', description: 'd', params: {}, desktop: true },
        { name: 'set_volume', description: 'd', params: {}, desktop: false },
      ],
      get: () => undefined,
    };
    const deps = serverBaseDeps(bus, {
      VOICE_S2S_ENABLED: true, LIVE_SCREEN_SHARE_ENABLED: true,
      LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 80,
    }, effectors);
    deps.createLiveSocket = createLiveSocket;
    let confirmAction = null;
    deps.leash.confirm = { accept: () => confirmAction, reject: () => true, peek: () => null, peekTier: () => 3 };
    const server = createServer(deps);
    let ws;
    try {
      await server.ready;
      const { port } = server.httpServer.address();
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
      const rates = [];
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'live-screen-rate') rates.push(m);
      });
      ws.send(JSON.stringify({ type: 'live-open' }));
      await waitFor(() => gemini.length === 1, 4000, 'gemini socket created');
      gemini[0].simulateOpen();
      gemini[0].serverFrame({ setupComplete: {} });
      await waitFor(() => gemini[0].sent.some((f) => f.setup), 4000, 'setup frame sent');

      // Non-desktop dispatch: no rate message.
      await server.dispatchAction({ tool: 'set_volume', args: { level: 10 } }, { connectionId: 'slice5-conn', tier: 0, channel: 'voice-live' });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rates.length, 0, 'a non-desktop tool must not start a screen burst');

      // Desktop dispatch: start + tail + stop.
      const outcome = await server.dispatchAction({ tool: 'cua_click', args: {} }, { connectionId: 'slice5-conn', tier: 0, channel: 'voice-live' });
      assert.equal(outcome.ok, true);
      await waitFor(() => rates.length >= 2, 4000, 'burst start + tail-start rates');
      assert.deepEqual(rates[0], { type: 'live-screen-rate', active: true, fps: 2, tailMs: 80, holding: true });
      assert.deepEqual(rates[1], { type: 'live-screen-rate', active: true, fps: 2, tailMs: 80 });
      await waitFor(() => rates.length >= 3, 4000, 'burst stop rate');
      assert.deepEqual(rates[2], { type: 'live-screen-rate', active: false, fps: 0.5, tailMs: 80 });
      assert.deepEqual(invoked, ['set_volume', 'cua_click']);

      // confirm-accept is a second dispatch surface for the same connection: a
      // confirmed desktop tool must burst too (handleConfirmReply carries connectionId).
      rates.length = 0;
      confirmAction = { decision: { tool: 'cua_click', args: {} }, tier: 3 };
      ws.send(JSON.stringify({ type: 'confirm-reply', confirmId: 'cf-slice5', accept: true }));
      await waitFor(() => rates.some((m) => m.active === false), 4000, 'confirm-accept burst start/tail/stop');
      assert.equal(rates[0].active, true, 'confirmed desktop tool must start the burst');
      assert.equal(rates[0].holding, true);
      assert.equal(rates[1].active, true, 'tail-start rate follows the tool end');
      assert.equal(rates[2].active, false);

      // live-close during an active burst resets it and sends the stop rate immediately;
      // a second desktop dispatch after close sends nothing.
      rates.length = 0;
      holdToolPromise = new Promise((r) => { releaseHeld = r; });
      const heldDispatch = server.dispatchAction({ tool: 'cua_click', args: {} }, { connectionId: 'slice5-conn', tier: 0, channel: 'voice-live' });
      await waitFor(() => rates.length >= 1, 4000, 'held tool burst start');
      ws.send(JSON.stringify({ type: 'live-close' }));
      await waitFor(() => rates.some((m) => m.active === false), 4000, 'live-close burst stop');
      holdToolPromise = null; releaseHeld();
      await heldDispatch;
      await waitFor(() => gemini[0].closed === true, 4000, 'live close gemini socket');
      rates.length = 0;
      await server.dispatchAction({ tool: 'cua_click', args: {} }, { connectionId: 'slice5-conn', tier: 0, channel: 'voice-live' });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(rates.length, 0, 'closed Live session must receive no rate frames');
      assert.match(readSource(MYTHOS_DIR, 'server', 'index.js'), /if \(liveSession\) liveSession\.close\('ws-closed'\); screenBursts\.detach\(connectionId\);/, 'socket close must detach the burst controller');
    } finally {
      crypto.randomUUID = origUuid;
      if (origKey === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = origKey;
      try { if (ws) ws.close(); } catch (_) {}
      await server.stop();
    }
  });
});
