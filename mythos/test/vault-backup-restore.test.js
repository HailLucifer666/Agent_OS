'use strict';

// test/vault-backup-restore.test.js — #227 restore-from-fresh-copy proof.
//
// Writes REAL records through the real memory stores, snapshots the vault with
// scripts/vault-backup.js, deletes the original directory, restores into a
// brand-new directory and loads THAT directory through the real memory facade.
// The point is not that copyFileSync works — it is that a verified snapshot is
// restorable into a live brain without losing or altering any store.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const backup = require('../scripts/vault-backup.js');
const { createMemory } = require('../src/core/memory/index');
const { createBus } = require('../src/core/bus');

function tmpBase() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mythos-vault-backup-'));
}

function noopLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

async function loadMemory(vaultRoot) {
  const memory = createMemory({
    config: { MYTHOS_VAULT_ROOT: vaultRoot, EPISODIC_RETENTION_DAYS: 30 },
    bus: createBus({ historySize: 20 }),
    logger: noopLogger(),
    brain: null,
  });
  await memory.init();
  return memory;
}

async function seedVault(vaultRoot) {
  const memory = await loadMemory(vaultRoot);
  const episode = memory.episodic.write({
    kind: 'conversation',
    summary: 'restore drill turn',
    detail: { text: 'remember the backup drill' },
  });
  const fact = memory.semantic.write('backup-proof', ['The vault restore drill keeps every record.'], { confidence: 0.9 });
  const pref = memory.identity.write('Prefers verified backups over hopeful snapshots');
  const audit = memory.audit.write({ tier: 1, tool: 'backup_test', args: { note: 'before snapshot' } });
  assert.equal(episode.degraded, false);
  assert.equal(fact.degraded, false);
  assert.equal(pref.degraded, false);
  assert.ok(audit && audit.ok !== false);
  // A non-store file under the vault root (what Goals/Kanban look like on disk)
  // must ride along byte-for-byte too.
  fs.writeFileSync(path.join(vaultRoot, 'Kanban.json'), JSON.stringify({ cards: [{ id: 'k1', title: 'restore me' }] }, null, 2));
  return memory;
}

describe('#227 vault backup and restore', () => {
  it('restore from a fresh copy: snapshot -> delete original -> restore -> real memory rounds', async () => {
    const base = tmpBase();
    try {
      const vault = path.join(base, 'vault');
      const backups = path.join(base, 'backups');
      fs.mkdirSync(vault, { recursive: true });
      await seedVault(vault);

      const created = await backup.createBackup({ vaultRoot: vault, backupRoot: backups, now: new Date('2026-12-20T13:45:30.123Z') });
      assert.equal(created.verified, true);
      assert.equal(path.basename(created.snapshotDir), 'vault-20261220T134530Z');
      assert.ok(created.fileCount > 0);

      const manifestRaw = fs.readFileSync(path.join(created.snapshotDir, 'manifest.json'), 'utf8');
      assert.ok(!manifestRaw.includes(base), 'manifest must not record an absolute vault/backup path');
      assert.ok(!manifestRaw.includes(os.homedir()), 'manifest must not record a home directory');

      const verified = await backup.verifySnapshot(created.snapshotDir);
      assert.equal(verified.ok, true, `verify problems: ${verified.problems.join('; ')}`);

      // Lose the original completely.
      fs.rmSync(vault, { recursive: true, force: true });
      assert.equal(fs.existsSync(vault), false);

      const dest = path.join(base, 'restored-vault');
      const restored = await backup.restoreSnapshot({ snapshotDir: created.snapshotDir, dest });
      assert.equal(restored.verified, true);
      assert.equal(restored.fileCount, created.fileCount);

      // The restored tree must be loadable by the real facade and round-trip
      // each store's records, not just exist as bytes.
      const memory = await loadMemory(dest);
      const episodic = memory.episodic.recall('restore drill', { limit: 5 });
      assert.ok(episodic.some((e) => /remember the backup drill/.test(JSON.stringify(e))), 'episodic record lost in restore');
      const semantic = memory.semantic.recall('vault restore drill');
      assert.ok(JSON.stringify(semantic).includes('keeps every record'), 'semantic fact lost in restore');
      const identity = memory.identity.recall('verified backups');
      assert.ok(JSON.stringify(identity).includes('Prefers verified backups'), 'identity preference lost in restore');
      const auditEntries = memory.audit.query({ limit: 5 });
      assert.ok(auditEntries.some((e) => e.tool === 'backup_test'), 'audit record lost in restore');
      assert.ok(memory.audit.stats().files >= 1, 'audit day file missing after restore');
      const kanban = JSON.parse(fs.readFileSync(path.join(dest, 'Kanban.json'), 'utf8'));
      assert.equal(kanban.cards[0].title, 'restore me');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('verify fails on tampered bytes, a missing file, an extra file and an unsafe manifest path', async () => {
    const base = tmpBase();
    try {
      const vault = path.join(base, 'vault');
      fs.mkdirSync(path.join(vault, 'Episodic'), { recursive: true });
      fs.writeFileSync(path.join(vault, 'Episodic', '2026-12-20.jsonl'), '{"id":"ep-1","summary":"alpha"}\n');
      fs.writeFileSync(path.join(vault, 'Kanban.json'), '{"cards":[]}\n');
      const { snapshotDir } = await backup.createBackup({ vaultRoot: vault, backupRoot: path.join(base, 'backups') });
      const target = path.join(snapshotDir, 'Kanban.json');

      const original = fs.readFileSync(target);
      fs.writeFileSync(target, Buffer.from('{"cards":[1]}'));
      const tampered = await backup.verifySnapshot(snapshotDir);
      assert.equal(tampered.ok, false);
      assert.ok(tampered.problems.some((p) => /sha256 mismatch: Kanban\.json/.test(p)), tampered.problems.join('; '));
      fs.writeFileSync(target, original);
      assert.equal((await backup.verifySnapshot(snapshotDir)).ok, true);

      fs.unlinkSync(target);
      const missing = await backup.verifySnapshot(snapshotDir);
      assert.ok(missing.problems.some((p) => /missing file: Kanban\.json/.test(p)), missing.problems.join('; '));
      fs.writeFileSync(target, original);

      fs.writeFileSync(path.join(snapshotDir, 'intruder.txt'), 'not in manifest');
      const extra = await backup.verifySnapshot(snapshotDir);
      assert.ok(extra.problems.some((p) => /unexpected file not in manifest: intruder\.txt/.test(p)), extra.problems.join('; '));
      fs.unlinkSync(path.join(snapshotDir, 'intruder.txt'));

      const manifestPath = path.join(snapshotDir, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const saved = JSON.parse(JSON.stringify(manifest));
      manifest.files[0].path = '../escape.txt';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const unsafe = await backup.verifySnapshot(snapshotDir);
      assert.equal(unsafe.ok, false);
      assert.ok(unsafe.problems.some((p) => /unsafe manifest path/.test(p)), unsafe.problems.join('; '));
      fs.writeFileSync(manifestPath, JSON.stringify(saved));
      assert.equal((await backup.verifySnapshot(snapshotDir)).ok, true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('restore refuses a non-empty destination unless --force, and refuses to restore an unverified snapshot', async () => {
    const base = tmpBase();
    try {
      const vault = path.join(base, 'vault');
      fs.mkdirSync(vault, { recursive: true });
      fs.writeFileSync(path.join(vault, 'Kanban.json'), '{"cards":[{"id":"k1"}]}\n');
      const { snapshotDir } = await backup.createBackup({ vaultRoot: vault, backupRoot: path.join(base, 'backups') });

      const dest = path.join(base, 'dest');
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'precious.txt'), 'do not overwrite');
      await assert.rejects(() => backup.restoreSnapshot({ snapshotDir, dest }), /not empty/);
      assert.equal(fs.readFileSync(path.join(dest, 'precious.txt'), 'utf8'), 'do not overwrite');

      const forced = await backup.restoreSnapshot({ snapshotDir, dest, force: true });
      assert.equal(forced.verified, true);
      assert.ok(fs.existsSync(path.join(dest, 'Kanban.json')));

      // Corrupt the snapshot: restore must verify FIRST and refuse.
      fs.appendFileSync(path.join(snapshotDir, 'Kanban.json'), 'tampered');
      const dest2 = path.join(base, 'dest2');
      await assert.rejects(() => backup.restoreSnapshot({ snapshotDir, dest: dest2 }), /snapshot verification failed/);
      assert.equal(fs.existsSync(dest2), false, 'a failed verification must not leave a destination behind');

      await assert.rejects(() => backup.restoreSnapshot({ snapshotDir, dest: path.join(snapshotDir, 'inside') }), /inside the snapshot directory/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('a symlink inside the vault fails the backup loudly instead of being followed', async () => {
    const base = tmpBase();
    try {
      const vault = path.join(base, 'vault');
      fs.mkdirSync(vault, { recursive: true });
      fs.writeFileSync(path.join(vault, 'Kanban.json'), '{}\n');
      fs.symlinkSync(path.join(vault, 'Kanban.json'), path.join(vault, 'link.json'), 'file');
      await assert.rejects(() => backup.createBackup({ vaultRoot: vault, backupRoot: path.join(base, 'backups') }), /symbolic link/);
      // The failed attempt must not leave a published snapshot or a temp dir behind.
      const leftovers = fs.existsSync(path.join(base, 'backups')) ? fs.readdirSync(path.join(base, 'backups')) : [];
      assert.deepEqual(leftovers, []);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses a missing vault root and a backup root equal to the vault root', async () => {
    const base = tmpBase();
    try {
      await assert.rejects(() => backup.createBackup({ vaultRoot: path.join(base, 'nope'), backupRoot: path.join(base, 'b') }), /does not exist/);
      const vault = path.join(base, 'v');
      fs.mkdirSync(vault, { recursive: true });
      await assert.rejects(() => backup.createBackup({ vaultRoot: vault, backupRoot: vault }), /must not be the vault root/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('#227 review fixes (containment, symlinks, .git, paths, usage)', () => {
  it('refuses a backup root inside the vault or a parent of it', async () => {
    const base = tmpBase();
    try {
      const vault = path.join(base, 'vault');
      fs.mkdirSync(vault, { recursive: true });
      fs.writeFileSync(path.join(vault, 'Kanban.json'), '{}\n');
      await assert.rejects(() => backup.createBackup({ vaultRoot: vault, backupRoot: path.join(vault, 'backups') }), /must not be the vault root/);
      await assert.rejects(() => backup.createBackup({ vaultRoot: vault, backupRoot: base }), /must not be the vault root/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('restore --force refuses to copy through a symbolic link in the destination', async () => {
    const base = tmpBase();
    try {
      const vault = path.join(base, 'vault');
      fs.mkdirSync(path.join(vault, 'Episodic'), { recursive: true });
      fs.writeFileSync(path.join(vault, 'Episodic', '2026-12-20.jsonl'), '{"id":"ep-1"}\n');
      const { snapshotDir } = await backup.createBackup({ vaultRoot: vault, backupRoot: path.join(base, 'backups') });

      const outside = path.join(base, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      const sentinel = path.join(outside, '2026-12-20.jsonl');
      fs.writeFileSync(sentinel, 'SENTINEL');
      const dest = path.join(base, 'dest');
      fs.mkdirSync(dest, { recursive: true });
      fs.symlinkSync(outside, path.join(dest, 'Episodic'), process.platform === 'win32' ? 'junction' : 'dir');

      await assert.rejects(() => backup.restoreSnapshot({ snapshotDir, dest, force: true }), /symbolic link/);
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'SENTINEL', 'a force-restore must never write through a symlink outside dest');

      // A symlinked target FILE is refused too.
      fs.rmSync(path.join(dest, 'Episodic'), { recursive: true, force: true });
      fs.mkdirSync(path.join(dest, 'Episodic'), { recursive: true });
      fs.symlinkSync(sentinel, path.join(dest, 'Episodic', '2026-12-20.jsonl'));
      await assert.rejects(() => backup.restoreSnapshot({ snapshotDir, dest, force: true }), /symbolic link/);
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'SENTINEL');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('skips .git inside the vault so history and tokenized remotes never enter a snapshot', async () => {
    const base = tmpBase();
    try {
      const vault = path.join(base, 'vault');
      fs.mkdirSync(path.join(vault, '.git'), { recursive: true });
      fs.writeFileSync(path.join(vault, '.git', 'config'), '[remote "origin"]\n\turl = https://user:token@example.invalid/vault.git\n');
      fs.writeFileSync(path.join(vault, 'Kanban.json'), '{"cards":[]}\n');
      const { snapshotDir } = await backup.createBackup({ vaultRoot: vault, backupRoot: path.join(base, 'backups') });
      const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.files.some((f) => f.path.startsWith('.git')), false, '.git must not be snapshotted');
      assert.equal(fs.existsSync(path.join(snapshotDir, '.git')), false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('assertSafeRelPath rejects colon paths (Windows alternate data streams)', () => {
    assert.throws(() => backup.assertSafeRelPath('Episodic/stream:name.jsonl'), /unsafe manifest path/);
    assert.equal(backup.assertSafeRelPath('ok/file.jsonl'), 'ok/file.jsonl');
  });

  it('statusBackup orders same-second numeric suffixes numerically (latest is -10, not -2)', () => {
    const base = tmpBase();
    try {
      const backups = path.join(base, 'backups');
      for (const name of ['vault-20261220T134530Z', 'vault-20261220T134530Z-2', 'vault-20261220T134530Z-10']) {
        fs.mkdirSync(path.join(backups, name), { recursive: true });
      }
      const st = backup.statusBackup({ backupRoot: backups });
      assert.equal(path.basename(st.latest), 'vault-20261220T134530Z-10');
      assert.deepEqual(st.snapshots, ['vault-20261220T134530Z', 'vault-20261220T134530Z-2', 'vault-20261220T134530Z-10']);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('main returns usage 64 for missing/conflicting commands and 1 for an unverifiable snapshot', async () => {
    const base = tmpBase();
    const io = { out: () => {}, err: () => {} };
    try {
      assert.equal(await backup.main([], io), 64);
      assert.equal(await backup.main(['--restore', 'x'], io), 64, '--restore without --dest is usage');
      assert.equal(await backup.main(['--verify', '--status'], io), 64, 'a flag cannot be consumed as a value');
      assert.equal(await backup.main(['--verify', path.join(base, 'nope')], io), 1, 'unverifiable snapshot exits 1');
      assert.equal(await backup.main(['--create', '--out', path.join(base, 'b')], io), 0);
      assert.equal(await backup.main(['--status', '--out', path.join(base, 'b')], io), 0);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('release-gate fixes: .env loading, manifest name hygiene, arg validation (2026-12-21)', () => {
  it('loadDotEnv loads MYTHOS_VAULT_ROOT from a .env file so the CLI targets the configured vault', () => {
    const base = tmpBase();
    const realVault = path.join(base, 'realvault');
    fs.mkdirSync(realVault);
    const envFile = path.join(base, 'test.env');
    fs.writeFileSync(envFile, `MYTHOS_VAULT_ROOT=${realVault}\n`);
    const prev = process.env.MYTHOS_VAULT_ROOT;
    delete process.env.MYTHOS_VAULT_ROOT;
    try {
      assert.equal(backup.loadDotEnv(envFile), true);
      assert.equal(backup.resolveVaultRoot(), path.resolve(realVault),
        'a MYTHOS_VAULT_ROOT set only in .env must be the vault the CLI backs up');
    } finally {
      if (prev === undefined) delete process.env.MYTHOS_VAULT_ROOT; else process.env.MYTHOS_VAULT_ROOT = prev;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('assertSafeRelPath rejects Windows device names and trailing dot/space segments', () => {
    for (const bad of ['CON', 'sub/AUX.txt', 'a/nul', 'COM1', 'lpt9.log', 'a/b.', 'a/b ', 'dir./x']) {
      assert.throws(() => backup.assertSafeRelPath(bad), /unsafe manifest path/, bad);
    }
    for (const ok of ['Notes/a.md', 'Episodic/2026-12-20.json', 'a/console.txt', 'a/com10.txt']) {
      assert.equal(backup.assertSafeRelPath(ok), ok);
    }
  });

  it('main rejects stray positional arguments with usage exit 64', async () => {
    const out = []; const err = [];
    const code = await backup.main(['--status', 'extra'], { out: (s) => out.push(s), err: (s) => err.push(s) });
    assert.equal(code, 64);
    assert.match(err.join(' '), /unexpected argument: extra/);
    assert.equal(out.length, 0);
  });

  it('--status prints the resolved vaultRoot beside backupRoot', async () => {
    const base = tmpBase();
    const prev = process.env.MYTHOS_VAULT_ROOT;
    process.env.MYTHOS_VAULT_ROOT = base;
    const out = [];
    try {
      const code = await backup.main(['--status', '--out', path.join(base, 'out')], { out: (s) => out.push(s), err: () => {} });
      assert.equal(code, 0);
      assert.equal(JSON.parse(out[0]).vaultRoot, path.resolve(base));
    } finally {
      if (prev === undefined) delete process.env.MYTHOS_VAULT_ROOT; else process.env.MYTHOS_VAULT_ROOT = prev;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
