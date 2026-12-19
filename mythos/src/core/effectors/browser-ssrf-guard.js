'use strict';

// browser-ssrf-guard.js — issue #202 (H5, red-team audit 2026-12-17).
//
// browser_navigate validated only that the target was http(s) and handed it
// to the attached Chrome. Nothing classified WHERE it pointed, and no request
// the browser made was filtered: the model could navigate to loopback
// (http://127.0.0.1:4478/api/...), LAN hosts, or the cloud metadata address
// (169.254.169.254), and browser_get_text / browser_snapshot returned the body
// to it. web_fetch already had the classifier (net-address.js) and per-hop
// redirect re-validation; the browser path had neither.
//
// TWO LAYERS, ONE CLASSIFIER (net-address.js — never a second copy):
//   1. Pre-flight checkUrl() in browser_navigate — refuses a literal private
//      address, a blocked hostname, a non-http(s) scheme, or a hostname whose
//      DNS answer includes any private address (fail closed on lookup error).
//   2. Request interception on the browser context (Playwright route) —
//      every request the page makes is classified at request time: the
//      navigation itself, every redirect hop, subresources (script/img/fetch),
//      and navigations the model never called browser_navigate for (a clicked
//      link, a meta refresh). Blocked requests are aborted with
//      'blockedbyclient' and recorded so the caller can report them; an abort
//      that vanished into a generic page error would read as a broken page,
//      not a refusal.
//
// KNOWN RESIDUAL (checked, deliberate, not concealed): for a HOSTNAME Chrome
// resolves DNS independently of our lookup, so a domain whose answer flips
// between our check and Chrome's connect (DNS rebinding) is not closed at
// this layer — pinning the browser's resolver needs a proxy or
// --host-resolver-rules at launch, which is not available for an attached
// browser. Literal addresses and blocked hostnames are deterministic, and the
// per-request check closes the single-check-at-navigate window for redirects
// and subresources. Closing rebinding for the launched profile is a follow-up.
//
// The /vault/... mapping in browser_navigate (a signed localhost URL THIS code
// produces, not a model-supplied loopback URL) is NOT subject to the
// pre-flight: it is the documented way to open an artifact.

var net = require('net');
var dns = require('dns');
var netAddress = require('./net-address');

// Injected in tests — defaults to the real resolver. Kept as a module-level
// holder because tests drive one process per file; __setLookupForTest(null)
// restores the default.
function defaultLookup(host, opts) { return dns.promises.lookup(host, opts); }
var lookupFn = defaultLookup;
function __setLookupForTest(fn) { lookupFn = fn || defaultLookup; }

// Classify one hostname. Returns { blocked, reason }. Literals and blocked
// names are decided without DNS; a hostname is resolved and EVERY answer must
// be public. A failed lookup is refused (fail closed: the browser would still
// try, and "could not resolve" is not evidence of "public").
async function checkHost(hostname) {
  var host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host.charAt(host.length - 1) === '.') host = host.slice(0, -1);   // FQDN dot form
  if (!host) return { blocked: true, reason: 'empty host' };
  if (netAddress.isBlockedHostname(host)) return { blocked: true, reason: 'blocked hostname ' + host };
  if (net.isIPv4(host) || net.isIPv6(host)) {
    return netAddress.isPrivateAddress(host)
      ? { blocked: true, reason: 'private address ' + host }
      : { blocked: false };
  }
  try {
    var addrs = await lookupFn(host, { all: true });
    var list = Array.isArray(addrs) ? addrs : (addrs ? [addrs] : []);
    if (!list.length) return { blocked: true, reason: host + ' resolved to no addresses' };
    for (var i = 0; i < list.length; i++) {
      var a = list[i] && (list[i].address || list[i]);
      if (netAddress.isPrivateAddress(a)) {
        return { blocked: true, reason: host + ' resolves to ' + a };
      }
    }
    return { blocked: false };
  } catch (err) {
    return {
      blocked: true,
      unresolved: true,
      reason: host + ' could not be resolved (' + ((err && err.code) || (err && err.message) || 'lookup failed') + ')'
    };
  }
}

// Classify a URL string. Non-http(s) is refused: the browser tools only ever
// open http(s), and a guard that skipped other schemes would be a hole the
// moment one reached a request.
async function checkUrl(rawUrl) {
  var parsed;
  try { parsed = new URL(String(rawUrl || '')); } catch (_) { return { blocked: true, reason: 'unparseable URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { blocked: true, reason: 'unsupported scheme ' + parsed.protocol };
  }
  return checkHost(parsed.hostname);
}

// Deterministic classification (NO DNS): http(s) scheme, not a blocked
// hostname, not a literal private address. Used by browser_evaluate's target
// constraint (issue #220): the page is already loaded and how it could be
// fetched is governed by the request guard above, so the allow/refuse
// decision needs no resolver and stays hermetic in tests.
function checkTargetDeterministic(rawUrl) {
  var parsed;
  try { parsed = new URL(String(rawUrl || '')); } catch (_) { return { blocked: true, reason: 'unparseable URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { blocked: true, reason: 'unsupported scheme ' + parsed.protocol };
  }
  var host = String(parsed.hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host.charAt(host.length - 1) === '.') host = host.slice(0, -1);
  if (!host) return { blocked: true, reason: 'empty host' };
  if (netAddress.isBlockedHostname(host)) return { blocked: true, reason: 'blocked hostname ' + host };
  if ((net.isIPv4(host) || net.isIPv6(host)) && netAddress.isPrivateAddress(host)) {
    return { blocked: true, reason: 'private address ' + host };
  }
  return { blocked: false };
}

// ---- request interception -------------------------------------------------

var guards = new WeakMap();   // route target (context or page) -> { blocks: [] }

function routeTarget(page, ctx) {
  if (ctx && typeof ctx.route === 'function') return ctx;
  if (page && typeof page.route === 'function') return page;
  return null;
}

// Install the context-level route once per target. Every request the browser
// makes from any page in the context — top-level navigation, each redirect
// hop, subresources — is classified before it is sent. Returns true when a
// guard is installed (or already was), false when the target cannot route
// (a test stub, or a handle with no routing).
function installGuard(page, ctx) {
  var target = routeTarget(page, ctx);
  if (!target) return false;
  if (guards.has(target)) return true;
  var state = { blocks: [] };
  guards.set(target, state);
  target.route('**/*', async function (route) {
    var req = route && typeof route.request === 'function' ? route.request() : null;
    var url = req && typeof req.url === 'function' ? req.url() : '';
    // Only http(s) is classified; data:/blob: subresources are not network
    // destinations and must pass through untouched.
    if (!/^https?:\/\//i.test(url)) return route.continue();
    var verdict = await checkUrl(url);
    if (verdict.blocked) {
      // Request time: an unresolvable hostname is BLOCKED here too (fail
      // closed). The pre-flight defers unresolved names to this layer, which
      // is the one that actually guards the request.
      state.blocks.push({ url: String(url).slice(0, 300), reason: verdict.reason });
      if (state.blocks.length > 20) state.blocks.shift();
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
  return true;
}

// Return (and clear) the requests this target's guard has refused since the
// last call. The caller reports them — see the file header.
function drainBlocked(page, ctx) {
  var target = routeTarget(page, ctx);
  if (!target) return [];
  var state = guards.get(target);
  if (!state || !state.blocks.length) return [];
  var out = state.blocks.slice();
  state.blocks.length = 0;
  return out;
}

module.exports = {
  checkHost: checkHost,
  checkUrl: checkUrl,
  checkTargetDeterministic: checkTargetDeterministic,
  installGuard: installGuard,
  drainBlocked: drainBlocked,
  __setLookupForTest: __setLookupForTest,
};
