// screen-rate.js — Slice 5 renderer-side capture-rate timer logic (pure ESM,
// no DOM). The server sends {type:'live-screen-rate', active, fps, tailMs} when
// a desktop-tool burst starts/stops; screen-share.js feeds those messages here
// and reschedules its capture interval from getFps(). Every value is clamped to
// the schema bounds (LIVE_SCREEN_FPS 0.1-4, LIVE_SCREEN_BURST_FPS 1-4,
// LIVE_SCREEN_BURST_TAIL_MS 0-30000) so a malformed message can neither raise
// spend above 4 fps nor leave a timer running forever.

export const MIN_SCREEN_FPS = 0.1;
export const MAX_SCREEN_FPS = 4;
export const DEFAULT_SCREEN_FPS = 0.5;
export const MIN_BURST_FPS = 1;
export const MAX_BURST_FPS = 4;
export const DEFAULT_BURST_FPS = 2;
export const MIN_BURST_TAIL_MS = 0;
export const MAX_BURST_TAIL_MS = 30000;
export const DEFAULT_BURST_TAIL_MS = 3000;

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function clampScreenFps(value, fallback = DEFAULT_SCREEN_FPS) {
  return clampNumber(value, fallback, MIN_SCREEN_FPS, MAX_SCREEN_FPS);
}

export function clampBurstFps(value, fallback = DEFAULT_BURST_FPS) {
  return clampNumber(value, fallback, MIN_BURST_FPS, MAX_BURST_FPS);
}

export function clampBurstTailMs(value, fallback = DEFAULT_BURST_TAIL_MS) {
  return clampNumber(value, fallback, MIN_BURST_TAIL_MS, MAX_BURST_TAIL_MS);
}

export function fpsToIntervalMs(fps, fallback = DEFAULT_SCREEN_FPS) {
  return Math.max(1, Math.round(1000 / clampScreenFps(fps, fallback)));
}

// createScreenRate({ baseFps, burstFps, burstTailMs, setTimeoutFn, clearTimeoutFn, onFpsChange })
//   - applyMessage(msg) accepts a live-screen-rate message, clamps its values,
//     reschedules the burst tail timer, and calls onFpsChange when the rate
//     changes. The tail timer is the renderer's own fallback: if the server's
//     stop message is lost, capture still returns to baseFps after tailMs.
//   - stop() clears the tail timer (called when capture stops / live closes).
export function createScreenRate({
  baseFps,
  burstFps,
  burstTailMs,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onFpsChange = null,
} = {}) {
  const base = clampScreenFps(baseFps);
  const defaultBurst = clampBurstFps(burstFps);
  const defaultTail = clampBurstTailMs(burstTailMs);
  let fps = base;
  let burstTimer = null;

  function clearBurst() {
    if (burstTimer !== null) { clearTimeoutFn(burstTimer); burstTimer = null; }
  }

  function setFps(next) {
    const clamped = clampScreenFps(next, fps);
    if (clamped === fps) return fps;
    fps = clamped;
    if (typeof onFpsChange === 'function') onFpsChange(fps);
    return fps;
  }

  function applyMessage(msg) {
    if (!msg || msg.type !== 'live-screen-rate') return fps;
    const active = msg.active === true;
    clearBurst();
    if (active) {
      const next = Math.max(base, clampBurstFps(msg.fps, defaultBurst));
      setFps(next);
      // holding:true means a desktop tool is still in flight — no tail timer
      // yet; the server sends the tail-start message (holding absent) when the
      // last in-flight tool ends, and active:false when the tail expires.
      if (msg.holding !== true) {
        const tail = clampBurstTailMs(msg.tailMs, defaultTail);
        burstTimer = setTimeoutFn(() => {
          burstTimer = null;
          setFps(base);
        }, tail);
      }
    } else {
      const next = (msg.fps === undefined || msg.fps === null)
        ? base
        : clampScreenFps(msg.fps, base);
      setFps(next);
    }
    return fps;
  }

  function stop() {
    clearBurst();
  }

  return {
    applyMessage,
    stop,
    getFps: () => fps,
    getIntervalMs: () => fpsToIntervalMs(fps),
    isBursting: () => burstTimer !== null,
  };
}
