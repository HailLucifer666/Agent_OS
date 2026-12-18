'use strict';

// voice/live-video-gate.js — Slice 5 extraction of live-session.js's screen-share
// choke point. Every guard the 2026-08-05 security review put on desktop frames
// lives here: opt-in flag, per-frame size bound, and the server-side rate limit.
// The only Slice 5 addition is the burst interval: while the server's desktop-tool
// burst is active, the rate limit is derived from LIVE_SCREEN_BURST_FPS instead
// of LIVE_SCREEN_FPS (both clamped to the schema bounds). It never arms idle —
// this module has no access to live-session's idle timer, which is the point.

const { clampBaseFps, clampBurstFps } = require('./live-screen-burst');

function createLiveVideoGate({ config, logger, sendRaw, getState }) {
  const cfg = config || {};
  let lastVideoFrameAt = 0;
  let videoRefusalLogged = false;
  let burstActive = false;

  function screenShareEnabled() {
    // Strict true. An absent or malformed flag means OFF — the failure mode of
    // guessing wrong here is streaming somebody's desktop unasked.
    return cfg.LIVE_SCREEN_SHARE_ENABLED === true;
  }

  function maxVideoFrameBytes() {
    const kb = Number(cfg.LIVE_SCREEN_MAX_FRAME_KB);
    return (Number.isFinite(kb) && kb > 0 ? kb : 2048) * 1024;
  }

  function minVideoFrameIntervalMs() {
    // The legitimate client throttles itself to the active rate; a direct WS
    // caller has no such timer. Allow up to 2x the configured rate so ordinary
    // timer jitter is not punished, and treat everything faster as abuse.
    const base = clampBaseFps(cfg.LIVE_SCREEN_FPS);
    const fps = burstActive ? Math.max(base, clampBurstFps(cfg.LIVE_SCREEN_BURST_FPS)) : base;
    return 1000 / (fps * 2);
  }

  function setBurst(active) {
    burstActive = active === true;
  }

  function sendVideoFrame(base64Jpeg) {
    if ((typeof getState === 'function' ? getState() : 'closed') !== 'open') return false;
    if (typeof base64Jpeg !== 'string' || !base64Jpeg) return false;
    if (!screenShareEnabled()) {
      // Once per session, not per frame — a rejected 0.5fps stream would
      // otherwise fill the log with the same line.
      if (!videoRefusalLogged) {
        videoRefusalLogged = true;
        logger.warn('live-session: refusing a screen-share frame — LIVE_SCREEN_SHARE_ENABLED is not true');
      }
      return false;
    }
    if (base64Jpeg.length > maxVideoFrameBytes()) {
      logger.warn('live-session: refusing an oversized screen-share frame ('
        + base64Jpeg.length + 'B > LIVE_SCREEN_MAX_FRAME_KB)');
      return false;
    }
    // Rate accounting happens only for frames that are otherwise acceptable, so
    // a burst of malformed or oversized frames cannot lock out the operator's
    // own next real one.
    const now = Date.now();
    if (now - lastVideoFrameAt < minVideoFrameIntervalMs()) return false;
    lastVideoFrameAt = now;
    return sendRaw({ realtimeInput: { video: { mimeType: 'image/jpeg', data: base64Jpeg } } });
  }

  return {
    sendVideoFrame,
    setBurst,
    isBurst: () => burstActive,
    minVideoFrameIntervalMs,
  };
}

module.exports = { createLiveVideoGate };
