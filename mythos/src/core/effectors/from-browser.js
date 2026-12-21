'use strict';

// Browser effectors use the shared browser-agent adapter.

const browserAgent = require('../../../adapters/browser-agent');
const { effectorFromTool } = require('./adapter');
const evidenceModule = require('./evidence');
const snapshotView = require('./snapshot-view');
const effect = require('./browser-effect'); // BUG-462: did the action do what it was for
const { remedy } = evidenceModule;
const { vaultRelativePath, vaultUrl } = require('./vault-url');
const { secretInOutbound, outboundRefusal } = require('./outbound-secret');
const readAccess = require('./read-access-policy');
const { spawn } = require('child_process');
const ssrfGuard = require('./browser-ssrf-guard');
const { childRuntimeDir, childCommand, waitForSpawn } = require('../util/child-runtime');
const fs = require('fs');
const path = require('path');
const os = require('os');

// B3c: a page reached through a build's preview redirect reports a /vault/p/
// address carrying a capability; every result leaves through here, so its url
// (and each tab's) is reported as the /vault/builds address of the same file.
const { withoutCapability } = require('../server/preview-isolation');
function ok(result) {
  if (!result || typeof result !== 'object') return { ok: true, result };
  const out = typeof result.url === 'string' ? { ...result, url: withoutCapability(result.url) } : result;
  return { ok: true, result: Array.isArray(out.tabs) ? { ...out, tabs: out.tabs.map((t) => (t && typeof t.url === 'string' ? { ...t, url: withoutCapability(t.url) } : t)) } : out };
}
function fail(reason) { return { ok: false, result: reason }; }

// Set by registerFromBrowser() from ctx.config — used by requireOnline()'s lazy
// auto-connect fallback to find BROWSER_CDP_URL when the env var isn't set.
let config = null;
// REMEDIATION P1-7: set by registerFromBrowser() from ctx.fs — the vault
// fs-store, used to existence-check a /vault/... path before browser_navigate
// forwards it anywhere (same fs.exists() abstraction open_artifact uses).
let vaultFs = null;

// BUG-011 fix 1: lazy auto-connect. Previously this was synchronous and only ever
// reported OFFLINE — nothing ever called browserAgent.ensureOnline(), so browser
// tools stayed stuck OFFLINE forever even after running setup-chrome-debug.ps1.
// Now: if not ONLINE, try ensureOnline() (CDP connect, per adapters/browser-agent's
// own connect-then-launchLocal fallback) before giving up.
async function requireOnline() {
  let status = browserAgent.getStatus();
  if (status.state !== 'ONLINE') {
    // Lazy bring-up: try a CDP connect to an already-running debug Chrome, then
    // fall back to launching one. Passing userDataDir is what actually arms
    // ensureOnline's launch fallback (adapter's launchLocal) — previously only
    // cdpUrl was passed, so ensureOnline could only connect and browser tools
    // stayed OFFLINE whenever no debug Chrome was already running. Safe here:
    // this runs mid-session when a browser tool is actually invoked, so voice/
    // mic init already holds the audio device (that is why boot stays
    // connect-only). launchLocal records the PID for BUG-029 orphan cleanup.
    try {
      await browserAgent.ensureOnline({
        cdpUrl: process.env.BROWSER_CDP_URL || (config && config.BROWSER_CDP_URL),
        userDataDir: path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'MYTHOS', 'chrome-debug-profile'),
      });
    } catch { /* fall through to OFFLINE report below */ }
    status = browserAgent.getStatus();
    // BUG-106 fix (b)/(c): source browser identity from the live connection's
    // OWN mode, not just a value this module remembers from a previous call.
    // ensureOnline() either CONNECTED to an endpoint already running
    // (mode:'cdp' — we did not start it, so its identity is unconfirmed and
    // stays null/unknown, same as the "cannot confirm" refusal below already
    // handles) or LAUNCHED one itself (mode:'launched').
    //
    // BUG-410, found by self-review of the BUG-410 commit itself: this read
    // `mode === 'launched' ? 'chrome' : null`, so a machine without Chrome
    // launched EDGE and was labelled chrome. launchLocal reports its channel
    // now, so the label is read from the launch. Account in bug-106's test file.
    if (status.state === 'ONLINE') {
      attachedBrowser = status.mode === 'launched'
        ? browserTarget.browserNameForChannel(status.launchedChannel)
        : null;
    }
  }
  if (status.state !== 'ONLINE') {
    // BUG-435, 2026-09-11: voice can reach this for the first time (the browser
    // rule is selfHealing now) and it named no way out. Why, and the measurement,
    // are with the builder in browser-intent-remedy.js.
    return require('./browser-intent-remedy').browserOfflineRefusal(status); }
  return null;
}

// Issue #202: every browser tool goes through a guard wrapper so the SSRF request
// guard (browser-ssrf-guard.js: classification + documented residual) is installed first.
async function withGuardedPage(cb) {
  return browserAgent.withPage(async (page, ctx) => { ssrfGuard.installGuard(page, ctx); return cb(page, ctx); });
}
async function withGuardedNewPage(cb) {
  return browserAgent.withNewPage(async (page, ctx) => { ssrfGuard.installGuard(page, ctx); return cb(page, ctx); });
}

// ---- Tool implementations ----

// BROWSER_PAGE_WAIT_MS (schema.js, default 8000): how long waitReady() waits
// for a selector to become visible before click/type/get_text. Read from config
// (set in registerFromBrowser) or env. Less than the adapter's page default so
// a missing element fails here with a clean message, not the raw 15s Playwright
// timeout. See waitReady() for why this replaced the scattered swallowed-catch
// waitForSelector(5000/4000) calls.
function pageWaitMs() {
  const fromConfig = config && config.BROWSER_PAGE_WAIT_MS;
  const n = Number(fromConfig || process.env.BROWSER_PAGE_WAIT_MS);
  return Number.isFinite(n) && n > 0 ? n : 8000;
}

// waitReady(page, selector) — single bounded pre-wait, returns true/false.
// Replaces the THREE swallowed-catch waitForSelector({timeout:5000/4000}) sites
// (click/type/fill_form) AND adds the pre-wait get_text never had. Why it
// exists: a lazy-hydrating SPA (YouTube's ytd-* custom elements upgrade async
// AFTER domcontentloaded) means a click right after navigate hits a not-yet-
// existing node. The old code's empty catch(_) silently swallowed that, then
// page.click rode the full 15s page default → 20s before an honest fail. One
// helper, one behaviour, no retry storm (the comment at the old :96 explicitly
// warned against silent retries; this preserves that — a single bounded wait).
async function waitReady(page, selector) {
  try {
    await page.waitForSelector(selector, { timeout: pageWaitMs(), state: 'visible' });
    return true;
  } catch (_) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Snapshot-and-refs (2026-08-06). The browser-interaction bug run — BUG-107,
// 119, 120, 121, 122 and predecessors — kept circling ONE root cause: the model
// drives the browser through GUESSED CSS selectors, and every fix so far
// (timeouts, ladders, retries) treats a symptom of that guess. Three external
// tools were evaluated and none is adoptable here (agent-browser is an external
// Rust daemon vs the portability rule and the BUG-029 orphan class; lightpanda
// has no Windows build, no rendering, and is AGPL-3.0 against the licensing
// gate; ego-lite is macOS-only). Their shared DESIGN is adoptable: snapshot the
// page as a semantic tree with deterministic refs, act on refs, verify.
//
// That needs no new dependency. playwright-core 1.61.1 (already in
// package.json) ships it as public API — verified in this repo's own installed
// copy, not assumed:
//   * page.ariaSnapshot({ mode: 'ai' }) yields a YAML a11y tree whose
//     interactable nodes carry [ref=eN] markers, AND inlines <iframe> subtrees
//     (types.d.ts: "Includes element references [ref=e2] ... Includes snapshots
//     of <iframe>s inside the target").
//   * page.locator('aria-ref=f1e3') resolves cross-frame by itself —
//     coreBundle's _jumpToAriaRefFrameIfNeeded() parses the f<seq>e<n> form and
//     switches to the owning frame. So iframe support (the single highest-value
//     item for job-application forms, which live in Greenhouse/Workday/Lever
//     embeds) is native rather than something we hand-roll over page.frames().
//
// Refs are only meaningful against the snapshot that minted them. The
// generation counter below is what turns "this ref is stale" into an explicit,
// agent-shaped error instead of a silent miss or — worse — a hit on whatever
// element inherited that ref after a re-render.
let snapshotGeneration = 0;
let snapshotRefs = new Set();
let snapshotPageUrl = null;
// BUG-462 — the TAB the snapshot was read from. withPage() acts on the first tab
// (adapters/browser-agent), so once that tab closes the next action lands on a
// neighbour, and a url comparison lets a same-url neighbour through. The Page
// object is the pin; a reconnect mints new objects, which fails safe.
let snapshotPage = null;
// BUG-445: the capture a generation was read from, kept so page 2 of it is page 2
// of the SAME tree. Re-capturing for page 2 could renumber the refs page 1 issued.
let snapshotYaml = null;
let snapshotViewChars = null;
// S1/F04 (2026-09-25): the name the model was shown beside each ref, so "ask
// first" can require a question to name the element a click would hit. Read only
// through labelForRef(), which checks snapshotRefs — so a label from an
// invalidated generation is never returned.
let snapshotLabels = new Map();

// Size discipline, BUG-445 (2026-09-23). This used to cap the YAML at 8,000
// characters header-first and register every ref in it, while the voice adapter
// then cut the result at 4,000 — so the model saw one video and the tools
// accepted refs it had never been shown. snapshot-view.js now builds a bounded,
// main-first, paged list, and the registry holds exactly the refs it printed.
function pageMoved(page) {
  if (!snapshotPageUrl) return null;
  let now = '';
  try { now = page.url(); } catch (_) { /* a detached page reports no address */ }
  return snapshotView.sameDocument(now, snapshotPageUrl) ? null : { from: snapshotPageUrl, to: now };
}

async function browser_snapshot({ screenshot, page: viewPage, generation } = {}) {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    if (typeof page.ariaSnapshot !== 'function') {
      // Honest degrade rather than a silent fall back to selector-guessing:
      // this repo pins playwright-core, so an absent API means the pin moved.
      return fail(
        'This browser build cannot produce an accessibility snapshot (page.ariaSnapshot is ' +
        'unavailable — playwright-core may have been downgraded). Use CSS selectors for now.'
      );
    }
    const continuing = Number(viewPage) > 1;
    if (continuing) {
      const refusal = snapshotView.continuationRefusal({ page: viewPage, generation, current: snapshotGeneration,
        hasCapture: snapshotYaml !== null, moved: pageMoved(page) });
      if (refusal) return refusal;
    } else {
      // Mint a new generation BEFORE returning: any ref handed out below belongs
      // to this generation and no earlier one.
      snapshotYaml = String((await page.ariaSnapshot({ mode: 'ai' })) || '');
      snapshotGeneration += 1;
      snapshotRefs = new Set();
      snapshotLabels = new Map();
      snapshotPageUrl = page.url();
      snapshotPage = page;
    }
    // Surface a human-verification challenge in the snapshot itself: a model
    // that has to call a second tool to notice a CAPTCHA will sometimes not, and
    // spends the turn clicking at a wall. The WHOLE capture is scanned.
    const header = snapshotView.snapshotHeader({ generation: snapshotGeneration, url: snapshotPageUrl,
      title: await page.title(), captchaMarkers: looksLikeCaptcha(snapshotYaml + ' ' + snapshotPageUrl) });
    // The row budget is what the header leaves of the model's budget, fixed per
    // capture so page 2 is cut on the same boundaries as page 1.
    if (!continuing) snapshotViewChars = snapshotView.viewCharsFor(header);
    const v = snapshotView.buildSnapshotView(snapshotYaml, { page: continuing ? viewPage : 1, maxChars: snapshotViewChars });
    for (const r of v.refs) snapshotRefs.add(r);
    for (const row of v.rows) if (row && row.ref && row.name) snapshotLabels.set(row.ref, String(row.name));
    const result = Object.assign(header, { page: v.page, pages: v.pages, itemCount: v.totalRows, items: v.rows },
      snapshotView.pagingFields(v, snapshotGeneration));
    // ego-lite's combined capture: the picture and the semantic tree in one
    // result, so a model that wants both does not pay two round trips.
    if (screenshot) {
      const buf = await page.screenshot({ fullPage: false });
      result.screenshotBase64 = buf.toString('base64');
      result.screenshotKB = Math.round(buf.length / 1024);
    }
    return ok(result);
  }).catch(err => fail(err.message));
}

// Shared by every ref-capable action below. Returns null when the ref is usable,
// or an agent-shaped failure that tells the model its NEXT MOVE — the
// agent-browser lesson: an error the model cannot act on is a dead end, and this
// repo has already paid for that twice (BUG-107's wrong-browser refusal, twice
// over). Never guesses: a ref we cannot vouch for is refused, not approximated.
// With `page`, it also refuses a ref whose page has changed underneath it
// (BUG-445): YouTube moves from home to /watch on a click, with no navigate call
// for the registry to hear, so the address is re-read at the moment of acting.
function checkRef(ref, page) {
  if (snapshotGeneration === 0) {
    return fail(
      `ref "${ref}" cannot be used because no snapshot has been taken in this session. ` +
      'Call browser_snapshot first, then act on a ref from its output.'
    );
  }
  if (!snapshotRefs.has(ref)) {
    return fail(
      `ref "${ref}" is not in the latest snapshot (generation ${snapshotGeneration}) — it is ` +
      'either from an older snapshot or was never in one. Call browser_snapshot again and use a ' +
      'ref from the fresh output.'
    );
  }
  if (page && snapshotPage && page !== snapshotPage) {
    invalidateSnapshotRefs('tab-changed');
    return { ok: false, result: `ref "${ref}" belongs to a tab that is no longer the one in front — it may have ` +
      'closed — so I did not act on the neighbouring tab. Call browser_snapshot to read the tab in front now.',
      remedy: remedy('browser_snapshot', {}, 'read the tab that is actually in front before acting') };
  }
  const moved = page ? pageMoved(page) : null;
  if (moved) {
    invalidateSnapshotRefs('page-moved');
    return snapshotView.pageMovedRefusal(ref, moved);
  }
  return null;
}

function refLocator(page, ref) {
  // 'aria-ref=f3e12' resolves inside frame 3 on its own (Playwright's
  // _jumpToAriaRefFrameIfNeeded) — do NOT hand-walk page.frames() here.
  return page.locator('aria-ref=' + ref);
}

// Invalidate outstanding refs whenever we know the page moved underneath them.
// A navigation re-renders everything, so every ref from the previous page is
// meaningless — better to force one extra snapshot than to let a ref resolve
// against a page the model has never seen.
function invalidateSnapshotRefs(reason) {
  snapshotYaml = null;
  if (snapshotRefs.size === 0) return;
  snapshotRefs = new Set();
  snapshotPageUrl = null;
  snapshotPage = null;
  return reason;
}

// The verify half of act-then-verify lives in browser-effect.js (BUG-462): the
// page is read BEFORE and after each action and the difference is judged against
// what that action is for. Its results are the effector's WHOLE result — never
// wrap one in ok(), or `unverified` and `evidence` sink into .result unread.

// agent-browser's lesson, and this repo's own (BUG-107, whose dead-end refusal
// survived a fix because only one of two sites named a remedy): a failure the
// model cannot act on is a dead end. Every ref-action failure says what to do.
function refFailure(ref, verb, err) {
  const detail = (err && err.message) || String(err || 'unknown error');
  if (/aria-ref|resolve|not found|strict mode/i.test(detail)) {
    return `Could not ${verb} ref "${ref}": it no longer resolves on this page (${detail}). ` +
      'The page has probably re-rendered — call browser_snapshot again and use a fresh ref.';
  }
  if (/timeout|intercept|not visible|stable/i.test(detail)) {
    return `Could not ${verb} ref "${ref}": the element is on the page but not actionable (${detail}). ` +
      'Something may be covering it — call browser_dismiss_overlays, or snapshot again to see what is on top.';
  }
  return `Could not ${verb} ref "${ref}": ${detail}`;
}

function labelForRef(ref) {
  return snapshotRefs.has(ref) ? snapshotLabels.get(ref) || null : null;
}

// Test-only seam: the ref state is module-level (one browser, one operator), and
// tests need a known starting point without driving a real page.
function __resetSnapshotStateForTest() {
  snapshotGeneration = 0;
  snapshotRefs = new Set();
  snapshotLabels = new Map();
  snapshotPageUrl = null;
  snapshotPage = null;
  snapshotYaml = null;
  snapshotViewChars = null;
}
function __setSnapshotStateForTest(refs, generation) {
  snapshotRefs = new Set(refs || []);
  snapshotGeneration = generation === undefined ? 1 : generation;
}

async function browser_navigate({ url, newTab, browser }) {
  if (!url) return fail('URL is required.');
  // BUG-099: when the operator names a browser, drive THAT one or refuse. The
  // 2026-08-05 session asked for Brave four times and got Chrome every time,
  // narrated as success. Checked before requireOnline() so a mismatch never
  // launches or connects anything.
  const targetObjection = checkBrowserTarget(browser);
  if (targetObjection) return targetObjection;
  // REMEDIATION P1-7: a /vault/... path (or a mistaken file:///vault/... URL)
  // is not a real filesystem path on any machine — resolve it through the
  // same vault-url.js mapping open_artifact uses instead of forwarding it
  // verbatim into a file:// URL that page.goto then fails to load.
  let target = url;
  const relPath = vaultRelativePath(url);
  if (relPath !== null) {
    if (!vaultFs || typeof vaultFs.exists !== 'function' || !vaultFs.exists(relPath)) {
      return fail(`Artifact does not exist: ${url}. Call pipeline_status or job_status to get a real artifact path before navigating to one.`);
    }
    target = vaultUrl(relPath, config, { sign: true }); // BUG-317: a real browser sends no auth header
  }
  let parsedTarget;
  try { parsedTarget = new URL(target); } catch { return fail(`Invalid URL: "${target}"`); }
  // B2d: http(s) only. file:// would read any local file into a page the model
  // then reads back (around the read-access policy), and javascript:/data: run
  // code in whatever page is open. A vault path was already mapped to http above.
  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return { ok: false, result: `browser_navigate opens http:// and https:// pages only (got "${parsedTarget.protocol}"). For a local file use read_file.`,
      remedy: remedy('read_file', {}, 'read a local file through the read-access policy') };
  }
  const carried = secretInOutbound(url);
  if (carried) return fail(outboundRefusal('that URL', carried));
  // Issue #202: refuse a private/loopback target early; an UNRESOLVED hostname is
  // deferred to the request-time route guard, which fails closed on the same error.
  if (relPath === null) {
    const verdict = await ssrfGuard.checkUrl(target);
    if (verdict.blocked && !verdict.unresolved) return fail('Blocked: browser navigation target is a private, loopback or internal address (' + verdict.reason + ').');
  }
  const guard = await requireOnline();
  if (guard) return guard;

  // newTab:true opens a genuinely new tab and loads url into it in one atomic
  // call. This exists so "open X in a new tab" can never be satisfied by
  // creating a blank tab without navigating it (the bug: browser_tabs(new) and
  // browser_navigate were two separate, droppable calls) — one tool call now
  // does both, so a stray blank tab can't be left behind.
  const runner = newTab ? withGuardedNewPage : withGuardedPage;
  return runner(async (page, ctx) => {
    ssrfGuard.drainBlocked(page, ctx);   // clear stale refusals before navigating
    // #202 review fix: the /vault mapping is this code's own URL — allow its prefix (preview redirect + subresources share it).
    if (relPath !== null) ssrfGuard.allowPrefix(page, ctx, target.slice(0, target.indexOf('/vault/') + 7));
    // 'commit' resolves as soon as the network response is received and reading
    // starts — strictly less strict than the old 'domcontentloaded', so a slow
    // initial HTML no longer blocks. Then a BOUNDED best-effort networkidle
    // settle (3s, swallow) gives a lazy SPA (YouTube) a chance to hydrate its
    // custom elements before the brain's next click lands on a not-yet-existing
    // node. Fast/static pages ignore it (networkidle already true → instant).
    try {
      await _gotoWithRedirectRetry(page, target); // BUG-339: retry module owns the why
    } catch (err) {
      const blockedDuring = ssrfGuard.drainBlocked(page, ctx);
      if (blockedDuring.length) return fail('Blocked: the navigation tried to reach a private or internal address (' + blockedDuring[0].reason + ').');
      throw err;
    }
    try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch (_) {}
    // Issue #202: a redirect hop or subresource the route guard aborted is a refusal.
    const blocked = ssrfGuard.drainBlocked(page, ctx);
    if (blocked.length) return fail('Blocked: the navigation tried to reach a private or internal address (' + blocked[0].reason + ').');
    // Every ref from the previous page is meaningless now. Drop them so a
    // leftover ref fails with "snapshot again" instead of resolving against a
    // page the model has never actually seen.
    invalidateSnapshotRefs('navigated');
    const title = await page.title();
    // `browser` is what MYTHOS can actually vouch for — 'unknown' when it
    // attached to a debug endpoint it did not start. Never say Brave on a guess.
    return ok({ url: page.url(), title, newTab: !!newTab, browser: attachedBrowser || 'unknown' });
  }).catch(err => fail(err.message));
}

// BUG-121 — 2026-08-05: browser_click could not hit a YouTube video thumbnail.
// The old body was one bounded visible-wait and then a plain page.click, so an
// element that is in the DOM but never satisfies Playwright's actionability
// checks (YouTube's ytd-* custom elements hydrate late; a thumbnail can be
// attached and clickable-by-JS while still reported not-visible, or be covered
// by an overlay) had no path at all — it failed with "not visible" and stopped.
//
// A ladder, with every rung named in the result so the operator hears WHICH
// route worked rather than a bare success:
//   1. visible wait -> scrollIntoViewIfNeeded -> native page.click, then the
//      effect judged before/after. Actionability proves the click COULD land,
//      not what it did (BUG-462).
//   2. attached wait -> el.click() in page context. A JS click bypasses
//      hit-testing, so it can "succeed" against a covered element that a real
//      user could never have clicked. That is a weaker oracle than rung 1, so
//      per the evidence contract this rung returns unverified:true with a
//      spoken-usable reason rather than a bare ok.
//   3. neither -> fail naming the selector and the rungs tried.
// No coordinate fallback in this pass — clicking blind screen coordinates in a
// browser has no oracle at all.
async function browser_click({ selector, ref }) {
  // The ref path is the primary mechanism now: it names an element the model
  // actually SAW in a snapshot, so there is nothing to guess and the ladder
  // below never has to run. The selector path is unchanged and stays as the
  // fallback for pages nobody snapshotted.
  if (ref) {
    const refProblem = checkRef(ref);
    if (refProblem) return refProblem;
    const guard = await requireOnline();
    if (guard) return guard;
    return withGuardedPage(async (page) => {
      const moved = checkRef(ref, page);
      if (moved) return moved;
      // Playwright's actionability check (visible, stable, not covered) proves the
      // click COULD land; it says nothing about what the click did (BUG-462). What
      // it did is judged from the page before and after, in browser-effect.js.
      const target = refLocator(page, ref);
      return await effect.actWithEvidence(page, { intent: { kind: 'click' }, ref, locator: target,
        payload: { clicked: ref, via: 'ref-click' }, act: () => target.click(), settle: true });
    }).catch(err => fail(refFailure(ref, 'click', err)));
  }

  if (!selector) return fail('Either ref (from browser_snapshot, preferred) or a CSS selector is required.');
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    const stagesTried = [];

    // Rung 1 — the real thing. waitReady is the same bounded visible-wait that
    // replaced the old swallowed-catch waitForSelector: no retry storm.
    stagesTried.push('visible-wait');
    if (await waitReady(page, selector)) {
      // A thumbnail below the fold is "visible" to Playwright's state check but
      // still needs scrolling before the click lands. Bounded and best-effort:
      // a scroll that cannot run must not lose us the click that would have.
      try { await page.locator(selector).first().scrollIntoViewIfNeeded({ timeout: 2000 }); } catch (_) {}
      stagesTried.push('native-click');
      return await effect.actWithEvidence(page, { intent: { kind: 'click' },
        payload: { clicked: selector, via: 'native-click', stages: stagesTried }, act: () => page.click(selector), settle: true });
    }

    // Rung 2 — attached but not actionable. This is the lazy-hydration case.
    stagesTried.push('attached-wait');
    let handle = null;
    try {
      handle = await page.waitForSelector(selector, { timeout: pageWaitMs(), state: 'attached' });
    } catch (_) { handle = null; }

    if (handle) {
      stagesTried.push('js-click');
      await handle.evaluate((el) => el.click());
      return {
        ok: true,
        unverified: true,
        reason: `clicked ${selector} from page script because it never became visibly actionable — ` +
          'a script click skips the checks that prove a real user could have hit it, so I cannot ' +
          'confirm the page reacted',
        result: { clicked: selector, url: page.url(), via: 'js-click', stages: stagesTried },
      };
    }

    return fail(
      `Could not click ${selector}: it never became visible within ${pageWaitMs()}ms and was not ` +
      `in the DOM to click from page script either. Tried: ${stagesTried.join(', ')}.`
    );
  }).catch(err => fail(err.message));
}

async function browser_type({ selector, text, clearFirst, ref }) {
  if (!text) return fail('Text is required.');
  if (ref) {
    const refProblem = checkRef(ref);
    if (refProblem) return refProblem;
    const onlineGuard = await requireOnline();
    if (onlineGuard) return onlineGuard;
    return withGuardedPage(async (page) => {
      const moved = checkRef(ref, page);
      if (moved) return moved;
      const locator = refLocator(page, ref);
      // fill() replaces, type() appends — the same distinction the selector
      // path makes, kept identical so moving to refs changes targeting only.
      return await effect.actWithEvidence(page, { intent: { kind: 'type', text: String(text), clearFirst: !!clearFirst },
        ref, locator, field: true, payload: { typed: String(text).length, into: ref, via: 'ref-type' },
        act: () => (clearFirst ? locator.fill(String(text)) : locator.type(String(text))) });
    }).catch(err => fail(refFailure(ref, 'type into', err)));
  }

  if (!selector) return fail('Either ref (from browser_snapshot, preferred) or a CSS selector is required.');
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    // Same waitReady pre-wait as browser_click — fail cleanly if absent.
    if (!(await waitReady(page, selector))) {
      return fail(`Element not ready (not visible within ${pageWaitMs()}ms): ${selector}`);
    }
    return await effect.actWithEvidence(page, { intent: { kind: 'type', text: String(text), clearFirst: !!clearFirst },
      locator: effect.fieldLocator(page, selector), field: true, payload: { typed: text.length, into: selector },
      act: () => (clearFirst ? page.fill(selector, text) : page.type(selector, text)) });
  }).catch(err => fail(err.message));
}

// ---- Phase 4: wait-for-element + form-fill ----

async function browser_wait_for({ selector, timeoutMs }) {
  if (!selector) return fail('CSS selector is required.');
  const guard = await requireOnline();
  if (guard) return guard;
  const timeout = (typeof timeoutMs === 'number' && timeoutMs > 0) ? Math.min(timeoutMs, 30000) : 10000;

  return withGuardedPage(async (page) => {
    try {
      await page.waitForSelector(selector, { timeout: timeout });
      // Confirm the element is actually present (waitForSelector resolves on visibility too).
      const count = await page.locator(selector).count();
      return ok({ selector: selector, present: true, matched: count, waitedMs: timeout });
    } catch (err) {
      // Honest fail on timeout — do NOT claim the element appeared.
      return fail('Element "' + selector + '" did not appear within ' + timeout + 'ms.');
    }
  }).catch(err => fail(err.message));
}

async function browser_fill_form({ fields }) {
  if (!fields || !Array.isArray(fields) || !fields.length) {
    return fail('fields array is required: [{ref, value}] (preferred) or [{selector, value}].');
  }
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    // Fill each field in sequence. A bad selector reports that field's failure
    // WITHOUT aborting the rest — a form with one missing field still fills the
    // others, and the result reports per-field outcome.
    const results = [];
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      // A ref field takes the ref path; the per-field contract is unchanged, so
      // one stale ref costs its own field and not the whole form. Mixing refs
      // and selectors across fields is allowed on purpose — a snapshot may not
      // have reached every control on a long multi-step form.
      if (f && f.ref) {
        if (f.value === undefined || f.value === null) {
          results.push({ index: i, ref: f.ref, ok: false, error: 'missing value' });
          continue;
        }
        const refProblem = checkRef(f.ref, page);
        if (refProblem) {
          results.push({ index: i, ref: f.ref, ok: false, error: String(refProblem.result) });
          continue;
        }
        try {
          await refLocator(page, f.ref).fill(String(f.value));
          results.push({ index: i, ref: f.ref, ok: true, readsBack: await effect.readsBack(() => refLocator(page, f.ref), f.value) });
        } catch (err) {
          results.push({ index: i, ref: f.ref, ok: false, error: refFailure(f.ref, 'fill', err) });
        }
        continue;
      }
      if (!f || !f.selector || f.value === undefined || f.value === null) {
        results.push({ index: i, selector: f && f.selector, ok: false, error: 'missing ref/selector or value' });
        continue;
      }
      try {
        // waitReady pre-wait per field (replaces the swallowed 4000ms catch).
        // A field that never appears reports its own failure WITHOUT aborting
        // the rest of the form (the per-field contract documented above).
        if (!(await waitReady(page, f.selector))) {
          results.push({ index: i, selector: f.selector, ok: false, error: 'field not visible within ' + pageWaitMs() + 'ms' });
          continue;
        }
        await page.fill(f.selector, String(f.value));
        results.push({ index: i, selector: f.selector, ok: true, readsBack: await effect.readsBack(() => page.locator(f.selector), f.value) });
      } catch (err) {
        results.push({ index: i, selector: f.selector, ok: false, error: (err && err.message) || 'fill failed' });
      }
    }
    const filled = results.filter((r) => r.ok).length;
    const res = ok({ fields: results, filled: filled, total: fields.length, url: page.url() });
    // BUG-462: fill() resolving is not the field holding the value. Values are
    // never echoed back (a form holds passwords); only whether each one matches.
    const unconfirmed = results.filter((r) => r.ok && r.readsBack !== true).length;
    if (!filled) return res;
    return unconfirmed ? evidenceModule.unverified(res, unconfirmed + ' of the ' + filled + ' filled fields do not read back as the value sent')
      : evidenceModule.verifiedOk(res, { oracle: 'page-state', observed: 'all ' + filled + ' filled fields read back as the values sent' });
  }).catch(err => fail(err.message));
}

async function browser_screenshot() {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    const buf = await page.screenshot({ fullPage: false });
    const b64 = buf.toString('base64');
    const title = await page.title();
    return ok({ base64: b64, width: page.viewportSize()?.width || 0, height: page.viewportSize()?.height || 0, title, url: page.url(), sizeKB: Math.round(buf.length / 1024) });
  }).catch(err => fail(err.message));
}

async function browser_get_title() {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    const title = await page.title();
    return ok({ title, url: page.url() });
  }).catch(err => fail(err.message));
}

async function browser_get_text({ selector } = {}) {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    let text;
    if (selector) {
      // waitReady pre-wait: previously get_text had NONE, so page.textContent
      // immediately rode the 15s page-default timeout on any not-yet-hydrated
      // SPA element (the operator's exact YouTube ytd-rich-item-renderer error).
      // Fail cleanly here with the selector named, not the raw Playwright timeout.
      if (!(await waitReady(page, selector))) {
        return fail('Element not ready (not visible within ' + pageWaitMs() + 'ms): ' + selector);
      }
      text = await page.textContent(selector);
      if (!text && selector) return fail('Element not found or empty for selector: ' + selector);
    } else {
      text = await page.textContent('body');
      if (!text && !selector) { text = await page.textContent('body'); }
      if (!text) return fail('No text content found on the page.');
    }
    // Truncate to avoid huge payloads
    const truncated = text.length > 4000;
    return ok({ text: text.substring(0, 4000), truncated, url: page.url() });
  }).catch(err => fail(err.message));
}

async function browser_scroll({ direction }) {
  const dir = direction || 'down';
  if (!['up', 'down'].includes(dir)) return fail('Direction must be "up" or "down".');
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    const amount = dir === 'down' ? 600 : -600;
    return await effect.actWithEvidence(page, { intent: { kind: 'scroll', direction: dir },
      payload: { scrolled: dir, amount }, act: () => page.evaluate((y) => window.scrollBy(0, y), amount) });
  }).catch(err => fail(err.message));
}

async function listTabs(pages) {
  return Promise.all(pages.map(async (p, i) => ({
    index: i,
    title: await p.title().catch(() => '(error)'),
    url: p.url(),
  })));
}

// Indexes are recomputed fresh every call and shift the instant any tab
// closes. `match` targets a tab by identity (title/url substring) instead of
// a position that may already be stale; every switch/close response also
// returns a fresh tabs list.
async function resolveTabIndex(pages, index, match) {
  if (typeof index === 'number') return { idx: index };
  if (match) {
    const needle = String(match).toLowerCase();
    for (let i = 0; i < pages.length; i++) {
      const title = await pages[i].title().catch(() => '');
      if (title.toLowerCase().includes(needle) || pages[i].url().toLowerCase().includes(needle)) return { idx: i };
    }
    return { idx: -1, error: `No open tab matches "${match}".` };
  }
  return { idx: null };
}

async function browser_tabs({ action, index, match }) {
  const act = action || 'list';
  const validActions = ['list', 'new', 'switch', 'close'];
  if (!validActions.includes(act)) return fail(`Invalid tab action: "${act}". Valid: ${validActions.join(', ')}`);
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page, ctx) => {
    const pages = ctx.pages();

    switch (act) {
      case 'list':
        return ok({
          tabs: await listTabs(pages),
          total: pages.length,
        });
      case 'new': {
        const newPage = await ctx.newPage();
        return ok({ index: pages.length, title: await newPage.title(), url: newPage.url() });
      }
      case 'switch': {
        const resolved = await resolveTabIndex(pages, index, match);
        if (resolved.error) return fail(resolved.error);
        const idx = resolved.idx != null ? resolved.idx : 0;
        if (idx < 0 || idx >= pages.length) return fail(`Tab index ${idx} out of range (0-${pages.length - 1})`);
        await pages[idx].bringToFront();
        return ok({ switched: idx, title: await pages[idx].title(), url: pages[idx].url(), tabs: await listTabs(ctx.pages()) });
      }
      case 'close': {
        const resolved = await resolveTabIndex(pages, index, match);
        if (resolved.error) return fail(resolved.error);
        const idx = resolved.idx != null ? resolved.idx : (pages.length - 1);
        if (idx < 0 || idx >= pages.length) return fail(`Tab index ${idx} out of range (0-${pages.length - 1})`);
        if (pages.length <= 1) return fail('Cannot close the last tab.');
        await pages[idx].close();
        const remaining = ctx.pages();
        return ok({ closed: idx, remaining: remaining.length, title: await remaining[0].title(), url: remaining[0].url(), tabs: await listTabs(remaining) });
      }
      default:
        return fail(`Unknown tab action: ${act}`);
    }
  }).catch(err => fail(err.message));
}

async function browser_go_back() {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    // BUG-462: going back from the first page in a tab resolves without moving,
    // and used to be reported as a success on the page it never left.
    return await effect.actWithEvidence(page, { intent: { kind: 'back' }, payload: {},
      act: () => page.goBack({ waitUntil: 'domcontentloaded' }) });
  }).catch(err => fail(err.message));
}

async function browser_evaluate({ script, expression, javascript, query }) {
  // BUG-011 fix 2: param aliasing — callers (voice/dashboard) sometimes send
  // "expression"/"javascript"/"query" instead of "script"; previously only
  // "script" was read, so those calls silently failed with a missing-arg error.
  const code = script || expression || javascript || query;
  if (!code) return fail('JavaScript expression is required (pass as script, expression, javascript, or query).');
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    // #220: target constraint — DNS-aware (#202 classifier); review fix: deterministic-only passed a private-LAN hostname page.
    const pageVerdict = await ssrfGuard.checkUrl(page.url());
    if (pageVerdict.blocked) return fail('Refused: browser_evaluate does not run on this page (' + pageVerdict.reason + ').');
    // Safety: wrap in try-catch on the browser side
    const result = await page.evaluate((code) => {
      try {
        // #220: rejects plain statement lists; a paren breakout can still reach statements — NOT a sandbox (T4 confirm bounds it).
        const value = eval('(\n' + code + '\n)');
        return { value: String(value), ok: true };
      } catch (err) {
        return { error: err.message, ok: false };
      }
    }, code);

    if (result.ok) return ok({ value: result.value, url: page.url() });
    return fail(`Script error: ${result.error}`);
  }).catch(err => fail(err.message));
}

// BUG-407: the browser resolver moved WHOLE into ./browser-target.js, comments
// and all, because open_web(browser:true) needed the same answers and derived
// its own instead — two "default browser" verdicts in one system, neither
// deriving from the other. That module now also reads the OS default, so an
// unnamed launch agrees with the rest of the machine. Re-exported below, so
// this file's public seams are unchanged.
const browserTarget = require('./browser-target');
const {
  BROWSER_SUBPATHS, BROWSER_SEARCH_ORDER, BROWSER_ALIASES,
  normalizeBrowserName, browserCandidatePaths, findBrowserExecutable,
  identifyBrowserByExecutable, debugProfileDir, resolveLaunchTarget, supportedBrowserList,
} = browserTarget;

// TEST SEAM for browser_launch_debug's spawn path (BUG-410/411). Chrome, Brave
// and Edge are all genuinely installed on a normal dev machine, so any test
// that reaches the real spawn() opens a visible browser window — which is why
// every previous test of this tool contorted getStatus() into CONNECTING to
// avoid it, and why the spawn path itself has never been covered. Injecting
// these three lets the whole launch run with no process, no port and no
// registry. Production passes nothing and takes the module-level originals.
let launchDeps = null;
function __setLaunchDepsForTest(d) { launchDeps = d || null; }
function launchDep(name, fallback) {
  return (launchDeps && typeof launchDeps[name] === 'function') ? launchDeps[name] : fallback;
}

// Which browser MYTHOS itself put behind the CDP endpoint. null means "attached
// to something we did not launch" — an externally-started debug browser, which
// Brave and Chrome are indistinguishable in over CDP (Brave reports a plain
// `Chrome/<version>` product string on purpose). Unknown is reported as
// unknown; it is never assumed to be a match.
let attachedBrowser = null;

// Test seam only — production code sets this exclusively via a real launch.
function __setAttachedBrowserForTest(name) { attachedBrowser = name; }


// Returns null when the request is satisfiable, or a fail() when driving the
// attached browser would NOT be what the caller asked for. This is the whole
// BUG-099 honesty guarantee: silently navigating Chrome for a "in Brave"
// request, then describing it as Brave, is a fabricated success.
//
// BUG-106: attachedBrowser is a module-level flag that only reflects the LAST
// successful launch/connect — it says nothing about whether that browser is
// still the one behind the CDP endpoint right now. The operator can close it
// at any time; the adapter then drops to OFFLINE, and a later reconnect (the
// lazy bring-up in requireOnline(), or the background auto-connect poller) may
// attach to a DIFFERENT browser without ever telling this module. Clearing
// attachedBrowser here, before either check below, whenever the adapter is not
// ONLINE makes that stale window structurally impossible: whatever was
// attached before is gone, so nothing here can vouch for it anymore.
function checkBrowserTarget(requested) {
  const status = browserAgent.getStatus();
  if (status.state !== 'ONLINE') attachedBrowser = null;

  if (requested === undefined || requested === null || requested === '') return null;
  const want = normalizeBrowserName(requested);
  if (!want) {
    return fail(`"${requested}" is not a browser I can drive. Supported: ${supportedBrowserList()}.`);
  }
  if (!attachedBrowser) {
    return fail(`I cannot confirm which browser is attached to the debug port, so I will not claim to be driving ${want}. `
      + `Call browser_launch_debug with browser:"${want}" to start one I can vouch for.`);
  }
  if (attachedBrowser !== want) {
    return fail(`Browser control is attached to ${attachedBrowser}, not ${want}. `
      + `Call browser_switch with browser:"${want}" to close ${attachedBrowser} and switch (it calls browser_launch_debug for you) — `
      + `I will not navigate ${attachedBrowser} and call it ${want}.`);
  }
  return null;
}

// BUG-115 / BUG-345 / BUG-408: the launch PLAN (extension validation, the
// Chromium flag list, and what a launch reports about the profile it hands
// over) moved whole into ./browser-launch-plan.js, comments and measurements
// included, to keep this file under its size ratchet. Re-exported below, so
// the seams those tickets rely on are unchanged.
const {
  parseBrowserExtensionsEnv, resolveBrowserExtensions,
  buildBrowserLaunchArgs, buildLaunchResult,
} = require('./browser-launch-plan');

// BUG-140: poll interval and worst-case ceiling for waitForDebugPortReady(). The
// ceiling matches the old flat `setTimeout(r, 2000)` this replaces, so a
// never-ready port waits no longer than before — only the common case (port
// answers early) gets faster.
const COLD_START_POLL_INTERVAL_MS = 200;
const COLD_START_CEILING_MS = 2000;

// BUG-140: poll `probeFn` (returns a Promise<boolean>) every
// COLD_START_POLL_INTERVAL_MS, resolving true the moment it does, or false
// once COLD_START_CEILING_MS has elapsed. Never throws — probeFn is expected
// to have already swallowed its own errors (see call site).
async function waitForDebugPortReady(probeFn) {
  const deadline = Date.now() + COLD_START_CEILING_MS;
  for (;;) {
    if (await probeFn()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, COLD_START_POLL_INTERVAL_MS));
  }
}

// On-demand debug-browser launcher (Phase 6a, user-approved). Boot never
// auto-launches Chrome (main.js's browser-automation step — launching a real
// browser at boot steals the mic/audio device on Windows) — this is the tool
// that turns that CDP-connect-only standby into an actually-online browser
// when the user asks for one, without touching the boot-time prohibition.
async function browser_launch_debug(args) {
  // BUG-099: an explicit browser name. Unsupported names fail before anything
  // is spawned — the model must not get a launched Chrome for a "brave" ask.
  const requested = args && args.browser;
  let want = null;
  if (requested !== undefined && requested !== null && requested !== '') {
    want = normalizeBrowserName(requested);
    if (!want) return fail(`"${requested}" is not a browser I can drive. Supported: ${supportedBrowserList()}.`);
  }

  const cdpUrlEarly = process.env.BROWSER_CDP_URL || (config && config.BROWSER_CDP_URL) || 'http://127.0.0.1:9222';
  // SELF-REVIEW 2026-09-03 (gate B on the BUG-407..411 commit): the branches
  // below all answer "is what answered what was asked?", and answered it
  // differently — the ONLINE branch skipped its own guard whenever
  // attachedBrowser was null, returning ok({browser:'unknown'}) for a named
  // request. One predicate now. The probe is lazy: it costs a PowerShell round
  // trip only for a named request whose identity we cannot already vouch for.
  const probeOwner = () => launchDep('identifyBrowserOnPort', identifyBrowserOnPort)(cdpUrlEarly);
  // BUG-436: the probe is async now. It is still asked only when the predicate would ask it (a named
  // request with no identity we can vouch for), and its answer is handed to the unchanged predicate.
  const refuseNamed = async () => { const probed = (want && !attachedBrowser) ? await probeOwner() : null; return browserTarget.namedRequestRefusal({ want, attached: attachedBrowser, probe: () => probed }); };

  const status0 = browserAgent.getStatus();
  if (status0.state === 'ONLINE') {
    // One CDP port, one browser. If a different one already owns it, say so
    // instead of "launched" — the debug port cannot be shared. BUG-107's
    // browser_switch remedy now lives in namedRequestRefusal, which also
    // closed the null-attachedBrowser hole this branch had.
    const onlineRefusal = await refuseNamed();
    if (onlineRefusal) return fail(onlineRefusal);
    return ok({ alreadyOnline: true, browser: attachedBrowser || 'unknown' });
  }
  if (status0.state === 'CONNECTING') {
    // FIX-1: a connect is already in flight (poller tick or a concurrent
    // caller) — join it via ensureOnline()/connect()'s connectingPromise guard
    // instead of spawning a second Chrome process on top of it.
    const cdpUrl0 = process.env.BROWSER_CDP_URL || (config && config.BROWSER_CDP_URL) || 'http://127.0.0.1:9222';
    const joined = await browserAgent.ensureOnline({ cdpUrl: cdpUrl0 }).catch(() => false);
    if (joined) {
      // DISPOSITION (self-review, second round): a `want` check was added here
      // and REVERTED. A connect in flight is not decidable yet, so refusing
      // turned a poller race into a hard browser_switch failure — bug-107 went
      // red, correctly. The ACTION is already guarded one step later by
      // checkBrowserTarget(); what is left is a narration cost. Filed as BUG-412.
      const s = browserAgent.getStatus();
      return ok({ launched: false, mode: s.mode, pageCount: s.pageCount });
    }
    return fail('A browser connection attempt is already in progress and did not complete — try again in a moment.');
  }

  // BUG-115 (hoisted 2026-08-16): validate BEFORE anything machine-dependent —
  // before browser discovery, not just before the spawn. A bad/missing
  // BROWSER_EXTENSIONS path is a config error and must fail loudly with its
  // own message on ANY machine, browser installed or not; with validation
  // after findBrowserExecutable(), a browser-less machine (a fresh contributor
  // running the suite, a clean CI runner) surfaced "No supported browser
  // found" instead, and test/bug-115's loud-failure test failed there — the
  // same environment-dependent-test class as BUG-258. Discovery order between
  // the profile dir and the spawn is otherwise unchanged.
  const extensionsResult = resolveBrowserExtensions();
  if (!extensionsResult.ok) return fail(extensionsResult.error);
  const extensionDirs = extensionsResult.dirs;

  const cdpUrl = process.env.BROWSER_CDP_URL || (config && config.BROWSER_CDP_URL) || 'http://127.0.0.1:9222';

  // BUG-411: BEFORE spawning, find out whether a browser is already on the
  // port. Every branch above this one reads only the ADAPTER'S OWN STATE, and
  // OFFLINE is a statement about this process's connection, not about the
  // machine — a browser can be running, holding port 9222, and have this
  // adapter OFFLINE (the poller gave up; the connection dropped; a previous
  // browser_switch left it alive, which is BUG-409). Spawning on that state
  // gave the operator "two or three browsers at once" and a CDP session
  // attached to whichever one won the port.
  //
  // Adopting costs nothing when nothing is there: connect() against a refused
  // port fails in well under a poll interval (measured under BUG-140, which is
  // why waitForDebugPortReady polls this same call).
  // BUG-477 (2026-10-06): quiet. A refusal here is the EXPECTED answer when nothing
  // is on the port yet (it is the question this probe asks), so it is counted and
  // surfaced on the next connect line instead of logged as a failure.
  const adopted = await browserAgent.ensureOnline({ cdpUrl, quiet: true }).catch(() => false);
  if (adopted) {
    const found = await launchDep('identifyBrowserOnPort', identifyBrowserOnPort)(cdpUrl);
    // attachedBrowser is deliberately NOT set here. Its contract since BUG-106
    // is "a browser MYTHOS launched and can therefore vouch for and close", and
    // this is not that — see browser_switch's own null branch. `portOwner` is
    // reported as information so MYTHOS can tell the operator what is actually
    // there instead of guessing.
    const adoptRefusal = browserTarget.namedRequestRefusal({ want, attached: null, probe: () => found });
    if (adoptRefusal) return fail(adoptRefusal);
    const sAdopted = browserAgent.getStatus();
    return ok({ launched: false, adopted: true, mode: sAdopted.mode, pageCount: sAdopted.pageCount, portOwner: found || 'unknown' });
  }

  // BUG-407: one resolver, and it now reads the machine's own default browser
  // rather than answering from a list of its own. `source` says which rule
  // chose, and rides out on the result.
  const target = await launchDep('resolveLaunchTarget', resolveLaunchTarget)(want);
  if (target.error) return fail(target.error);
  const exe = target.exe;
  const chosen = target.name;

  const profileDir = debugProfileDir(chosen);
  try { fs.mkdirSync(profileDir, { recursive: true }); } catch (err) { return fail(`Could not create debug profile directory: ${err.message}`); }

  try {
    const child = launchDep('spawn', spawn)(childCommand(exe), buildBrowserLaunchArgs(profileDir, extensionDirs), { detached: true, stdio: 'ignore', cwd: childRuntimeDir() });
    await waitForSpawn(child); // Acceptance precedes PID tracking and CDP polling.
    child.unref();
    // BUG-029 (Phase 3 hardening): this detached spawn is the orphan risk.
    // Record the PID the same way launchLocal() does, so Start Agent OS.bat's
    // cleanup step catches it on the next boot if Windows swallows the
    // shutdown signal. Best-effort — recordLaunchedPid never throws.
    if (child && child.pid && typeof browserAgent.recordLaunchedPid === 'function') {
      browserAgent.recordLaunchedPid(child.pid);
    }
  } catch (err) {
    return fail(`Failed to launch browser: ${err.message}`);
  }

  // BUG-140: this used to be a flat, unconditional 2s sleep before the first CDP
  // connect attempt, regardless of how fast the debug port actually came up.
  // Poll instead — same COLD_START_CEILING_MS worst case as the old flat
  // wait, but returns as soon as the port answers. The probe IS
  // ensureOnline() itself (no separate reachability check exists in this
  // file to reuse): a refused connection fails fast (well under
  // COLD_START_POLL_INTERVAL_MS) rather than waiting out connect()'s own
  // 10s timeout, so polling it is cheap. On success the browser is already
  // connected, so the ensureOnline() call below is a no-op (state is
  // already ONLINE); on ceiling timeout, fall through exactly as before and
  // let ensureOnline()'s own timeout/retry report the failure.
  // BUG-477: the poll's refusals are quiet too (measured 2026-10-05: four ECONNREFUSED
  // warns in one second, then success). The FINAL connect below is deliberately NOT
  // quiet: if the browser never comes up, that is the one loud line, and it names
  // how many probes were suppressed before it.
  await waitForDebugPortReady(() => browserAgent.ensureOnline({ cdpUrl, quiet: true }).catch(() => false));

  const connected = await browserAgent.ensureOnline({ cdpUrl }).catch(() => false);
  if (!connected) return fail('Browser launched but CDP connect did not come online — it may still be starting; try again in a moment.');
  const status = browserAgent.getStatus();

  // BUG-410: this line used to read `attachedBrowser = want || 'chrome'` — it
  // recorded what was ASKED FOR, not what answered, and the comment above it
  // said "this is the only trustworthy source". It was not trustworthy; it was
  // merely the only one that had been looked for. Over CDP the two really are
  // indistinguishable (measured 2026-09-03: a Brave on the port answered
  // Browser.getVersion with product "Chrome/152.0.7977.65"), but the process
  // LISTENING on the port is not — its executable path names it outright.
  //
  // Why that mattered: a browser MYTHOS launched used to survive its own
  // disconnect and keep the port (BUG-409), so a switch spawned a second,
  // visible window while the CDP session stayed attached to the first — and
  // this line then labelled the session with the name of the window the
  // operator was looking at. That is the "it opened YouTube in Brave but could
  // not act on it" report: two browsers, and MYTHOS driving the invisible one
  // under the visible one's name.
  const observed = await launchDep('identifyBrowserOnPort', identifyBrowserOnPort)(cdpUrl);
  if (observed && observed !== chosen) {
    // Do not relabel and carry on. Something else holds the port, so the
    // browser just spawned is not the one attached, and the operator now has
    // two windows — say both facts.
    return fail(`Launched ${chosen}, but the debug port is held by ${observed}, so browser control is attached to ${observed} and not to the window that just opened. `
      + `Close the ${observed} window, then call browser_launch_debug with browser:"${chosen}" again.`);
  }
  // BUG-477: ok must mean "usable NOW", not "was connected a PowerShell round trip
  // ago". identifyBrowserOnPort above is async, and the connection can drop while it
  // runs; before this line a launch could report ok with the adapter OFFLINE.
  // Attack: attachedBrowser is not recorded for a connection that is already gone.
  if (browserAgent.getStatus().state !== 'ONLINE') return fail('Browser launched and connected, but the connection dropped before I could confirm it - it may still be starting; try again in a moment.');
  attachedBrowser = observed || chosen;
  const result = buildLaunchResult(attachedBrowser, status, profileDir, extensionDirs, target.source);
  // Honest about the identity's provenance rather than silently assuming it.
  // `observed` is null on a machine where the port owner cannot be read (no
  // PowerShell, not Windows), and "assumed" is the true word for that case —
  // the same distinction BUG-106 draws between knowing and vouching.
  result.browserIdentity = observed ? 'verified' : 'assumed';
  return ok(result);
}

// BUG-410's oracle lives in adapters/browser-agent/browser-process.js now,
// beside processOnPort — the two halves of one answer. Delegated rather than
// re-implemented so there is one place to edit it, and guarded because the
// adapter is monkey-patched by several test files.
function identifyBrowserOnPort(cdpUrl) {
  return typeof browserAgent.identifyBrowserOnPort === 'function'
    ? browserAgent.identifyBrowserOnPort(cdpUrl)
    : null;
}

// BUG-107: the wrong-browser refusal above ("attached to Brave, not Chrome")
// used to be a dead end — correct and honest, then nothing. This is the
// remedy: disconnect the current browser, launch the requested one, and
// re-attach — in one call instead of "close Brave yourself, then ask again."
async function browser_switch(args) {
  const requested = args && args.browser;
  if (requested === undefined || requested === null || requested === '') {
    return fail('browser is required — name which browser to switch to (chrome, brave, or edge).');
  }
  const want = normalizeBrowserName(requested);
  if (!want) return fail(`"${requested}" is not a browser I can drive. Supported: ${supportedBrowserList()}.`);

  const status = browserAgent.getStatus();
  if (status.state === 'ONLINE') {
    if (attachedBrowser === want) {
      return ok({ switched: false, alreadyOnline: true, browser: want });
    }
    if (!attachedBrowser) {
      // BUG-106 made attachedBrowser non-null EXACTLY when MYTHOS itself
      // launched the current browser. null here means we only ever CDP-
      // attached to something already running — closing that could kill the
      // operator's own browser window. Refuse honestly instead of silently
      // no-op'ing through browser_launch_debug's alreadyOnline branch, which
      // would otherwise report success without actually switching anything.
      return fail(`Browser control is attached to a browser MYTHOS did not launch, so I cannot confirm its identity or safely close it. `
        + `Close it yourself, then call browser_launch_debug with browser:"${want}".`);
    }
    // BUG-409: this used to be `await browserAgent.disconnect()`, chosen for the
    // good reason that it reused the one shutdown path — and it did not close
    // the browser. playwright's contract for a CDP-attached browser is "clears
    // all created contexts and disconnects from the browser server", and
    // browser_launch_debug spawns the process itself and then attaches, so
    // every browser this tool switches away from took that branch, stayed
    // running, and kept holding the debug port. The launch below then raced the
    // survivor for the port. Measured live: pid 13152 alive with the port still
    // its own after browser.close().
    //
    // closeLaunchedBrowser asks over CDP, then VERIFIES against the process
    // table and escalates if it must — because a resolved close is not a closed
    // browser (a first-run Chrome survived 2/2 while reporting success). It is
    // authorised by the profile directory, so it can only ever name a browser
    // MYTHOS launched into %LOCALAPPDATA%\MYTHOS\*-debug-profile.
    const closeVerdict = await browserAgent.closeLaunchedBrowser(debugProfileDir(attachedBrowser));
    if (!closeVerdict || !closeVerdict.closed) {
      // Refuse rather than launch on top of it. Launching anyway is precisely
      // how one request produced two browsers and a session attached to the
      // wrong one.
      return fail(`Could not close ${attachedBrowser} to switch to ${want}: `
        + ((closeVerdict && closeVerdict.reason) || 'no reason given')
        + `. Close the ${attachedBrowser} window yourself, then call browser_launch_debug with browser:"${want}".`);
    }
  }

  attachedBrowser = null;
  // Route through the SAME launch logic browser_launch_debug already uses —
  // no second launch code path to keep in sync with it.
  return browser_launch_debug({ browser: want });
}

// ---------------------------------------------------------------------------
// Phase 5 — the rest of what a browser can do. Each of these is ref-capable,
// because a ref is the whole point: the model acts on an element it saw in a
// snapshot. Every one takes the same "ref preferred, selector as fallback"
// shape as browser_click, and reports the same page-state evidence.
// ---------------------------------------------------------------------------

// Resolve "ref or selector" to a locator once, so the four tools below cannot
// drift apart in how they target. Returns {locator, target, describe} or a
// failure to hand straight back.
async function resolveTarget(page, { ref, selector }, what) {
  if (ref) {
    const refProblem = checkRef(ref, page);
    if (refProblem) return { failure: refProblem };
    return { locator: refLocator(page, ref), target: ref, ref: ref };
  }
  if (!selector) {
    return { failure: fail(`Either ref (from browser_snapshot, preferred) or a CSS selector is required to ${what}.`) };
  }
  if (!(await waitReady(page, selector))) {
    return { failure: fail(`Element not ready (not visible within ${pageWaitMs()}ms): ${selector}`) };
  }
  return { locator: page.locator(selector), target: selector, ref: null };
}

// Upload — the job-application resume case, and the one tool here with real
// blast radius: it reads a file off the operator's disk and hands it to a web
// page. So the path is confined to directories the operator explicitly listed,
// checked lexically AND through realpath (a symlink planted inside an allowed
// directory must not smuggle a path out of it — the same discipline
// from-computer.js's resolveSandboxed already uses). With nothing configured it
// refuses and says how to configure it, rather than defaulting to somewhere
// convenient like the whole home directory.
function uploadRoots() {
  const raw = (config && config.BROWSER_UPLOAD_DIR) || process.env.BROWSER_UPLOAD_DIR || '';
  return String(raw).split(';').map((s) => s.trim()).filter(Boolean)
    .map((d) => d.replace(/%USERPROFILE%/gi, os.homedir()));
}

function resolveUploadPath(rawPath) {
  if (!rawPath || !String(rawPath).trim()) return { ok: false, reason: 'A file path is required.' };
  const roots = uploadRoots();
  if (!roots.length) {
    return { ok: false, reason:
      'No upload directory is configured, so I cannot send any file to a web page. Set ' +
      'BROWSER_UPLOAD_DIR in mythos/.env to the folder your documents live in (semicolon-separated ' +
      'for more than one), then ask again.' };
  }
  const resolved = path.resolve(String(rawPath).replace(/%USERPROFILE%/gi, os.homedir()));
  if (!fs.existsSync(resolved)) return { ok: false, reason: `No such file: ${resolved}` };

  // realpath both sides before comparing: it is the link-following check that
  // makes the containment test mean anything.
  let realFile;
  try { realFile = fs.realpathSync.native(resolved); } catch (_) { realFile = resolved; }
  const contained = roots.some((root) => {
    let realRoot;
    try { realRoot = fs.realpathSync.native(path.resolve(root)); } catch (_) { return false; }
    const withSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    return realFile === realRoot || realFile.startsWith(withSep);
  });
  if (!contained) {
    return { ok: false, reason:
      `"${rawPath}" is outside the folders I am allowed to upload from. I can only send files from: ` +
      roots.join('; ') + '.' };
  }
  // B2d review (2026-09-29): an upload SENDS a local file to a web page, so the
  // read-access policy applies, on the typed and the native spellings (.native
  // expands an 8.3 short name; a stream suffix is refused outright).
  const hit = readAccess.protectedReason(resolved) || readAccess.protectedReason(realFile)
    || (/:/.test(realFile.replace(/^[A-Za-z]:/, '')) && { rule: 'stream', detail: 'an NTFS stream name' });
  if (hit) return { ok: false, reason: readAccess.refusalFor(rawPath, hit) };
  return { ok: true, resolved: realFile };
}

async function browser_upload_file({ ref, selector, path: filePath }) {
  const sandboxed = resolveUploadPath(filePath);
  if (!sandboxed.ok) return fail(sandboxed.reason);
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    const t = await resolveTarget(page, { ref, selector }, 'upload a file');
    if (t.failure) return t.failure;
    return await effect.actWithEvidence(page, { intent: { kind: 'upload', expected: path.basename(sandboxed.resolved) },
      ref: t.ref, locator: t.locator, field: true, act: () => t.locator.setInputFiles(sandboxed.resolved),
      payload: { uploaded: path.basename(sandboxed.resolved), from: sandboxed.resolved, into: t.target, via: 'set-input-files' } });
  }).catch(err => fail(t_err(ref, selector, 'upload to', err)));
}

// Shared failure phrasing for the ref-or-selector tools: a ref failure gets the
// agent-shaped remedy, a selector failure stays a plain named error.
function t_err(ref, selector, verb, err) {
  if (ref) return refFailure(ref, verb, err);
  return `Could not ${verb} ${selector}: ${(err && err.message) || err}`;
}

async function browser_select_option({ ref, selector, value, label }) {
  if (value === undefined && label === undefined) {
    return fail('Either value or label is required to choose an option.');
  }
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    const t = await resolveTarget(page, { ref, selector }, 'select an option');
    if (t.failure) return t.failure;
    // Native <select> only. A custom dropdown is not a select element and must
    // NOT be forced through here — it is a ref click to open it and a second ref
    // click to choose, which the snapshot already exposes. Saying so in the
    // failure is what stops the model retrying this tool forever.
    const chosen = label !== undefined ? { label: String(label) } : { value: String(value) };
    let applied = null;
    return await effect.actWithEvidence(page, { intent: () => ({ kind: 'select', expected: applied }),
      ref: t.ref, locator: t.locator, field: true, act: async () => { applied = await t.locator.selectOption(chosen); },
      payload: () => ({ selected: applied, on: t.target, via: 'select-option' }) });
  }).catch(err => fail(
    t_err(ref, selector, 'select an option on', err) +
    ' If this is a custom dropdown rather than a real <select>, click it open with browser_click and ' +
    'then click the option from a fresh snapshot.'
  ));
}

// Keys the model may press. An allowlist rather than free text: "press whatever
// string the model produced" is how a stray sequence ends up typed into a form,
// and every key a form flow actually needs is here.
const ALLOWED_KEYS = [
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
  // BUG-174: the 2026-08-07 session asked to refresh a page and had no way to.
  // F5 is a non-character virtual key like Enter or Escape, so it needs no
  // text-field guard — but see RELOAD_KEYS: it is NOT delivered as a keystroke.
  'F5',
];

// BUG-174: a synthetic F5 keypress does nothing. Reload is handled by the
// browser chrome, not by the page's DOM, so page.keyboard.press('F5') sends a
// key event no one acts on — and would have reported a successful press with
// the page unchanged, which is precisely the "success it didn't earn" shape
// this repo keeps getting burned by. These names route to page.reload()
// instead, and the evidence is the URL that actually came back.
const RELOAD_KEYS = ['F5', 'Refresh', 'Reload'];

// 2026-08-06: the model wanted to pause a YouTube video with `k` — the player
// shortcut every video site shares — and had to fall back to hunting down the
// .ytp-play-button ref instead. These are the standard HTML5-player keys:
// k play/pause, m mute, f fullscreen, c captions, j/l seek back/forward 10s.
//
// They are single CHARACTERS, which is the one thing that made them unsafe to
// allow: pressed while a text field has focus they type rather than control,
// and "press whatever the model produced" typing into a form is exactly what
// ALLOWED_KEYS exists to prevent. So they are allowed with a focus guard —
// refused, with the reason, whenever the focused element would swallow them
// as input. The navigation keys keep their existing unguarded behaviour;
// Escape in a text field is normal and useful.
const PLAYER_KEYS = ['k', 'm', 'f', 'j', 'l', 'c'];

// document.activeElement at press time — the only thing that decides where a
// character key actually lands.
const FOCUSED_IS_TEXT_ENTRY_JS = `() => {
  const el = document.activeElement;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag === 'textarea') return true;
  if (tag !== 'input') return false;
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  // Non-text inputs (button, checkbox, radio, submit, file, range...) do not
  // capture characters, so a player key is safe there.
  return ['text', 'search', 'url', 'email', 'password', 'tel', 'number', 'date',
          'datetime-local', 'month', 'week', 'time'].includes(type);
}`;

const TEXT_FIELD_REFUSAL =
  'the focused element is a text field — a single-character key would be TYPED into it, not sent to the ' +
  'player. Click the video (or its play button) first to move focus, then press the key.';

async function browser_press_key({ key, ref, selector }) {
  const allKeys = ALLOWED_KEYS.concat(PLAYER_KEYS, RELOAD_KEYS.slice(1));
  if (!key) return fail('A key is required, one of: ' + allKeys.join(', ') + '.');
  const raw = String(key).trim();
  const match = allKeys.find((k) => k.toLowerCase() === raw.toLowerCase());
  if (!match) {
    return fail(`"${key}" is not a key I will press. Allowed: ${allKeys.join(', ')}. ` +
      'To enter text use browser_type.');
  }
  const isPlayerKey = PLAYER_KEYS.includes(match);
  const isReload = RELOAD_KEYS.some((k) => k.toLowerCase() === match.toLowerCase());
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    // BUG-174: reload before anything else — ref/selector and the focus guard
    // are both meaningless for an action the page never sees.
    if (isReload) {
      return await effect.actWithEvidence(page, { intent: { kind: 'reload' }, payload: { reloaded: true, via: 'page.reload' },
        act: () => page.reload({ waitUntil: 'domcontentloaded' }) });
    }
    if (isPlayerKey) {
      // Checked for the ref/selector path too: pressing on a located element
      // still delivers the character to whatever has focus if that element is
      // itself the text field.
      let focusedIsTextEntry = false;
      try {
        focusedIsTextEntry = await page.evaluate(FOCUSED_IS_TEXT_ENTRY_JS);
      } catch {
        // A page that cannot be evaluated (navigating, cross-origin edge) tells
        // us nothing about focus. Refuse rather than guess — a typed stray
        // character into an unknown field is the failure this guard exists for.
        return fail(`I could not check what has focus, so I did not press "${match}": ` + TEXT_FIELD_REFUSAL);
      }
      if (focusedIsTextEntry) {
        return fail(`I did not press "${match}" — ` + TEXT_FIELD_REFUSAL);
      }
    }
    // With a ref/selector the key goes to THAT element; without one it goes to
    // whatever currently has focus, which is the normal "I just typed, now
    // press Enter" case.
    if (ref || selector) {
      const t = await resolveTarget(page, { ref, selector }, 'press a key');
      if (t.failure) return t.failure;
      return await effect.actWithEvidence(page, { intent: { kind: 'key', key: match, onElement: true }, ref: t.ref, locator: t.locator,
        payload: { pressed: match, on: t.target, via: 'ref-press' }, act: () => t.locator.press(match), settle: true });
    }
    return await effect.actWithEvidence(page, { intent: { kind: 'key', key: match },
      payload: { pressed: match, on: 'focused element', via: 'keyboard-press' }, act: () => page.keyboard.press(match), settle: true });
  }).catch(err => fail(t_err(ref, selector, 'press a key on', err)));
}

async function browser_hover({ ref, selector }) {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    const t = await resolveTarget(page, { ref, selector }, 'hover');
    if (t.failure) return t.failure;
    // Hovering usually exists to REVEAL something, so the useful next step is
    // another snapshot. Say so rather than leaving the model to guess.
    const result = await effect.actWithEvidence(page, { intent: { kind: 'hover' }, ref: t.ref, locator: t.locator,
      payload: { hovered: t.target, via: 'ref-hover' }, act: () => t.locator.hover() });
    result.result.hint = 'If this was meant to open a menu, call browser_snapshot again to see what appeared.';
    return result;
  }).catch(err => fail(t_err(ref, selector, 'hover over', err)));
}

// ---------------------------------------------------------------------------
// Phase 6 — obstacles. Cookie walls, newsletter modals and "Skip Ad" buttons
// are not a special class of thing: they appear in the accessibility snapshot
// exactly like every other control, so the PRIMARY mechanism is the model
// seeing one and clicking its ref. That keeps every dismissal in the audit
// trail, which a hidden auto-clicker firing on page load would not.
//
// This helper exists only for the boring 90%, and it is deliberately narrow:
// it clicks visible controls whose accessible NAME matches a bounded, curated
// list, and only inside a dialog/banner/alert container. "Click anything that
// looks like a close button, anywhere on the page" would eventually dismiss
// something the operator wanted.
// ---------------------------------------------------------------------------

// Matched case-insensitively against an element's accessible name, whole-string
// or as a leading phrase. One named constant, not a growing pile of regexes.
const DISMISSAL_NAMES = [
  // Consent walls
  'accept all', 'accept all cookies', 'accept cookies', 'i accept', 'agree',
  'i agree', 'allow all', 'got it', 'ok', 'understood', 'continue',
  // Newsletter / app-install modals
  'no thanks', 'not now', 'maybe later', 'dismiss', 'close', 'no, thanks',
  // Video pre-roll
  'skip ad', 'skip ads', 'skip', 'skip advertisement',
];

// Containers a dismissal may live in. Anything outside one of these is page
// content, and page content is the model's business, not this sweep's.
const DISMISSAL_CONTAINERS = ['dialog', 'alertdialog', 'banner', 'complementary'];

// Recognising a challenge is not the same as solving one, and MYTHOS does not
// solve them: a CAPTCHA is where automation stops and the operator takes over.
// That is a deliberate boundary — working around anti-bot checks is what gets
// an operator's real, logged-in accounts banned, and this browser IS their real
// logged-in browser.
// The marker list and its matcher live in util/captcha-markers.js (BUG-385):
// pure policy, exercisable without loading a browser effector. Re-exported
// below so existing callers and tests are unaffected by the move.
const { CAPTCHA_MARKERS, looksLikeCaptcha } = require('../util/captcha-markers.js');

async function browser_dismiss_overlays() {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    if (typeof page.evaluate !== 'function') {
      return fail('This page cannot be inspected for overlays. Take a browser_snapshot and click the dismissal yourself.');
    }
    // One page.evaluate rather than a locator sweep: the whole point is a cheap
    // deterministic pass, and the DOM query is the cheap part. Every element it
    // clicks is returned, so the result says exactly what was dismissed —
    // "cleared the banner" with no list would be the un-auditable version.
    const clicked = await page.evaluate((cfg) => {
      const { names, containers } = cfg;
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = window.getComputedStyle(el);
        return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
      };
      const accessibleName = (el) => (
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        (el.textContent || '')
      ).trim().toLowerCase().replace(/\s+/g, ' ');
      const inContainer = (el) => {
        let node = el;
        while (node && node !== document.body) {
          const role = node.getAttribute && node.getAttribute('role');
          if (role && containers.includes(role)) return role;
          // A fixed/sticky full-width block is the un-roled version of the same
          // thing — the consent bar that never bothered with role="dialog".
          if (node.nodeType === 1) {
            const s = window.getComputedStyle(node);
            if ((s.position === 'fixed' || s.position === 'sticky') &&
                node.getBoundingClientRect().width > window.innerWidth * 0.6) {
              return 'fixed-overlay';
            }
          }
          node = node.parentElement;
        }
        return null;
      };
      const out = [];
      const candidates = document.querySelectorAll('button, a[role="button"], [role="button"], input[type="button"], input[type="submit"]');
      for (const el of candidates) {
        if (out.length >= 5) break; // a page needing six dismissals needs a human
        const name = accessibleName(el);
        if (!name || name.length > 40) continue;
        if (!names.some((n) => name === n || name.startsWith(n + ' '))) continue;
        if (!isVisible(el)) continue;
        const container = inContainer(el);
        if (!container) continue;
        el.click();
        out.push({ name: name, container: container });
      }
      return out;
    }, { names: DISMISSAL_NAMES, containers: DISMISSAL_CONTAINERS });

    // Refs from before this sweep describe a page that just had things removed
    // from it. Force a fresh look rather than letting a stale ref resolve.
    if (clicked.length) invalidateSnapshotRefs('overlays-dismissed');

    const payload = {
      dismissed: clicked,
      count: clicked.length,
      url: page.url(),
    };
    if (!clicked.length) {
      // Not a failure — "there was nothing to dismiss" is a real, useful answer,
      // and reporting it as ok:false would make the model treat a clean page as
      // a broken tool. But it is not evidence of anything either.
      return evidenceModule.unverified({ result: payload },
        'I found no cookie banner, modal or skip button matching the ones I know how to dismiss. ' +
        'If something is still in the way, take a browser_snapshot and click it directly.');
    }
    return evidenceModule.verifiedOk({ result: payload }, {
      oracle: 'page-state',
      observed: 'dismissed ' + clicked.map((c) => `"${c.name}" (in ${c.container})`).join(', '),
    });
  }).catch(err => fail(err.message));
}

async function browser_check_captcha() {
  const guard = await requireOnline();
  if (guard) return guard;

  return withGuardedPage(async (page) => {
    if (typeof page.ariaSnapshot !== 'function') {
      return fail('This browser build cannot inspect the page for a challenge (page.ariaSnapshot unavailable).');
    }
    const tree = String(await page.ariaSnapshot({ mode: 'ai' }) || '');
    const markers = looksLikeCaptcha(tree + ' ' + page.url());
    if (!markers.length) {
      return ok({ captcha: false, url: page.url() });
    }
    // blocked, not failed: nothing went wrong, we have simply reached the line
    // this system does not cross. The message is written to be spoken.
    return ok({
      captcha: true,
      blocked: 'captcha',
      markers: markers,
      url: page.url(),
      message:
        'This page is showing a human-verification challenge (' + markers.join(', ') + '). ' +
        'I will not try to work around it — that is what gets real accounts banned, and this is ' +
        'your own logged-in browser. Solve it yourself in the window and tell me when to carry on.',
    });
  }).catch(err => fail(err.message));
}

// ---- Tool catalog ----

const TOOLS = [
  { name: 'browser_navigate', description: 'Navigate the browser to a URL. Set newTab:true to open it in a new tab instead of reusing the current one. If the user named a specific browser (Chrome, Brave, Edge), pass it as `browser` — the call then FAILS rather than driving a different one, and the response says which browser was actually used.', params: { url: 'string - the URL to navigate to', newTab: 'boolean (optional) - open in a new tab instead of the current one', browser: 'string (optional) - chrome, brave or edge; only when the user asked for a specific browser' }, danger: false, fn: browser_navigate, needs_result: true },
  { name: 'browser_snapshot', description: 'Read the page as a numbered list of the things on it you can act on (links, buttons, fields, tabs), each carrying a ref like e12. THIS IS THE FIRST STEP for any browser interaction: snapshot, find the item, then pass its ref to browser_click / browser_type / browser_fill_form instead of guessing a CSS selector. Order: an open dialog and the search box first, then the main content in page order, then menus and page chrome. Links to the same place are merged into ONE item, so the third video is the third item whose url is a video (/watch?v=...), not the third link. Only refs printed in a snapshot can be acted on; when pages > 1, read the next one by passing the page and generation from nextPage. Elements inside iframes are included. Refs expire when the page changes — if one is rejected, snapshot again.', params: { screenshot: 'boolean (optional) - also return a PNG of the page for the dashboard (it is not sent to you as text)', page: 'number (optional) - which page of the SAME snapshot to read, from nextPage; omit to read the page fresh', generation: 'number (optional) - the generation of the snapshot being continued, from nextPage' }, danger: false, fn: browser_snapshot, needs_result: true },
  { name: 'browser_click', description: 'Click an element on the page. Prefer ref (from browser_snapshot) — it targets the exact element with no guessing. Use selector only when no snapshot ref is available.', params: { ref: 'string (optional) - element ref from browser_snapshot, e.g. e12', selector: 'string (optional) - CSS selector, the fallback when no ref is available' }, danger: false, fn: browser_click },
  { name: 'browser_type', description: 'Type text into an input field. Prefer ref (from browser_snapshot) over a CSS selector. Set clearFirst to true to replace the existing content.', params: { ref: 'string (optional) - element ref from browser_snapshot, e.g. e12', selector: 'string (optional) - CSS selector, the fallback when no ref is available', text: 'string - text to type', clearFirst: 'boolean (optional) - clear field before typing' }, danger: false, fn: browser_type },
  { name: 'browser_screenshot', description: 'Take a screenshot of the current page. Returns base64 PNG.', params: {}, danger: false, fn: browser_screenshot, needs_result: true },
  { name: 'browser_get_title', description: 'Get the title and URL of the current page.', params: {}, danger: false, fn: browser_get_title, needs_result: true },
  { name: 'browser_get_text', description: 'Get the text content of the page or a specific element (CSS selector). Truncated at 4000 chars.', params: { selector: 'string (optional) - CSS selector, defaults to body' }, danger: false, fn: browser_get_text, needs_result: true },
  { name: 'browser_scroll', description: 'Scroll the page up or down by 600 pixels.', params: { direction: 'string - "up" or "down" (default: down)' }, danger: false, fn: browser_scroll },
  { name: 'browser_tabs', description: 'Manage browser tabs. Actions: list (default), new, switch (needs index), close (needs index). switch/close accept either index (indexes shift after any tab closes — re-list first if unsure) or match (substring of the target tab\'s title or URL; safer than a cached index). Every switch/close response includes a fresh tabs list.', params: { action: 'string (optional) - list, new, switch, close', index: 'number (optional) - tab index for switch/close', match: 'string (optional) - substring of the target tab\'s title or URL, an alternative to index for switch/close' }, danger: false, fn: browser_tabs, needs_result: true },
  { name: 'browser_go_back', description: 'Navigate back to the previous page in history.', params: {}, danger: false, fn: browser_go_back },
  { name: 'browser_wait_for', description: 'Wait for an element matching a CSS selector to appear on the page. Fails honestly if it does not appear within the timeout. Use before reading or interacting with a dynamically-loaded element.', params: { selector: 'string - CSS selector to wait for', timeoutMs: 'number (optional) - max wait in ms, default 10000, capped at 30000' }, danger: false, fn: browser_wait_for, needs_result: true },
  { name: 'browser_fill_form', description: 'Fill multiple form fields in one call. Pass fields:[{ref, value}] using refs from browser_snapshot (preferred), or [{selector, value}]. The two may be mixed. Each field is filled (replacing existing content); a bad ref or selector reports that field failure without aborting the rest.', params: { fields: 'array - [{ref: string, value: string}] or [{selector: string, value: string}]' }, danger: true, fn: browser_fill_form },
  { name: 'browser_dismiss_overlays', description: 'Clear the usual things that block a page: cookie-consent banners, newsletter or app-install modals, and "Skip Ad" buttons. Only clicks visible controls whose label matches a known dismissal phrase, and only inside a dialog, banner or fixed overlay — it reports exactly what it clicked. If something is still in the way afterwards, take a browser_snapshot and click it by ref.', params: {}, danger: false, fn: browser_dismiss_overlays, needs_result: true },
  { name: 'browser_check_captcha', description: 'Check whether the page is showing a human-verification challenge (reCAPTCHA, hCaptcha, Turnstile, "verify you are human"). MYTHOS never solves or bypasses these — when one is present, tell the operator and ask them to complete it in the browser window.', params: {}, danger: false, fn: browser_check_captcha, needs_result: true },
  { name: 'browser_upload_file', description: 'Attach a file from disk to a file-upload control on the page — the resume step of a job application. Target the upload control by ref from browser_snapshot (preferred) or CSS selector. Only files inside the operator-configured upload folder can be sent; anything else is refused.', params: { ref: 'string (optional) - ref of the file input from browser_snapshot', selector: 'string (optional) - CSS selector of the file input', path: 'string - path of the file to attach, inside the configured upload folder' }, danger: true, fn: browser_upload_file },
  { name: 'browser_select_option', description: 'Choose an option in a native dropdown (<select>) by value or visible label. For a custom (non-native) dropdown, click it open with browser_click and click the option from a fresh snapshot instead.', params: { ref: 'string (optional) - ref of the select element from browser_snapshot', selector: 'string (optional) - CSS selector of the select element', value: 'string (optional) - the option value attribute', label: 'string (optional) - the option text as shown to the user' }, danger: true, fn: browser_select_option },
  { name: 'browser_press_key', description: 'Press a single navigation, submit, refresh, or video-player key. Navigation/submit: Enter, Tab, Escape, Backspace, Delete, Space, arrows, Home, End, PageUp, PageDown. Refresh: F5 (or "Refresh"/"Reload") reloads the page - this performs a real page reload, not a keystroke, because browsers handle F5 outside the page. Video player (YouTube and most HTML5 players): k play/pause, m mute, f fullscreen, c captions, j back 10s, l forward 10s — these are refused if a text field has focus, so click the video first. Goes to the focused element by default, or to a specific element via ref/selector. Use browser_type to enter text.', params: { key: 'string - one of Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp, PageDown, F5, Refresh, Reload, k, m, f, j, l, c', ref: 'string (optional) - ref of the element to press the key on', selector: 'string (optional) - CSS selector of that element' }, danger: true, fn: browser_press_key },
  { name: 'browser_hover', description: 'Hover the pointer over an element to reveal a hover menu or tooltip. Take a fresh browser_snapshot afterwards to see what appeared.', params: { ref: 'string (optional) - element ref from browser_snapshot', selector: 'string (optional) - CSS selector' }, danger: false, fn: browser_hover },
  { name: 'browser_evaluate', description: 'Run a JavaScript expression in the browser and return the result as a string.', params: { script: 'string - JavaScript expression to evaluate' }, danger: true, fn: browser_evaluate },
  { name: 'browser_launch_debug', description: 'Launch the debug-mode browser so browser control comes online. For when the user asks to open or start the browser, or when a browser action fails with OFFLINE. Pass browser:"brave" (or chrome/edge) when the user named one — the debug port holds exactly one browser at a time. Unnamed, it starts the operator\'s DEFAULT browser (read from the Windows https handler), falling back to brave/chrome/edge in that order. IMPORTANT, say so if the operator seems to expect otherwise: this always opens a SEPARATE, EMPTY profile — none of their logins, cookies, extensions or history. Anything needing a signed-in session will show as logged out, and that is by design, not a fault. A page in their real logged-in window instead is open_web with browser:true and NO browser named — that hands the URL over and does not touch the debug port, but nothing can be clicked there afterwards, which is why a browser the operator NAMES comes here instead (BUG-435). This tool loads no page: navigate after it.', params: { browser: 'string (optional) - brave, chrome or edge. Omit to use the operator\'s default browser.' }, danger: false, fn: browser_launch_debug },
  { name: 'browser_switch', description: 'Switch the debug browser to a different one (chrome, brave, or edge) when browser control is already attached to a different browser than the one requested. Disconnects the current MYTHOS-launched browser, launches the requested one, and re-attaches — the remedy for a "browser control is attached to X, not Y" refusal.', params: { browser: 'string - chrome, brave or edge to switch to' }, danger: false, fn: browser_switch },
];
const { gotoWithRedirectRetry: _gotoWithRedirectRetry } = require('./browser-goto-retry.js');
function registerFromBrowser(hub, ctx) {
  config = (ctx && ctx.config) || null;
  vaultFs = (ctx && ctx.fs) || null;
  const tools = require('./browser-driver-tools').withBrowserDriver(TOOLS, ctx);
  // BUG-477: remember the last tool, so a disconnect line can say what ran just before it.
  // The note wraps the tool's own fn BEFORE effectorFromTool, so the adapter stays the one
  // seam every failure passes through (BUG-378). Object.create keeps the tool's live
  // `params` getter (BUG-462) instead of copying a snapshot of it.
  const noted = (tool) => (typeof tool.fn !== 'function' ? tool : Object.create(tool, { fn: { value: function (p, c) {
    try { browserAgent.noteTool(tool.name); } catch (_) { /* evidence only: never let it break a tool */ }
    return tool.fn.call(this, p, c);
  } } }));
  for (const tool of tools) hub.register(effectorFromTool(noted(tool)));
  return tools.length;
}

module.exports = {
  registerFromBrowser,
  _buildLaunchResult: buildLaunchResult, // tests (BUG-345 caveat)
  // The un-wrapped definitions. `TOOLS` below is wrapped with a hardcoded
  // no-bridge probe (it is a module-level export, so it has no runtime to ask),
  // which makes it unable to show whether `target` WOULD be offered. Schema
  // tests that need both states wrap this instead - BUG-462 review, 2026-10-27.
  RAW_TOOLS: TOOLS,
  TOOLS: require('./browser-driver-tools').withBrowserDriver(TOOLS),
  browser_navigate, browser_click, browser_type, browser_screenshot, browser_get_title,
  browser_get_text, browser_scroll, browser_tabs, browser_go_back, browser_evaluate,
  browser_launch_debug, browser_switch,
  browser_wait_for, browser_fill_form,
  // Snapshot-and-refs. The view itself is pure and lives in snapshot-view.js.
  browser_snapshot, labelForRef,
  __resetSnapshotStateForTest, __setSnapshotStateForTest,
  // Phase 5 toolkit. resolveUploadPath is exported as its own seam: the upload
  // allowlist is the one security boundary in this file, and it must be
  // testable without a browser or a real page anywhere near it.
  browser_upload_file, browser_select_option, browser_press_key, browser_hover,
  resolveUploadPath, uploadRoots, ALLOWED_KEYS,
  // Phase 6. looksLikeCaptcha is pure, so the one boundary MYTHOS must never
  // cross is testable without a page.
  browser_dismiss_overlays, browser_check_captcha,
  looksLikeCaptcha, DISMISSAL_NAMES, DISMISSAL_CONTAINERS, CAPTCHA_MARKERS,
  // BUG-099 seams: pure helpers so the browser-target guarantee is testable
  // without requireOnline() launching a real browser on the test machine.
  findBrowserExecutable, browserCandidatePaths, normalizeBrowserName, checkBrowserTarget,
  __setAttachedBrowserForTest,
  // BUG-407/410/411 seams: the resolver, the OS-default read, the port-owner
  // oracle, and the injection point that lets the launch path be tested
  // without spawning a real browser on the test machine.
  identifyBrowserOnPort, __setLaunchDepsForTest, resolveLaunchTarget, debugProfileDir,
  identifyBrowserByExecutable,
  // BUG-115 seams: pure helpers so the extension-loading guarantee is testable
  // without browser_launch_debug spawning a real browser on the test machine.
  parseBrowserExtensionsEnv, resolveBrowserExtensions, buildBrowserLaunchArgs, buildLaunchResult,
  // BUG-140 seam: the cold-start poll-until-ready loop, pure and testable without
  // spawning a real browser or waiting out the real ceiling.
  waitForDebugPortReady, COLD_START_POLL_INTERVAL_MS, COLD_START_CEILING_MS,
};
