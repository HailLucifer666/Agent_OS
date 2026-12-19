'use strict';
// Issue #220 (M13 — red-team audit 2026-12-17): browser_evaluate executed
// model-supplied JavaScript inside whatever page the attached browser had
// open — page.evaluate(... eval(code)). It is T4 (confirmed by the operator
// on every call), but a confirmed call on a prompt-injected request still
// gives page-context code execution against whatever origin is in front,
// including an operator tab on a private address or a browser-internal page.
//
// After the fix:
//   1. TARGET CONSTRAINT. browser_evaluate refuses to run on a page whose URL
//      is not a public http(s) page: browser-internal schemes (chrome://,
//      devtools://, about:, file:) and private/loopback/.local targets
//      (operator dev servers, the MYTHOS dashboard, the vault preview) are
//      refused before any code is sent. The check is deterministic — the
//      page is already loaded and the #202 request guard governs how pages
//      are fetched; no DNS is needed for the allow/refuse decision.
//   2. EXPRESSION-ONLY. The tool's own contract is "a JavaScript expression".
//      The code is evaluated inside parentheses, so plain statement lists
//      (`var x = ...; ...`, `if (...) {}`, loops) fail with a Script error
//      instead of executing, and an IIFE still works. HONEST LIMIT (review,
//      2026-12-19): a deliberate paren breakout (`1); <statements>; (1`) can
//      still reach statements — this is grammar hygiene, NOT a sandbox; the T4
//      operator confirmation remains the authority boundary and is never cached.
//
// Probes run 2026-12-19, all RED against this commit's fix (each restored after):
//   M1 evaluate target constraint disabled → every refused-page test red;
//   M2 expression-only wrapper removed (eval(code)) → the statement-list test red;
//   M3 checkTargetDeterministic's hostname/private-literal checks dropped →
//      loopback/hostname refusal tests red.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const browserAgentPath = require.resolve('../adapters/browser-agent');
const realBrowserAgent = require(browserAgentPath);
const FROM_BROWSER = require.resolve('../src/core/effectors/from-browser');

const saved = {};
let currentPage = null;
let currentCtx = null;

function stubAgent(page, ctx) {
  currentPage = page || null;
  currentCtx = ctx || null;
  saved.withPage = saved.withPage || realBrowserAgent.withPage;
  saved.getStatus = saved.getStatus || realBrowserAgent.getStatus;
  saved.ensureOnline = saved.ensureOnline || realBrowserAgent.ensureOnline;
  realBrowserAgent.getStatus = () => ({ state: 'ONLINE', hint: null });
  realBrowserAgent.ensureOnline = async () => {};
  realBrowserAgent.withPage = async (fn) => fn(currentPage, currentCtx);
  delete require.cache[FROM_BROWSER];
  return require(FROM_BROWSER);
}

function restore() {
  if (saved.withPage) realBrowserAgent.withPage = saved.withPage;
  if (saved.getStatus) realBrowserAgent.getStatus = saved.getStatus;
  if (saved.ensureOnline) realBrowserAgent.ensureOnline = saved.ensureOnline;
  saved.withPage = saved.getStatus = saved.ensureOnline = undefined;
  delete require.cache[FROM_BROWSER];
}

// A page stub in the shape Playwright presents; evaluate() runs fn(code) in
// this process exactly as bug-011-browser-auto-connect.test.js does.
function fakePage(pageUrl) {
  const calls = { evaluate: 0 };
  return {
    _calls: calls,
    url: () => pageUrl,
    evaluate: async (fn, code) => { calls.evaluate += 1; return fn(code); },
  };
}

describe('issue #220 — browser_evaluate refuses non-public targets (red before the fix)', () => {
  afterEach(restore);

  const REFUSED = [
    ['http://127.0.0.1:4478/vault/builds/x.html', 'loopback literal (MYTHOS dashboard / vault preview)'],
    ['http://localhost:3000/app', 'localhost hostname (operator dev server)'],
    ['http://[::1]:4478/', 'IPv6 loopback'],
    ['http://169.254.169.254/latest/meta-data/', 'cloud metadata literal'],
    ['http://192.168.1.5/admin', 'LAN address'],
    ['http://router.local/setup', 'local-only hostname'],
    ['http://metadata.google.internal/', 'metadata hostname'],
    ['chrome://settings/', 'browser-internal page'],
    ['devtools://devtools/bundled/inspector.html', 'devtools page'],
    ['about:blank', 'blank page (navigate first)'],
    ['file:///etc/passwd', 'file URL'],
  ];

  for (const [pageUrl, label] of REFUSED) {
    it('refuses "' + pageUrl + '" (' + label + ') without sending any code', async () => {
      const page = fakePage(pageUrl);
      const fb = stubAgent(page);
      const r = await fb.browser_evaluate({ script: '1+1' });
      assert.equal(r.ok, false, 'must refuse on ' + pageUrl + ': ' + JSON.stringify(r));
      assert.match(String(r.result), /refused|private|loopback|public|page/i);
      assert.equal(page._calls.evaluate, 0, 'no code may be sent to a refused page');
    });
  }

  it('still evaluates on a public http(s) page (negative control)', async () => {
    const page = fakePage('https://93.184.216.34/');
    const fb = stubAgent(page);
    const r = await fb.browser_evaluate({ script: '1+1' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result.value, '2');
    assert.equal(page._calls.evaluate, 1);
  });

  it('refuses a private-LAN hostname page resolved by DNS (review fix: the deterministic check let it through)', async () => {
    const guard = require(require('path').join(__dirname, '..', 'src', 'core', 'effectors', 'browser-ssrf-guard.js'));
    guard.__setLookupForTest(async (host) => host === 'intranet.corp'
      ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
    try {
      const page = fakePage('http://intranet.corp/portal');
      const fb = stubAgent(page);
      const r = await fb.browser_evaluate({ script: '1+1' });
      assert.equal(r.ok, false, 'a page resolving to a private address must be refused: ' + JSON.stringify(r));
      assert.equal(page._calls.evaluate, 0, 'no code may be sent');
      // Unresolved hostname also fails closed.
      guard.__setLookupForTest(async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); });
      const page2 = fakePage('http://nope.test/');
      const fb2 = stubAgent(page2);
      const r2 = await fb2.browser_evaluate({ script: '1+1' });
      assert.equal(r2.ok, false);
      assert.equal(page2._calls.evaluate, 0);
    } finally { guard.__setLookupForTest(null); }
  });
});

describe('issue #220 — expression-only evaluation (red before the fix)', () => {
  afterEach(restore);

  it('an expression and an IIFE still evaluate', async () => {
    const fb = stubAgent(fakePage('https://93.184.216.34/'));
    const a = await fb.browser_evaluate({ script: '6*7' });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(a.result.value, '42');
    const b = await fb.browser_evaluate({ script: '(() => 7)()' });
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(b.result.value, '7');
  });

  it('a statement list is rejected instead of executed (red before the fix: it ran)', async () => {
    const fb = stubAgent(fakePage('https://93.184.216.34/'));
    const r = await fb.browser_evaluate({ script: 'var x = 1; x + 1' });
    assert.equal(r.ok, false, 'statements must not be evaluated: ' + JSON.stringify(r));
    assert.match(String(r.result), /Script error|SyntaxError|expression/i);
  });
});
