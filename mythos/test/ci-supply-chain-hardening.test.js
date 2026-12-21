'use strict';

// test/ci-supply-chain-hardening.test.js
//
// Issue #214 / M7: mutable action tags, no dependency bake window, no automatic
// PR test gate, un-gated Render auto-deploy, and an unchecked CI TEMP. Each
// assertion below is a control against one of those gaps.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const WORKFLOW_DIR = path.join(REPO_ROOT, '.github', 'workflows');
const CI = path.join(WORKFLOW_DIR, 'ci.yml');
const RELEASE = path.join(WORKFLOW_DIR, 'release.yml');
const DEPENDABOT = path.join(REPO_ROOT, '.github', 'dependabot.yml');
const RENDER = path.join(REPO_ROOT, 'render.yaml');

const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const codeOnly = (text) => text.split('\n').map((line) => line.replace(/#.*$/, '')).join('\n');

describe('GitHub Actions are pinned to commit SHAs (#214)', () => {
  test('every uses: in every workflow names a 40-hex SHA and its version', () => {
    const files = fs.readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/i.test(f));
    assert.ok(files.length >= 2, 'expected ci.yml and release.yml');
    for (const file of files) {
      const lines = read(path.join(WORKFLOW_DIR, file)).split('\n');
      let checked = 0;
      for (const line of lines) {
        const m = /^\s*(?:-\s*)?uses:\s*(\S+)(?:\s+#\s*(.+))?$/.exec(line);
        if (!m) continue;
        checked += 1;
        assert.match(m[1], /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/,
          `${file}: action must be pinned to a 40-hex commit SHA, got ${m[1]}`);
        assert.match(m[2] || '', /^v\d+\.\d+\.\d+/,
          `${file}: pinned action ${m[1]} needs a # vX.Y.Z comment for Dependabot and readers`);
      }
      assert.ok(checked > 0, `${file}: no uses: lines checked`);
    }
  });

  test('every checkout step disables persisted credentials', () => {
    for (const file of ['ci.yml', 'release.yml']) {
      const lines = read(path.join(WORKFLOW_DIR, file)).split('\n');
      let checkouts = 0;
      for (let i = 0; i < lines.length; i += 1) {
        if (!/uses:\s*actions\/checkout@/.test(lines[i])) continue;
        checkouts += 1;
        const block = [];
        for (let j = i + 1; j < lines.length && !/^\s*-\s+/.test(lines[j]); j += 1) block.push(lines[j]);
        assert.match(block.join('\n'), /persist-credentials:\s*false/,
          `${file}: checkout at line ${i + 1} must set persist-credentials: false`);
      }
      assert.ok(checkouts > 0, `${file}: expected a checkout step`);
    }
  });
});

describe('CI triggers and runner environment (#214)', () => {
  test('ci.yml runs automatically for pull requests to main but not duplicate push-to-main', () => {
    const code = codeOnly(read(CI));
    assert.match(code, /\non:\n(?:[ \t]+[^\n]*\n)*?[ \t]+pull_request:/,
      'a pull_request trigger to main must be active');
    assert.match(code, /\non:\n(?:[ \t]+[^\n]*\n)*?[ \t]+workflow_dispatch:/,
      'manual dispatch stays available');
    assert.doesNotMatch(code, /\n[ \t]+push:/,
      'push:main must stay disabled so a merged PR is not billed twice');
  });

  test('both ci.yml jobs pin TEMP/TMP to a long-form path before running tests', () => {
    const text = read(CI);
    const stepName = 'Pin TEMP/TMP to long-form paths (Windows 8.3 short paths break libuv watchers)';
    assert.equal((text.match(new RegExp(stepName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 2,
      'the unit and e2e jobs must both pin a long-form TEMP/TMP');
    assert.equal((text.match(/if \(\$dir -match '~'\)/g) || []).length, 2,
      'the pin must still reject a short (~1) resolved path');
    assert.equal((text.match(/realpathSync\.native/g) || []).length, 2,
      'the pin must canonicalize the directory natively so an 8.3 name resolves to its long form');
    assert.equal((text.match(/GITHUB_WORKSPACE/g) || []).length, 2,
      'the temp dir must resolve from the workspace root — the test job cwd is mythos/ and a temp there is inside the app dir (vault-ephemeral F4)');
    assert.equal((text.match(/"TEMP=\$dir" \| Out-File/g) || []).length, 2,
      'the pin must export TEMP to subsequent steps');
    assert.equal((text.match(/"TMP=\$dir" \| Out-File/g) || []).length, 2,
      'the pin must export TMP to subsequent steps');
  });
});

describe('dependency and deploy policy (#214)', () => {
  test('every Dependabot update has a 7-day cooldown and actions are covered', () => {
    const text = read(DEPENDABOT);
    const blocks = text.split(/\n(?=\s*-\s+package-ecosystem:)/).slice(1);
    assert.ok(blocks.length >= 3, 'expected root npm, mythos npm and github-actions updates');
    const ecos = [];
    for (const block of blocks) {
      const eco = /package-ecosystem:\s*"([^"]+)"/.exec(block);
      const dir = /directory:\s*"([^"]+)"/.exec(block);
      const cooldown = /cooldown:\s*\n\s+default-days:\s*(\d+)/.exec(block);
      assert.ok(eco && dir, 'malformed dependabot update block');
      ecos.push(`${eco[1]}:${dir[1]}`);
      assert.ok(cooldown, `${eco[1]}:${dir[1]} must declare cooldown.default-days`);
      assert.ok(Number(cooldown[1]) >= 7,
        `${eco[1]}:${dir[1]} cooldown must be at least 7 days, got ${cooldown[1]}`);
    }
    assert.ok(ecos.includes('npm:/'), 'root npm updates missing');
    assert.ok(ecos.includes('npm:/mythos'), 'mythos npm updates missing');
    assert.ok(ecos.includes('github-actions:/'), 'pinned actions need a Dependabot updater too');
  });

  test('Render auto-deploy is disabled until there is a CI-gated deploy path', () => {
    const text = read(RENDER);
    assert.match(text, /^\s*autoDeploy:\s*false\s*$/m, 'render.yaml must set autoDeploy: false');
    assert.doesNotMatch(codeOnly(text), /^\s*autoDeploy:\s*true\s*$/m, 'autoDeploy: true would ship untested main pushes');
  });
});

describe('release.yml job permissions (release-gate LOW-1, 2026-12-21)', () => {
  test('the test job is read-only; only the workflow-level publish grant keeps contents: write', () => {
    const code = codeOnly(read(RELEASE));
    const testBlock = /\n  test:\n([\s\S]*?)(?=\n  publish:)/.exec(code);
    assert.ok(testBlock, 'release.yml must define a test job before publish');
    assert.match(testBlock[1], /\n\s+permissions:\n\s+contents:\s+read\s*(?:\n|$)/,
      'the test job runs npm ci lifecycle scripts + the full suite; it must override to contents: read');
    assert.doesNotMatch(testBlock[1], /contents:\s*write/, 'the test job must not inherit contents: write');
    assert.match(code, /\npermissions:\n(?:[ \t]+[^\n]*\n)*?[ \t]+contents:\s+write/,
      'the workflow-level contents: write grant for publish must remain');
  });
});
