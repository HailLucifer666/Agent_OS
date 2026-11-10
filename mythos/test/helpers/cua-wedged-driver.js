'use strict';

// test/helpers/cua-wedged-driver.js — the wedged-driver seam, shared by the two
// test files that need it (surface/effectors and the adapter door). It moved out
// of cua-tool-surface-expansion.test.js when that file passed the 800-line house
// limit: the gate file and the effector file both need the SAME wedged shape, and
// two copies of a handshake-timing seam would drift apart at exactly the point
// that is hardest to see (the initialize answer racing the 30 ms budget).
//
// The comment the function carries is load-bearing and was written after a real
// full-suite failure — read it before changing the handshake answer to async.

const { EventEmitter } = require('node:events');

// A driver that answers ONLY the MCP handshake and then swallows every
// tools/call — the wedged shape the timeout tests need.
//
// The handshake answer is emitted SYNCHRONOUSLY from inside stdin.write, and
// that is load-bearing rather than stylistic. `commandTimeoutMs` is the budget
// for EVERY request, initialize included (processQueue arms the timer before
// it writes), so a handshake answer deferred by even one event-loop turn races
// the same 30 ms the test is trying to spend on the call under test. Measured
// 2026-11-10 in a full-suite run: under load the deferred answer lost that
// race, initialize timed out, the adapter never reached ONLINE, and the FIRST
// test of the group failed with 'the driver must reach ONLINE before the call
// under test' while its identical siblings passed. Synchronous is also safe by
// the adapter's own construction: processQueue sets commandInFlight and its
// timer BEFORE writing, and handleStdoutChunk matches by id, so a response
// arriving during the write is handled exactly like one arriving later.
function wedgedDriver(onSpawn) {
  const proc = new EventEmitter();
  proc.pid = 4242;
  proc.killed = false;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return true; }
    if (msg.method === 'initialize') {
      proc.stdout.emit('data', Buffer.from(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\n'));
    }
    return true;
  } };
  proc.kill = () => { proc.killed = true; };
  if (onSpawn) onSpawn(proc);
  return proc;
}

module.exports = { wedgedDriver };
