'use strict';

// Slice 5 follow-up — reviewer findings (independent preflight review, 2026-12-18).
// Proves the fixes for: (1) renderer holding burst through a tool longer than
// tailMs and only tailing after the tool ends; (2) a stale tool end cannot stop
// a later tool (updated BUG-491: generation token, reset zeroes the count);
// (3) server reset on every
// non-open Live state; (4) base fps > burst fps never lowering capture; (5)
// video gate failing closed without getState; (6) missing guards/notify/
// setScreenBurst/send paths and the same-fps guard.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const burst = require('../src/core/voice/live-screen-burst');
const { createLiveVideoGate } = require('../src/core/voice/live-video-gate');

const MYTHOS_DIR = path.join(__dirname, '..');

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      const handle = { id };
      timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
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

async function loadScreenRate() {
  return import(pathToFileURL(path.join(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 'screen-rate.js')).href);
}

describe('Slice 5 reviewer fixes — server controller and renderer clocks together', () => {
  it('holds burst through a tool longer than tailMs and tails only after the tool ends', async () => {
    const { createScreenRate } = await loadScreenRate();
    const timers = fakeTimers();
    const rate = createScreenRate({
      baseFps: 0.5, burstFps: 2, burstTailMs: 100,
      setTimeoutFn: timers.setTimer, clearTimeoutFn: timers.clearTimer,
    });
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rate.applyMessage({ type: 'live-screen-rate', ...r }),
    });
    const t = c.begin();
    timers.advance(500); // tool runs 5x tailMs
    assert.equal(rate.getFps(), 2, 'holding keeps the renderer at burst for the whole tool');
    c.end(t);
    timers.advance(99);
    assert.equal(rate.getFps(), 2, 'tail starts at tool end, not tool start');
    timers.advance(1);
    assert.equal(rate.getFps(), 0.5);
    assert.equal(timers.pending(), 0);
  });

  it('tailMs 0 holds during a long tool and stops immediately on end', async () => {
    const { createScreenRate } = await loadScreenRate();
    const timers = fakeTimers();
    const rate = createScreenRate({ baseFps: 0.5, burstFps: 2, burstTailMs: 0, setTimeoutFn: timers.setTimer, clearTimeoutFn: timers.clearTimer });
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 0 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rate.applyMessage({ type: 'live-screen-rate', ...r }),
    });
    const t = c.begin();
    timers.advance(500);
    assert.equal(rate.getFps(), 2, 'holding must survive even when tail is 0');
    c.end(t);
    assert.equal(rate.getFps(), 0.5, 'tail 0 stops as soon as the tool returns');
    assert.equal(c.isActive(), false);
  });

  it('BUG-491: a stale tool end (old generation token) cannot stop a later tool', () => {
    const timers = fakeTimers();
    const rates = [];
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      notify: (r) => rates.push(r),
    });
    c.end(-1); // idle end (stale token) must not underflow inFlight
    const a = c.begin(); // tool A in flight
    assert.equal(rates[0].holding, true, 'idle end() must not underflow inFlight');
    c.reset(); // live-close / state leave: generation bumps, count zeroes
    const b = c.begin(); // tool B starts in the new generation
    assert.equal(c.isActive(), true);
    c.end(a); // stale tool A settles: old generation token is ignored
    assert.equal(c.isActive(), true, 'stale tool A end must not tail/stop tool B');
    c.end(b); // tool B settles
    timers.advance(100);
    assert.equal(c.isActive(), false);
    assert.equal(rates.filter((r) => r.active === false).length, 2);
    const d = burst.createLiveScreenBurst({ config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 }, setTimer: timers.setTimer, clearTimer: timers.clearTimer, notify: () => {} });
    const dt = d.begin(); d.reset(); d.end(dt);
    assert.equal(timers.pending(), 0, 'an end after reset while inactive must not schedule a tail');
  });

  it('server resets the burst controller whenever Live state leaves open (source pin)', () => {
    const src = fs.readFileSync(path.join(MYTHOS_DIR, 'server', 'index.js'), 'utf8');
    assert.match(src, /onState: \(s\) => \{ if \(s\.state !== 'open'\) screenBursts\.reset\(connectionId\);/,
      'onState must reset burst state on every non-open transition, not only live-close');
  });

  it('base fps above burst fps never lowers capture rate', async () => {
    const { createScreenRate } = await loadScreenRate();
    const c = burst.createLiveScreenBurst({
      config: { LIVE_SCREEN_FPS: 4, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
    });
    c.begin();
    assert.equal(c.currentRate().fps, 4, 'burst interval must never be slower than base');
    const gate = createLiveVideoGate({ config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 4, LIVE_SCREEN_BURST_FPS: 2 }, logger: { warn() {} }, sendRaw: () => true, getState: () => 'open' });
    gate.setBurst(true);
    assert.equal(gate.minVideoFrameIntervalMs(), 125);
    const rate = createScreenRate({ baseFps: 4, burstFps: 2, burstTailMs: 100 });
    rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 2, holding: true });
    assert.equal(rate.getFps(), 4);
  });

  it('video gate fails closed when getState is omitted', () => {
    const sent = [];
    const gate = createLiveVideoGate({ config: { LIVE_SCREEN_SHARE_ENABLED: true }, logger: { warn() {} }, sendRaw: (f) => { sent.push(f); return true; } });
    assert.equal(gate.sendVideoFrame('AAAA'), false, 'missing state oracle must mean closed');
    assert.equal(sent.length, 0);
  });

  it('controller without notify and registry guards for missing live/setScreenBurst/send degrade safely', async () => {
    const silent = burst.createLiveScreenBurst({ config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 0 } });
    const st = silent.begin(); silent.end(st);
    assert.equal(silent.isActive(), false);

    const timers = fakeTimers();
    const sent = [];
    const registry = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'd', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 50 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    });
    registry.attach('no-live', { send: (m) => sent.push(m), getLiveSession: () => null });
    assert.equal(await registry.run('no-live', 'd', async () => 'ok'), 'ok');
    registry.attach('no-setter', { send: (m) => sent.push(m), getLiveSession: () => ({ isOpen: () => true }) });
    await registry.run('no-setter', 'd', async () => 'ok');
    assert.ok(sent.some((m) => m.type === 'live-screen-rate'), 'send still runs without setScreenBurst');
    registry.attach('no-send', { getLiveSession: () => ({ isOpen: () => true }) });
    assert.equal(await registry.run('no-send', 'd', async () => 'ok'), 'ok');
  });

  it('auto-reopen keeps capture; disabled/no-key terminal close and operator stop stop it', () => {
    const src = fs.readFileSync(path.join(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 's2s-bridge.js'), 'utf8');
    const hStart = src.indexOf('onLiveStateMsg = (msg)');
    const handler = src.slice(hStart, src.indexOf('onBroadcast(', hStart));
    assert.match(handler, /const nonReopenable = s === 'closed' && \(msg\.reason === 'disabled' \|\| msg\.reason === 'no-key'\); if \(nonReopenable\) stopScreenShare\(\);/,
      'only non-reopenable terminal closes may stop capture; transient closed keeps BUG-059 auto-reopen capture');
    assert.ok(!/liveClosed/.test(handler), 'reopen-eligible closed must not stop capture');
    const stopIdx = src.indexOf('async function stop()');
    const stopBody = src.slice(stopIdx, stopIdx + 700);
    assert.match(stopBody, /stopScreenShare\(\);[\s\S]*sendMessage\(\{ type: 'live-close' \}\)/,
      'operator stop() must still tear capture down before live-close');
  });

  it('same-fps active refresh does not call onFpsChange twice', async () => {
    const { createScreenRate } = await loadScreenRate();
    const timers = fakeTimers();
    const changes = [];
    const rate = createScreenRate({ baseFps: 0.5, burstFps: 2, burstTailMs: 100, setTimeoutFn: timers.setTimer, clearTimeoutFn: timers.clearTimer, onFpsChange: (f) => changes.push(f) });
    rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 2, tailMs: 100 });
    rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 2, tailMs: 100 });
    assert.deepEqual(changes, [2]);
  });
});
