'use strict';

// effectors/voice/live-screen-burst.js — Slice 5 (opt-in + burst).
//
// State machine for the Live screen-share burst window: around a desktop-tool
// dispatch we raise the capture rate from LIVE_SCREEN_FPS (default 0.5) to
// LIVE_SCREEN_BURST_FPS (default 2) for the tool's lifetime plus a tail
// (LIVE_SCREEN_BURST_TAIL_MS, default 3000 ms) so the model sees the screen
// change that the tool just caused. Defaults stay off (LIVE_SCREEN_SHARE_ENABLED
// is still false) and the tail is bounded so this can never become always-on.
//
// Membership is derived from the hub catalog: tool declarations carry
// `desktop: true`, adapter.js exposes it through describeMeta(), and the
// registry reads effctors.catalog() — never a hand-typed name list here.
//
// Bounds mirror schema.js exactly. clamp* is defensive: loadConfig validates,
// but a test fake or direct caller can hand this module an unvalidated object.

const BURST_FPS_BOUNDS = Object.freeze({ fallback: 2, min: 1, max: 4 });
const BASE_FPS_BOUNDS = Object.freeze({ fallback: 0.5, min: 0.1, max: 4 });
const BURST_TAIL_BOUNDS = Object.freeze({ fallback: 3000, min: 0, max: 30000 });

function clampNumber(raw, bounds) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return bounds.fallback;
  return Math.min(bounds.max, Math.max(bounds.min, n));
}

function clampBurstFps(raw) { return clampNumber(raw, BURST_FPS_BOUNDS); }
function clampBaseFps(raw) { return clampNumber(raw, BASE_FPS_BOUNDS); }
function clampBurstTailMs(raw) { return clampNumber(raw, BURST_TAIL_BOUNDS); }

// One connection's burst state: idle -> active (>=1 desktop tool in flight) ->
// tricky tail window (0 in flight, timer running) -> idle. A new begin() during
// the tail cancels the timer and keeps the same active window (no duplicate
// start notification). reset()/dispose() clear the timer and activity.
function createLiveScreenBurst({ config, notify, setTimer, clearTimer } = {}) {
  const schedule = setTimer || setTimeout;
  const cancel = clearTimer || clearTimeout;
  const cfg = config || {};
  let active = false;
  let inFlight = 0;
  let generation = 0; // BUG-491: bumped by reset()/dispose(); stale end() tokens are ignored
  let tailTimer = null;

  function currentRate() {
    const base = clampBaseFps(cfg.LIVE_SCREEN_FPS);
    const burstFps = Math.max(base, clampBurstFps(cfg.LIVE_SCREEN_BURST_FPS));
    const rate = { active, fps: active ? burstFps : base, tailMs: clampBurstTailMs(cfg.LIVE_SCREEN_BURST_TAIL_MS) };
    if (active && inFlight > 0) rate.holding = true;
    return rate;
  }

  function clearTail() {
    if (tailTimer !== null) { cancel(tailTimer); tailTimer = null; }
  }

  function setActive(next, opts) {
    if (active === next) return;
    active = next;
    if (typeof notify === 'function') notify(currentRate(), opts || {});
  }

  // BUG-491 (2026-12-18): begin() returns the generation token its tool belongs
  // to. run() hands it back to end(); a reset()/dispose() bumps the generation
  // and zeroes the count, so a tool hung across a Live close/reopen cannot hold
  // a later burst — its stale end() is ignored and the new generation counts
  // only its own tools.
  function begin() {
    const gen = generation;
    const wasTailing = active && inFlight === 0;
    inFlight += 1;
    clearTail();
    if (!active) setActive(true);
    else if (wasTailing && typeof notify === 'function') notify(currentRate());
    return gen;
  }

  function end(gen) {
    // The token is REQUIRED (reviewer finding 2026-12-19): an untokened end()
    // (undefined !== generation) must never decrement the current generation's
    // count — that is the BUG-491 steal walking back in through the back door.
    if (gen !== generation) return; // stale or untokened end from another generation
    if (inFlight === 0) return;
    inFlight -= 1;
    if (inFlight > 0) return;
    // active is always true here: it only turns false via reset()/dispose()
    // (which bump the generation, so stale tokens returned above) or after the
    // tail timer (only armed once inFlight reached 0). The old `if (!active)
    // return;` guard became unreachable with BUG-491's generation token and was
    // removed (probe: disabling it left every test green).
    const ms = clampBurstTailMs(cfg.LIVE_SCREEN_BURST_TAIL_MS);
    if (ms <= 0) { setActive(false); return; }
    if (typeof notify === 'function') notify(currentRate()); // tail phase: holding omitted, renderer arms its tail timer
    tailTimer = schedule(() => {
      tailTimer = null;
      setActive(false);
    }, ms);
  }

  // BUG-489 (2026-12-18): reset() passes {force:true} so the stop frame is sent
  // even while live.isOpen() is false. onState resets the burst on every
  // non-open transition; without the forced stop the renderer's holding rate
  // message (no tail timer) left capture at burst fps until a later tool's tail.
  function reset() {
    generation += 1;
    inFlight = 0;
    clearTail();
    setActive(false, { force: true });
  }
  function dispose() { generation += 1; inFlight = 0; clearTail(); active = false; }

  return {
    begin,
    end,
    reset,
    dispose,
    isActive: () => active,
    currentRate,
  };
}

// The hub catalog is the authority for which tools are desktop tools. Missing or
// throwing catalog() degrades to an empty set — a server test fixture without a
// catalog simply never bursts, rather than crashing dispatch.
function desktopToolNames(effectors) {
  const names = new Set();
  let list;
  try { list = effectors.catalog(); } catch (_) { return names; }
  if (!Array.isArray(list)) return names;
  for (const entry of list) {
    if (entry && entry.desktop === true && typeof entry.name === 'string') names.add(entry.name);
  }
  return names;
}

function createLiveScreenBursts({ effectors, config, setTimer, clearTimer } = {}) {
  const controllers = new Map();

  function attach(connectionId, { send, getLiveSession } = {}) {
    const controller = createLiveScreenBurst({
      config,
      setTimer,
      clearTimer,
      notify: (rate, opts) => {
        const live = typeof getLiveSession === 'function' ? getLiveSession() : null;
        const liveOpen = !!(live && typeof live.isOpen === 'function' && live.isOpen());
        // BUG-489 (2026-12-18): a Live close during an in-flight desktop tool
        // resets the burst while isOpen() is false. The STOP frame must still
        // reach the renderer — capture deliberately survives a transient closed
        // state (BUG-059 auto-reopen), so suppressing it left capture stuck at
        // burst fps until a later tool's tail. Start/tail frames stay gated on
        // an open session; opts.force is only passed by reset() for active:false.
        if (!liveOpen && !(opts && opts.force === true && rate.active === false)) return;
        if (!config || config.LIVE_SCREEN_SHARE_ENABLED !== true) return;
        if (liveOpen && typeof live.setScreenBurst === 'function') live.setScreenBurst(rate.active === true);
        if (typeof send === 'function') {
          send({ type: 'live-screen-rate', active: rate.active === true, fps: rate.fps, tailMs: rate.tailMs, ...(rate.holding === true ? { holding: true } : {}) });
        }
      },
    });
    controllers.set(connectionId, controller);
    return controller;
  }

  // Wrap one dispatch: begin before it runs, end after it settles, and never
  // leave a tool's burst active because the tool threw. Non-desktop tools and
  // connections without a Live controller take a direct pass-through.
  function run(connectionId, toolName, fn) {
    const controller = connectionId ? controllers.get(connectionId) : null;
    if (!controller || !desktopToolNames(effectors).has(toolName)) return fn();
    const token = controller.begin();
    let pending;
    try { pending = fn(); } catch (err) { controller.end(token); throw err; }
    return Promise.resolve(pending).finally(() => controller.end(token));
  }

  function reset(connectionId) {
    const controller = controllers.get(connectionId);
    if (controller) controller.reset();
  }

  function detach(connectionId) {
    const controller = controllers.get(connectionId);
    if (controller) controller.dispose();
    controllers.delete(connectionId);
  }

  function isActive(connectionId) {
    const controller = controllers.get(connectionId);
    return !!(controller && controller.isActive());
  }

  return { attach, detach, reset, run, isActive };
}

module.exports = {
  clampBurstFps,
  clampBaseFps,
  clampBurstTailMs,
  createLiveScreenBurst,
  createLiveScreenBursts,
  desktopToolNames,
};
