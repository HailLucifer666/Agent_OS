'use strict';
// Issue #205 (H8 — red-team audit 2026-12-17): skill names reached path.join()
// unvalidated and the curated skills.allowlist was advisory.
//
// Two holes, each proven live by the tests below BEFORE the fix:
//   1. PATH TRAVERSAL. use_skill is T0 (no confirmation) and passed the
//      model-supplied name straight into path.join(root, name, 'SKILL.md').
//      A name holding '..' escaped the skill root and resolved any reachable
//      directory that holds SKILL.md (or SKILL-CORE.md); resolveSkillFile()
//      had the same hole through its relPath argument.
//   2. ALLOWLIST NOT ENFORCED. loadContent()/loadEssence()/resolveSkillFile()/
//      skillDir() never consulted skills.allowlist, so any installed skill —
//      allowlisted or not — was loadable through use_skill.
//
// After the fix: a skill name is ONE path segment ([A-Za-z0-9][A-Za-z0-9-]*,
// the shape of every skills.allowlist entry and of personas.js isSafeRole());
// a relative asset path may use '/' segments but never '..', an absolute
// path, a backslash, or ':'; every resolved path must stay under its root; and
// every read is allowlist-gated.
//
// Probes run 2026-12-19 (each restored after). A traversal name is refused by
// THREE independent layers — allowlist membership, the name regex, and path
// containment — so a single-layer probe SURVIVES by design:
//   M1 isAllowlisted reduced to the regex → unlisted-skill test + all its
//      assertions red;
//   M2 name regex + relPath checks + containment all disabled → relPath test
//      and use_skill invalid-name test red;
//   M2b M2 + allowlist membership dropped → all 6 test groups red including
//      both '../outside' / '..\\outside' tests and the malformed-name test;
//   M3 resolveSkillFile's allowlist clause dropped → unlisted test red;
//   M4 use_skill allowlist branch removed → 'not in the skills allowlist' red;
//   M5 use_skill name-validation branch removed → 'invalid skill name' red.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOADER_PATH = require.resolve('../src/core/skills/loader.js');
const FROM_SKILLS_PATH = require.resolve('../src/core/effectors/from-skills.js');

function freshLoader() {
  delete require.cache[LOADER_PATH];
  return require('../src/core/skills/loader.js');
}

function freshUseSkill() {
  delete require.cache[LOADER_PATH];
  delete require.cache[FROM_SKILLS_PATH];
  return require('../src/core/effectors/from-skills').buildTools()[0].fn;
}

function writeFile(full, body) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, 'utf8');
}

// Isolated environment: an override root holding the fixture skills, and an
// empty fake home so an operator's real installed skills never leak into the
// fixture (same pattern as skills-external-roots.test.js).
function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-skill-205-'));
  const root = path.join(tmp, 'root');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  writeFile(path.join(root, 'allowed', 'SKILL.md'), '---\nname: allowed\ndescription: allowed fixture\n---\ninside body');
  writeFile(path.join(root, 'not-on-list', 'SKILL.md'), '---\nname: not-on-list\ndescription: unlisted\n---\nUNLISTED BODY');
  writeFile(path.join(root, 'not-on-list', 'SKILL-CORE.md'), 'UNLISTED ESSENCE');
  writeFile(path.join(tmp, 'outside', 'SKILL.md'), '---\nname: outside\ndescription: escaped\n---\nOUTSIDE SECRET');
  writeFile(path.join(tmp, 'outside', 'SKILL-CORE.md'), 'OUTSIDE ESSENCE');
  writeFile(path.join(root, 'ui-ux-pro-max', 'SKILL.md'), '---\nname: ui-ux-pro-max\ndescription: asset fixture\n---\nui body');
  writeFile(path.join(root, 'ui-ux-pro-max', 'scripts', 'search.py'), 'print("ok")');
  writeFile(path.join(root, 'escape.txt'), 'root sibling');
  const saved = {};
  for (const k of ['MYTHOS_SKILLS_DIR', 'USERPROFILE', 'HOME']) saved[k] = process.env[k];
  process.env.MYTHOS_SKILLS_DIR = root;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  return {
    tmp: tmp, root: root, saved: saved,
    restore: function () {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
      delete require.cache[LOADER_PATH];
      delete require.cache[FROM_SKILLS_PATH];
    }
  };
}

// Supply a temporary allowlist through the seam the loader exports for tests
// (_ALLOWLIST_PATH), the same way skills-allowlist.test.js does.
function withAllowlist(loader, names, fn) {
  const realRead = fs.readFileSync;
  fs.readFileSync = function (p, enc) {
    if (p === loader._ALLOWLIST_PATH) return names.join('\n') + '\n';
    return realRead.apply(fs, arguments);
  };
  try { return fn(); } finally { fs.readFileSync = realRead; }
}

describe('issue #205 — traversal names cannot escape the skill roots', () => {
  for (const evil of ['../outside', '..\\outside']) {
    it('loadContent/loadEssence/resolveSkillFile/skillDir refuse ' + JSON.stringify(evil) + ' (red before the fix: OUTSIDE SECRET was read)', () => {
      const fx = makeFixture();
      try {
        const loader = freshLoader();
        assert.equal(loader.loadContent(evil), null, 'a relative traversal name must not load');
        assert.equal(loader.loadEssence(evil), null, 'a relative traversal name must not produce an essence');
        assert.equal(loader.resolveSkillFile(evil, 'SKILL.md'), '', 'a relative traversal name must not resolve a skill dir');
        assert.equal(loader.skillDir(evil), '', 'a relative traversal name must not resolve a directory');
      } finally { fx.restore(); }
    });
  }

  it('use_skill refuses a traversal name and never returns the outside body (red before the fix: ok:true)', () => {
    const fx = makeFixture();
    try {
      const useSkill = freshUseSkill();
      const out = useSkill({ name: '../outside' });
      assert.equal(out.ok, false, 'use_skill must refuse an invalid skill name: ' + JSON.stringify(out));
      assert.match(String(out.result), /invalid skill name/i);
      assert.equal(/OUTSIDE SECRET/.test(JSON.stringify(out)), false);
    } finally { fx.restore(); }
  });

  it('resolveSkillFile refuses a relPath that climbs out; a legitimate relPath still resolves', () => {
    const fx = makeFixture();
    try {
      const loader = freshLoader();
      // ui-ux-pro-max is allowlisted; the fixture root holds its SKILL.md.
      assert.equal(loader.resolveSkillFile('ui-ux-pro-max', '../escape.txt'), '',
        'a relPath climbing out of the skill dir must be refused (red before the fix)');
      assert.equal(loader.resolveSkillFile('ui-ux-pro-max', 'scripts/../../escape.txt'), '',
        'a nested relPath climbing out must be refused (red before the fix)');
      assert.equal(loader.skillFileExists('ui-ux-pro-max', '../escape.txt'), false);
      // Review fix: Windows strips trailing dots/spaces from a segment at the FS
      // layer, so a trailing-space '.. ' segment could resolve outside the
      // lexical containment check. Assert the validator directly (the FS never
      // resolved '.. ' in this environment, so a behavior probe could not bite).
      assert.equal(loader.isSafeSkillRelPath('scripts/.. '), false, 'a trailing-space segment must be refused');
      assert.equal(loader.isSafeSkillRelPath('scripts/foo. '), false, 'a trailing-dot-space segment must be refused');
      assert.equal(loader.isSafeSkillRelPath('scripts/search.py'), true, 'a normal relPath stays valid');
      assert.equal(loader.resolveSkillFile('ui-ux-pro-max', 'scripts/.. '), '');
      assert.equal(loader.resolveSkillFile('ui-ux-pro-max', 'scripts/foo. '), '');
      // Negative control: the legitimate relative path is unaffected.
      assert.equal(loader.resolveSkillFile('ui-ux-pro-max', 'scripts/search.py'), path.join(fx.root, 'ui-ux-pro-max'));
      assert.equal(loader.skillFileExists('ui-ux-pro-max', 'scripts/search.py'), true);
    } finally { fx.restore(); }
  });

  it('rejects malformed names even when a directory of that name exists', () => {
    const fx = makeFixture();
    try {
      const loader = freshLoader();
      for (const bad of ['', null, undefined, '.', '..', 'a/b', 'a\\b', 'a b', 'a.b', 'C:tmp', '-lead', 'a\0b']) {
        assert.equal(loader.loadContent(bad), null, 'loadContent(' + JSON.stringify(bad) + ')');
        assert.equal(loader.loadEssence(bad), null, 'loadEssence(' + JSON.stringify(bad) + ')');
        assert.equal(loader.skillDir(bad), '', 'skillDir(' + JSON.stringify(bad) + ')');
      }
    } finally { fx.restore(); }
  });
});

describe('issue #205 — the allowlist gates every read', () => {
  it('an installed but unlisted skill cannot be loaded, essenced, resolved or used (red before the fix)', () => {
    const fx = makeFixture();
    try {
      const loader = freshLoader();
      assert.equal(loader.loadContent('not-on-list'), null, 'unlisted skill must not load');
      assert.equal(loader.loadEssence('not-on-list'), null, 'unlisted skill must not contribute an essence');
      assert.equal(loader.resolveSkillFile('not-on-list', 'SKILL.md'), '', 'unlisted skill must not resolve');
      assert.equal(loader.skillDir('not-on-list'), '', 'unlisted skill must not resolve a dir');
      assert.equal(loader._skillPath('not-on-list'), '', 'unlisted skill must not produce a path');
      const useSkill = freshUseSkill();
      const out = useSkill({ name: 'not-on-list' });
      assert.equal(out.ok, false, 'use_skill must refuse an unlisted skill: ' + JSON.stringify(out));
      assert.match(String(out.result), /not in the skills allowlist/i);
      assert.equal(/UNLISTED BODY/.test(JSON.stringify(out)), false);
    } finally { fx.restore(); }
  });

  it('an allowlisted skill in a configured root still loads and use_skill returns it', () => {
    const fx = makeFixture();
    try {
      const loader = freshLoader();
      const content = withAllowlist(loader, ['allowed'], () => loader.loadContent('allowed'));
      assert.equal(content, 'inside body', 'allowlist-gated resolution must still work for a listed skill');
      assert.equal(withAllowlist(loader, ['allowed'], () => loader.resolveSkillFile('allowed', 'SKILL.md')), path.join(fx.root, 'allowed'));
      assert.equal(withAllowlist(loader, ['allowed'], () => loader.loadEssence('allowed')).indexOf('inside body'), 0);
      const useSkill = freshUseSkill();
      const out = withAllowlist(freshLoader(), ['allowed'], () => useSkill({ name: 'allowed' }));
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.result.content, 'inside body');
    } finally { fx.restore(); }
  });

  it('a vendored allowlisted skill still works (negative control for the gate)', () => {
    const fx = makeFixture();
    try {
      const loader = freshLoader();
      // ponytail is vendored in-repo AND listed in the real skills.allowlist.
      const content = loader.loadContent('ponytail');
      assert.ok(content && content.length > 0, 'a real allowlisted vendored skill must still load');
      assert.ok(loader.loadEssence('ponytail'), 'a real allowlisted vendored essence must still load');
    } finally { fx.restore(); }
  });
});
