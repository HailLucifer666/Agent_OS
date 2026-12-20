# Operations — vault backup, restore drill, health monitoring

Covers issue #227. Every persistent store in MYTHOS lives as plain files under
the vault root (`MYTHOS_VAULT_ROOT`, default `mythos/vault`): `Episodic/`,
`Semantic/`, `Identity/`, `Audit/`, `Checkpoints/`, `Documents/`, `Lessons/`,
`Engagements/`, plus `Goals.json`, `Kanban.json` and `Notes/`. There is no
database. That makes backup a file-copy problem — and makes a copy you have
never restored worth nothing.

## 1. Backup

Three layers, cheapest to strongest:

1. **Render's automatic disk snapshots (deployed service).** Render snapshots
   the persistent disk at `/data` automatically once every 24 hours, keeps
   seven days, encrypted at rest. Restore from the service's Disk page — this
   replaces the whole disk and discards later writes, so use it for disk loss or
   corruption, not to undo one bad turn. Render does not expose disk snapshot
   configuration in `render.yaml` (verified against Render's disk docs,
   2026-12-20).
2. **Local verified snapshot (`scripts/vault-backup.js`).**

   ```
   node scripts/vault-backup.js --create --out <backup-dir>
   node scripts/vault-backup.js --verify <backup-dir>/vault-<stamp>
   node scripts/vault-backup.js --restore <backup-dir>/vault-<stamp> --dest <fresh-dir>
   node scripts/vault-backup.js --status --out <backup-dir>
   ```

   `--create` copies the whole vault into `vault-<UTC stamp>/`, writes
   `manifest.json` (schemaVersion 1: every relative path, byte size, sha256),
   then re-reads and hashes the copy before publishing the snapshot directory —
   an unverifiable snapshot is deleted and the command exits 1. `--verify`
   re-checks size and sha256 and fails on a missing file, a mismatch, an extra
   file not in the manifest, or an unsafe manifest path (absolute, `..`,
   backslash). `--restore` verifies the snapshot first, refuses a non-empty
   destination unless `--force` is given, copies, then hashes the restored tree
   against the manifest. The manifest holds no absolute path, so a snapshot
   restores on another machine.
   Default backup root is a sibling of the vault named `mythos-backups`
   (`MYTHOS_BACKUP_ROOT` overrides). On Render with `MYTHOS_VAULT_ROOT=/data/vault`
   that default is the SAME disk (`/data/mythos-backups`) — useful against a
   bad write, not against losing the disk. Copy snapshots off the disk for that.
3. **Off-machine mirror (`scripts/vault-sync.js`, opt-in).** Nothing runs until
   the operator runs `--init` themselves; then the vault is a git repo whose
   remote is a PRIVATE repository (`MYTHOS_VAULT_REPO`), pulled on boot and
   pushed on quit. Publishes nothing by default because the code repo is public
   and the vault holds conversation history.

### Restore drill (run it; do not trust an untested copy)

1. `node scripts/vault-backup.js --create --out <dir>`
2. `node scripts/vault-backup.js --verify <snapshot>`
3. `node scripts/vault-backup.js --restore <snapshot> --dest <fresh-dir>`
4. Boot MYTHOS against the restored copy: set `MYTHOS_VAULT_ROOT=<fresh-dir>`
   (isolated vault; never point it at the live vault), start the server, check
   `GET /health` returns `{ok:true}`, and confirm memory/goals/engagements show
   the restored records.
5. Delete `<fresh-dir>`.

The automated twin of this drill is `test/vault-backup-restore.test.js`: it
writes real records through the real memory stores, snapshots, deletes the
original, restores into a fresh directory and loads the restored vault through
the real memory facade.

## 2. Health monitoring and alerting

`GET /health` (mounted at the root, outside the `/api` auth gate) answers
`{ok, uptime, authRequired}`; Render uses it as `healthCheckPath`. The external
monitor is `scripts/health-monitor.js`:

```
node scripts/health-monitor.js --once
node scripts/health-monitor.js --interval 60
```

Each tick it probes `/health` (`MYTHOS_HEALTH_URL`, default
`http://127.0.0.1:${MYTHOS_PORT || 4478}/health`), reads filesystem usage of the
volume holding the vault (`MYTHOS_VAULT_ROOT`), and prints one JSON line:
`{ts, ok, classification, exitCode, health:{ok,status,error,uptime,authRequired},
disk:{usedPct,usedBytes,totalBytes,freeBytes,status}, alerts:[...]}`. Send that
line to the platform's log/metrics pipeline as a minimal metrics summary; there
is no `/metrics` HTTP route (the server file-size ratchet is frozen and an
external probe works even when the server is the thing that is down).

Thresholds and alerting (env, optional):

- `MYTHOS_DISK_WARN_PCT` default `80` → `disk-warn` alert (warning)
- `MYTHOS_DISK_CRIT_PCT` default `90` → `disk-critical` alert (critical)
- `MYTHOS_ALERT_WEBHOOK_URL` → receives a generic JSON POST
  `{text, alerts, ts, health, disk}` when alerts fire (Slack/Discord/ops
  webhook compatible shape). In `--interval` mode the webhook fires on state
  changes (the first unhealthy tick and any change of the alert key set), not
  every tick; the JSON line still prints every tick.

Alert kinds: `health-unhealthy` (unreachable, non-200, or body not `{ok:true}`),
`vault-missing`, `disk-critical`, `disk-warn`, `disk-unknown`, `disk-unreadable`.

Exit codes (`--once`): `0` healthy, `2` warning only, `1` critical, `64` usage.
Run `--once` from a platform cron/scheduler and alert on any non-zero exit, or
keep `--interval` running next to the service.

Internal anomalies continue to emit `health.anomaly` bus events and structured
`logger` lines (stdout JSON) — those are in-process events, not an external
probe; the server's boot path already warns `vault.ephemeral` when a container
has no mounted persistent vault.

## 3. Container runtime (non-root)

The Docker image runs as the unprivileged `node` user (uid 1000). On Render the
persistent disk mounted at `/data` holds both the vault (`/data/vault`) and the
settings file written beside it (`/data/config.json`, from
`src/core/config/settings-store.js`) — that mount must be writable by uid 1000.
The image creates and chowns `/app`, `/app/vault`, `/data` and `/data/vault`
(covering a bare `docker run` with no volume); ownership of a platform-mounted
volume is set by the platform, not the image. The container `HEALTHCHECK`
probes `/health` on `MYTHOS_PORT || PORT || 4478`, mirroring `src/main.js`.

## 4. Known limits

- Disk usage percentage is read from the volume holding the vault root path;
  if the vault root does not exist the monitor reports `vault-missing`
  (critical) rather than guessing a parent path.
- `vault-backup.js` refuses symlinks and copies regular files only; a socket,
  FIFO or device file inside the vault fails the backup loudly.
- Snapshots are full copies, not incremental; prune old snapshots yourself
  (they are plain directories under the backup root).
