'use strict';

// vendor-mounts.js — version-keyed vendored runtime mounts (PR #165 audit,
// 2026-10-29 for mediapipe; extended to onnxruntime-web at its 1.31.1 bump,
// issue #176 — the earlier version of this file kept that hazard "on record
// until its own bump").
//
// WHY THE VERSION IS IN THE URL: @mediapipe/tasks-vision and onnxruntime-web
// are served 365d immutable, and their bytes change ONLY on a dependency bump —
// so on an unversioned URL that bump is invisible for up to a year, and per-URL
// cache eviction can even mix NEW js against OLD wasm (npm's atomic install is
// defeated by the cache, not by the install). Keying every paired URL on the
// installed version turns the whole fileset over atomically with the bump;
// camera.js and the voice modules (wakeword.js, silero-vad.js) learn the live
// version from the /vendor-versions endpoint below and never build a URL
// themselves.
//
// server/index.js must not grow (the file-size ratchet pins it), so this
// module owns the whole subsystem. Behaviour contract:
//   - missing or unreadable install: no mount, no gzip entry, the endpoint
//     answers `null` for that key — the camera/voice surfaces report
//     "unavailable" instead of the boot dying for an optional runtime;
//   - each gzip entry is SPLICE IN FRONT of the catch-all root ('' prefix)
//     entry, because gzipTextAssets selects by FIRST match and would never
//     reach a versioned prefix appended after the catch-all;
//   - the endpoint is root-level and deliberately public like /health: it
//     discloses nothing a fetched asset URL doesn't already name, and the
//     low-level UI modules have no authed api wrapper.

const fs = require('fs');
const path = require('path');

function readVersion(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || null;
  } catch (_) { /* install absent or unreadable: degrade, never fail the boot */ return null; }
}

function installVendorMounts(app, opts) {
  const { express, nodeModulesDir, gzipRoots, immutableHeaders, immutableMaxAge } = opts;
  const vendors = [
    // key: URL namespace; pkgDir: where package.json lives; servedDir: what is mounted.
    { key: 'mediapipe', pkgDir: path.join(nodeModulesDir, '@mediapipe', 'tasks-vision'), servedDir: path.join(nodeModulesDir, '@mediapipe', 'tasks-vision') },
    { key: 'onnxruntime', pkgDir: path.join(nodeModulesDir, 'onnxruntime-web'), servedDir: path.join(nodeModulesDir, 'onnxruntime-web', 'dist') },
  ];
  const versions = {};
  for (const v of vendors) {
    const version = readVersion(v.pkgDir);
    versions[v.key] = version;
    if (!version) continue;
    const prefix = `/vendor/${v.key}@${version}`;
    const rootIdx = gzipRoots.findIndex((r) => r.prefix === ''); // the catch-all
    gzipRoots.splice(rootIdx >= 0 ? rootIdx : gzipRoots.length, 0, { prefix, dir: v.servedDir, immutable: true });
    app.use(prefix, express.static(v.servedDir, {
      etag: true, lastModified: true, maxAge: immutableMaxAge, immutable: true, setHeaders: immutableHeaders,
    }));
  }
  app.get('/vendor-versions', (req, res) => { res.json(versions); });
}

module.exports = { installVendorMounts };
