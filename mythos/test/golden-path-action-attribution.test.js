'use strict';

// test/golden-path-action-attribution.test.js
//
// Issue #211: the golden-path harness used to push every 'action' frame into
// the turn before checking its correlation, so another turn's or connection's
// action could be credited to this golden-path step. Action frames are
// broadcast to all WS clients; the fix carries the dispatch traceId (the voice
// turn's reqId) through dispatchAction -> the server relay -> the harness.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const gp = require('../scripts/golden-path.js');
const { dispatchAction } = require('../src/core/effectors/dispatch-action');

describe('golden-path action attribution (#211)', () => {
  test('actionBelongsToTurn accepts only frames correlated to this reqId', () => {
    const reqId = 'golden-turn-1';
    assert.equal(gp.actionBelongsToTurn({ type: 'action', payload: { traceId: reqId, tool: 'open_web' } }, reqId), true);
    assert.equal(gp.actionBelongsToTurn({ type: 'action', payload: { traceId: 'other-turn', tool: 'open_web' } }, reqId), false);
    assert.equal(gp.actionBelongsToTurn({ type: 'action', payload: { tool: 'open_web' } }, reqId), false,
      'an uncorrelated legacy frame must not be credited');
    assert.equal(gp.actionBelongsToTurn({ type: 'done', reqId }, reqId), false);
    assert.equal(gp.actionBelongsToTurn({ type: 'action', reqId, payload: { tool: 'open_web' } }, reqId), true,
      'top-level reqId remains a valid correlation if a caller supplies it');
  });

  test('captureTurn credits only actions carrying its own reqId over the real WS wire', async (t) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => wss.once('listening', resolve));
    t.after(() => new Promise((resolve) => wss.close(resolve)));
    const port = wss.address().port;

    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'subscribe') return;
        if (msg.type === 'utterance') {
          ws.send(JSON.stringify({ type: 'action', payload: { tool: 'open_web', ok: true, traceId: 'another-connection' } }));
          ws.send(JSON.stringify({ type: 'action', payload: { tool: 'browser_click', ok: true, traceId: msg.reqId } }));
          ws.send(JSON.stringify({ type: 'done', reqId: msg.reqId, say: 'played' }));
        }
      });
    });

    const turn = await gp.captureTurn(port, '', 'open youtube and play the third video');
    assert.equal(turn.timedOut, false);
    assert.equal(turn.actions.length, 1, 'the other connection action must not enter this turn');
    assert.equal(turn.actions[0].payload.tool, 'browser_click');
  });

  test('dispatchAction emits the turn traceId on action.completed', async () => {
    const events = [];
    const bus = { emit: (name, payload) => events.push({ name, payload }) };
    const effectors = { invoke: async () => ({ ok: true, result: 'done' }) };
    const result = await dispatchAction(
      { tool: 'browser_click', args: { ref: 'e1' } },
      { effectors, bus, goals: null, memory: null, config: { ACTION_TIMEOUT_MS: 1000 }, tier: 1, channel: 'voice', traceId: 'req-abc' }
    );
    assert.equal(result.ok, true);
    const completed = events.find((e) => e.name === 'action.completed');
    assert.ok(completed, 'action.completed must be emitted');
    assert.equal(completed.payload.traceId, 'req-abc');
  });

  test('the server action relay forwards traceId to clients', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    const start = src.indexOf("bus.subscribe('action.*'");
    assert.notEqual(start, -1, 'the action relay must still exist');
    const end = src.indexOf("broadcastAll({ type: 'action'", start);
    assert.ok(end > start);
    const block = src.slice(start, end);
    assert.match(block, /traceId:\s*e\.payload\.traceId\s*\|\|\s*null/,
      'the relay must carry the dispatcher traceId so clients can attribute action frames');
  });
});
