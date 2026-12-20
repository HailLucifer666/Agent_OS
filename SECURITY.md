# Security Policy

MYTHOS is a local-first assistant that can run tools with real side effects
on the machine it's installed on (files, apps, the browser, calendar/email
integrations). Please report vulnerabilities privately rather than opening a
public issue.

## Reporting a vulnerability

Use **GitHub's private vulnerability reporting** for this repository:
"Security" tab → "Report a vulnerability". This opens a private advisory
that only the maintainer and you can see, and lets you attach a PoC without
exposing it before a fix ships.

GitHub private vulnerability reporting is the published private channel. If
that form is unavailable to you, open a minimal public issue asking the
maintainer for a private channel — do not put vulnerability details in it.

There is no bug-bounty program. We do ask that you give us a reasonable
window to ship a fix before any public disclosure.

## What's actually in scope

- Anything that lets a remote party reach the tool surface without the
  bearer token (see "Network access" below).
- Anything that lets a web page — any site open in a browser on this machine —
  drive the local API (see "Local access" below).
- Injection (prompt, command, SQL-shaped, path) reachable through any
  effector or adapter.
- Secrets/credentials leaking into logs, audit trails, or model context.
- Supply-chain issues in `package.json` dependencies (see also
  `.github/dependabot.yml`).

Denial-of-service against your own machine from your own misconfiguration
(e.g. running with `MYTHOS_DRY_RUN` off and a very permissive
`AUTONOMOUS_MAX_TIER`) is a config/docs issue, not a vulnerability — but tell
us anyway if the defaults are unsafe.

## Current security posture (so a report can reference the real design)

- **Network surface**: `MYTHOS_AUTH_TOKEN` gates every HTTP/WS request once
  the server binds to anything other than loopback. Boot **refuses to start**
  if `MYTHOS_BIND` is non-loopback and no token is set — this is enforced in
  `mythos/server/index.js`, not just documented, so an unauthenticated
  non-loopback bind is not a runtime state that can happen silently.
- **Local access**: there is no PIN. It was removed on 2026-09-23 — MYTHOS is
  a single-user desktop app and opens straight into the HUD. On a loopback
  bind with no token the server trusts this machine: any local process can
  call the API, which is the deliberate trade. What it refuses is a web page:
  a request carrying a foreign `Origin`, or a browser `Sec-Fetch-Site` other
  than `same-origin`/`none`, is rejected before any handler runs
  (`mythos/src/core/server/boot-guards.js`), and a DNS-rebound hostname is
  rejected by the Host check (BUG-337).
- **Remote browsers** (token configured): signing in exchanges the token for a
  random session id; the server stores only its SHA-256 and a fingerprint of
  the token, outside the vault, and the cookie never carries the token
  (`mythos/server/auth-sessions.js`, BUG-444). Sessions expire after 30 days,
  one browser can sign out alone, and rotating the token ends all of them.
- **Secrets**: every provider key is BYO, lives in `mythos/.env`
  (gitignored), and is documented — with no hardcoded default — in
  `mythos/.env.example`. There is no first-party key baked into the repo to
  leak.
- **Autonomy gating**: every tool call passes through a tiered leash
  (`mythos/src/core/leash/index.js`) before it can execute; T3/T4 actions
  require operator confirmation and are audited even when denied. Credential
  patterns in tool arguments are scanned and blocked before any T3/T4
  effector runs.

## Update integrity (unsigned Windows builds — accepted risk)

Windows builds are not code-signed today: `build.win.forceCodeSigning` is
`false` and the packaged `app-update.yml` carries no `publisherName`, so
`electron-updater`'s `NsisUpdater.verifySignature()` returns `null` — the
signature check is **skipped, not failed**. What still protects an in-app
update is the sha512 digest in `latest.yml`, fetched from this repository's
GitHub Releases over HTTPS for the default feed — setting `MYTHOS_UPDATE_URL`
repoints the updater at another host, which then supplies both the installer
and its hash: the sha512 proves the download matches that host's `latest.yml`,
not who published it, so only point it at a feed you trust. What it
does not protect against is anyone able to publish a release here — that
account can serve a validly-hashed installer. The risk is accepted until a
Windows code-signing certificate is budgeted (see `CONTRIBUTING.md`,
"Building the desktop installer"); signing is the control that closes it.
`autoUpdater.autoDownload` is `true` (operator decision 2026-08-11), an update
never installs on quit (`autoInstallOnAppQuit = false`) or without the
operator's click, and `MYTHOS_AUTO_UPDATE=off` disables update checks.

## Supported versions

This project does not yet cut numbered releases; security fixes land on
`main`. Track the commit history for fixes if you're pinned to an older
checkout.
