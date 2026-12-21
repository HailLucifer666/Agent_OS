'use strict';

// test/bug-489-burst-stops-on-close.test.js — BUG-489 (release-gate M1, 2026-12-18).
//
// THE BUG. A Live session that closes while a desktop tool is in flight left
// the renderer stuck at burst fps. The server's burst notify refused while
// live.isOpen() is false (live-screen-burst.js), so reset() — called from
// onState on every non-open transition — set the controller inactive without
// telling the client. The renderer's holding message carries no tail timer
// (screen-rate.js), and capture deliberately survives a transient closed state
// (BUG-059 auto-reopen; s2s-bridge.js). Result: capture sat at 1-4 fps (default
// 2) until a later tool's tail or a manual share toggle.
//
// THE FIX. reset() sends the stop frame regardless of Live-open state; the
// Live-open gate stays on the start direction (and setScreenBurst is only
// called while open — live-session clears its own burst on leaving open).
// Sharing-disabled stays silent. Capture lifetime is untouched: the follow-up
// test already pins that only disabled/no-key terminal closes stop capture.
//
// MUTATION PROBES — run 2026-12-19 (each verified applied, run alone, reverted
// byte-exact, sha256-checked):
//   (a) live-screen-burst.js notify drops the forced-stop branch
//       (`!(opts && opts.force === true && rate.active === false)`) -> 1 red.
//   (b) reset stops passing {force:true} -> 1 red.
//   (c) screen-share.js drops the ws-state reset subscription (reviewer finding
//       3, the dropped-socket path the server-side stop cannot reach) -> 1 red.
//   (d) screen-share.js drops the stop() unsubscribes line -> 1 red.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const burst = require('../src/core/voice/live-screen-burst');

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

describe('BUG-489 — a Live close during an in-flight desktop tool still stops the burst', () => {
  it('reset while Live is closed sends active:false and the renderer returns to base fps', async () => {
    const { createScreenRate } = await loadScreenRate();
    const timers = fakeTimers();
    const sent = [];
    const live = { open: true, isOpen() { return this.open; }, burst: [], setScreenBurst(v) { this.burst.push(v); } };
    const registry = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'cua_click', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    });
    registry.attach('c', { send: (m) => sent.push(m), getLiveSession: () => live });
    const rate = createScreenRate({
      baseFps: 0.5, burstFps: 2, burstTailMs: 100,
      setTimeoutFn: timers.setTimer, clearTimeoutFn: timers.clearTimer,
    });
    const apply = () => {
      const last = sent[sent.length - 1];
      rate.applyMessage({ type: 'live-screen-rate', active: last.active, fps: last.fps, tailMs: last.tailMs, ...(last.holding ? { holding: true } : {}) });
    };

    // Desktop tool starts: holding burst, no tail timer yet.
    let settleTool;
    const running = registry.run('c', 'cua_click', () => new Promise((resolve) => { settleTool = resolve; }));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].holding, true);
    assert.equal(sent[0].active, true);
    apply();
    assert.equal(rate.getFps(), 2, 'renderer is at burst fps while the tool is in flight');

    // Live closes mid-tool. onState calls reset() for every non-open state.
    live.open = false;
    registry.reset('c');
    assert.equal(sent.length, 2, 'the stop frame must still be sent while the Live session is closed');
    assert.deepEqual(sent[1], { type: 'live-screen-rate', active: false, fps: 0.5, tailMs: 100 });
    apply();
    assert.equal(rate.getFps(), 0.5, 'renderer is back at base fps — not stuck at burst fps');
    assert.equal(timers.pending(), 0, 'no tail timer left armed');
    assert.equal(registry.isActive('c'), false);

    // The in-flight tool resolves late: its end must not re-arm anything.
    settleTool('done');
    await running;
    assert.equal(sent.length, 2, 'a stale tool end after reset sends nothing');
    assert.equal(timers.pending(), 0);
  });

  it('adjacent: an open Live session still gets the normal reset stop and setScreenBurst(false)', async () => {
    const timers = fakeTimers();
    const sent = [];
    const live = { open: true, isOpen() { return this.open; }, burst: [], setScreenBurst(v) { this.burst.push(v); } };
    const registry = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'cua_click', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    });
    registry.attach('c', { send: (m) => sent.push(m), getLiveSession: () => live });
    await registry.run('c', 'cua_click', async () => 'done');
    registry.reset('c');
    assert.equal(sent[sent.length - 1].active, false);
    assert.equal(live.burst[live.burst.length - 1], false, 'open Live still clears its gate burst');
  });

  it('adjacent: sharing disabled stays silent on reset; Live-closed start/tail messages stay suppressed', async () => {
    const timers = fakeTimers();
    const sent = [];
    const live = { open: true, isOpen() { return this.open; }, burst: [], setScreenBurst(v) { this.burst.push(v); } };
    const registry = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'cua_click', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: false, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    });
    registry.attach('c', { send: (m) => sent.push(m), getLiveSession: () => live });
    let settleTool;
    const running = registry.run('c', 'cua_click', () => new Promise((resolve) => { settleTool = resolve; }));
    registry.reset('c');
    settleTool('done');
    await running;
    assert.equal(sent.length, 0, 'sharing off -> no rate frames at all, even on reset');
    assert.equal(live.burst.length, 0, 'setScreenBurst is gated on sharing too');

    // Closed-Live start and tail are still suppressed: the forced send is for
    // the stop direction only.
    const timers2 = fakeTimers();
    const sent2 = [];
    const live2 = { open: false, isOpen() { return this.open; }, burst: [], setScreenBurst(v) { this.burst.push(v); } };
    const registry2 = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'cua_click', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers2.setTimer, clearTimer: timers2.clearTimer,
    });
    registry2.attach('c2', { send: (m) => sent2.push(m), getLiveSession: () => live2 });
    await registry2.run('c2', 'cua_click', async () => 'done');
    timers2.advance(100);
    assert.equal(sent2.length, 0, 'no active/tail start frames while Live is closed');
  });

  it('adjacent: a dropped HUD socket resets the renderer rate itself (reviewer finding 3)', () => {
    // The forced stop frame is sent over the HUD websocket. If that socket is
    // already dead, the frame cannot arrive while BUG-059 auto-reopen keeps the
    // capture alive — so screen-share.js subscribes to the ws transport state
    // and drops back to base rate whenever the socket leaves 'open'. Source pin
    // (same convention as the Slice 5 screen-share wiring test); the executable
    // twin is screen-rate's active:false path above.
    const share = fs.readFileSync(path.join(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 'screen-share.js'), 'utf8');
    assert.match(share, /import \{[^}]*\bonStateChange\b[^}]*\} from '\.\.\/ws\.js'/,
      'screen-share must import onStateChange from ws.js');
    assert.match(share, /onStateChange\(\(ws\) => \{\s*if \(ws && ws\.state !== 'open' && rate\) rate\.applyMessage\(\{ type: 'live-screen-rate', active: false \}\);\s*\}\)/,
      'a socket state other than open must reset the renderer rate to base');
    assert.match(share, /if \(stateOff\) \{ try \{ stateOff\(\); \} catch \{ \/\* ws gone \*\/ \} stateOff = null; \}/,
      'stop() must unsubscribe the ws state listener');
  });

  it('the renderer returns to base fps on a forced stop frame that carries no fps', async () => {
    const { createScreenRate } = await loadScreenRate();
    const timers = fakeTimers();
    const rate = createScreenRate({ baseFps: 0.5, burstFps: 2, burstTailMs: 100, setTimeoutFn: timers.setTimer, clearTimeoutFn: timers.clearTimer });
    rate.applyMessage({ type: 'live-screen-rate', active: true, fps: 2, tailMs: 100, holding: true });
    assert.equal(rate.getFps(), 2);
    rate.applyMessage({ type: 'live-screen-rate', active: false });
    assert.equal(rate.getFps(), 0.5, 'screen-share\'s dropped-socket stop sends {active:false} with no fps');
  });

  it('a stop() while getDisplayMedia is pending aborts the start — no orphan capture', async () => {
    const sharePath = path.join(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 'screen-share.js');
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let resolveDm;
    const stopped = [];
    const fakeTrack = { stop: () => stopped.push('track'), addEventListener: () => {} };
    const fakeStream = { getTracks: () => [fakeTrack], getVideoTracks: () => [fakeTrack] };
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getDisplayMedia: () => new Promise((r) => { resolveDm = r; }) } },
      configurable: true, writable: true,
    });
    try {
      const mod = await import(pathToFileURL(sharePath).href + '?t=' + Date.now());
      const share = mod.createScreenShare();
      const pending = share.start({});
      await new Promise((r) => setImmediate(r));
      share.stop();
      resolveDm(fakeStream);
      assert.equal(await pending, false, 'a start whose capture was stopped mid-picker must not activate');
      assert.equal(share.isActive(), false);
      assert.ok(stopped.length >= 1, 'the stream that arrived after stop must have its tracks stopped');
    } finally {
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator;
    }
  });

  it('a stop() while video.play() is pending aborts the start too — the second generation check', async () => {
    const sharePath = path.join(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 'screen-share.js');
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    let resolvePlay;
    const stopped = [];
    const fakeTrack = { stop: () => stopped.push('track'), addEventListener: () => {} };
    const fakeStream = { getTracks: () => [fakeTrack], getVideoTracks: () => [fakeTrack] };
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getDisplayMedia: async () => fakeStream } }, configurable: true, writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: () => ({ muted: false, srcObject: null, play: () => new Promise((r) => { resolvePlay = r; }), remove: () => {} }) },
      configurable: true, writable: true,
    });
    try {
      const mod = await import(pathToFileURL(sharePath).href + '?t=' + Date.now());
      const share = mod.createScreenShare();
      const pending = share.start({});
      for (let i = 0; i < 50 && !resolvePlay; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(resolvePlay, 'start must reach video.play()');
      share.stop();
      resolvePlay();
      assert.equal(await pending, false, 'a start whose capture was stopped during video.play must not activate');
      assert.equal(share.isActive(), false);
      assert.ok(stopped.length >= 1, 'its stream tracks must be stopped');
    } finally {
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator;
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
    }
  });

  it('s2s-bridge marks the terminal close so a capture start still awaiting cannot outlive it', () => {
    const src = fs.readFileSync(path.join(MYTHOS_DIR, 'ui', 'public', 'js', 'voice', 's2s-bridge.js'), 'utf8');
    assert.match(src, /if \(nonReopenable\) terminalClosed = true;/);
    assert.match(src, /if \(active\) return true; terminalClosed = false; \/\/ a fresh operator start clears/);
    assert.match(src, /if \(!screenShare \|\| !screenShare\.enabled \|\| screenCapture \|\| terminalClosed\) return;/);
    assert.match(src, /if \(terminalClosed\) return; \/\/ a disabled\/no-key close landed while the module loaded/);
    assert.match(src, /if \(!ok \|\| terminalClosed\) \{ try \{ screenCapture\.stop\(\); \} catch \{ \/\* already torn down \*\/ \} screenCapture = null; \}/);
  });
});
