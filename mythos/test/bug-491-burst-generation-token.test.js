'use strict';

// test/bug-491-burst-generation-token.test.js — BUG-491 (release-gate M3, 2026-12-18).
//
// THE BUG. reset() deliberately kept inFlight so a stale tool end could not
// stop a later tool's burst. But if a tool promise never settles across a Live
// state loss and reopen, its count never drains: a later tool's end() never
// reaches zero, the tail never starts, and capture stays at burst rate while
// sharing is enabled.
//
// THE FIX. A generation token replaces the bare count. begin() returns the
// generation it started in; run() passes that token to end(); reset() and
// dispose() bump the generation and zero the count, so a stale end() from an
// earlier generation is ignored and the new generation counts only its own
// tools.
//
// MUTATION PROBES — run 2026-12-19 (each verified applied, run alone, reverted
// byte-exact, sha256-checked):
//   (a) live-screen-burst.js end() drops the generation check -> 2 red.
//   (b) reset() stops bumping the generation / zeroing inFlight -> 2 red.
//       (First run SURVIVED: both tests settled tool A so the count balanced
//        again; added the never-settles pure and registry tests, then 2 red.)
//   (c) run() stops passing the begin() token to end() -> 1 red.
//   (d) end() weakens back to `gen !== undefined && gen !== generation`
//       (untokened end allowed) -> 1 red: "an untokened end() is ignored".
//       Reviewer finding 4 (2026-12-19): the guard was opt-in; it is required now.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const burst = require('../src/core/voice/live-screen-burst');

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

function controller(timers) {
  const rates = [];
  const c = burst.createLiveScreenBurst({
    config: { LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    notify: (r) => rates.push(r),
  });
  return { c, rates };
}

describe('BUG-491 — generation token replaces the bare inFlight count', () => {
  it('a tool that NEVER settles across reset cannot hold a later burst', () => {
    const timers = fakeTimers();
    const { c } = controller(timers);
    c.begin(); // tool A hangs forever
    c.reset(); // close/reopen resets the generation
    const b = c.begin(); // tool B starts in the new generation
    c.end(b); // tool B settles — the count belongs to the new generation only
    assert.equal(timers.pending(), 1, 'B end must arm the tail even though A never settles');
    timers.advance(100);
    assert.equal(c.isActive(), false, 'burst must return to inactive');
    assert.equal(timers.pending(), 0);
  });

  it('a stale end from a tool that hung across reset is ignored', () => {
    const timers = fakeTimers();
    const { c, rates } = controller(timers);
    const a = c.begin(); // tool A in flight (generation 0)
    assert.equal(rates[0].holding, true);
    c.reset(); // Live close / state leave: generation bumps, count zeroes
    assert.equal(c.isActive(), false);
    const b = c.begin(); // tool B starts in the new generation
    assert.equal(c.isActive(), true);
    c.end(a); // stale tool A settles: must not tail or stop tool B
    assert.equal(c.isActive(), true, 'stale tool A end must not tail/stop tool B');
    assert.equal(timers.pending(), 0, 'stale end must not arm the tail timer');
    c.end(b); // tool B settles: the tail starts
    assert.equal(timers.pending(), 1, 'tool B end must arm the tail');
    timers.advance(100);
    assert.equal(c.isActive(), false);
    // A second late end for A is still ignored after the tail.
    c.end(a);
    assert.equal(timers.pending(), 0);
    assert.equal(c.isActive(), false);
  });

  it('a hung tool across close/reopen cannot hold a later burst (registry)', async () => {
    const timers = fakeTimers();
    const sent = [];
    const live = { open: true, isOpen() { return this.open; }, burst: [], setScreenBurst(v) { this.burst.push(v); } };
    const registry = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'cua_click', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    });
    registry.attach('c', { send: (m) => sent.push(m), getLiveSession: () => live });

    // Tool A hangs forever (an effector timeout boundary that never settles).
    registry.run('c', 'cua_click', () => new Promise(() => {}));
    assert.equal(registry.isActive('c'), true);
    assert.equal(sent[0].holding, true);

    // Live closes and reopens; onState reset() runs at the close.
    live.open = false;
    registry.reset('c');
    live.open = true;

    // Tool B runs and settles normally — its end must tail to inactive even
    // though tool A never settled.
    await registry.run('c', 'cua_click', async () => 'B-done');
    assert.equal(timers.pending(), 1, 'tool B end must arm its tail despite the never-settling tool A');
    timers.advance(100);
    assert.equal(registry.isActive('c'), false, 'burst must return to inactive after B tail');
    assert.equal(sent[sent.length - 1].active, false);
  });

  it('a stale end from an old generation is ignored while a later tool is still in flight (registry)', async () => {
    const timers = fakeTimers();
    const sent = [];
    const live = { open: true, isOpen() { return this.open; }, burst: [], setScreenBurst(v) { this.burst.push(v); } };
    const registry = burst.createLiveScreenBursts({
      effectors: { catalog: () => [{ name: 'cua_click', desktop: true }] },
      config: { LIVE_SCREEN_SHARE_ENABLED: true, LIVE_SCREEN_FPS: 0.5, LIVE_SCREEN_BURST_FPS: 2, LIVE_SCREEN_BURST_TAIL_MS: 100 },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    });
    registry.attach('c', { send: (m) => sent.push(m), getLiveSession: () => live });

    // Tool A hangs forever (an effector timeout boundary that never settles).
    let settleA;
    const hung = registry.run('c', 'cua_click', () => new Promise((resolve) => { settleA = resolve; }));
    assert.equal(registry.isActive('c'), true);
    assert.equal(sent[0].holding, true);

    // Live closes and reopens; onState reset() runs at the close.
    live.open = false;
    registry.reset('c');
    live.open = true;

    // Tool B starts in the new generation while A is still hung.
    let settleB;
    const runB = registry.run('c', 'cua_click', () => new Promise((resolve) => { settleB = resolve; }));
    assert.equal(registry.isActive('c'), true);
    assert.equal(sent[sent.length - 1].holding, true, 'the new generation starts a holding burst');

    // Stale tool A settles FIRST, while B is still in flight. Its end must be
    // ignored — not tail B's burst. (This is the case a bare count cannot tell
    // apart: a stolen decrement would drop B's burst to tail early.)
    const countBeforeStale = sent.length;
    settleA('A-done');
    await hung;
    assert.equal(sent.length, countBeforeStale, 'stale tool A end sends nothing');
    assert.equal(timers.pending(), 0, 'stale tool A end must not arm its tail while B is still running');
    assert.equal(registry.isActive('c'), true);

    // Now B settles: its end tails to inactive even though A hung across the
    // close/reopen reset.
    settleB('B-done');
    await runB;
    assert.equal(timers.pending(), 1, 'tool B end must arm its tail despite the stale/hung tool A');
    timers.advance(100);
    assert.equal(registry.isActive('c'), false, 'burst must return to inactive after B tail');
    assert.equal(sent[sent.length - 1].active, false);
  });

  it('an untokened end() is ignored — the token is required', () => {
    const timers = fakeTimers();
    const { c } = controller(timers);
    const a = c.begin(); // generation 0, one tool in flight
    c.end(); // no token: must NOT decrement an in-flight tool it did not begin
    assert.equal(timers.pending(), 0, 'untokened end must not arm the tail');
    assert.equal(c.isActive(), true, 'the in-flight tool still holds the burst');
    c.end(a);
    assert.equal(timers.pending(), 1, 'the tokened end arms the tail as normal');
  });

  it('adjacent: parallel tools in the same generation still hold until the last one ends', () => {
    const timers = fakeTimers();
    const { c } = controller(timers);
    const a = c.begin();
    const b = c.begin();
    c.end(a);
    assert.equal(c.isActive(), true);
    assert.equal(timers.pending(), 0, 'one tool still in flight means no tail timer yet');
    c.end(b);
    assert.equal(timers.pending(), 1);
    timers.advance(100);
    assert.equal(c.isActive(), false);
  });

  it('a repeated tokened end() is ignored — a second end cannot re-arm the tail or go negative', () => {
    const timers = fakeTimers();
    const { c } = controller(timers);
    const a = c.begin();
    c.end(a);
    assert.equal(timers.pending(), 1);
    c.end(a); // duplicate end with the same token (inFlight is already 0)
    assert.equal(timers.pending(), 1, 'the duplicate end must not schedule a second tail');
    timers.advance(100);
    assert.equal(c.isActive(), false);
    assert.equal(timers.pending(), 0);
  });

  it('adjacent: dispose bumps the generation too — a stale end after detach is ignored', () => {
    const timers = fakeTimers();
    const { c } = controller(timers);
    const a = c.begin();
    c.dispose();
    assert.equal(c.isActive(), false);
    assert.equal(timers.pending(), 0);
    c.end(a);
    assert.equal(c.isActive(), false);
    assert.equal(timers.pending(), 0);
  });
});
