'use strict';

// effectors/from-runner.js — Phase 3 (V7) run_command effector. Runs an
// allow-listed shell command with cwd pinned inside the vault and a
// per-command timeout. Tier 3 (confirm-once-per-goal) — the leash's
// credential scanner runs on every call automatically.
//
// SAFETY MODEL (v1 — task-957 handoff: "v1 is allowlist+timeout, not a full
// sandbox"). Five layers of defense, enforced HERE before delegating the
// subprocess lifecycle to adapters/command-runner:
//
//   1. ALLOWLIST       — exact command match + per-command argument allowlist,
//                        configured via RUN_COMMAND_ALLOWLIST env. Empty/unset
//                        → fail-closed ('run_command disabled — set
//                        RUN_COMMAND_ALLOWLIST'). Unknown command, or ANY
//                        argument not listed (flag or positional) → deny.
//                        A bare command entry permits zero arguments only.
//   2. METACHAR REJECT — reject any arg containing $(, backtick, <(, >, |, ;,
//                        &&, ||, \n, or leading ~. The credential scanner
//                        can't see what the shell WOULD expand (if shell:true
//                        were ever used), so block expansion at the effector.
//                        (shell:false in the adapter means these wouldn't
//                        expand anyway, but the reject catches operator error
//                        and a future regression where shell:true sneaks in.)
//   3. CWD PINNING     — caller passes a {projectSlug} or {engagementId} +
//                        the vault; this resolves cwd to the project's
//                        builds/projects/<slug> or builds/engagements/<id>
//                        dir, with a startsWith traversal guard. Caller
//                        cannot override cwd.
//   4. ENV SCRUBBING   — strip *_API_KEY, *_SECRET, *_TOKEN, GOOGLE_*,
//                        MYTHOS_* (except a benign allowlist) from the child
//                        env. Pass through PATH, HOME/USERPROFILE, SYSTEMROOT,
//                        LANG, etc. (the OS-needs-these set).
//   5. TIMEOUT         — RUN_COMMAND_TIMEOUT_MS (default 60000). Adapter
//                        tree-kills on expiry.
//
// NOT a sandbox. A malicious allowlisted command can still do damage inside
// its cwd — the allowlist is the trust boundary. Operators should keep the
// allowlist minimal (e.g. npm[:test,:run,:install], node[:--version]) and
// never allow a shell (sh/bash/cmd/powershell).

var path = require('path');
var fs = require('fs');
var effectorFromTool = require('./adapter').effectorFromTool;
var runner = require('../../../adapters/command-runner');

function ok(r) { return { ok: true, result: r }; }
function fail(m, extra) { return { ok: false, result: Object.assign({ error: m }, extra || {}) }; }

// ---- allowlist parsing ----
// Format: cmd[:arg,arg];cmd2[:arg,arg];cmd3
//   ;  separates commands
//   :  precedes a command's allowed argument list
//   ,  separates items within one command's list
// EVERY argument — flag or positional — must be listed; a bare entry (no
// colon) permits the command with ZERO arguments. It does NOT mean "any args":
// that was the pre-2026-12-19 contract and issue #201's hole (an empty set
// skipped the per-arg check, so `node` admitted `node -e <code>` and
// `npm:test` admitted `npm exec <anything>` via unchecked positionals).
// An item may contain spaces to pin an ordered phrase: `run build` matches
// the consecutive args run then build only. Single-word items stay
// order-independent, and a single word also gains its --word / -word
// spellings (ergonomics: `version` → `--version`); phrases do not.
// Examples:
//   npm:test,install,run build     (npm test / npm install / npm run build)
//   node:--version,--help;git:status,diff
//   python3                        (the binary with NO args)
// Whitespace trimmed. Empty entries ignored. Empty input → empty Map → tool disabled.
// Returns Map<cmd, Set<item>> (items as written, internal spaces collapsed).
function parseAllowlist(raw) {
  var map = new Map();
  if (!raw || typeof raw !== 'string') return map;
  var entries = raw.split(';').map(function (s) { return s.trim(); }).filter(Boolean);
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i];
    var colonIdx = entry.indexOf(':');
    var cmd, flags;
    if (colonIdx === -1) {
      cmd = entry.trim();
      flags = [];
    } else {
      cmd = entry.slice(0, colonIdx).trim();
      flags = entry.slice(colonIdx + 1).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    }
    if (!cmd) continue;
    // Normalize each item. A single word keeps the --word / -word spellings
    // (so a caller passing '--version' and an entry of 'version' both match).
    // A phrase ('run build') is stored exactly — words collapsed, no dash
    // expansion: it is a literal ordered sequence, not an ergonomic flag.
    var normalized = new Set();
    for (var j = 0; j < flags.length; j++) {
      var f = flags[j].replace(/\s+/g, ' ').trim();
      if (!f) continue;
      normalized.add(f);
      if (f.indexOf(' ') === -1 && f.charAt(0) !== '-') {
        normalized.add('--' + f);
        normalized.add('-' + f);
      }
    }
    map.set(cmd, normalized);
  }
  return map;
}

// ---- argument matching ----
// Every argument in the invocation must be covered, in order, by the allowlist
// items: each item is one argument, or a multi-word phrase matching consecutive
// arguments. Greedy longest-first. Returns null when covered, or
// { index, arg } for the first argument no item admits.
// Issue #201 (2026-12-19): before this, args beginning with '-' were checked
// only when the allowlist set was non-empty, and non-flag args were never
// checked at all — `node` (bare) and `npm:test` both admitted arbitrary
// arguments. This single rule now covers both forms.
function matchArgs(allowed, args) {
  if (!args || args.length === 0) return null;
  if (!allowed || allowed.size === 0) return { index: 0, arg: args[0] };
  var items = [];
  allowed.forEach(function (item) { items.push(item.split(' ').filter(Boolean)); });
  items.sort(function (a, b) { return b.length - a.length; });
  var pos = 0;
  while (pos < args.length) {
    var matched = null;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (pos + it.length > args.length) continue;
      var same = true;
      for (var j = 0; j < it.length; j++) {
        if (it[j] !== args[pos + j]) { same = false; break; }
      }
      if (same) { matched = it; break; }
    }
    if (!matched) return { index: pos, arg: args[pos] };
    pos += matched.length;
  }
  return null;
}

// ---- metachar reject ----
// Reject args containing shell-expansion or control constructs. shell:false
// in the adapter means these wouldn't expand, but the reject (a) catches
// operator intent (the operator almost certainly meant shell expansion if
// they typed $(cat foo)), and (b) defends against a future shell:true
// regression. Backtick, $(), <(), redirection, pipe, sequencing, newline,
// leading ~ (HOME expansion).
var METACHAR_RE = /(\$\(|`|<\(|>|[^-]\|\|?|;|&&|\n|^\~)/;
function hasShellMetachar(s) {
  return typeof s === 'string' && METACHAR_RE.test(s);
}

// ---- env scrubbing ----
// Build a minimal env for the child: OS-essential vars + a benign MYTHOS
// subset. Strip every API key, secret, token, and the GOOGLE_* OAuth creds.
var ENV_KEEP = /^(PATH|HOME|USERPROFILE|LANG|LC_[A-Z_]+|SYSTEMROOT|TEMP|TMP|TMPDIR|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|ComSpec|APPDATA|LOCALAPPDATA|ComSpec)$/;
var MYTHOS_ENV_KEEP = /^MYTHOS_(NAME|VERSION|PORT|BIND|VAULT_ROOT)$/;   // identity-only, no secrets/keys
function scrubEnv(env) {
  var scrubbed = {};
  var src = env || process.env;
  for (var k in src) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    // Strip secret-shaped keys hard.
    if (/(API_KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|CREDENTIAL)$/i.test(k)) continue;
    if (/^GOOGLE_/.test(k)) continue;        // GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, etc.
    if (/^GROQ_|^MISTRAL_|^NIM_|^ZCODE_|^OPENROUTER_|^CEREBRAS_|^EXA_|^DSH_|^OLLAMA_/.test(k)) continue;
    if (/^MYTHOS_/.test(k) && !MYTHOS_ENV_KEEP.test(k)) continue;
    if (ENV_KEEP.test(k)) { scrubbed[k] = src[k]; continue; }
    // Default: keep (operators may set NODE_PATH, etc.). The explicit strips
    // above are the trust boundary; we don't deny-by-default because too many
    // build tools need ambient env (git needs GIT_* via config, npm needs
    // npm_config_*, etc.). cwd-pinning is the real boundary.
    scrubbed[k] = src[k];
  }
  return scrubbed;
}

// ---- cwd resolution + traversal guard ----
// Returns the absolute cwd for a project or engagement, or throws on traversal.
function resolveCwd(vault, scope) {
  if (!vault || typeof vault.vaultPath !== 'function') {
    throw new Error('vault required (fs-store)');
  }
  // Accept {projectSlug} or {engagementId}; default to the builds root.
  var rel;
  if (scope && scope.projectSlug) {
    rel = path.join('builds', 'projects', String(scope.projectSlug));
  } else if (scope && scope.engagementId) {
    rel = path.join('builds', 'engagements', String(scope.engagementId));
  } else {
    rel = path.join('builds');
  }
  // Sanitize: NO path separators / .. in the slug/id (a hostile slug can't
  // be passed by an allowlisted caller, but defense-in-depth).
  var base = scope && (scope.projectSlug || scope.engagementId);
  if (base && /[\\\/]|\.\./.test(String(base))) {
    throw new Error('illegal path segment in scope: ' + base);
  }
  // Containment moved into vaultPath() on 2026-08-22 (BUG-307). This used to
  // re-derive the vault root and compare prefixes by hand — one of four such
  // copies, in three different styles. The slug check above STAYS: it rejects a
  // bad name at the edge with a message naming it, which is a different job from
  // containment and a better error than a throw from the path helper.
  return vault.vaultPath(rel);
}

function buildTools(ctx) {
  var vault = ctx && ctx.vault;
  var config = ctx && ctx.config || {};

  // Resolve allowlist + timeout LIVE on each call (D-46: read config live,
  // never cache at construction).
  function allowlist() {
    var raw = (config && config.RUN_COMMAND_ALLOWLIST) || (process.env.RUN_COMMAND_ALLOWLIST) || '';
    return parseAllowlist(raw);
  }
  function timeoutMs() {
    var v = (config && config.RUN_COMMAND_TIMEOUT_MS) || (process.env.RUN_COMMAND_TIMEOUT_MS) || 60000;
    var n = Number(v);
    return (isFinite(n) && n >= 1000) ? n : 60000;
  }

  async function run_command(args) {
    var a = args || {};
    var command = a.command;
    var cmdArgs = Array.isArray(a.args) ? a.args.slice() : [];
    var scope = a.projectSlug ? { projectSlug: a.projectSlug }
              : a.engagementId ? { engagementId: a.engagementId }
              : {};

    if (!command || typeof command !== 'string') return fail('command required (string)');
    // Layer 1: allowlist.
    var allow = allowlist();
    if (allow.size === 0) {
      return fail('run_command disabled — set RUN_COMMAND_ALLOWLIST', { command: command });
    }
    var allowedFlags = allow.get(command);
    if (!allowedFlags) {
      return fail('allowlist-denied: ' + command + ' not in RUN_COMMAND_ALLOWLIST', { command: command });
    }
    // Layer 2: metachar reject + strict argument allowlist.
    // Every argument — flag OR positional — must be matched by the command's
    // allowlist items (issue #201). A bare entry has an empty set, so any
    // argument is refused here; it permits only the zero-argument invocation.
    for (var i = 0; i < cmdArgs.length; i++) {
      var arg = cmdArgs[i];
      if (typeof arg !== 'string') return fail('non-string arg at index ' + i);
      if (hasShellMetachar(arg)) {
        return fail('shell-metachar-rejected in arg: ' + arg.slice(0, 80));
      }
    }
    var unmatched = matchArgs(allowedFlags, cmdArgs);
    if (unmatched) {
      if (allowedFlags.size === 0) {
        return fail('allowlist-denied: ' + command + ' is allowlisted with no arguments (bare entry);'
          + ' list every permitted arg after a colon, e.g. ' + command + ':' + String(unmatched.arg).slice(0, 60),
          { command: command });
      }
      return fail('allowlist-denied: arg ' + JSON.stringify(String(unmatched.arg).slice(0, 120))
        + ' not permitted for ' + command, { command: command });
    }
    // Layer 3: cwd pinning + ensure it exists (a not-yet-scaffolded project
    // should fail with a clear error, not the adapter's ENOENT-from-cwd which
    // misleadingly blames the binary).
    var cwd;
    try {
      cwd = resolveCwd(vault, scope);
    } catch (err) {
      return fail('cwd-resolve-failed: ' + (err && err.message));
    }
    try {
      // mkdir -p the resolved cwd. Idempotent. The traversal guard above
      // already ensured cwd stays under the vault root.
      fs.mkdirSync(cwd, { recursive: true });
    } catch (err) {
      return fail('cwd-create-failed: ' + (err && err.message) + ' (cwd=' + cwd + ')');
    }
    // Layer 4: env scrubbing.
    var env = scrubEnv(process.env);
    // Layer 5: timeout. Delegate the subprocess lifecycle to the adapter.
    var result;
    try {
      result = await runner.run({
        command: command, args: cmdArgs, cwd: cwd, env: env, timeoutMs: timeoutMs()
      });
    } catch (err) {
      return fail('runner-threw: ' + (err && err.message));
    }
    return result;   // adapter already returns the {ok, result} shape
  }

  return [
    {
      name: 'run_command',
      description: 'Run an allow-listed shell command with cwd pinned inside the vault and a per-command timeout. Tier 3 (confirm). Configure the allowlist via RUN_COMMAND_ALLOWLIST (e.g. "npm:test,install,run build;node:--version"). Every argument must be listed after the colon; a bare command runs with no arguments. Disabled (fail-closed) when the allowlist is empty. NOT a sandbox — keep the allowlist minimal and never allow sh/bash/cmd/powershell.',
      params: {
        command: 'string — exact binary name (must be in RUN_COMMAND_ALLOWLIST)',
        args: 'array (optional) — every argument (flag or positional) must be listed in the command\'s allowlist; a bare entry accepts none',
        projectSlug: 'string (optional) — pins cwd to vault/builds/projects/<slug>',
        engagementId: 'string (optional) — pins cwd to vault/builds/engagements/<id>'
      },
      danger: true,
      fn: run_command
    }
  ];
}

function registerFromRunner(hub, ctx) {
  var tools = buildTools(ctx);
  for (var i = 0; i < tools.length; i++) hub.register(effectorFromTool(tools[i]));
  return { count: tools.length };
}

module.exports = {
  registerFromRunner: registerFromRunner,
  buildTools: buildTools,
  // Exported for unit tests:
  parseAllowlist: parseAllowlist,
  matchArgs: matchArgs,
  hasShellMetachar: hasShellMetachar,
  scrubEnv: scrubEnv,
  resolveCwd: resolveCwd
};
