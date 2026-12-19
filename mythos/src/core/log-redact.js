'use strict';

// log-redact.js — one implementation of log redaction, used on BOTH paths a
// log line leaves the process by. Issue #225 (NEW-02, red-team audit
// 2026-12-17): redactLogEntry used to live in server/index.js and guarded only
// the client-bound WS relay copy — logger.js wrote its own line to stdout
// BEFORE notifying listeners, so secret-shaped fields and values reached
// stdout / container logs raw, and live-tool-adapter.js logged raw `args` on
// the duplicate-signature event.
//
// Now: logger.emit applies redactLogEntry BEFORE the stdout/stderr write, so
// stdout, every onLog listener, the relay broadcast and the replay buffer all
// receive the same redacted entry; and tool args that must identify a call
// without carrying its content are logged as hashArgs(args).
//
// LOG_REDACT_KEYS semantics (deliberately kept, 2026-08-17 review): a payload
// key containing one of these words (case-insensitive) is replaced with
// '[REDACTED]'. Value patterns are NOT duplicated — credential-scanner's
// exported _PATTERNS are the single source of truth. Over-matching is
// acceptable: redaction errs safe. test/log-redaction-collateral.test.js reads
// this list from here (src/core/log-redact.js) and fails when a new payload
// key would be swallowed.

var crypto = require('crypto');
var credentialScanner = require('./effectors/credential-scanner');
var SECRET_PATTERNS = credentialScanner._PATTERNS;

var LOG_REDACT_KEYS = ['apiKey', 'api_key', 'token', 'authorization', 'password', 'secret', 'cookie', 'credential', 'session'];

function redactLogValue(str) {
  for (var i = 0; i < SECRET_PATTERNS.length; i++) {
    var re = SECRET_PATTERNS[i].re;
    re.lastIndex = 0; // patterns carry the global flag; reset before each use
    str = str.replace(re, '[REDACTED]');
  }
  // Issue #225 review: also mask NAME=value credential assignments and URL
  // credentials — credential-scanner's redactCounted covers SECRET_ASSIGNMENT
  // and the private-key block; its named labels ([REDACTED:openai]) are
  // collapsed to the plain token the log contract expects.
  try {
    str = credentialScanner.redactCounted(str).text.replace(/\[REDACTED:[a-z0-9-]+\]/gi, '[REDACTED]');
  } catch (_) { /* a scanner fault must never leave the raw value logging */ }
  return str;
}

// Recursive copy-and-redact. Bounded by credential-scanner's depth cap (5) so
// a pathological/circular object cannot stall the hot log path. Beyond the cap
// an object/array is replaced by '[REDACTED]' (review fix: returning `obj`
// unredacted leaked any secret nested past depth 5).
function redactLogEntry(obj, depth) {
  depth = depth || 0;
  if (typeof obj === 'string') return redactLogValue(obj);
  if (depth > 5) return (obj && typeof obj === 'object') ? '[REDACTED]' : obj;
  if (Array.isArray(obj)) return obj.map(function (item) { return redactLogEntry(item, depth + 1); });
  if (!obj || typeof obj !== 'object') return obj;
  var copy = {};
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (LOG_REDACT_KEYS.some(function (r) { return k.toLowerCase().includes(r.toLowerCase()); })) {
      copy[k] = '[REDACTED]';
    } else {
      copy[k] = redactLogEntry(obj[k], depth + 1);
    }
  }
  return copy;
}

// A short stable digest of tool arguments, for log lines that must identify a
// call without carrying its content (e.g. live.duplicate-tool-call-signature).
function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  var keys = Object.keys(value).sort();
  return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + stableStringify(value[k]); }).join(',') + '}';
}

function hashArgs(args) {
  var s;
  try { s = stableStringify(args === undefined ? {} : args); } catch (_) { s = String(args); }
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

module.exports = {
  LOG_REDACT_KEYS: LOG_REDACT_KEYS,
  redactLogValue: redactLogValue,
  redactLogEntry: redactLogEntry,
  hashArgs: hashArgs
};
