# Gap analysis — 2026-09-02

Scope: read-only full-repo gap audit at `0aeae67` (main, clean tree). Six parallel
passes: plan-parity, core architecture, security, HUD UI/a11y, test-truth/CI,
developer experience (the DX pass run directly after its subagent was rate-limited).
Companion to `GAP-ANALYSIS-2026-08-24.md` (that report's Sprint-1 items are
re-checked at HEAD in §6). No fixes applied in this pass — /fix-team god-mode rule:
zero unverified fixes. This file is intentionally NOT committed yet: the pre-commit
gate is currently red (§2.1) and committing would require bypassing it.

Suite state on this machine at audit time: 6947 tests / 6941 pass / **4 fail** /
2 skipped — and node_modules drifts from the lockfile (§2.1), so at least part of
the red is machine-local, not repo regression. Resolve before trusting any count.

---

## 1. Where the build actually is (plan parity)

Merged-order steps 0–6 ticked (ADB bridge most recent). Unchecked:

- **6.5** Licensing gate — only T3 left: ownership of CC BY-NC-SA wake-word weights
  in a sold product (lawyer's call, blocks shipping not building). BUT see §2.2:
  the project has **no top-level LICENSE at all**, which no plan document lists.
- **6.6** Wider third-party licence audit — mechanical half done; two operator
  items left (gesture_recognizer.task licence, provider ToS resale).
- **7** Electron shell+installer — code-complete, all 6 slices; needs one operator
  Electron sitting + clean-path install verification.
- **8** Upstream synthesis — planning only; 16 unchecked sub-boxes (8A.1–8F.4).
- Stray unchecked: Task 8 step 4 (schtasks access denied), Task 9 step 5 / Task 10
  step 9 (no physical phone), persona "judge by ear", wake-word→audio p50.

Latest RESUME HERE (2026-08-22): W6 closed; build quality was a prompt gap, not an
engine gap (responsive clause 2/9→8/9, STT hints 4/8→8/8). Open operator action:
re-run `scripts/verify-stt-hints.js` against a real recording before deciding the
dual-path (dictation vs Live) voice question.

Seam drift (V2 spine §4): the frozen table is 21 rows (not the lore'd 23 — spine
:1538 already corrects this). Line numbers drifted ~2x everywhere (server/index.js
is now 4680 lines) but the contracts hold; persona dials match at :52; the persona
compose seam structurally changed via the sanctioned persona-unclamp step. This is
maintenance debt on a frozen doc, not breakage.

Open bugs (BUGS.md, 239 entries, ~9 genuinely open — counts themselves suspect per
BUG-394, the register-parser misattribution): BUG-275 (S1 honesty: fabricates
leaderboard facts), BUG-356 (S2, LIVE-RUN blocker), BUG-358 (S2: skills layer never
fired, 0/3065 skillRefs), BUG-348 (SMTC single-session), BUG-351 (Aether proxy
rebind), BUG-354 (cua timeout shape), BUG-274-T3, BUG-394 itself; plus
fixed-not-live-verified: BUG-322/357/359, coded: BUG-384/385.

Roadmap drift: ~30 of 57 items open, 9 MAJOR (D-01 reopened, D-06, D-08, D-19
partial, D-20, D-22, D-31, D-40, D-42). Highest leverage: **D-06 bus middleware
unwired** (load-bearing for audit + watchdog), **D-19 audit-writer has no
recall/get**.

Debt markers: src/ and test/ are at 0 TODO/FIXME/HACK — extraordinary; adapters
have 3. The only deliberate-debt note is voice-agent.js:829-860 (partial-success
turns depend on the model admitting the failed half).

## 2. Gap register (prioritized, deduplicated across passes)

### P1 — blocking

**2.1 Red suite vs green docs, with node_modules drift as a confound.**
`node scripts/sync-test-count.js --check` exits 1: ROADMAP's committed block says
6947/6947/0/0; measured 6947/6941/4/2 (deterministic across port-overridden runs:
file-ops disk readback, BUG-382 sandbox groups, electron-builder schema
validation, Express 5 invariants). Verified confound: installed express is
**4.22.2** while the lockfile pins **5.2.1**, and electron-builder **25.1.8** is
installed but absent from both package.json and the lockfile — i.e. this
node_modules was not produced by this lockfile. At least two of the four failures
are explained by that drift. **Action order: `npm ci`, rerun, THEN judge the
residue** — do not fix tests against drifted dependencies. Nothing can commit
(the hook gates fail>0 + `--check`) until this is resolved; last ROADMAP sync
commit was 2026-08-31, so the failures post-date it or the hook was skipped.

**2.2 No LICENSE file anywhere in the repo.** Root and mythos/ have
THIRD_PARTY_NOTICES.md (which correctly records edge-tts LGPLv3 BYO and the
openWakeWord weights CC BY-NC-SA, plus a new Kokoro LGPLv3 binary exposure), but
no licence for MYTHOS itself. The project self-describes as open-source AND has
confirmed sell intent — with no licence the default is "all rights reserved":
nobody can legally run, clone, or redistribute it, and the 6.5 gate can't
function because there is nothing to gate. Not in any plan document's list.
Mechanical once the operator picks a licence (a decision, not a code task).

### P2 — should fix

**2.3 `launch_app` generic arm launches any executable, Tier-2 auto-allow.**
ps-automation.ps1:940 falls through to `Start-Process -FilePath $name` with no
allowlist (KnownApps/registry lookup is constrained; the generic arm is not).
The tool description says "app NAME only" (from-pc.js:1487) but nothing enforces
it; leash tiers.js:148 makes it auto-allow. External webpages can't reach it
(Host guard + token), but the LLM tool loop can — the repo's own documented
prompt-injection threat. Add an executable allowlist or a path-prefix constraint
on the generic arm.

**2.4 HUD full-`innerHTML` re-render on poll ticks.** pipeline.js:204-209 +
:310 (2.5s), engagements.js:601-620, kanban.js:312, plus audit.js:28,
forge.js:82, tokens.js:133/153/186. Destroys keyboard focus and scroll position
mid-interaction on live views — the exact regression `keyedList` was built to
prevent; these views never adopted it. For an always-on HUD this is a recurring
usability defect, not a cosmetic one.

**2.5 ps-automation.ps1 (5,818 lines) has zero runtime execution tests.** 33 test
files reference it; 21 do source-shape assertions (the UTF-8 block,
`Await-WinRTOperation`, `$TargetPid`, `click_at`, command-id echo ARE pinned);
only 5 spawn PowerShell and never the actual .ps1 daemon. Protocol/handshake
regressions are caught only live. BUG-037's history says this file is the one
concurrent sessions keep breaking.

**2.6 Gate activation is tribal knowledge.** `git config core.hooksPath
.githooks` appears only in AGENTS.md (:175) — not in README. A fresh clone
skipping that one-liner commits with zero local gates. Same for the
MYTHOS_PORT/EDGE_TTS_PORT override instructions for running the suite beside a
live instance, and `npm run doctor`/`npm test` are undocumented in README.

**2.7 God files persist; the 2026-08-24 size guard never landed.** Sprint-1 item
4 (file-size guard naming two exceptions) is not in the repo at HEAD.
server/index.js grew 4491→4680; from-browser.js 1620 and from-pc.js 1551 (up from
1506); live-tool-adapter.js 1439. main.js did get split (2457→1369). The god-file
class the seams exist to prevent is still growing in the effector boundary.

**2.8 Open S1/S2 bugs unowned.** BUG-275 (fabricates leaderboard facts — the
honesty-critical class), BUG-356 (LIVE-RUN blocker), BUG-358 (skills layer never
fired, 0/3065 skillRefs — a whole subsystem silently dead in production paths).

### P3 — nice-to-have

2.9 Storm guard emits one `perception.coalesced` per dropped event with hardcoded
`count:1` (bus/index.js:46-52) — subscriber rate under flood is undiminished;
contradicts the core invariant doc.
2.10 Dead/duplicated logic: `humanizeArgs` exported never-imported
(dispatch-action.js:285) with live copies in voice-agent.js:387 and
cortex/index.js:11; duplicate `require` line local-search-daemon.js:44-45.
2.11 Config bypasses: local-search-daemon's `WEB_SEARCH_LOCAL_URL` (:32,48) and
the hardcoded 9222 CDP fallback (from-browser.js:1047,1083) live outside
config/schema.js — three precedence layers for one value.
2.12 live-session.js:555,562 — GOOGLE_API_KEY read from env bypassing config and
placed in the WS URL query string; socket error messages can echo URLs.
2.13 edge-tts-server.py:72,87 — no Host/Origin check + `Access-Control-Allow-
Origin: *` on a tokenless sidecar: any website can make the operator's machine
speak (prank-class only; no fs/subprocess surface, loopback-bound).
2.14 `?token=` query-string auth (server/index.js:749) — leaks into history/logs;
WS log already truncates at `?`.
2.15 taskkill via execFile with no callback (pc-child/index.js:496-497) — failed
kills invisible.
2.16 `SELF_TIMED_TOOLS` still signal-less with no internal budget
(dispatch-action.js:52-76) — a hung scan runs unbounded (acknowledged in comment;
H1's hub-level race landed, these opt-outs remain).
2.17 settings-panel.js:43-48 — only modal without `trapFocus`/Escape handling.
2.18 kanban.js:451-459 — assemble-board 1s poll interval not registered in
render() cleanup; keeps fetching against detached DOM after close.
2.19 compose-bar.js:52 — voice button aria-label static across mic states
(class-only state changes; partially covered by #hud-status-live captions).
2.20 Browser (non-Electron) mode: three AudioContexts with no JS-side
user-gesture gating — honest suspended-state handling, but voice features start
suspended outside Electron.
2.21 npm audit: 9 vulns (7 high) all `fixAvailable:false` — DoS-class against
operator-supplied media (adm-zip via onnxruntime/transformers, sharp libvips,
image-size, exceljs/uuid). No RCE advisory in the set.
2.22 No CHANGELOG; version 0.1.0; release.yml + dependabot exist.
2.23 AEC self-bleed 0.1193 vs 0.035 floor (mic-device.js:41-45 constraints all
hardcoded true; no external/reference AEC knob) — known, policy-mitigated, T4
is the fix.

## 3. DX scorecard (evidence-based, per /devex-review rubric)

| Dimension | Score | Method | Key gaps |
|---|---|---|---|
| Getting started | 6/10 | INFERRED | .bat one-click + 4-line manual path + honest degraded boot + 25 documented .env keys = strong; but DSH (the only build engine, ~26min avoided via project-local install) has no README mention — builds fail-with-hint on a path the quickstart never introduces |
| Docs findability | 6/10 | INFERRED | README is genuinely comprehensive (capability tables, architecture, tree); targeted docs/ exist; no user-facing docs beyond README |
| Error messages | 8/10 | INFERRED | Honest degradation is systemic: status tiles per provider, install hints, five-way exit oracle — the repo's strongest DX trait |
| Config ergonomics | 7/10 | TESTED | .env.example/schema coherent; `node --check` on setup scripts passes; leaks: §2.11 bypasses, MYTHOS_PORT=0 not valid |
| Upgrade path | 4/10 | INFERRED | No CHANGELOG, 0.1.0, no migration notes |
| Dev environment | 5/10 | TESTED | CI (windows-latest, Node 22, full suite + e2e --strict) is real; but hooksPath/test-overrides/doctor/e2e all undocumented in README (§2.6) |
| Community | 5/10 | INFERRED | CONTRIBUTING.md, SECURITY.md, issue templates, CODEOWNERS, dependabot all exist — undermined by missing LICENSE (§2.2) |

TTHW estimate (basic voice loop): ~5–10 min after clone (npm install + .env +
.bat) — competitive tier, untested (INFERRED). Full capability incl. builds:
unknown/likely >10 min because DSH setup is undocumented in README — red-flag
tier for the build feature specifically. **Overall DX ≈ 6/10.**

## 4. What the audits VERIFIED as true (credit where due)

Security: no P1s anywhere. Loopback-only default bind; non-loopback refuses to
boot without a token; DNS-rebinding Host guard; timing-safe auth; WS origin
allowlist + rate limit + frame cap; CSP; every dispatch path through leash;
`shell:false` + fixed script path for the PS adapter, zero Invoke-Expression /
EncodedCommand; Electron `contextIsolation:true, nodeIntegration:false,
sandbox:true` on every window, env-injection denylist, safeStorage-encrypted
keys; run_command disabled by default with allowlist + env scrubbing.

Core: comments as institutional memory (every non-obvious decision cites its
bug); DSH degradation is genuinely honest (five-way exit oracle, no
brain.think fallback, no plausible-but-wrong path found); live-session has a
single close() kill-switch with race guards, all timers unref'd; no circular
requires in core; no process.exit in library code; dead-code spot-checks all
resolved to real consumers.

HUD: all six overhaul claims verified in code (canvas DOM mirror, three
aria-live regions with documented anti-spam, focus trap with lock-screen Escape
exceptions reasoned in-line, kanban roving tabindex + arrow nav + focus
self-healing, prefers-reduced-motion global kill-switch + rAF freeze,
responsive breakpoints documented and present). All 36 innerHTML sites are
static templates or escaped — zero XSS paths, `dom.js`'s html escape hatch has
zero dynamic callers. Every setInterval has a matching teardown.

Test culture: ~35% of the last 60 commits touch test/ alongside their fixes;
the hook now runs the FULL recursive suite (the "~140-file subset" lore is
outdated); CI is windows-latest/Node 22 with a strict e2e job; the wakeword
injection seam and its production-resolution guard test both exist as documented.

## 5. Sprint queue (atomic commits, in order — each needs live verification)

1. `npm ci` in mythos/; rerun suite; if green, `sync-test-count.js --write`,
   commit docs. If failures persist past the drift fix, fix them as real bugs
   (the file-ops and BUG-382 sandbox ones have no drift explanation).
2. LICENSE decision + file (operator picks; unblocks §2.2 and de-blocks the 6.5
   conversation for everything except the weights T3 item).
3. README: hooksPath one-liner, test port-override env vars, `npm test` /
   `npm run doctor`, DSH install step with time expectation.
4. launch_app generic-arm allowlist (red-first test: disallowed exe path must
   refuse) — pairs with a leash-tier review.
5. keyedList adoption in pipeline/engagements/forge/tokens/kanban poll renders
   (one view per commit; kanban keyboard focus is the regression to watch).
6. Commit this report + regenerate or annotate the V2 spine seam table
   (mechanical; cite the drift numbers from §1).
7. File-size guard (the never-landed Sprint-1 item 4) or an explicit
   decision-on-record to drop it.

## 6. Re-check of GAP-ANALYSIS-2026-08-24 Sprint-1 items at HEAD

| Item | Status at 0aeae67 |
|---|---|
| 1. Hub-level timeout enforcement | DONE — hub.invoke enforces the caller signal (dispatch-action.js:45 comment, REVIEW-of-a0c82fe) |
| 2. from-image-gen forwards signal | DONE — from-image-gen.js:106 `signal: ctx && ctx.signal` with the gap cited in comment |
| 3. edge-tts timeouts | DONE — providers/edge-tts.js:38 health-check signal + :101 listVoices `AbortSignal.timeout(8000)`, both citing the gap |
| 4. File-size guard naming exceptions | NOT LANDED — no guard found; index.js grew 4491→4680 (§2.7) |

M4 (load-flaky boot/cortex/sensor failures) from that report has not recurred in
this audit's runs — watch, don't close.
