'use strict';

// test/electron-builder-files-allowlist.test.js — Track A1 (installer, Slice 4
// of 6). package.json's `build.files` is a LICENSING control, not just a
// packaging list: it must keep the LGPLv3 edge-tts Python package, the
// CC BY-NC-SA openWakeWord weights, and the operator's real vault data out of
// the shipped installer. A glob that silently starts matching (or a typo that
// silently stops matching) is exactly the failure mode this repo keeps
// hitting — see CLAUDE.md's concurrent-session-safety history — so this test
// runs the real matcher electron-builder itself uses (app-builder-lib's
// FileMatcher, which wraps minimatch with the exact { dot: true } options and
// the same last-match-wins semantics as util/filter.js's minimatchAll), not a
// hand-rolled regex that would pass regardless of whether the config works.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const REPO_ROOT = path.join(__dirname, '..', '..');

function loadBuildConfig() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.build, 'package.json must have a top-level "build" block');
  assert.ok(Array.isArray(pkg.build.files), 'build.files must be an array');
  return pkg.build;
}

// Builds a filter function using electron-builder's OWN FileMatcher/minimatch
// pipeline (app-builder-lib/out/fileMatcher.js + util/filter.js), the same
// code electron-builder runs internally during `copyFiles()`. macroExpander is
// the identity function — none of our patterns use ${} template vars.
function buildRealFilter(patterns) {
  const { FileMatcher } = require('app-builder-lib/out/fileMatcher');
  const identity = (x) => x;
  const matcher = new FileMatcher(REPO_ROOT, REPO_ROOT, identity, patterns);
  return matcher.createFilter();
}

// stat() a real path so minimatchAll's directory-aware partial-match logic
// (see util/filter.js) behaves exactly as it would during a real build. Every
// path asserted below must exist on disk in this checkout (some via
// mythos/.venv, mythos/vault or mythos/ui/public/models/wakeword, all
// gitignored but present locally) so the assertion is about the real matcher
// against a real file, not a synthetic path.
function isIncluded(filterFn, absPath) {
  const stat = fs.statSync(absPath);
  return filterFn(absPath, stat);
}

// For the gitignored/per-machine fixtures below: electron-builder's filter reads
// only stat.isDirectory() (and optional moduleFullFilePath) to match patterns,
// so a synthetic regular-file stat exercises the REAL FileMatcher without
// materialising a model weight or requiring the fixture to exist on this
// checkout. This is how the three fixture-dependent skips were removed (#213):
// a fresh clone/CI now runs the licensing exclusions instead of skipping them.
function isIncludedAsFile(filterFn, absPath) {
  return filterFn(absPath, { isDirectory: () => false });
}

// One fixture below is NOT merely gitignored-but-present — it is fetched on
// first use INTO node_modules (kokoro-js downloads its weights the first time
// TTS runs), so a checkout that has never spoken has no such file and the
// existsSync guard fails as though the packaging config were broken. That is a
// false failure: it says nothing about build.files, and it blocks every commit
// via the pre-commit hook.
//
// So materialize a stand-in when, and only when, the real file is absent. The
// matcher is path + stat based, so a 1-byte file at the same absolute path
// exercises the identical glob semantics; the assertion still runs against
// electron-builder's own FileMatcher, not a synthetic reimplementation. Nothing
// that already exists is created, written or removed, and only the directories
// this helper made are cleaned up — deliberately NOT generalised to the
// wakeword/silero fixtures, whose directories other tests and the
// /api/config/wakeword route stat for presence (see CLAUDE.md's wakeword
// rename-race entry: faking real model state is how weights get destroyed).
function withStandInIfAbsent(absPath, fn) {
  if (fs.existsSync(absPath)) return fn();
  const createdDirs = [];
  let dir = path.dirname(absPath);
  while (!fs.existsSync(dir)) {
    createdDirs.unshift(dir);
    dir = path.dirname(dir);
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, '\0');
  try {
    return fn();
  } finally {
    fs.rmSync(absPath, { force: true });
    for (const made of createdDirs.reverse()) fs.rmSync(made, { recursive: true, force: true });
  }
}

test('build.files excludes the edge-tts server script (LGPLv3 BYO boundary)', () => {
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  const target = path.join(REPO_ROOT, 'mythos', 'services', 'edge-tts-server.py');
  assert.ok(fs.existsSync(target), 'fixture path must exist: ' + target);
  assert.equal(isIncluded(filterFn, target), false,
    'mythos/services/edge-tts-server.py must be excluded from the installer');
});

test('build.files excludes the vendored edge-tts LGPLv3 package under mythos/.venv', () => {
  const target = path.join(REPO_ROOT, 'mythos', '.venv', 'Lib', 'site-packages', 'edge_tts', '__init__.py');
  // edge-tts is BYO (LGPLv3, never vendored — see THIRD_PARTY_NOTICES.md).
  // The path may not exist on a fresh clone; the real matcher only needs the
  // relative path and a regular-file stat, so this assertion no longer skips.
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  assert.equal(isIncludedAsFile(filterFn, target), false,
    'the installed edge_tts LGPLv3 package under mythos/.venv must never be packaged');
});

test('build.files excludes the openWakeWord CC BY-NC-SA pretrained weights', () => {
  const target = path.join(REPO_ROOT, 'mythos', 'ui', 'public', 'models', 'wakeword', 'hey_jarvis_v0.1.onnx');
  // The weights are gitignored and fetched per-machine (scripts/setup-wakeword.js);
  // no fixture is created or faked — the real matcher is given the path and a
  // regular-file stat, so the licensing exclusion is checked on every checkout.
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  assert.equal(isIncludedAsFile(filterFn, target), false,
    'openWakeWord .onnx weights (CC BY-NC-SA, non-commercial) must never be packaged');
});

test('synthetic regular-file stat agrees with the real fs stat on existing files', () => {
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  const included = path.join(REPO_ROOT, 'mythos', 'src', 'main.js');
  const excluded = path.join(REPO_ROOT, 'mythos', 'services', 'edge-tts-server.py');
  assert.equal(isIncluded(filterFn, included), isIncludedAsFile(filterFn, included));
  assert.equal(isIncluded(filterFn, excluded), isIncludedAsFile(filterFn, excluded));
  assert.equal(isIncludedAsFile(filterFn, included), true);
  assert.equal(isIncludedAsFile(filterFn, excluded), false);
});

// The exclusion above is the distribution half of step-6.5's wake-word
// decision; the informed-consent half lives in the setup wizard. The weights
// are never bundled and WAKEWORD_ENABLED defaults false, so the moment a user
// chooses to fetch them is the components step — and that row's note is the
// only surface where the licence terms reach them. Assert the note still names
// all three load-bearing facts (non-commercial, CC BY-NC-SA 4.0, and that the
// download is the user's own action) so a future tidy-up cannot silently drop
// the notice — the same silent-drop failure mode this whole file exists to
// make loud.
test('setup wizard wakeword note states the CC BY-NC-SA non-commercial terms at download time', () => {
  const { findComponent } = require('../src/core/setup/components.js');
  const wakeword = findComponent('wakeword');
  assert.ok(wakeword, 'the setup components catalog must have a wakeword entry');
  assert.match(wakeword.note, /CC BY-NC-SA 4\.0/,
    'the wakeword note must name the CC BY-NC-SA 4.0 licence');
  assert.match(wakeword.note, /non-commercial/i,
    'the wakeword note must state the weights are non-commercial');
  assert.match(wakeword.note, /your action/i,
    'the wakeword note must state that downloading the weights is the user\'s own action (BYO)');
});

// The three assets below were found by walking a REAL dist/win-unpacked, after
// the exclusions above were already in place and passing. They are the reason
// this file asserts model paths as a class rather than naming known-bad ones:
//
//   electron-builder packages the WORKING DIRECTORY, not the git tree.
//
// So .gitignore is not a packaging boundary. Every model in this repo is
// deliberately fetched per-machine and never committed (scripts/setup-silero.js,
// scripts/setup-wakeword.js, scripts/setup-piper.js, and Kokoro/Whisper on
// first use — see .gitignore:39-110), which means a developer's local checkout
// has weights on disk that git has never seen, and a naive `files` list ships
// every one of them. The openWakeWord weights escaped only because the pattern
// above named that exact directory; silero_vad.onnx and a Hugging Face cache
// copy of Kokoro-82M did NOT, and both were confirmed present inside
// dist/win-unpacked/resources/app/. Hence "!mythos/ui/public/models{,/**/*}"
// (the whole tree, not one subdirectory) and "!**/.cache{,/**/*}".
//
// Excluding them is consistent with the architecture rather than a regression:
// these files are absent on a fresh clone too, and the setup scripts exist
// precisely to fetch them per machine.

test('build.files ships gesture_recognizer.task — licence hold lifted by explicit repo-owner decision', () => {
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  const target = path.join(REPO_ROOT, 'mythos', 'ui', 'public', 'models', 'gesture_recognizer.task');
  assert.ok(fs.existsSync(target), 'fixture path must exist: ' + target);
  // Step 6.6's licence audit (2026-08-04) established that this 8.4MB MediaPipe
  // weight file is the ONLY third-party model binary actually tracked in git —
  // every other model is gitignored and fetched per-machine — and that its
  // licence was NOT established. MediaPipe's *code* is Apache-2.0, but the
  // model artifact's terms are separate and were never confirmed; the developer
  // docs page covers page content (CC BY 4.0) and code samples (Apache-2.0),
  // neither of which is the binary. That is the same code-licence-vs-weights
  // trap that openWakeWord's CC BY-NC-SA weights set, and it remains true and
  // unresolved today. The blanket "!mythos/ui/public/models{,/**/*}" exclusion
  // was the mechanism of that hold, keeping this one file out alongside the
  // gitignored per-machine weights it shares a directory with.
  //
  // On 2026-08-12 the repo owner was told plainly that shipping this file
  // means packaging a third-party binary whose licence is on record as
  // unverified, and decided explicitly to ship it anyway so webcam gesture
  // recognition works in the installed build (camera.js loads it from
  // /models/gesture_recognizer.task; without it the MediaPipe WASM runtime
  // packages fine but the model itself 404s). package.json now carries a
  // later, more specific positive pattern
  // ("mythos/ui/public/models/gesture_recognizer.task") that re-includes just
  // this file — electron-builder's last-match-wins semantics mean the
  // blanket exclusion still keeps every other model (silero, wakeword, piper,
  // kokoro) out. THIRD_PARTY_NOTICES.md now documents this file's licence
  // status alongside @mediapipe/tasks-vision.
  assert.equal(isIncluded(filterFn, target), true,
    'gesture_recognizer.task must ship in the installer per the 2026-08-12 repo-owner decision to accept the unverified-licence risk');
});

test('build.files excludes the Silero VAD weights (gitignored, but present on disk)', () => {
  const target = path.join(REPO_ROOT, 'mythos', 'ui', 'public', 'models', 'silero', 'silero_vad.onnx');
  // Fetched per-machine by scripts/setup-silero.js; the real matcher is exercised
  // with a regular-file stat so no fixture is created and the exclusion is
  // checked on fresh checkouts too.
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  assert.equal(isIncludedAsFile(filterFn, target), false,
    'silero_vad.onnx is fetched per-machine by scripts/setup-silero.js and must not be redistributed');
});

test('build.files excludes Hugging Face .cache model copies pulled in via node_modules', () => {
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  // kokoro-js caches its downloaded weights INSIDE node_modules, so the model
  // arrives through a dependency rather than through this repo's own tree —
  // invisible to any check that only looks at mythos/ui/public/models or at
  // git. Confirmed shipped in a real build before "!**/.cache{,/**/*}".
  const target = path.join(
    REPO_ROOT, 'mythos', 'node_modules', 'kokoro-js', 'node_modules', '@huggingface',
    'transformers', '.cache', 'onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx', 'model_quantized.onnx',
  );
  withStandInIfAbsent(target, () => {
    assert.equal(isIncluded(filterFn, target), false,
      'a cached Kokoro model copy under node_modules/**/.cache must not be packaged');
  });
});

test('build.files ships the Kokoro WORKER but never the downloaded weights (BUG-372)', () => {
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);

  // The worker is CODE and must ship. Kokoro synthesis moved off the event loop
  // into it (measured: main-thread CPU 23094ms -> 47ms per utterance, max loop
  // lag 876ms -> 24ms), so a packaged build without it has no kokoro at all.
  const worker = path.join(REPO_ROOT, 'mythos', 'providers', 'kokoro', 'worker.js');
  assert.equal(isIncluded(filterFn, worker), true,
    'mythos/providers/kokoro/worker.js is code, not data, and the provider cannot run without it');

  // The canonical model dir is a DOWNLOADED CACHE and must never ship, exactly
  // like the legacy node_modules one above. This is a new path as of 2026-09-11
  // — the weights used to live only under node_modules, which is why the
  // exclusion above existed alone. Shipping ~92MB of weights would also change
  // the licence surface of the installer, which is a separate gate's business.
  const weights = path.join(
    REPO_ROOT, 'mythos', 'models', 'kokoro',
    'onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx', 'model_quantized.onnx',
  );
  withStandInIfAbsent(weights, () => {
    assert.equal(isIncluded(filterFn, weights), false,
      'mythos/models/kokoro is a per-machine download cache; the installer must not carry it');
  });
});

test('build.files excludes the operator\'s real vault data', () => {
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  const target = path.join(REPO_ROOT, 'mythos', 'vault', 'Audit');
  assert.ok(fs.existsSync(target), 'fixture path must exist: ' + target);
  assert.equal(isIncluded(filterFn, target), false,
    'mythos/vault (real operator data) must never be packaged');
});

// Positive control: if the exclusion patterns above were accidentally too
// broad (e.g. a stray "!mythos/**/*"), every one of the exclusion tests would
// still pass "vacuously" while the app itself shipped empty. Assert real
// runtime files the packaged app needs ARE still included, so a
// too-aggressive pattern fails loudly here instead of at install time.
test('build.files still includes the files the packaged app needs to run', () => {
  const { files } = loadBuildConfig();
  const filterFn = buildRealFilter(files);
  const mustInclude = [
    path.join(REPO_ROOT, 'package.json'),
    path.join(REPO_ROOT, 'electron', 'main.js'),
    path.join(REPO_ROOT, 'electron', 'preload.js'),
    path.join(REPO_ROOT, 'mythos', 'src', 'main.js'),
    path.join(REPO_ROOT, 'mythos', 'server', 'index.js'),
    // Added after the dev-vs-installer parity audit (2026-08-11). Each of these
    // is something the packaged app CALLS at runtime, and each sits next to a
    // path that is deliberately excluded — one careless widening of a "!" line
    // takes a working feature out of the installer silently, which is the exact
    // failure this whole file exists to make loud.
    path.join(REPO_ROOT, 'mythos', 'package.json'),                              // the server child's own manifest
    path.join(REPO_ROOT, 'mythos', 'scripts', 'doctor.js'),                      // /api/setup/status + the wizard's whole key/asset report
    path.join(REPO_ROOT, 'mythos', 'scripts', 'setup-wakeword.js'),              // components step: wake-word weights
    path.join(REPO_ROOT, 'mythos', 'scripts', 'setup-silero.js'),                // components step: VAD weights
    path.join(REPO_ROOT, 'mythos', 'scripts', 'setup-android.js'),               // components step: adb
    path.join(REPO_ROOT, 'mythos', 'scripts', 'setup-autostart.js'),             // components step: start at sign-in
    path.join(REPO_ROOT, 'mythos', 'scripts', 'setup-dsh.js'),                   // components step: build engine
    path.join(REPO_ROOT, 'mythos', 'services', 'piper-server.py'),               // the ONE sidecar script that may ship (piper is MIT; edge-tts is not)
    path.join(REPO_ROOT, 'mythos', 'adapters', 'pc-child', 'ps-automation.ps1'), // desktop control — doctor marks it REQUIRED
    path.join(REPO_ROOT, 'mythos', 'ui', 'public', 'index.html'),                // the HUD itself
    path.join(REPO_ROOT, 'mythos', 'ui', 'public', 'js', 'voice', 'voice-picker.js'),
    path.join(REPO_ROOT, 'mythos', 'ui', 'public', 'css', 'voice-picker.css'),
    path.join(REPO_ROOT, 'mythos', 'src', 'core', 'config', 'voice-choice.js'),  // the picked voice must survive packaging
  ];
  for (const target of mustInclude) {
    assert.ok(fs.existsSync(target), 'fixture path must exist: ' + target);
    assert.equal(isIncluded(filterFn, target), true, target + ' must be included in the installer');
  }
});

// HISTORY, because the shape of this guard changed and the reason matters.
//
// Under electron-builder 25, FileMatcher/minimatch alone said mythos/node_modules
// was included (it matches "mythos/**/*"), but AppFileWalker applied a SEPARATE,
// hardcoded filter: any directory literally named "node_modules" that wasn't the
// project root's was dropped unless build.includeSubNodeModules was true (see
// v25's app-builder-lib/out/util/AppFileWalker.js createAppFilter/
// nodeModulesFilter). A real `npm run dist` silently produced a packaged app
// with zero files under mythos/node_modules — express/ws missing at runtime —
// until that flag was added. So this file used to assert the flag directly.
//
// 2026-08-25, electron-builder 26.15.3: the flag is GONE, and not renamed —
// `grep -r includeSubNodeModules node_modules/app-builder-lib/out` returns
// nothing, and v26's AppFileWalker.createAppFilter() is now just
// `matcher.createFilter()` with no node_modules special case. The behaviour the
// flag used to buy is the default, so the flag is deleted rather than
// translated: nothing reads it any more, and a config key electron-builder does
// not recognise is a HARD build failure, not a warning — schema validation runs
// with additionalProperties:false, so `npm run dist` aborted with
// "configuration has an unknown property 'includeSubNodeModules'" before
// packaging a single file.
//
// That is the class of bug this file now guards, and it is the same class as
// CLAUDE.md's "a green suite cannot tell you the Electron app boots": a config
// assumption that only fails in a real build, while 6226 unit tests stay green.
// The invariant has now broken twice (v25 needed a flag, v26 rejects it), so the
// guard below stops asserting one flag's value and asserts the thing that
// actually matters — that the config this repo ships still validates against the
// electron-builder that is installed.
//
// H11 (2026-08-08): asar is now ENABLED, but not by just flipping the flag —
// two earlier sessions correctly refused that, because electron/main.js forks
// the server as a child process (`child_process.fork(SERVER_ENTRY, [], { cwd:
// MYTHOS_DIR })`) and a fork's cwd cannot be a path inside an asar archive.
// The fix keeps that constraint intact: build.asarUnpack covers the ENTIRE
// mythos/** tree (server, adapters, node_modules, model files — most of the
// payload anyway, exactly as the old comment here anticipated), so it is
// extracted to real files on disk at app.asar.unpacked/mythos/ alongside the
// archive. electron/main.js's SERVER_ENTRY and MYTHOS_DIR constants are then
// translated from the virtual "app.asar/mythos/..." path to the real
// "app.asar.unpacked/mythos/..." path (toRealPathIfPackaged(), main.js) before
// fork() ever sees them — once the fork's own entry file and cwd are real
// paths, every require()/path.resolve() inside that child process (all of
// mythos/) resolves relative to that real directory and never touches the
// archive again, so no further translation is needed anywhere else in
// mythos/. Only electron/** itself (and package.json) ship inside the asar
// archive — in-process require()s and the BrowserWindow preload path are the
// well-supported asar case, since Electron's fs patches make those reads
// asar-transparent.
test('build.asar is enabled, with the whole mythos/ tree unpacked to real files', () => {
  const config = loadBuildConfig();
  assert.equal(config.asar, true,
    'asar should be enabled now that mythos/ is asarUnpack\'d — see the H11 comment above');
  assert.ok(Array.isArray(config.asarUnpack), 'build.asarUnpack must be an array');
  assert.ok(config.asarUnpack.includes('mythos/**/*'),
    'mythos/** must be asarUnpack\'d: electron/main.js forks mythos/src/main.js with cwd set ' +
    'to the mythos directory, which must be a REAL writable path, not a virtual asar path — ' +
    'and any spawned child inside mythos/ (edge-tts, piper, hermes, pc-child PowerShell, native ' +
    '.node addons) needs real files on disk too');
});

test('the build config validates against the INSTALLED electron-builder schema', () => {
  // electron-builder's own validator, not a hand-rolled key check: a key check
  // over the root object would have missed a bad key nested under win/nsis/
  // directories, and this is the exact code path `npm run dist` fails on.
  // Deliberately NOT wrapped in try/catch — if these internal paths move in a
  // future electron-builder, this test must fail loudly rather than skip and
  // report a guard that is no longer guarding anything.
  const { validateSchema } = require('app-builder-lib/out/util/config/schemaValidator');
  const scheme = require('app-builder-lib/scheme.json');
  const version = require('electron-builder/package.json').version;

  // The validator is built with ajv coerceTypes:true, so it MUTATES what it is
  // given. Hand it a copy; loadBuildConfig()'s result is used by other tests.
  validateSchema(scheme, JSON.parse(JSON.stringify(loadBuildConfig())),
    { name: `MYTHOS build config (electron-builder ${version})` });

  // A guard nobody has watched fail is a guard that might pass vacuously. Pin
  // its teeth here, using the real historical key: electron-builder 25 required
  // build.includeSubNodeModules, 26 rejects it, and this assertion is what
  // proves the check above would actually have caught that.
  assert.throws(
    () => validateSchema(scheme, { ...loadBuildConfig(), includeSubNodeModules: true }, { name: 'mutation probe' }),
    /includeSubNodeModules/,
    'the schema validator must reject an unknown root key — if this passes, the ' +
    'validation above proves nothing');
});

// The v25 flag is gone, so the only thing left that decides whether
// mythos/node_modules ships is the files allowlist itself. Assert that directly
// against the real matcher, so deleting the flag cannot quietly re-run the
// incident described above. A real build was also walked when the flag was
// removed (2026-08-25): dist-eb26/win-unpacked/.../mythos/node_modules/express
// was present, which is the oracle this test stands in for on every run.
test('mythos/node_modules is included by the files allowlist (express must ship)', () => {
  const filterFn = buildRealFilter(loadBuildConfig().files);
  const target = path.join(REPO_ROOT, 'mythos', 'node_modules', 'express', 'package.json');
  assert.ok(fs.existsSync(target), 'fixture path must exist — run npm ci in mythos/ first: ' + target);
  assert.equal(isIncluded(filterFn, target), true,
    'mythos/node_modules must ship: electron/main.js forks mythos/src/main.js, which ' +
    'require()s express/ws at runtime from this tree');
});

// The setup screen's server route (server/routes/setup.js) require()s
// scripts/doctor.js at REQUEST time, so doctor must ship. Several sibling
// scripts are deliberately excluded from the package (verify-*, sync-test-count,
// graphify, e2e), and "exclude the dev scripts" is exactly the tidy-up that
// would take doctor with them — at which point GET /api/setup/status 500s in a
// packaged build and nowhere else. Dev runs read from the real tree and would
// never show it.
test('scripts/doctor.js ships — the setup route require()s it at runtime', () => {
  const config = loadBuildConfig();
  const excluded = (config.files || []).filter((p) => typeof p === 'string' && p.startsWith('!'));
  for (const pattern of excluded) {
    const body = pattern.slice(1);
    assert.doesNotMatch(body, /^mythos\/scripts\{?,?\/?\*?\*?\/?\*?\}?$/,
      `"${pattern}" would exclude the whole scripts directory, taking doctor.js with it`);
    assert.notEqual(body.replace(/\{,\/\*\*\/\*\}$/, ''), 'mythos/scripts/doctor.js',
      'doctor.js must not be excluded: server/routes/setup.js requires it at request time');
  }
});

// ---------------------------------------------------------------------------
// The licence guards that matter most are the ones above that HONESTLY SKIP:
// the CC BY-NC-SA openWakeWord weights, the LGPLv3 edge-tts package and the
// Silero VAD weights are all fetched per-machine, so on CI (npm ci + node
// --test, no setup-*.js run) none of those files exist and every one of those
// assertions has ALWAYS skipped there — never passed, never failed. The one
// obligation in this repo that is genuinely non-commercial has therefore never
// actually been checked by the gate that exists to check it.
//
// The skips are still correct and stay exactly as they are: materialising a
// stand-in at the REAL model path is the trap CLAUDE.md's wakeword rename-race
// entry documents, because other code stats those directories for presence.
//
// So run the same assertions somewhere no real path is involved at all. The
// patterns in build.files are relative to the matcher's root (FileMatcher's
// `from`), so a temp directory containing the same RELATIVE layout exercises
// electron-builder's own FileMatcher with identical glob semantics and cannot
// touch, hide or fake anything in the checkout. These tests execute on every
// machine, including CI.
const MIRROR_FIXTURES = {
  excluded: [
    // The non-commercial / non-redistributable set, in build.files order.
    'mythos/.venv/Lib/site-packages/edge_tts/__init__.py',   // LGPLv3, BYO
    'mythos/services/edge-tts-server.py',                    // the LGPLv3 sidecar
    'mythos/ui/public/models/wakeword/hey_jarvis_v0.1.onnx', // CC BY-NC-SA, non-commercial
    'mythos/ui/public/models/silero/silero_vad.onnx',        // fetched per machine
    'mythos/node_modules/kokoro-js/node_modules/@huggingface/transformers/.cache/onnx-community/Kokoro-82M-v1.0-ONNX/onnx/model_quantized.onnx',
    'mythos/vault/Audit/2026-01-01.jsonl',                   // real operator data
  ],
  included: [
    // Positive control. Without it, a mirror root that somehow matched nothing
    // would make every exclusion above pass vacuously — the exact failure mode
    // the real-tree positive control further up guards against.
    'package.json',
    'mythos/ui/public/index.html',
    'mythos/ui/public/models/gesture_recognizer.task',        // the one deliberate re-include
  ],
};

function withMirroredTree(relPaths, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-pkg-mirror-'));
  try {
    for (const rel of relPaths) {
      const abs = path.join(root, rel.split('/').join(path.sep));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'x');  // content is irrelevant: the matcher is path + stat based
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('build.files keeps the non-commercial and BYO assets out — checked without needing them on disk', () => {
  const { files } = loadBuildConfig();
  const all = MIRROR_FIXTURES.excluded.concat(MIRROR_FIXTURES.included);
  withMirroredTree(all, (root) => {
    const { FileMatcher } = require('app-builder-lib/out/fileMatcher');
    const matcher = new FileMatcher(root, root, (x) => x, files);
    const filterFn = matcher.createFilter();
    for (const rel of MIRROR_FIXTURES.included) {
      const abs = path.join(root, rel.split('/').join(path.sep));
      assert.equal(filterFn(abs, fs.statSync(abs)), true,
        rel + ' must be included in the installer (positive control for the mirror)');
    }
    for (const rel of MIRROR_FIXTURES.excluded) {
      const abs = path.join(root, rel.split('/').join(path.sep));
      assert.equal(filterFn(abs, fs.statSync(abs)), false,
        rel + ' must never be packaged — this is the licence boundary, not a tidy-up');
    }
  });
});
