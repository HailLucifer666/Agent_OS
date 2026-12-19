'use strict';
// Issue #219 (M12 — red-team audit 2026-12-17): renderer HTML insertion guard.
//
// The HUD builds markup with innerHTML/insertAdjacentHTML at ~83 sites. The
// CSP is now ENFORCED (see csp-headers.test.js), but CSP is defence in depth:
// with script-src 'self' an unescaped interpolation is still a same-origin XSS
// if a script can be injected. This file is the source-level guard: every
// HTML-sink assignment that interpolates a value NOT visibly wrapped in an
// escaping helper (escapeHtml / escapeAttr / safeUrl / safeHref /
// encodeURIComponent) — or is a concatenation / builder variable — must carry
// an `xss-safe:` justification comment within the 4 lines above it, OR be
// helper-wrapped.
//
// The existing `// xss-safe: ...` comments in ui/public/js are the visible
// waiver map (a deliberate, reasoned exception in the code, not an absent
// baseline entry); this test fails when a NEW sink interpolates raw
// content without one.
//
// Probes run 2026-12-19, all RED against this commit's fix (each restored):
//   P1 script-src dropped from the enforced CSP → csp-headers test 1/2 red;
//   P2 the CSP header reverted to Report-Only → csp-headers red;
//   P3 a new unmarked unescaped sink added to a HUD file → this guard red;
//   P4 an existing "// xss-safe:" marker removed → this guard red.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const JS_DIR = path.join(__dirname, '..', 'ui', 'public', 'js');
const SAFE_CALL = /\b(escapeHtml|escapeAttr|safeUrl|safeHref|encodeURIComponent)\(/;
const MARKER = /xss-safe/;
const MARKER_LOOKBACK = 4;

function walkJs(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJs(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// Blank comments but keep newlines so line numbers match the raw file.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

function readSinkExpr(src, start) {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i++;
  const first = src[i];
  let literalEnd = -1;
  if (first === '`') {
    let j = i + 1, depth = 0;
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === '$' && src[j + 1] === '{') { depth++; j += 2; continue; }
      if (src[j] === '}' && depth > 0) { depth--; j++; continue; }
      if (src[j] === '`' && depth === 0) { literalEnd = j + 1; break; }
      j++;
    }
  } else if (first === "'" || first === '"') {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === first) { literalEnd = j + 1; break; }
      j++;
    }
  }
  if (literalEnd !== -1) {
    // A literal that continues into a larger expression (`'<b>' + x`,
    // `` `${x}`.trim() ``) keeps reading to the end of the statement.
    const rest = src.slice(literalEnd);
    if (!/^\s*(\+|\.|\?|\|\||&&)/.test(rest)) return src.slice(i, literalEnd);
  }
  let j = i, depth = 0;
  while (j < src.length) {
    const c = src[j];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
    else if (depth === 0 && c === ';') break;
    j++;
  }
  return src.slice(i, j);
}

function rawTokensOf(expr) {
  const e = expr;
  const raw = [];
  if (e.startsWith('`')) {
    let i = 0;
    while (i < e.length) {
      const k = e.indexOf('${', i);
      if (k < 0) break;
      let j = k + 2, depth = 1;
      while (j < e.length && depth > 0) {
        if (e[j] === '{') depth++;
        else if (e[j] === '}') depth--;
        if (depth === 0) break;
        j++;
      }
      const tok = e.slice(k + 2, j);
      if (!SAFE_CALL.test(tok)) raw.push(tok.slice(0, 90));
      i = j + 1;
    }
  } else if (/\+\s*[A-Za-z_$]/.test(e) || /^[A-Za-z_$][\w$.]*$/.test(e.trim())) {
    raw.push('concat:' + e.slice(0, 90));
  }
  return raw;
}

function scanSource(rawSrc, rel) {
  const src = stripComments(rawSrc);
  const rawLines = rawSrc.split(/\r?\n/);
  const sites = [];
  let m;
  const re = /\.(innerHTML|outerHTML)\s*(\+?=)/g;
  while ((m = re.exec(src)) !== null) {
    sites.push({ rel, line: src.slice(0, m.index).split('\n').length, prop: m[1], expr: readSinkExpr(src, m.index + m[0].length) });
  }
  const adj = /insertAdjacentHTML\s*\(/g;
  while ((m = adj.exec(src)) !== null) {
    let j = m.index + m[0].length, depth = 0, comma = -1;
    while (j < src.length) {
      const c = src[j];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
      else if (c === ',' && depth === 0) { comma = j; break; }
      j++;
    }
    if (comma < 0) continue;
    sites.push({ rel, line: src.slice(0, m.index).split('\n').length, prop: 'insertAdjacentHTML', expr: readSinkExpr(src, comma + 1) });
  }
  const violations = [];
  let rawSiteCount = 0;
  for (const s of sites) {
    const rawTokens = rawTokensOf(s.expr);
    if (!rawTokens.length) continue;
    rawSiteCount++;
    const windowText = rawLines.slice(Math.max(0, s.line - 1 - MARKER_LOOKBACK), s.line).join('\n');
    if (!MARKER.test(windowText)) {
      violations.push(s.rel + ':' + s.line + ' ' + s.prop + ' interpolates ' + JSON.stringify(rawTokens)
        + ' without escapeHtml/escapeAttr and without an "// xss-safe: <reason>" comment');
    }
  }
  return { sites, rawSiteCount, violations };
}

test('HUD: every raw HTML-sink interpolation is escaped or carries an xss-safe justification', () => {
  let siteCount = 0;
  let rawSiteCount = 0;
  const violations = [];
  for (const f of walkJs(JS_DIR)) {
    const rel = path.relative(JS_DIR, f).replace(/\\/g, '/');
    const r = scanSource(fs.readFileSync(f, 'utf8'), rel);
    siteCount += r.sites.length;
    rawSiteCount += r.rawSiteCount;
    violations.push(...r.violations);
  }
  assert.ok(siteCount >= 60, 'sanity: the scanner must actually find the HUD HTML sinks, found ' + siteCount);
  assert.ok(rawSiteCount >= 10, 'sanity: the raw-interpolation classifier must still see the known justified sites, saw ' + rawSiteCount);
  assert.deepEqual(violations, [],
    'a new unescaped values reaches innerHTML — wrap it in escapeHtml()/escapeAttr() or add an "// xss-safe: <reason>" comment');
});

test('the scanner itself catches an unmarked raw sink, and accepts escaped or justified ones (self-check)', () => {
  const bad = scanSource("el.innerHTML = `<b>${x}</b>`;", 'x.js');
  assert.equal(bad.violations.length, 1, 'an unmarked ${x} in a template must be flagged');
  const concatBad = scanSource("el.innerHTML = '<b>' + x + '</b>';", 'x.js');
  assert.equal(concatBad.violations.length, 1, 'an unmarked concatenation with a variable must be flagged');
  const goodHelper = scanSource("el.innerHTML = `<b>${escapeHtml(x)}</b>`;", 'x.js');
  assert.equal(goodHelper.violations.length, 0, 'an escapeHtml-wrapped interpolation passes');
  const goodMarked = scanSource("// xss-safe: static template\nel.innerHTML = '<b>' + x + '</b>';", 'x.js');
  assert.equal(goodMarked.violations.length, 0, 'a marked xss-safe site passes');
  const plain = scanSource("el.innerHTML = '<b>static</b>';", 'x.js');
  assert.equal(plain.violations.length, 0, 'a static template passes');
});
