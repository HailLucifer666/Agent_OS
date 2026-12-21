'use strict';

// test/run-skill-tool.test.js — Phase 7 / #230 coverage gap verification.
//
// The 2026-12-17 audit named skills/run-skill-tool.js as a real coverage gap:
// its basename appeared in no test file, and it is the one module that spawns
// a child process from a skill directory (python/node via execFile). It also
// has an explicit "never block a build" contract — every failure returns null
// rather than throwing.
//
// WHAT THIS FILE PINS. Extension-to-interpreter selection, the real execFile
// round trip (stdout trimmed, cwd = skill dir, args forwarded), every degrade
// path (missing skill, missing script, unknown extension, non-zero exit,
// timeout, empty stdout, interpreter absent), the availability fast-probe, and
// path containment through the loader's allowlist/relPath checks.
//
// Mutation probes (run 2026-12-21, files restored sha256-exact):
//   (a) runSkillTool(): `var interp = interpreterFor(scriptRel); if (!interp) return null;`
//       removed so a `.sh` file falls through to `interpreterAvailable(null)`
//       => "an unknown script extension degrades to null" fails with a
//       TypeError (interpreterAvailable has no interpreter name). The fixture
//       script is valid JavaScript on purpose: an earlier `echo hi` fixture
//       would have made a node fall-through fail the exec anyway and hidden the
//       guard (reviewer finding, 2026-12-21).
//   (b) runSkillTool(): `if (err) return resolve(null);` changed to `if (err) return resolve('x');`
//       => "a non-zero exit degrades to null" fails.
//   (c) interpreterFor(): `.py` branch changed to always `'python3'` => the
//       platform-mapped interpreter assertion fails on win32.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const skillTool = require('../src/core/skills/run-skill-tool');

const SKILL = 'ui-ux-pro-max'; // allowlisted in mythos/skills.allowlist
const ENV_KEY = 'MYTHOS_SKILLS_DIR';

let tmp;
let savedEnv;

function makeSkillDir() {
  const dir = path.join(tmp, SKILL);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  return dir;
}

function writeScript(name, content) {
  const dir = makeSkillDir();
  fs.writeFileSync(path.join(dir, 'scripts', name), content, 'utf8');
  return dir;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase7-run-skill-'));
  savedEnv = process.env[ENV_KEY];
  process.env[ENV_KEY] = tmp;
  skillTool._resetCache();
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedEnv;
  skillTool._resetCache();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* best effort */ }
});

test('_interpreterFor maps .py by platform, .JS to node and unknown extensions to null', () => {
  assert.equal(skillTool._interpreterFor('scripts/tool.py'),
    process.platform === 'win32' ? 'python' : 'python3');
  assert.equal(skillTool._interpreterFor('scripts/TOOL.PY'),
    process.platform === 'win32' ? 'python' : 'python3',
    'the extension check is case-insensitive');
  assert.equal(skillTool._interpreterFor('scripts/tool.js'), 'node');
  assert.equal(skillTool._interpreterFor('scripts/tool.sh'), null);
  assert.equal(skillTool._interpreterFor('scripts/tool'), null);
});

test('a missing skill degrades to null without throwing', async () => {
  assert.equal(await skillTool.runSkillTool(SKILL, 'scripts/no-such-script.js', []), null);
  assert.equal(skillTool.skillToolAvailable(SKILL, 'scripts/no-such-script.js'), false);
});

test('a non-allowlisted skill name degrades to null', async () => {
  const dir = path.join(tmp, 'phase7-not-allowlisted');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'probe.js'), 'console.log("hi")');
  assert.equal(await skillTool.runSkillTool('phase7-not-allowlisted', 'scripts/probe.js', []), null);
});

test('traversal in either the skill name or the script path degrades to null', async () => {
  writeScript('probe.js', 'console.log("hi")');
  assert.equal(await skillTool.runSkillTool(SKILL, '../outside.js', []), null);
  assert.equal(await skillTool.runSkillTool(SKILL, 'scripts/../../outside.js', []), null);
  assert.equal(await skillTool.runSkillTool(SKILL, 'scripts\\probe.js', []), null,
    'a backslash-separated relPath is rejected by the loader containment rule');
  assert.equal(await skillTool.runSkillTool('..', 'scripts/probe.js', []), null);
});

test('skillToolAvailable is true only once the script exists', () => {
  assert.equal(skillTool.skillToolAvailable(SKILL, 'scripts/probe.js'), false);
  writeScript('probe.js', 'console.log("hi")');
  assert.equal(skillTool.skillToolAvailable(SKILL, 'scripts/probe.js'), true);
  assert.equal(skillTool.skillToolAvailable(SKILL, 'scripts/other.js'), false);
});

test('a real .js script runs through node, trims stdout and forwards args', async () => {
  writeScript('echo.js', 'process.stdout.write("  " + JSON.stringify(process.argv.slice(2)) + "\\n");');
  const out = await skillTool.runSkillTool(SKILL, 'scripts/echo.js', ['a', 'b']);
  assert.equal(out, '["a","b"]', 'stdout must be trimmed and every argument forwarded after the script path');
});

test('the script runs with the skill directory as its cwd', async () => {
  const dir = writeScript('cwd.js', 'process.stdout.write(process.cwd());');
  const out = await skillTool.runSkillTool(SKILL, 'scripts/cwd.js', []);
  assert.equal(path.resolve(out), path.resolve(dir),
    'relative data/ paths next to the script must resolve from the skill dir');
});

test('a non-zero exit degrades to null', async () => {
  writeScript('fail.js', 'process.stderr.write("boom"); process.exit(3);');
  assert.equal(await skillTool.runSkillTool(SKILL, 'scripts/fail.js', []), null);
});

test('empty or whitespace-only stdout degrades to null', async () => {
  writeScript('silent.js', 'process.stdout.write("   \\n");');
  assert.equal(await skillTool.runSkillTool(SKILL, 'scripts/silent.js', []), null);
});

test('a timeout degrades to null instead of hanging the build', async () => {
  writeScript('hang.js', 'setInterval(function () {}, 1000);');
  const started = Date.now();
  const out = await skillTool.runSkillTool(SKILL, 'scripts/hang.js', [], { timeoutMs: 200 });
  assert.equal(out, null);
  assert.ok(Date.now() - started < 10000, 'the timeout must cut the child, not wait it out');
});

test('an unknown script extension degrades to null (no interpreter is guessed)', async () => {
  // Valid JS inside the .sh on purpose: if the interpreter guard were removed
  // and node were used anyway, this fixture would print "ran" and the assertion
  // would fail. An inert fixture would pass either way (false green).
  writeScript('tool.sh', "process.stdout.write('ran');");
  assert.equal(await skillTool.runSkillTool(SKILL, 'scripts/tool.sh', []), null);
});

test('interpreterAvailable probes PATH and caches the answer until reset', async () => {
  assert.equal(await skillTool.interpreterAvailable('phase7-no-such-interpreter-xyz'), false);
  assert.equal(await skillTool.interpreterAvailable('node'), true,
    'the test runner itself is running on node, so the node interpreter must probe true');
  skillTool._resetCache();
  assert.equal(await skillTool.interpreterAvailable('node'), true);
});
