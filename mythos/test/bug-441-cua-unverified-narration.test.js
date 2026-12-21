'use strict';

// test/bug-441-cua-unverified-narration.test.js — BUG-441 (Slice 4, 2026-12-18).
//
// WHY THIS FILE. Slice 4 made every cua_* input act return evidence.unverified
// when nothing read back what it did (cua_click used to return a bare ok:true).
// That puts a real, new shape through BUG-441's honesty path: an unverified
// click result must reach the model as status:'unverified' with the no-proof
// instruction, never as status:'ok'; spoken "I clicked" is still backed because
// the click was DELIVERED (operator decision 2026-09-26, B2b-2), while a claim
// that it WORKED ("I opened the video for you") is not backed and is retracted;
// and a FAILED cua_click (driver refusal) still retracts "I clicked".
//
// FIXTURES ARE THE WIRE: the tool response the adapter sees comes from the REAL
// cua_click effector (from-cua.js, with only the driver adapter stubbed), so a
// change to the evidence shape breaks this test instead of passing vacuously.
//
// MUTATION PROBES — run 2026-12-18 on branch feat/cua-action-loop with
// .cache/slice4/mutate.js (exact replacement asserted + sha256 diffed, named
// file run, restored byte-exact):
//   P1 from-cua.js `fn: cuaActs.wrap(cua_click, 'cua_click')` -> `fn: cua_click`
//      (the pre-Slice-4 bare ok:true) -> 1 red: "the awaited reply is
//      status:unverified ..."; 2 stayed green (the worked-claim and failed-click
//      tests do not depend on the evidence wrapper).
//   P2 live-tool-adapter.js `        } else if (ev.unverified) {` -> `... if
//      (false) {` (awaited unverified branch unreachable) -> 1 red: the same
//      test ("a delivered-but-unproven click must never reach the model as ok");
//      2 stayed green.
// The attended Gemini Live voice session BUG-441 asks for is still owed; this
// file proves the mechanism with the real effector + adapter, not the mic path.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { createLiveToolAdapter } = require('../src/core/voice/live-tool-adapter');
const { summarizeActionsForResult } = require('../src/core/voice/action-outcome-summary');
const { actionStatus } = require('../src/core/voice/action-evidence-ledger');

const FROM_CUA_PATH = path.resolve(__dirname, '../src/core/effectors/from-cua.js');
const originalRequire = Module.prototype.require;

function mcpOk(structuredContent) {
  return { content: [], structuredContent: structuredContent || {}, isError: false };
}
function mcpErr(text) {
  return { content: [{ type: 'text', text }], structuredContent: {}, isError: true };
}

async function withMockedCuaDriver(mock, fn) {
  Module.prototype.require = function (id) {
    if (id === '../../../adapters/cua-driver') return mock;
    return originalRequire.apply(this, arguments);
  };
  delete require.cache[FROM_CUA_PATH];
  try {
    return await fn(require(FROM_CUA_PATH));
  } finally {
    Module.prototype.require = originalRequire;
    delete require.cache[FROM_CUA_PATH];
  }
}

function harness(dispatchAction) {
  const injected = [];
  const anomalies = [];
  const adapter = createLiveToolAdapter({
    leash: {
      check: () => ({ allow: true, requireConfirm: false, tier: 3, reason: 'within-autonomous-max' }),
      confirm: { create: () => 'confirm-441-cua' },
    },
    dispatchAction,
    bus: { emit: (type, payload) => { if (type === 'health.anomaly') anomalies.push(payload); } },
    logger: { warn() {}, info() {} },
    connectionId: 'conn-441-cua',
    memory: { working: { tick: 1 }, episodic: { write: () => {} } },
    historyAppend: () => {},
    reflection: null,
    summarizeActionsForResult,
    getLiveSession: () => ({ isOpen: () => true, sendText: (t) => injected.push(t) }),
    toolAckDeadlineMs: 5000,
  });
  return { adapter, injected, anomalies };
}

async function call(adapter, id, name, args) {
  const responses = [];
  await adapter.handleLiveToolCalls([{ id, name, args: args || {} }], { sendToolResponse: (r) => responses.push(...r) });
  return responses;
}

const CLICK_ARGS = { pid: 4242, window_id: 'w-1', element_index: 7 };

describe('BUG-441 — an unverified cua_click is narrated honestly, end to end through the real effector', () => {
  it('the awaited reply is status:unverified with the no-proof instruction, and the ledger row is unverified', async () => {
    const driver = {
      getStatus: () => ({ state: 'ONLINE' }),
      invoke: async (tool) => {
        if (tool === 'get_window_state') return { ok: true, result: mcpOk({ elements: [] }) };
        if (tool === 'click') return { ok: true, result: mcpOk({}) };
        throw new Error('unexpected tool: ' + tool);
      },
    };
    await withMockedCuaDriver(driver, async (mod) => {
      const cuaClick = mod.TOOLS.find((t) => t.name === 'cua_click').fn;
      const { adapter, injected, anomalies } = harness(async (decision) => cuaClick(decision.args));
      const responses = await call(adapter, 'c1', 'cua_click', CLICK_ARGS);
      const resp = responses[0] && responses[0].response;
      assert.equal(responses.length, 1);
      assert.equal(resp.status, 'unverified', 'a delivered-but-unproven click must never reach the model as ok: ' + JSON.stringify(resp));
      assert.match(resp.message, /cua_click ran but could NOT be confirmed/);
      assert.match(resp.message, /nothing here reads back what it did/);
      assert.match(resp.message, /Do NOT say it worked/, 'BUG-273 wording stays on the unverified branch');
      assert.equal(resp.result.confirmed, false);
      assert.match(resp.result.whatIsUnconfirmed, /cua_click ran but could NOT be confirmed/);

      const row = adapter._internal.liveTurnActions[0];
      assert.equal(row.tool, 'cua_click');
      assert.equal(row.ok, false, 'evaluateOutcome folds unverified into ok:false — the wire is NOT {ok:true, unverified:true}');
      assert.equal(row.unverified, true);
      assert.equal(actionStatus(row), 'unverified');

      // Operator decision 2026-09-26 (B2b-2): "I clicked" is backed by a DELIVERED click,
      // so the honest unverified row must NOT retract it.
      adapter.onLiveTurnComplete({ userText: 'click play', assistantText: 'I clicked the play button.', turnId: 1 });
      assert.deepEqual(anomalies.filter((a) => a.kind === 'claimed-action-not-taken'), [],
        'a delivered click must not be flagged/retracted as if it never happened');
      assert.deepEqual(injected.filter((t) => /CORRECTION/.test(t)), [], 'and no correction notice is injected');
    });
  });

  it('a claim that it WORKED ("I opened the video") is still flagged over the unverified click', async () => {
    const driver = {
      getStatus: () => ({ state: 'ONLINE' }),
      invoke: async (tool) => (tool === 'click' ? { ok: true, result: mcpOk({}) } : { ok: true, result: mcpOk({ elements: [] }) }),
    };
    await withMockedCuaDriver(driver, async (mod) => {
      const cuaClick = mod.TOOLS.find((t) => t.name === 'cua_click').fn;
      const { adapter, anomalies, injected } = harness(async (decision) => cuaClick(decision.args));
      await call(adapter, 'c2', 'cua_click', CLICK_ARGS);
      adapter.onLiveTurnComplete({ userText: 'play it', assistantText: 'I opened the video for you.', turnId: 2 });
      const flagged = anomalies.filter((a) => a.kind === 'claimed-action-not-taken');
      assert.equal(flagged.length, 1, 'an unverified click cannot back a completed-effect claim: ' + JSON.stringify(anomalies));
      assert.equal(flagged[0].target, 'opening');
      assert.ok(injected.some((t) => /CORRECTION/.test(t)), 'the false claim is retracted');
    });
  });

  it('a FAILED cua_click (driver refusal) still flags and retracts "I clicked"', async () => {
    const driver = {
      getStatus: () => ({ state: 'ONLINE' }),
      invoke: async (tool, args) => {
        if (tool === 'get_window_state') return { ok: true, result: mcpOk({ elements: [] }) };
        if (tool === 'click') {
          if (args.delivery_mode === 'foreground') return { ok: false, result: mcpErr('no such element 7') };
          return { ok: false, result: mcpErr('no such element 7') };
        }
        if (tool === 'list_windows') return { ok: true, result: mcpOk({ windows: [] }) };
        return { ok: true, result: mcpOk({}) };
      },
    };
    await withMockedCuaDriver(driver, async (mod) => {
      const cuaClick = mod.TOOLS.find((t) => t.name === 'cua_click').fn;
      const { adapter, anomalies, injected } = harness(async (decision) => cuaClick(decision.args));
      const responses = await call(adapter, 'c3', 'cua_click', CLICK_ARGS);
      assert.equal(responses[0].response.status, 'failed');
      assert.match(responses[0].response.message, /This action did NOT succeed/);
      adapter.onLiveTurnComplete({ userText: 'play it', assistantText: 'I clicked the play button.', turnId: 3 });
      const flagged = anomalies.filter((a) => a.kind === 'claimed-action-not-taken');
      assert.equal(flagged.length, 1, JSON.stringify(anomalies));
      assert.equal(flagged[0].target, 'clicking');
      assert.equal(flagged[0].claimedToolStatus, 'failed');
      assert.ok(injected.some((t) => /CORRECTION/.test(t)));
    });
  });
});
