'use strict';

// scripts/vault-backup.js — snapshot, verify and restore the MYTHOS vault.
//
// Issue #227: all persistent memory stores (Episodic, Semantic, Identity, Audit,
// Goals, Kanban, Engagements, Checkpoints, Notes, Documents …) live as plain
// files under the vault root, and until now nothing in the repo could take a
// verified copy of it or prove a copy was restorable. Deployment platforms may
// snapshot a disk (Render does, daily, 7-day retention), but a snapshot you
// have never restored is a hope; this tool makes the local half testable —
// create, verify, restore to a fresh directory, verify again — and gives the
// restore drill a command.
//
// NOTE: the vault root is NOT the whole state. The operator settings file
// (config.json) is resolved by src/core/config/settings-store.js as
// `<vaultRoot>/../config.json` — a SIBLING of the vault, outside this snapshot.
// Preserve/restore it separately (see docs/OPERATIONS-BACKUP-AND-MONITORING.md).
//
// CONTRACT
//   node scripts/vault-backup.js --create [--out <dir>]
//   node scripts/vault-backup.js --verify <snapshotDir>
//   node scripts/vault-backup.js --restore <snapshotDir> --dest <dir> [--force]
//   node scripts/vault-backup.js --status [--out <dir>]
//
//   --create   Mirrors the vault (every regular file; `.git/` is skipped, symlinks
//              are refused) into <out>/vault-<UTC stamp>/ and writes manifest.json
//              (schemaVersion 1, every relative file path, size and sha256). The
//              copy is re-read against the manifest BEFORE the snapshot directory
//              is renamed into place: a snapshot that cannot be verified is
//              deleted and the command exits 1. The backup root may not be the
//              vault, inside it, or a parent of it.
//   --verify   Re-reads every manifest entry, checks size + sha256, and fails on
//              a missing file, a mismatch, an unexpected extra file, or an
//              unsafe manifest path (absolute, "..", backslash, ":"). Exits 0/1.
//   --restore  Verifies the snapshot, then copies it into <dest>. <dest> must be
//              new or empty unless --force is passed (a restore never silently
//              overlays live data). Restoring through a symbolic link in the
//              destination is refused. --force OVERLAYS the manifest files onto
//              the existing tree: extra files already in <dest> stay (a forced
//              restore is not snapshot-exact) and the post-restore verification
//              covers the manifest files only. The RESTORED tree is hashed
//              against the manifest; a mismatch exits 1.
//   --status   Prints the newest snapshot found under <out> (or none).
//
// PATH RESOLUTION — portable, no absolute defaults:
//   vault root  : MYTHOS_VAULT_ROOT (process env, or mythos/.env loaded by
//                 main() the same way src/main.js loads it), else <mythos>/vault.
//                 NOTE: the packaged Electron app keeps its vault at
//                 <userData>/vault (%APPDATA%/MYTHOS/vault on Windows), which is
//                 NOT <mythos>/vault — set MYTHOS_VAULT_ROOT (env or mythos/.env)
//                 to that path before backing up a desktop install. The CLI
//                 prints the vault it resolved.
//   backup root : --out, else MYTHOS_BACKUP_ROOT, else a sibling of the vault
//                 named mythos-backups (on Render with /data/vault mounted that
//                 is /data/mythos-backups — the same disk, so read the runbook:
//                 copy snapshots off the disk for disaster recovery; Render's
//                 own daily disk snapshots cover disk loss).
//
// The manifest never records an absolute path (open-source portability: a
// snapshot must restore on another machine and must not leak a home directory).
//
// Exported for tests: createBackup, verifySnapshot, restoreSnapshot, statusBackup,
// resolveVaultRoot, resolveBackupRoot, assertSafeRelPath, snapshotStamp, parseArgs, main.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MYTHOS_DIR = path.resolve(__dirname, '..');
const MANIFEST_NAME = 'manifest.json';
const SCHEMA_VERSION = 1;
const USAGE = 'usage: node scripts/vault-backup.js --create [--out <dir>] | --verify <snapshotDir> | --restore <snapshotDir> --dest <dir> [--force] | --status [--out <dir>]';

// Load mythos/.env (if present) the same way src/main.js does: absolute path
// anchored to this file, missing/unreadable file ignored, and an existing
// process.env value wins over the file. Without this, MYTHOS_VAULT_ROOT set
// only in mythos/.env was ignored and the CLI silently operated on the wrong
// directory (release-gate HIGH, 2026-12-21).
function loadDotEnv(envFile = path.join(MYTHOS_DIR, '.env')) {
  try {
    if (typeof process.loadEnvFile === 'function') process.loadEnvFile(envFile);
    return true;
  } catch (_) { return false; }
}

function resolveVaultRoot() {
  const explicit = process.env.MYTHOS_VAULT_ROOT;
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  return path.join(MYTHOS_DIR, 'vault');
}

function resolveBackupRoot(outArg) {
  if (outArg && String(outArg).trim()) return path.resolve(String(outArg).trim());
  const explicit = process.env.MYTHOS_BACKUP_ROOT;
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  return path.join(path.dirname(resolveVaultRoot()), 'mythos-backups');
}

function snapshotStamp(date) {
  // 2026-12-20T13:45:30.123Z -> 20261220T134530Z (lexicographically sortable)
  return date.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
}

// True when child is parent itself or lies anywhere beneath it.
function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertSafeRelPath(rel) {
  if (typeof rel !== 'string' || rel === '') throw new Error('unsafe manifest path: empty');
  if (rel.includes('\\') || rel.includes('\0')) throw new Error(`unsafe manifest path: ${JSON.stringify(rel)}`);
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw new Error(`unsafe manifest path: ${JSON.stringify(rel)}`);
  const parts = rel.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new Error(`unsafe manifest path: ${JSON.stringify(rel)}`);
    // ":" is a Windows alternate-data-stream separator inside a name.
    if (part.includes(':')) throw new Error(`unsafe manifest path: ${JSON.stringify(rel)}`);
    // Win32 aliases device names (CON, NUL, COM1…) and silently strips trailing
    // dots/spaces, so a crafted manifest could alias a path on restore.
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part) || /[. ]$/.test(part)) {
      throw new Error(`unsafe manifest path: ${JSON.stringify(rel)}`);
    }
  }
  return rel;
}

// Walk every regular file under root. A symlink is refused, never followed:
// a backup must not pull in content from outside the vault, and a restore must
// not recreate links to paths that may not exist on the restored machine.
// `.git` is skipped: vault-sync.js may make the vault a git repo whose config
// can hold a tokenized remote URL, and history does not belong in a state copy.
function listFiles(root) {
  const out = [];
  function walk(dir, relBase) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.name === '.git') continue;
      if (entry.isSymbolicLink()) throw new Error(`refusing to back up symbolic link: ${rel}`);
      if (entry.isDirectory()) { walk(full, rel); continue; }
      if (entry.isFile()) { out.push(rel); continue; }
      throw new Error(`refusing unexpected filesystem entry: ${rel}`);
    }
  }
  walk(root, '');
  return out;
}

function hashFile(fullPath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(fullPath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function buildManifest(root) {
  const files = [];
  let totalBytes = 0;
  for (const rel of listFiles(root)) {
    assertSafeRelPath(rel);
    const full = path.join(root, ...rel.split('/'));
    const size = fs.statSync(full).size;
    files.push({ path: rel, bytes: size, sha256: await hashFile(full) });
    totalBytes += size;
  }
  return { schemaVersion: SCHEMA_VERSION, createdAt: new Date().toISOString(), fileCount: files.length, totalBytes, files };
}

async function verifySnapshot(snapshotDir) {
  const problems = [];
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, MANIFEST_NAME), 'utf8'));
  } catch (err) {
    return { ok: false, snapshot: snapshotDir, fileCount: 0, totalBytes: 0, problems: [`manifest unreadable: ${err.message}`] };
  }
  if (!manifest || manifest.schemaVersion !== SCHEMA_VERSION || !Array.isArray(manifest.files)) {
    return { ok: false, snapshot: snapshotDir, fileCount: 0, totalBytes: 0, problems: [`manifest schemaVersion ${manifest && manifest.schemaVersion} is not ${SCHEMA_VERSION}`] };
  }
  const seen = new Set();
  let totalBytes = 0;
  for (const entry of manifest.files) {
    let rel;
    try { rel = assertSafeRelPath(entry.path); } catch (err) { problems.push(err.message); continue; }
    if (seen.has(rel)) { problems.push(`duplicate manifest entry: ${rel}`); continue; }
    seen.add(rel);
    const full = path.join(snapshotDir, ...rel.split('/'));
    let stat;
    try { stat = fs.lstatSync(full); } catch (_) { problems.push(`missing file: ${rel}`); continue; }
    if (!stat.isFile()) { problems.push(`not a regular file: ${rel}`); continue; }
    if (stat.size !== entry.bytes) { problems.push(`size mismatch: ${rel} (manifest ${entry.bytes}, disk ${stat.size})`); continue; }
    let actual;
    try { actual = await hashFile(full); } catch (err) { problems.push(`unreadable file: ${rel} (${err.message})`); continue; }
    if (actual !== entry.sha256) { problems.push(`sha256 mismatch: ${rel}`); continue; }
    totalBytes += entry.bytes;
  }
  // Extra files are a failure too: a snapshot directory must be exactly what
  // its manifest describes, or "verified" would not mean anything about what
  // a restore would copy.
  let onDisk = [];
  try { onDisk = listFiles(snapshotDir).filter((rel) => rel !== MANIFEST_NAME); } catch (err) { problems.push(err.message); }
  for (const rel of onDisk) {
    if (!seen.has(rel)) problems.push(`unexpected file not in manifest: ${rel}`);
  }
  return { ok: problems.length === 0, snapshot: snapshotDir, fileCount: manifest.files.length, totalBytes, problems };
}

async function createBackup(opts = {}) {
  const vaultRoot = path.resolve(opts.vaultRoot || resolveVaultRoot());
  const backupRoot = path.resolve(opts.backupRoot || resolveBackupRoot(opts.out));
  if (!fs.existsSync(vaultRoot) || !fs.statSync(vaultRoot).isDirectory()) {
    throw new Error(`vault root does not exist or is not a directory: ${vaultRoot}`);
  }
  if (isInside(vaultRoot, backupRoot) || isInside(backupRoot, vaultRoot)) {
    throw new Error('backup root must not be the vault root itself, inside it, or a parent of it');
  }
  fs.mkdirSync(backupRoot, { recursive: true });
  const now = opts.now instanceof Date ? opts.now : new Date();
  let name = `vault-${snapshotStamp(now)}`;
  // Two backups in the same second must not overwrite each other.
  let snapshotDir = path.join(backupRoot, name);
  for (let i = 1; fs.existsSync(snapshotDir); i += 1) {
    name = `vault-${snapshotStamp(now)}-${i}`;
    snapshotDir = path.join(backupRoot, name);
  }
  const tmpDir = `${snapshotDir}.tmp-${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const manifest = await buildManifest(vaultRoot);
    for (const entry of manifest.files) {
      const src = path.join(vaultRoot, ...entry.path.split('/'));
      const dst = path.join(tmpDir, ...entry.path.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    fs.writeFileSync(path.join(tmpDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n');
    // Restore verification happens at backup time: the copied bytes are hashed
    // from disk before the snapshot is published under its final name.
    const check = await verifySnapshot(tmpDir);
    if (!check.ok) throw new Error(`backup verification failed: ${check.problems.join('; ')}`);
    fs.renameSync(tmpDir, snapshotDir);
    return { snapshotDir, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes, verified: true };
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* best-effort */ }
    throw err;
  }
}

// Refuse to copy through anything that is not a regular file/directory path:
// a force-restore over a destination containing a symlink could otherwise
// write outside <dest> (copyFileSync follows a symlinked target/directory).
function assertNoSymlinkComponents(destRoot, rel) {
  let current = destRoot;
  let rootStat;
  try { rootStat = fs.lstatSync(current); } catch (_) { return; }
  if (rootStat.isSymbolicLink()) throw new Error(`refusing to restore through a symbolic link: ${destRoot}`);
  if (!rootStat.isDirectory()) throw new Error(`restore destination is not a directory: ${destRoot}`);
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = fs.lstatSync(current); } catch (_) { return; } // rest does not exist yet
    if (stat.isSymbolicLink()) throw new Error(`refusing to restore through a symbolic link in destination: ${rel}`);
    const isLast = i === parts.length - 1;
    if (!isLast && !stat.isDirectory()) throw new Error(`restore destination component is not a directory: ${rel}`);
    if (isLast && !stat.isFile()) throw new Error(`restore destination target is not a regular file: ${rel}`);
  }
}

async function restoreSnapshot(opts = {}) {
  const snapshotDir = path.resolve(opts.snapshotDir || '');
  const dest = path.resolve(opts.dest || '');
  if (!opts.snapshotDir || !opts.dest) throw new Error('restore needs --snapshot and --dest');
  if (isInside(snapshotDir, dest)) {
    throw new Error('restore destination must not be inside the snapshot directory');
  }
  const check = await verifySnapshot(snapshotDir);
  if (!check.ok) {
    const err = new Error(`snapshot verification failed: ${check.problems.join('; ')}`);
    err.problems = check.problems;
    throw err;
  }
  if (fs.existsSync(dest)) {
    const destStat = fs.lstatSync(dest);
    if (destStat.isSymbolicLink()) throw new Error(`refusing to restore through a symbolic link: ${dest}`);
    if (!destStat.isDirectory()) throw new Error(`restore destination exists and is not a directory: ${dest}`);
    const nonEmpty = fs.readdirSync(dest).length > 0;
    if (nonEmpty && !opts.force) {
      throw new Error(`restore destination is not empty: ${dest} (pass --force to overlay)`);
    }
  } else {
    fs.mkdirSync(dest, { recursive: true });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, MANIFEST_NAME), 'utf8'));
  for (const entry of manifest.files) {
    const rel = assertSafeRelPath(entry.path);
    assertNoSymlinkComponents(dest, rel);
    const src = path.join(snapshotDir, ...rel.split('/'));
    const dst = path.join(dest, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  // Verify the RESTORED tree, not only the source: a restore that silently
  // wrote a truncated file would otherwise be reported as success.
  const restored = [];
  for (const entry of manifest.files) {
    const rel = assertSafeRelPath(entry.path);
    const dst = path.join(dest, ...rel.split('/'));
    const size = fs.statSync(dst).size;
    const sha = await hashFile(dst);
    if (size !== entry.bytes || sha !== entry.sha256) restored.push(rel);
  }
  if (restored.length > 0) throw new Error(`restored file verification failed: ${restored.join(', ')}`);
  return { dest, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes, verified: true, overlayed: !!opts.force };
}

function snapshotSortKey(name) {
  const m = /^vault-(\d{8}T\d{6}Z)(?:-(\d+))?$/.exec(name);
  return m ? [m[1], Number(m[2] || 0)] : [name, 0];
}

function statusBackup(opts = {}) {
  const backupRoot = path.resolve(opts.backupRoot || resolveBackupRoot(opts.out));
  if (!fs.existsSync(backupRoot)) return { backupRoot, exists: false, latest: null, snapshots: [] };
  const snapshots = fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^vault-\d{8}T\d{6}Z(-\d+)?$/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => {
      const ka = snapshotSortKey(a); const kb = snapshotSortKey(b);
      if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1;
      return ka[1] - kb[1];
    });
  const latest = snapshots.length ? path.join(backupRoot, snapshots[snapshots.length - 1]) : null;
  return { backupRoot, exists: true, latest, snapshots };
}

function parseArgs(argv) {
  const args = { _: [] };
  const need = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || String(v).startsWith('--')) { args.error = `missing value for ${flag}`; return null; }
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--create') args.create = true;
    else if (a === '--verify') { const v = need(i, a); if (v == null) break; args.verify = v; i += 1; }
    else if (a === '--restore') { const v = need(i, a); if (v == null) break; args.restore = v; i += 1; }
    else if (a === '--dest') { const v = need(i, a); if (v == null) break; args.dest = v; i += 1; }
    else if (a === '--out') { const v = need(i, a); if (v == null) break; args.out = v; i += 1; }
    else if (a === '--status') args.status = true;
    else if (a === '--force') args.force = true;
    else args._.push(a);
  }
  return args;
}

async function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') }) {
  loadDotEnv();
  const args = parseArgs(argv);
  if (args.error) { io.err(`${args.error}\n${USAGE}`); return 64; }
  if (args._ && args._.length > 0) { io.err(`unexpected argument: ${args._[0]}\n${USAGE}`); return 64; }
  const commands = [args.create, args.verify, args.restore, args.status].filter(Boolean).length;
  if (commands !== 1) { io.err(USAGE); return 64; }
  if (args.restore && !args.dest) { io.err(`--restore requires --dest\n${USAGE}`); return 64; }
  try {
    if (args.create) {
      const result = await createBackup({ out: args.out, vaultRoot: resolveVaultRoot() });
      io.out(JSON.stringify({ ok: true, action: 'create', vaultRoot: resolveVaultRoot(), ...result }));
      return 0;
    }
    if (args.verify) {
      const result = await verifySnapshot(path.resolve(args.verify));
      io.out(JSON.stringify({ action: 'verify', ...result }));
      return result.ok ? 0 : 1;
    }
    if (args.restore) {
      const result = await restoreSnapshot({ snapshotDir: args.restore, dest: args.dest, force: !!args.force });
      io.out(JSON.stringify({ ok: true, action: 'restore', ...result }));
      return 0;
    }
    if (args.status) {
      const result = statusBackup({ out: args.out });
      io.out(JSON.stringify({ action: 'status', vaultRoot: resolveVaultRoot(), ...result }));
      return 0;
    }
    io.err(USAGE);
    return 64;
  } catch (err) {
    io.err(JSON.stringify({ ok: false, error: err.message, problems: err.problems || undefined }));
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = {
  createBackup, verifySnapshot, restoreSnapshot, statusBackup,
  resolveVaultRoot, resolveBackupRoot, assertSafeRelPath, snapshotStamp, parseArgs, main,
  isInside, assertNoSymlinkComponents, snapshotSortKey, loadDotEnv,
};
