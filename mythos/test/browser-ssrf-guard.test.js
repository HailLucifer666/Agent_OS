'use strict';
// Issue #202 (H5 — red-team audit 2026-12-17): browser tools had no SSRF guard.
//
// browser_navigate validated only that the URL was http(s) and handed it to
// the attached Chrome. Nothing classified where it pointed, and no request
// the browser made was filtered: the model could navigate to loopback
// services (http://127.0.0.1:4478/api/...), LAN hosts or cloud metadata
// (169.254.169.254), and browser_get_text / browser_snapshot returned the
// body to it. browser_get_text/snapshot are tier 1 and browser_navigate is
// tier 2 — auto-allowed at the default AUTONOMOUS_MAX_TIER=2.
//
// After the fix:
//   1. browser_navigate pre-flights the target with net-address: literal
//      private/loopback/link-local addresses, blocked hostnames, non-http(s)
//      schemes, and hostnames whose DNS answer contains any private address
//      (fail closed on lookup failure) are refused BEFORE the browser moves.
//   2. A Playwright request guard is installed on the browser context before
//      every browser tool action, so each request the page makes — the
//      navigation, every redirect hop, subresources, clicked links — is
//      classified at request time and aborted with 'blockedbyclient' when it
//      targets a private address. Refusals are reported, not silently hidden.
//   3. The /vault/... artifact mapping (a signed localhost URL THIS code
//      produces, not a model-supplied loopback URL) still works.
//
// DNS REBINDING RESIDUAL (checked, deliberate): for a HOSTNAME Chrome
// resolves DNS independently of our lookup, so a domain whose answer flips
// between our check and Chrome's connect is not closed here (pinning the
// resolver needs a proxy / --host-resolver-rules at launch). Literal addresses
// and blocked hostnames are deterministic; per-request checks close the
// single-check-at-navigate window for redirects and subresources.
//
// Probes run 2026-12-19, all RED against this commit's fix (each restored after):
//   P1 preflight refusal disabled → literal-private tests red;
//   P2 DNS classification dropped from checkHost → DNS + deferred-unresolved tests red;
//   P3 route handler never aborts → redirect-hop + subresource tests red;
//   P4 withGuardedPage skips installGuard → redirect + every-tool tests red;
//   P5 withGuardedNewPage skips installGuard → newTab guard test red;
//   P6 post-goto drainBlocked removed → redirect + deferred-unresolved tests red;
//   P7 preflight applied to the /vault mapping too → the vault regression control red
//      (proves the exemption is pinned, not accidental).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const browserAgentPath = require.resolve('../adapters/browser-agent');
const realBrowserAgent = require(browserAgentPath);
const FROM_BROWSER = require.resolve('../src/core/effectors/from-browser');

// Not require.resolve(): the module does not exist on the pre-fix tree, and a
// top-level resolve turns the whole file into one load error instead of a list
// of failed assertions.
const GUARD_PATH = path.join(__dirname, '..', 'src', 'core', 'effectors', 'browser-ssrf-guard.js');

const saved = {};
let currentPage = null;
let currentCtx = null;
let currentNewPage = null;

function stubAgent(page, ctx, newPage) {
  currentPage = page || null;
  currentCtx = ctx || null;
  currentNewPage = newPage || null;
  saved.withPage = saved.withPage || realBrowserAgent.withPage;
  saved.getStatus = saved.getStatus || realBrowserAgent.getStatus;
  saved.ensureOnline = saved.ensureOnline || realBrowserAgent.ensureOnline;
  saved.withNewPage = saved.withNewPage || realBrowserAgent.withNewPage;
  realBrowserAgent.getStatus = () => ({ state: 'ONLINE', hint: null });
  realBrowserAgent.ensureOnline = async () => {};
  realBrowserAgent.withPage = async (fn) => fn(currentPage, currentCtx);
  realBrowserAgent.withNewPage = async (fn) => fn(currentNewPage || currentPage, currentCtx);
  delete require.cache[FROM_BROWSER];
  return require(FROM_BROWSER);
}

function restore() {
  if (saved.withPage) realBrowserAgent.withPage = saved.withPage;
  if (saved.getStatus) realBrowserAgent.getStatus = saved.getStatus;
  if (saved.ensureOnline) realBrowserAgent.ensureOnline = saved.ensureOnline;
  if (saved.withNewPage) realBrowserAgent.withNewPage = saved.withNewPage;
  saved.withPage = saved.getStatus = saved.ensureOnline = saved.withNewPage = undefined;
  delete require.cache[FROM_BROWSER];
  // reset the guard's injected resolver so the next file/process default is real
  delete require.cache[GUARD_PATH];
}

// A page stub in the shape Playwright presents for these calls.
function fakePage(overrides) {
  const calls = { goto: [], title: 0 };
  const page = Object.assign({
    _calls: calls,
    url: () => 'about:blank',
    title: async () => 'T',
    goto: async (url) => { calls.goto.push(url); },
    waitForLoadState: async () => {},
    evaluate: async (fn) => fn(),
    textContent: async () => 'text',
  }, overrides || {});
  page._calls = calls;
  return page;
}

// A context stub exposing the one Playwright API the guard uses.
function fakeCtx() {
  const ctx = {
    handlers: [],
    route(pattern, handler) { ctx.handlers.push({ pattern, handler }); },
  };
  return ctx;
}

function fakeRoute(url, record) {
  return {
    request: () => ({ url: () => url }),
    abort: (code) => { record.aborted.push(code); return Promise.resolve(); },
    continue: () => { record.continued.push(url); return Promise.resolve(); },
  };
}

function loadGuard() { return require(GUARD_PATH); }

describe('issue #202 — browser_navigate refuses private targets before navigating (red before the fix)', () => {
  afterEach(restore);

  const BLOCKED = [
    ['http://127.0.0.1:4478/api/state', 'loopback literal'],
    ['http://localhost:3000/', 'localhost hostname'],
    ['http://LOCALHOST./', 'uppercase FQDN hostname'],
    ['http://[::1]:4478/', 'IPv6 loopback'],
    ['http://[::ffff:127.0.0.1]/', 'IPv4-mapped IPv6 loopback'],
    ['http://169.254.169.254/latest/meta-data/', 'cloud metadata literal'],
    ['http://10.1.2.3/', 'RFC1918 10/8'],
    ['http://192.168.1.10/', 'RFC1918 192.168/16'],
    ['http://172.16.0.1/', 'RFC1918 172.16/12'],
    ['http://metadata.google.internal/computeMetadata/v1/', 'metadata hostname'],
    ['http://0.0.0.0:4478/', 'unspecified address'],
  ];

  for (const [url, label] of BLOCKED) {
    it('refuses ' + url + ' (' + label + ') and never calls page.goto', async () => {
      const page = fakePage();
      const fb = stubAgent(page);
      const r = await fb.browser_navigate({ url });
      assert.equal(r.ok, false, 'must refuse ' + url + ': ' + JSON.stringify(r));
      assert.match(String(r.result), /blocked|private|loopback/i);
      assert.equal(page._calls.goto.length, 0, 'the browser must not be navigated');
    });
  }

  it('refuses non-http(s) schemes (file:, ftp:) before the browser', async () => {
    const page = fakePage();
    const fb = stubAgent(page);
    for (const url of ['file:///etc/passwd', 'ftp://example.com/x']) {
      const r = await fb.browser_navigate({ url });
      assert.equal(r.ok, false);
      assert.equal(page._calls.goto.length, 0);
    }
  });

  it('still navigates a public literal address (negative control)', async () => {
    const page = fakePage({ url: () => 'https://93.184.216.34/' });
    const fb = stubAgent(page);
    const r = await fb.browser_navigate({ url: 'https://93.184.216.34/' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(page._calls.goto, ['https://93.184.216.34/']);
  });
});

describe('issue #202 — DNS-aware hostname classification', () => {
  afterEach(() => { restore(); });

  it('an unresolvable hostname is deferred to the request guard and blocked there (fail closed)', async () => {
    const guard = loadGuard();
    guard.__setLookupForTest(async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); });
    const ctx = fakeCtx();
    const rec = { aborted: [], continued: [] };
    const page = fakePage();
    page.goto = async (url) => {
      page._calls.goto.push(url);
      for (const h of ctx.handlers) await h.handler(fakeRoute(url, rec));
    };
    const fb = stubAgent(page, ctx);
    const r = await fb.browser_navigate({ url: 'http://unresolved.test/' });
    assert.equal(ctx.handlers.length, 1);
    assert.deepEqual(rec.aborted, ['blockedbyclient'], 'request-time layer must fail closed on a lookup error');
    assert.equal(r.ok, false, JSON.stringify(r));
  });

  it('a hostname resolving to a private address is refused (any answer among several)', async () => {
    const guard = loadGuard();
    guard.__setLookupForTest(async (host) => {
      if (host === 'rebind.test') return [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }];
      if (host === 'pub.test' || host === '93.184.216.34') return [{ address: '93.184.216.34', family: 4 }];
      if (host === '127.1') return [{ address: '127.0.0.1', family: 4 }];
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    assert.equal((await guard.checkUrl('http://rebind.test/')).blocked, true, 'any private answer blocks the name');
    assert.equal((await guard.checkUrl('http://pub.test/')).blocked, false, 'a public-only answer is allowed');
    assert.equal((await guard.checkUrl('http://127.1/')).blocked, true, 'shorthand numeric host resolves to loopback -> blocked');
    assert.equal((await guard.checkUrl('http://nope.test/')).blocked, true, 'lookup failure fails closed');
    assert.equal((await guard.checkUrl('not a url')).blocked, true, 'unparseable URL fails closed');

    // End to end through browser_navigate: the model-supplied hostname never reaches the browser.
    const page = fakePage();
    const fb = stubAgent(page);
    const r = await fb.browser_navigate({ url: 'http://rebind.test:8080/secret' });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(String(r.result), /blocked|private|loopback/i);
    assert.equal(page._calls.goto.length, 0);
  });
});

describe('issue #202 — request-level guard on the browser context (red before the fix)', () => {
  afterEach(restore);

  it('browser_navigate installs a context route, aborts an internal redirect hop, and reports it', async () => {
    const ctx = fakeCtx();
    const rec = { aborted: [], continued: [] };
    const page = fakePage();
    page.goto = async (url) => {
      page._calls.goto.push(url);
      // Simulate the browser following a redirect to the metadata address:
      // the route handler installed on the context must classify THAT hop.
      for (const h of ctx.handlers) await h.handler(fakeRoute('http://169.254.169.254/latest/meta-data/', rec));
    };
    const fb = stubAgent(page, ctx);
    const r = await fb.browser_navigate({ url: 'https://93.184.216.34/' });
    assert.equal(ctx.handlers.length, 1, 'a request guard must be installed on the context');
    assert.deepEqual(rec.aborted, ['blockedbyclient'], 'the internal hop must be aborted');
    assert.equal(r.ok, false, 'the blocked hop must surface as a refusal, not a success: ' + JSON.stringify(r));
    assert.match(String(r.result), /blocked|private|internal/i);
  });

  it('the route allows a public request and aborts a loopback subresource', async () => {
    const ctx = fakeCtx();
    const rec = { aborted: [], continued: [] };
    const page = fakePage();
    const fb = stubAgent(page, ctx);
    await fb.browser_navigate({ url: 'https://93.184.216.34/' });
    const handler = ctx.handlers[0].handler;
    await handler(fakeRoute('https://93.184.216.34/app.js', rec));
    await handler(fakeRoute('http://127.0.0.1:4478/vault/secret', rec));
    assert.deepEqual(rec.continued, ['https://93.184.216.34/app.js']);
    assert.deepEqual(rec.aborted, ['blockedbyclient'], 'a loopback subresource must be aborted');
  });

  it('every browser tool (not only navigate) gets the guard installed', async () => {
    const ctx = fakeCtx();
    const page = fakePage();
    const fb = stubAgent(page, ctx);
    await fb.browser_get_text({});
    assert.equal(ctx.handlers.length, 1, 'browser_get_text must install the request guard');
    const rec = { aborted: [], continued: [] };
    await ctx.handlers[0].handler(fakeRoute('http://10.0.0.5/intranet', rec));
    assert.deepEqual(rec.aborted, ['blockedbyclient']);
  });

  it('newTab navigation installs the guard through the new-page path', async () => {
    const ctx = fakeCtx();
    const page = fakePage();
    const fb = stubAgent(fakePage(), ctx, page);
    await fb.browser_navigate({ url: 'https://93.184.216.34/', newTab: true });
    assert.equal(ctx.handlers.length, 1, 'withNewPage must install the request guard too');
  });

  it('the /vault/ mapping still opens the operator\'s own artifact URL (regression control)', async () => {
    const page = fakePage();
    const fb = stubAgent(page);
    fb.registerFromBrowser({ register: () => {} }, { config: { MYTHOS_PORT: 4567 }, fs: { exists: () => true } });
    const r = await fb.browser_navigate({ url: '/vault/builds/demo/index.html' });
    assert.equal(r.ok, true, 'a /vault artifact path must still open: ' + JSON.stringify(r));
    assert.match(page._calls.goto[0], /^http:\/\/localhost:4567\/vault\/builds\/demo\/index\.html$/);
  });

  it('the /vault mapping is exempt from the request guard (mapped URL + preview redirect + subresources) — review fix', async () => {
    const ctx = fakeCtx();
    const rec = { aborted: [], continued: [] };
    const page = fakePage();
    page.goto = async (url) => {
      page._calls.goto.push(url);
      // The guard sees the mapped URL, its /vault/p/<capability>/ preview
      // redirect hop, and a same-prefix subresource — all must pass.
      for (const h of ctx.handlers) {
        await h.handler(fakeRoute(url, rec));
        await h.handler(fakeRoute('http://localhost:4567/vault/p/cap-abc/index.html', rec));
        await h.handler(fakeRoute('http://localhost:4567/vault/p/cap-abc/app.css', rec));
      }
    };
    const fb = stubAgent(page, ctx);
    fb.registerFromBrowser({ register: () => {} }, { config: { MYTHOS_PORT: 4567 }, fs: { exists: () => true } });
    const r = await fb.browser_navigate({ url: '/vault/builds/demo/index.html' });
    assert.equal(ctx.handlers.length, 1, 'the request guard is installed on the context');
    assert.equal(rec.aborted.length, 0, 'the vault mapping and its same-prefix requests must not be blocked');
    assert.equal(r.ok, true, JSON.stringify(r));
    // Negative control: a non-/vault/ localhost request through the same guard still aborts.
    await ctx.handlers[0].handler(fakeRoute('http://localhost:4567/api/status', rec));
    assert.deepEqual(rec.aborted, ['blockedbyclient'], 'a non-/vault/ localhost request must still be blocked');
  });
});
