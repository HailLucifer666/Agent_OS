'use strict';

// effectors/cua-read-latch.js — BUG-439 pending-read ordering latch (Slice 4,
// 2026-12-18).
//
// THE RACE. cua_get_window_state({pid}) is two driver calls: it resolves
// window_id via list_windows, THEN calls get_window_state. The adapter
// serialises individual requests, but it cannot see that one effector call is
// a multi-step read. An act issued from a later Live batch can therefore reach
// the driver between those two steps and land before the tree the model is
// waiting for exists — which is how the 2026-09-11 11:12Z click went out 11.4 s
// before the state it depended on returned ("Element 100 not in cache").
//
// THE LATCH. A read registers its WHOLE promise (resolution + driver call) in
// the process-wide Set; an act awaits every promise already in the Set before
// it dispatches. A read started after wait() is called is not awaited by that
// waiter (it is a later reader, not a dependency), which is what makes
// concurrent calls terminate.
//
// Pure and dependency-free so it can be unit-tested without a desktop.
function createLatch() {
  const pending = new Set();

  function track(fn) {
    let p;
    try {
      p = Promise.resolve(fn());
    } catch (err) {
      p = Promise.reject(err);
    }
    pending.add(p);
    const done = () => { pending.delete(p); };
    p.then(done, done);
    return p;
  }

  function wait() {
    const reads = Array.from(pending);
    if (!reads.length) return Promise.resolve();
    return Promise.allSettled(reads).then(() => undefined);
  }

  function size() { return pending.size; }

  // Wraps an async function so every invocation registers its whole promise.
  // Returning a wrapper (rather than invoking track(fn) at definition time) is
  // what lets an effector declare `var cua_list_windows = latch.wrap(async ...)`.
  function wrap(fn) {
    return function () {
      const args = arguments;
      const self = this;
      return track(function () { return fn.apply(self, args); });
    };
  }

  return { track, wrap, wait, size };
}

// One latch per server process. Tests that swap from-cua.js delete this module
// from the require cache in the same seam (test/cua-read-latch.test.js).
const session = createLatch();

module.exports = {
  createLatch,
  track: session.track,
  wrap: session.wrap,
  wait: session.wait,
  size: session.size,
};
