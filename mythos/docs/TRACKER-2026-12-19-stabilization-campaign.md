# MYTHOS — Local work recovery and stabilization tracker

**Status:** ACTIVE — Phases 0–7 complete and gated: `stabilization/phase-6-hardening` pushed to `origin` @ `9c7b20d5` (gate PASS WITH NOTES on `9c3d0947`), Phase 7 Release Readiness Gate PASS WITH NOTES (2026-12-21) and `stabilization/phase-7-maintain` pushed to `origin` (audited head `fbb01fc9`, gate record `24107904`, gate-note fixes `26e0e929`, clean-room CI fixes `518f6758` / `8894ba7f`; clean-room CI run `50839091836` PASS on Node 22; push-only; `main` untouched; H-1 resolved — GitHub private vulnerability reporting enabled; #223 deletions HELD); Phase 8 pending
**Started:** 2026-12-19
**Source:** 2026-12-19 local recovery and issue-resolution plan (read-only planning session)
**Integration branch:** `stabilization/phase-7-maintain`
**Worktree:** `.worktrees/stabilization`

> Concurrent-session note (updated 2026-12-20): the release-gate session on
> `fix/cua-gate-residuals` finished (idle since 2026-12-19, branch pushed at
> `5cde3afb`). Phase 4 integrated that branch into `stabilization/phase-4-cua`
> by merge without switching, editing or pushing `fix/cua-gate-residuals`.
> Do not push that branch; all stabilization work stays on its own branches and
> worktrees, and never run two full test suites concurrently.

---

## Current position

| Field | Value |
|---|---|
| Current phase | Phase 0–7 COMPLETE, gated and pushed to `origin` (Phase 7: `stabilization/phase-7-maintain` @ `8894ba7f`, gate PASS WITH NOTES 2026-12-21 + gate-note and clean-room CI fixes, clean-room CI run `50839091836` PASS; #223 deletions HELD for operator decision); Phase 8 attended qualification pending |
| Current branch | `stabilization/phase-7-maintain` @ `8894ba7f` (tracked by `origin/stabilization/phase-7-maintain`; Phase 6 baseline `origin/stabilization/phase-6-hardening` @ `9c7b20d5`; Phase 7 merge `c25ab6c4`, docs/tracker `fbb01fc9`, gate record `24107904`, gate-note fixes `26e0e929`, CI fixes `518f6758` + `8894ba7f`) |
| Integration baseline | Phase 0 `stabilization/phase-0-recovery` @ `393e27a9`; Phase 1 `stabilization/phase-1-verification-gates` @ `42fbf529`; Phase 2 `stabilization/phase-2-security-authority` @ `1fd3fbeb`; Phase 3 `stabilization/phase-3-engagement` @ `5e32c9db`; Phase 4 `stabilization/phase-4-cua` @ `41c8ef85`; Phase 5 `stabilization/phase-5-runtime` @ `482ea5f5`; Phase 6 `stabilization/phase-6-hardening` @ `9c7b20d5` (pushed to origin); Phase 7 `stabilization/phase-7-maintain` @ `8894ba7f` (pushed to origin) |
| GitHub `main` | `2b89c0ea` (published baseline) |
| Local `main` | `b92a6633` (8 commits ahead of GitHub `main`, clean after recovery) |
| Preserved merge | `recovery/fix160-merge` = `718c2d7d` (parents `b92a6633`, `42acc92d`) |
| Next action | Phase 8 attended qualification; operator decisions still open (licensing gate; credential rotation; stale PRs #160/#162/#161/#154; #215 certificate; #223 deletions) |

### Progress log

| Date | Phase | Work completed | Evidence | Status |
|---|---|---|---|---|
| 2026-12-19 | 0 | Preserved the staged `fix160` merge as an immutable commit and cleaned `.worktrees/landing` back to a clean local `main` | `recovery/fix160-merge` @ `718c2d7d`; tree `f072b413` matches the staged index; `.worktrees/landing` now `main` @ `b92a6633` | DONE |
| 2026-12-19 | 0 | Created the isolated Phase 0 integration worktree and branch | `stabilization/phase-0-recovery` in `.worktrees/stabilization` | DONE |
| 2026-12-19 | 0 | Added this persistent tracker | `mythos/docs/TRACKER-2026-12-19-stabilization-campaign.md` | DONE |
| 2026-12-19 | 0 | Validated the eight local `main` commits and the preserved `fix160` merge; fixed the broken W6 rescore dependency and stale doc references | `393e27a9`; targeted tests 80/80; merge review findings addressed; W6 guard 11/11 | DONE |
| 2026-12-19 | 0 | Established clean full-suite and docs baseline | `node scripts/sync-test-count.js --write`: 9029 tests, 9024 pass, 0 fail, 5 skipped; `npm run docs:check` exit 0 | DONE |
| 2026-12-19 | 0 | Verified actual Electron boot and clean shutdown | `/health` `{ok:true}`; window `MYTHOS` handle 2557692 responding; server ready 1502 ms; no leftover app processes | DONE |
| 2026-12-19 | 0 | Inventoried CUA stack, engagement stack, four stashes and historical branches | Dispositions recorded in Phase 0 section | DONE |
| 2026-12-19 | 1 | #229 least-privilege CI token permissions | `fix/229-ci-token-permissions` @ `9e1d5ac6`; red/green guard test | DONE |
| 2026-12-19 | 1 | #214 pinned Actions, dependabot cooldown, PR trigger, TEMP guard, Render autoDeploy off | `fix/214-ci-supply-chain` @ `0966f32e`; 71/71 related tests | DONE |
| 2026-12-19 | 1 | #206 release workflow test job + `release.js` suite preflight | `fix/206-release-test-gate` @ `f380b8e9`; 59/59 release-script tests | DONE |
| 2026-12-19 | 1 | #211 golden-path FAIL precedence + turn-specific action attribution | `fix/211-golden-path-verdict` @ `cccc86bd` + `5a7b7191`; 58/58 related tests | DONE |
| 2026-12-19 | 1 | #213 skip bound, complete TAP summary, fixture skips removed, placeholder assertions removed | `fix/213-test-gate-blind-spots` @ `d9cdd890`; 100/100 affected tests (2 local Chrome skips) | DONE (residual noted) |
| 2026-12-19 | 1 | Integrated all Phase 1 branches; fixed server/index.js file-size ratchet; synced counts and regenerated capability map | `stabilization/phase-1-verification-gates` @ `42fbf529`; 9050 tests, 9048 pass, 0 fail, 2 skipped; `npm run docs:check` exit 0 | DONE |
| 2026-12-19 | 2 | #201 command allowlist: bare entry = zero args, every arg must be listed, multi-word phrases pin order; installer keeps its membership contract for fixed stages | `fix/201-command-allowlist` @ `3b07be03`; test 14/14 red-first, 4 probes RED, hook suite 0 fail | DONE |
| 2026-12-19 | 2 | #205 skill containment + allowlist | `fix/205-skill-containment` @ `66ddbf73`; test 8/8 red-first, probes M1–M5/M2b RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #202 browser SSRF guard | `fix/202-browser-ssrf` @ `5307a0f9`; test 20/20 red-first, probes P1–P7 RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #220 browser_evaluate target constraint + expression-only | `fix/220-browser-evaluate` @ `6fde76d4` (on #202); test 14/14 red-first, probes M1–M3 RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #226 untrusted-content boundary | `fix/226-untrusted-content` @ `6a28075e`; test 6/6 red-first, probes M1–M5 RED; RULES trimmed under its 19000 ceiling; hook 0 fail | DONE |
| 2026-12-19 | 2 | #203 body parsing after origin/rate-limit/auth | `fix/203-preauth-body-parse` @ `08a5c6e6`; test 6/6 red-first, probes M1–M4 RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #221 trusted-proxy rate limit | `fix/221-trusted-proxy-rate-limit` @ `d3fd774e` (on #203); test 3/3, probes RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #228 Secure cookie behind TLS proxy | `fix/228-secure-cookie-proxy` @ `478dbec2` (on #221); test 3/3, probe RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #225 log redaction before stdout + args hash | `fix/225-log-redaction` @ `69abb4eb` (on #228); test 4/4 red-first, probes M1–M5 RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #219 enforced CSP + HUD HTML-sink guard | `fix/219-csp-and-html-guard` @ `b71e025b` (on #225); 3/3 CSP red-first + guard 2/2, probes P1–P4 RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | #216 *.env ignore in git / Docker / Electron | `fix/216-credential-file-protection` @ `3c03d5c0`; test 3/3 (2 red-first), probes RED, hook 0 fail | DONE |
| 2026-12-19 | 2 | 2C: verified PR #160 already in baseline; merged PR #161 and PR #162 | PR #161 merge `dcee31ff` (clean; 174/174); PR #162 merge `eb054ceb` (3 conflicts resolved; 3 tests adapted; 56/56 + authority suites); hook suite 0 fail | DONE |
| 2026-12-19 | 2 | Phase 2 integrated verification (pre-review): full suite, docs:check, live server proof, docs sync | `stabilization/phase-2-security-authority` @ `09c390fc`; suite 9199 tests / 9197 pass / 0 fail / 2 skipped; `npm run docs:check` exit 0; live proof 11/11 | DONE |
| 2026-12-20 | 2 | Independent read-only review + review-fix commit; final re-verification | review fixes `1d9c8a4d` (3 IMPORTANT + 6 ADVISORY fixed; 9/9 review probes RED; targeted 338/338); final TAP suite 9206 tests / 9204 pass / 0 fail / 2 skipped; docs:check exit 0; live proof 11/11 | DONE |
| 2026-12-20 | 3 | 3.1 #198: integrated `codex/fix-engagement-verification` (1A: `1c0ffa04`, `3aed0996`, `ab658006`) | merge `9b4e12ab`; conflicts: README/ROADMAP/index took ours (re-synced later), executor.js requires kept both (verification-checks + verify-cmd shared); BUG-446 goal-halt fixture adapted to Wave 1A semantics (`required:false`, `acquireMutex`, START_SITES map); targeted 265/265; hook 0 fail | DONE |
| 2026-12-20 | 3 | 3.2 #199: integrated `codex/engagement-stage-approval` (1B: `6e104565`, `413e9d19`, `983593f0`, `af3fbf01`) restacked onto 1A | merge `bf41879a`; executor import conflict kept both; targeted 333/333; hook 0 fail | DONE |
| 2026-12-20 | 3 | 3.3 action receipts: integrated `codex/engagement-action-receipts` (1C: `e09d44ba`, `14f197b3`, `9f7f3d6c`) | merge `41174363`; resolved dispatch-action (`traceId` + `notExecuted`), executor (pending-reconcile + goal-halt boundary), moved `verifyStage` factory before `createActionStageRunner` (TDZ), adapted phase5 verification-repair test to 1C (no replay of confirmed action; legacy-store case keeps the "verification could not be repaired" branch), regenerated index.html; targeted 377/377; hook 0 fail | DONE |
| 2026-12-20 | 3 | 3.4 #204: integrated `codex/checkpoint-expiry-containment` (1D: `cb90b377`) | merge `0c639957` (docs conflicts took ours); hook run exposed two load-sensitive tests → `846a6409`: lifecycle hard-exit timer disarmed before its setImmediate yield (BUG-437 (c2) new test red-first) and stage-approval leftover-prompt TTL 60 ms → 1 s waiting to the persisted expiry; hook 0 fail | DONE |
| 2026-12-20 | 3 | 3.6 (recording half): integrated `codex/autonomous-operation-deadlines` (1.5A: `cd791e09`) | merge `e9406b40`; dispatch-action conflict kept `traceId` + `abortedInFlight`; targeted goal/dispatch/cortex 201/201; hook 0 fail | DONE |
| 2026-12-20 | 3 | 3.7 #210 cortex timeout + orphaned execution | `fix/210-cortex-operation-signal` `4f565dc0` → merge `e78e0135`; `operationSignal` (self-timed tools get no dispatcher deadline, ordinary keep theirs, both get the session cancellation via `AbortSignal.any`) + cortex per-session AbortController aborted by `stop()`; new issue-210 test 6/6, 3/3 probes RED, 157 targeted; hook 0 fail | DONE |
| 2026-12-20 | 3 | 3.5 #200 unanswerable autonomous confirmations | `fix/200-autonomous-confirm-denial` `4bdebccf` → merge `1b4d8c4b`; tier>2 `requireConfirm` refused with `action.denied` (`autonomous-confirm-unanswerable`, guidance), tier-2 system confirms still minted; fixtures moved to tier 2 (p9-diffs, BUG-282, BUG-446 (2o)); new issue-200 test 4/4, 3/3 probes RED; hook 0 fail (one earlier run hit the BUG-354 load flake, isolated 12/12) | DONE |
| 2026-12-20 | 3 | 3.6 (owed): durable goal-level operation identity + Forge created-vs-finished | `fix/goal-operation-identity` `d80a980c` → merge `116a256a`; new `goals/goal-operations.js` (gop1 receipts, begin/settle at the dispatch boundary, uncertain pauses the goal, resume = one retry, crash recovery on load), thin wiring in `goals/index.js` (810/827), `goal.operation-uncertain` registered in event-name allowlist + telemetry baseline, `forge-created-vs-finished.test.js`; goal-operation-identity 9/9, forge 2/2, 5/5 probes RED, 287 targeted; hook 0 fail | DONE |
| 2026-12-20 | 3 | State-machine checklist: rejection continuation + contract map | `fix/stage-approval-rejection-continuation` `e667579b` → merge `a709ec14`; rejected stage approval now runs `runRepair` + re-enters the loop (re-prompt; cap → BLOCKED) instead of stranding in REPAIRING; new `phase3-state-machine-contract.test.js` (2/2; probe removing continuation 2 RED); BUG-354 cua fake handshake answered synchronously (the 30 ms handshake timer lost twice under full-suite load); hook 0 fail | DONE |
| 2026-12-20 | 3 | Phase 3 integrated verification | `stabilization/phase-3-engagement`; full TAP suite (free ports, long TEMP/TMP, `.cache/phase3-final.tap`): **9382 tests, 9380 pass, 0 fail, 2 skipped**, exit 0; docs gates exit 0 after count sync (README/ROADMAP/index vitals 9382); live server proof (`src/main.js` real HTTP, 13/13: health, HUD, 401 auth boundary, goals list/add/persist, resume 409, engagements list/create/get, reconcile 400/404, checkpoints 200) | DONE |
| 2026-12-20 | 3 | Independent read-only Phase 3 review + review-fix commit; final re-verification | review fixes `5c9f9aa7` (merge `e824529d`): 2 IMPORTANT + 4 ADVISORY + 1 NIT all fixed (goal-path classification, resume/attempted + crash-recovery resume, REPAIRING crash recovery, reject commit seam, fail-closed receipts + audit, denial throttle, park version); 8/8 review probes RED; 20/20 updated files; 536 targeted; final TAP suite **9387 tests / 9385 pass / 0 fail / 2 skipped** (`.cache/phase3-final2.tap`); docs gates exit 0 (counts 9387/9385/0/2) | DONE |
| 2026-12-20 | 4 | Confirmed CUA branch readiness; created `stabilization/phase-4-cua` off Phase 3 (`5e32c9db`) | `fix/cua-gate-residuals` = origin @ `5cde3afb`; release-gate session `sess_195d602f` idle since 2026-12-19; release gate PASS WITH NOTES (`mythos/.cache/release-gate-2026-12-19/readiness-2026-12-19.md`); preflight `5cde3afb-20261219-190811.md` FAIL 0 CHECK 23 answered; branch and worktree never switched/edited/pushed | DONE |
| 2026-12-20 | 4 | Merged the complete CUA stack (31 commits `feat/cua-tool-surface` → `fix/cua-gate-residuals`) into the stabilized mainline | merge `4c4ce0b5`; conflicts resolved: `server/index.js` kept #162 `consentForClickedConfirm` AND added CUA `connectionId`; `from-desktop.js` kept BUG-446 consent gate AND added `desktop:true`; README/ROADMAP/index regenerated; `schema.js` comments trimmed to hold the 870-line ratchet (both sides added keys); targeted 762/762; full TAP 9678 / 9676 / 0 / 2 | DONE |
| 2026-12-20 | 4 | Reviewed combined CUA diff with 3 independent read-only reviewers (code-reviewer desktop/PowerShell, security-auditor voice/permissions, test-auditor probes) | 3 IMPORTANT + advisories; all fixed or answered. IMPORTANT: missing `input-target` SHAPES for `cua_set_value`/`cua_press_key`/`cua_type_text` (command-window approval could never be minted); hyphenated prohibitions (`don't double-click`) bypassed `prohibits()`; capture start/stop race (getDisplayMedia/video.play pending; disabled/no-key terminal close). Advisories fixed: `desktop_click` alreadySelected => unverified; `ACT_TOOL_READ_COUNTERPARTS` missing 3 cua acts; dead `!active` guard in burst end(); test-record corrections (bug-471 header rewritten to current probes; bug-486 phantom O2 + dangling transcript refs; bug-468 helper name; pointer probe count; real-wire claim-check fixture; env leak; win32 skip) | DONE |
| 2026-12-20 | 4 | Review-fix commits + probe reruns | `25eb2b6d` (review fixes + tests), `e23c290c` (remaining terminalClosed branch pins). Probes: 12/12 review-fix, 20/20 gate-followup (BUG-488..491), 17/17 slice2, 30/30 slice3, 38/38 pointer, 6/6 bug-471; slice5 sweep 40/48 with 4 stale needles (superseded by BUG-489/491/BUG-059 code) and dispositions in `.cache/phase4-probes/SUMMARY.md`; all files restored sha256-exact | DONE |
| 2026-12-20 | 4 | PR #154 review (browser connection/disconnect evidence) | APPROVE: clean/mergeable branch, 3 test files sound, `Object.create` wrapper compatible with merged `effectorFromTool`; not merged (outside CUA stack; operator owns PR merges) | REVIEWED |
| 2026-12-20 | 4 | Full verification, docs gates and independent preflight on final head | full TAP **9688 tests / 9686 pass / 0 fail / 2 skipped**, exit 0 (`.cache/phase4-full-tap4.tap`); hooks green on both commits; docs gates exit 0 (`sync-test-count --check`, `lint-bug-registry`, `build-index --check`, `build-capability-map --check`, `lint-env-flags`); live boot proof port 61802 (`/health` ok, `/api/config/s2s` screenShare enabled fps 0.5 burstFps 2 burstTailMs 3000, effectors.ready 198, 0 node processes left); preflight `.cache/kee-preflight/e23c290c-20261220-071110.md` FAIL 0, 317 CHECK all answered | DONE (automated) |
| 2026-12-20 | 4 | Live verification matrix (attended live checks, rows 1–9) | ALL 9 PASS on isolated Electron (port 62430, build g35d254f4): desktop controls, pointer tools, OCR refusal, BUG-488 baseline refusal, BUG-489 close→base rate, BUG-490 typing honesty, BUG-491 old-op isolation, YouTube navigation + real playback (`playing:true`, currentTime 210.91→215.25→271.5, paused), approval boundaries (tier-4 refused, tier-3 deny/approve modal). Evidence: `.worktrees/phase-4-attended/.cache/p4-live/evidence/` (`SUMMARY-rows5-9.json` + per-row files); BUG-488..491 promoted `fixed \| currently verified` in `BUGS.md` + regenerated `index.html` (`67187be8`, `1c62ae2e`); merged as `41c8ef85`. Caveat: rows 5–9 driven via HUD WebSocket typed utterances + CDP DOM clicks in a real Gemini Live session (not physical mic/manual clicks). Anomaly recorded: auto-reopen live-open delay ~3m35s | DONE |
| 2026-12-20 | 5 | Worker branch `work/phase-5-runtime` @ `28fd6758`: #212 offline build retry (`ff75ab19`), #209 leaked subscription (`39c93e5b`), #222 id collisions (`b6a05e89`), #208 persisted per-provider-timezone quotas (`3f456636`), PR #163 C0/C1 port (`c68a04bb`, NOT wired to playback), preflight evidence tests (`17a5e965`), reviewer fixes (`3dd0fd48`, `e2752ba1`), cleanup (`28fd6758`) | full TAP 9760 / 9758 / 0 / 2 exit 0 (`.worktrees/phase-5-runtime/.cache/phase5-final3.tap`); preflight `28fd6758-20261221-010125.md` FAIL 0 / CHECK 57 all answered / PASS 7 (49 P2 rows sabotage-red); independent reviewer 11 findings (0 critical/important) fixed or answered; PR #163 ported locally, playback integration assessed NONE (speech-release/tool-effect no runtime caller; live-frame-trace logs behind default-off flag; C2–C5/C7 not built) | DONE |
| 2026-12-20 | 5 | Phase 5 integrated into `stabilization/phase-5-runtime`: merge `9410e794` (work/phase-5-runtime @ `28fd6758`), docs sync `482ea5f5` | merged full TAP 9760 / 9758 / 0 / 2; docs gates exit 0 after `docs:write` (README/ROADMAP/index 9760/9758/0/2, 201 effectors, 140 voice-reachable) | DONE |
| 2026-12-20 | 6 | Worker branch `work/phase-6-hardening` @ `ec969eb3`: dep PRs #195 ws 8.23.2 (`dcc1d0f3`), #196 playwright-core 1.66.0 (`9eb778e0`), #194 mediapipe 1.4.0 (`5d62fdf3`/`045713f7`), #177 adblocker-electron 2.20.3 (`f6e73f98`), #176 onnxruntime-web 1.31.1 + version-keyed vendor mount (`9238371c`/`ed2c26fc`), #197 Electron 45.7.0 (`bce10fd8`/`97492c58`), #207 dependency audit (`a06e41b7`: root 17→11 moderate, mythos 20→5 moderate, 0 high/0 crit; overrides sharp/tar/unzipper/image-size/uuid; DEPENDENCY-AUDIT doc), #224 Docker hardening (`5bf7ca66`/`e2137185`), #227 backup/restore + health monitor + runbook (`f0f1a45f`/`455c4aeb`), #215 update-integrity decision (`ab34aaaa`/`f8073fbf`), closing-review fixes (`45781ab5`, `9dc5e249`), docs sync `9ebff17f` | full TAP 9738 / 9736 / 0 / 2 (`.worktrees/phase-6-hardening/.cache/phase6/final2.tap`); docs gates 0; preflight `ec969eb3-20261220-232426.md` FAIL 0 / CHECK 118 answered / PASS 8; packaged Electron 45.7.0 NSIS build + verify clean + `/health` 200; independent reviewers per branch + 2 closing reviewers (8 findings fixed/answered) | DONE |
| 2026-12-20 | 6 | Phase 6 integrated into `stabilization/phase-6-hardening`: merge `2e528af7` (work/phase-6-hardening @ `ec969eb3`) + docs sync in merge commit | conflicts only README/ROADMAP/index (generated counts) resolved then `docs:write`; `npm ci` both roots against merged manifests + Electron 45.7.0 binary; merged full TAP **9810 / 9808 / 0 / 2** (`.worktrees/stabilization/.cache/phase56-full1.tap`); docs gates exit 0; live boot on merged tree `/health {"ok":true,"authRequired":false}`; merged preflight `2e528af7-20261221-014313.md` FAIL 0 / CHECK 167 all answered / PASS 8 | DONE |
| 2026-12-21 | Gate | Release Readiness Gate on `47137e19` (6 independent read-only auditors; report `.worktrees/stabilization/.cache/release-gate-2026-12-21/readiness-2026-12-21.md`): release-code-audit returned BLOCK — `verify-wakeword.js` parse break from #176, `vault-backup`/`health-monitor` `.env`/Electron vault targeting HIGH, `--interval` overflow MEDIUM; cicd MEDIUM-1 `.dockerignore` `.venv`/bytecode + LOW-1 `release.yml` test-job write; security LOWs. All fixed in `9c3d0947` (+223/−19, 15 files) with tests: brace restore + scripts-syntax `node --check` sweep (red-first), `loadDotEnv` in both scripts + resolved vaultRoot printed + runbook, `--interval` bounded `(0,2147483]`, reserved-name/trailing-dot manifest path rejection, stray-arg 64, `.env.example` 5 vars, `.dockerignore`, `release.yml` permissions. Full TAP **9818 / 9816 / 0 / 2** (`.worktrees/stabilization/.cache/phase56-full2.tap`); five docs gates exit 0; preflight `9c3d0947-20261221-040927.md` FAIL 0 / CHECK 174 all answered / PASS 8; scoped re-audit (code-audit + cicd) **PASS WITH NOTES**, zero 🔴/🟠/🟡 remaining; live boot `/health {"ok":true,"authRequired":false}` | DONE |
| 2026-12-21 | Push | `stabilization/phase-6-hardening` pushed to `origin` (push-only, operator-authorised): `origin/stabilization/phase-6-hardening` = `9c3d0947` (new branch, 178 commits ahead of `origin/main` `2b89c0ea`); no tags, no deploy, no merge to `main`; rollback = delete remote branch or revert | `git ls-remote --heads origin stabilization/phase-6-hardening` → `9c3d0947…`; local `main` untouched | DONE |
| 2026-12-21 | 7 | Phase 7 worker started `.worktrees/phase-7-maintain` @ `47137e19`: #230 complete (`d5aea20d`: 5 real gaps, 37 new tests, 12 probes RED; 7 not real mapped), #217 complete (`b196d652`: AGENTS/CLAUDE/CONTRIBUTING/BUGS/SECURITY/THIRD_PARTY_NOTICES/README Deploy/.githooks fixes); #218 extraction and #223 cleanup pending | worker branch not yet merged; #223 deletions await post-push confirmation; rebase onto pushed tip `9c3d0947` | IN PROGRESS |
| 2026-12-21 | 7 | Phase 7 worker completed `work/phase-7-maintain` @ `f2e81435`: #218 extractions (`6c0fb9c2` merged `25890d6d`; `65ec0b9f` merged `ac0e8587`; from-pc.js 1389→1203, live-session.js 1144→1004, ratchets lowered), #230 (`464ece30` merged `d5aea20d`: 5 real gaps, 37 new tests — 40 at final head with 3 review tests; 7 not-real mapped, 12 probes RED), #217 (`bf2beb83` merged `b196d652`), stabilization/phase-6-hardening merged at `4c86d7ec` (post-gate tracker `9c7b20d5`); independent read-only review of `4c86d7ec` → 3 IMPORTANT + 3 ADVISORY + 1 NIT all fixed in `58a076b4` (merge `f2e81435`), 4 review probes RED (R1–R4, restored sha256-exact); #223 read-only inventory delivered, deletions HELD | full TAP 9877 / 9875 / 0 / 2 exit 0 (`.worktrees/phase-7-maintain/.cache/phase7/final2.tap`); preflight `f2e81435-20261221-050912.md` FAIL 0 / CHECK 34 all answered / PASS 8 (27/27 P2 sabotage KILLED, `.cache/phase7/p2-sweep-f2e8-results.json`); docs gates 4 pass pre-sync (`sync-test-count --check` stale by design before `docs:write`); boot proof `/health {"ok":true,"authRequired":false}` ready_ms 1582 | DONE |
| 2026-12-21 | 7 | Phase 7 integrated into `stabilization/phase-7-maintain`: merge `c25ab6c4` (work/phase-7-maintain @ `f2e81435`) + docs/tracker commit on top; `docs:write` sync (README/ROADMAP/index 9877/9875/0/2; 201 effectors, 140 voice-reachable); tracker close-out | merge tree identical to `f2e81435`; docs+tracker commit on top of `c25ab6c4` (pre-commit hook full suite 0 failures, baseline 0); docs gates exit 0 after sync; preflight report `f2e81435-20261221-050912.md` FAIL 0 / 34 answered; NOT pushed (operator go-ahead required); #223 deletions HELD | DONE (local) |
| 2026-12-21 | Gate | Release Readiness Gate on `stabilization/phase-7-maintain` @ `fbb01fc9` (6 independent read-only auditors; report `.worktrees/stabilization/.cache/release-gate-2026-12-21-phase7/readiness-2026-12-21-phase7.md`): all six lanes PASS WITH NOTES, zero BLOCKER; one accepted HIGH (H-1: `SECURITY.md` names GitHub private vulnerability reporting while the repo setting is `enabled:false` — owner operator, resolve before any merge to `main`); one accepted MEDIUM (M-1: `probes-230-results.json` holds P1–P2 vs tracker "12 probes RED" — record-only); remaining LOWs owned | full TAP **9877 / 9875 / 0 / 2** exit 0 (`.cache/release-gate-2026-12-21-phase7/full-suite-fbb01fc9.tap`); five docs gates rc=0 on final head; boot proof `/health {"ok":true,"authRequired":false}` ready_ms 1583; preflight `f2e81435-20261221-050912.md` FAIL 0 / CHECK 34 answered; `git diff f2e81435 c25ab6c4` empty | PASS WITH NOTES |
| 2026-12-21 | Push | `stabilization/phase-7-maintain` pushed to `origin` (push-only, operator-authorised): `origin/stabilization/phase-7-maintain` = `fbb01fc9` (new branch, 14 commits ahead of `origin/stabilization/phase-6-hardening` @ `9c7b20d5`, 193 ahead of `origin/main` `2b89c0ea`); no tags, no deploy, no merge to `main`; rollback = delete remote branch or revert | `git ls-remote --heads origin stabilization/phase-7-maintain` → `fbb01fc9…`; local `main` `b92a6633` untouched | DONE |
| 2026-12-21 | Gate notes | Closed the Phase 7 Release Readiness Gate notes: H-1 — enabled GitHub private vulnerability reporting on the repo (`gh api repos/HailLucifer666/Agent_OS/private-vulnerability-reporting` → `{"enabled":true}`), so `SECURITY.md`'s channel is live; M-1 — re-ran `probes-230.js`, `probes-230-results.json` now holds P1–P12 all RED (files restored sha256-exact); code-audit MEDIUM — `forge-prompts.js` `extractJsonObject` brace scan skips quoted-string bodies (escaped quotes handled) with tests for string-embedded braces/brackets; code-audit LOWs — `data-loader.js` `searchDomain` own-property guard + prototype-key tests, stale comment pointers in `live-session.js:551` and `reasoning-leak-2026-08-12-fixtures.test.js` re-pointed to `live-reasoning-strip.js`; security LOW — OCR fixture name replaced with `Example Person`; gap L-1 — seven-row #230 not-real mapping added to the Phase 7 section; gap L-2 — §2 root-untracked row reworded HELD (#223) | targeted tests 52/52 under lock; probes N1 (forge-prompts string-skip removed → RED "extractJsonObject falls back to a brace scan…") and N2 (data-loader prototype guard removed → RED "searchDomain refuses an unknown domain…"), restored sha256-exact (`.cache/release-gate-2026-12-21-phase7/notes-fix-probes-results.json`); fix commit `26e0e929`; confirmation full TAP 9877 / 9875 / 0 / 2 exit 0 (`.cache/release-gate-2026-12-21-phase7/full-suite-26e0e929.tap`); preflight `26e0e929-20261221-201011.md` FAIL 0 / CHECK 41 answered / PASS 8; scoped re-audits (code-audit, gap, security) PASS | DONE |
| 2026-12-21 | CI clean-room | Close the clean-room Node 22 CI gap and fix what running it exposed. Sequence: dispatch run `50823766026` failed at the #214 TEMP guard (GitHub runner default TEMP/TMP in 8.3 short form) → `518f6758` pins a canonical long-form workspace-root `.cache/ci-temp` via `fs.realpathSync.native` + `$env:GITHUB_ENV` (`ci-supply-chain-hardening.test.js` updated, red against old workflow); run `50829461271` passed e2e, test job 9877 tests / 9866 pass / 2 fail / 9 cancelled: (a) temp under mythos/ (test job cwd) made tmpdir-created vaults read as in-app → vault-ephemeral F4 failed, (b) BUG-456 `(k)` / BUG-457 `(l)` await an unref'd deadline/hold timer and were cancelledByParent on Node 22 (BUG-259 class), (c) `@img/sharp-wasm32` installed by clean-room npm 10 (absent on dev npm 11) was an unrecorded licence → `8894ba7f`: temp dir resolved from `GITHUB_WORKSPACE || cwd` (repo root, outside mythos/) + test pin, test-side ref'd keepalive across the two awaits (production unref unchanged), `@img/sharp-wasm32` recorded in `audit-licences.js` EXCEPTIONS + `THIRD_PARTY_NOTICES.md` section/counts note + load-bearing test accepts absent-optional only when its licence is non-permissive. Run `50839091836` PASS | run `50839091836`: test job **9877 tests / 9877 pass / 0 fail / 0 cancelled / 0 skipped** + e2e job PASS on windows-latest Node 22; docs gates + `audit-licences --check` rc=0 on `8894ba7f`; probes: bare node process settles only with the keepalive, simulated installed `@img/sharp-wasm32` passes with the exception and fails without; hook full suites green on `518f6758` and `8894ba7f` | DONE |

---

## Repository snapshot at tracker start

| Location | Commit | Status |
|---|---|---|
| GitHub `main` | `2b89c0ea` | Published baseline |
| Local `main` | `b92a6633` | 8 commits ahead, clean after recovery |
| `fix/cua-gate-residuals` | `fdbf5ebb` | 31 commits ahead of GitHub `main`, unpublished branch; reserved for the other active release-gate session |
| Open GitHub issues | 33 | #198–#230 |
| Open pull requests | 11 | 6 dependency updates, 5 application changes |
| Local stashes | 4 | Require recovery assessment |

### Preserved `fix160` merge

- Preserved commit: `718c2d7d` on `recovery/fix160-merge`.
- Parents: `b92a6633` (local `main`) and `42acc92d` (`fix160`).
- Tree: `f072b413`, matching the index that had 19 staged files with no
  conflicts and no conflict markers.
- Merge message: `Merge fix160: BUG-446 consent family — goal work runs only on the operator's request, and the same command the model asked for`.
- `.worktrees/landing` was returned to clean `main` @ `b92a6633` after the
  commit was created. The staged resolution is preserved by the commit and can
  be recovered from `recovery/fix160-merge`.

---

## 1. Existing CUA work

| Slice | Branch | Latest commit |
|---|---|---|
| 0 | `feat/cua-tool-surface` | `836840d2` |
| 1 | `feat/cua-pointer-acts` | `88d8984d` |
| 2 | `feat/cua-desktop-controls` | `dca792f9` |
| 3 | `feat/cua-strict-ocr` | `5d62bcf9` |
| 4 | `feat/cua-action-loop` | `322172fc` |
| 5 | `feat/cua-live-screen-burst` | `adead208` |
| 6 | `feat/cua-closeout` | `1a7aac27` |
| 7 | `fix/cua-gate-residuals` | `fdbf5ebb` |

The seven preceding branches are published on GitHub. The final residual branch
is local and belongs to the active release-gate session.

Combined scope from the plan: **88 files, 31 commits, approximately 11,138 added lines**, including tests, documentation and generated reports.

### Residual fixes

| Commit | Work |
|---|---|
| `4f927287` | BUG-488 through BUG-491 fixes |
| `2938eb50` | Independent reviewer findings resolved |
| `fdbf5ebb` | Records operator approval of `cua_scroll`, `cua_right_click` and `cua_drag` through voice |

Latest successful recorded run from the plan:

| Test result | Count |
|---|---:|
| Total | 9,277 |
| Passed | 9,273 |
| Failed | 0 |
| Skipped | 4 |

### Live verification still owed

- [ ] BUG-488 — click outcome verification against text already visible before the click.
- [ ] BUG-489 — screen capture rate recovery after a Live connection closes.
- [ ] BUG-490 — truthful voice reporting following typing and form-filling actions.
- [ ] BUG-491 — stale desktop operations interfering with a subsequent screen-sharing burst.
- [ ] BUG-439, BUG-441 and BUG-468 — outstanding attended Electron and Gemini scenarios.

Source: `mythos/docs/PLAN-2026-12-16-desktop-cua-parity.md`.

---

## 2. Other unfinished local work

### Engagement and autonomous execution repairs

| Branch | Commit | Related work |
|---|---|---|
| `codex/fix-engagement-verification` | `ab658006` | #198 |
| `codex/engagement-stage-approval` | `af3fbf01` | #199 |
| `codex/engagement-action-receipts` | `9f7f3d6c` | Retry and replay integrity |
| `codex/checkpoint-expiry-containment` | `cb90b377` | #204 |
| `codex/autonomous-operation-deadlines` | `cd791e09` | Interrupted execution and partial #210 overlap |

These form a stacked series of 10 commits. Their code and regression tests already exist locally.

### Additional work to recover

| Branch or work | Status |
|---|---|
| `fix160` | Preserved as `recovery/fix160-merge` @ `718c2d7d`; validation pending |
| `fix/rest-error-sanitize` | Incorporated into local `main`; branch tip `1ed3ab4b` |
| `chore/ponytail-quick-wins` | Incorporated into local `main`; branch tip `82e53099` |
| `docs/containment-table` | Incorporated into local `main`; branch tip `469f9bc6` |
| `docs/kee-audit-2026-11-01` | Incorporated into local `main`; branch tip `90e8110b` |
| `security-bundle-rebased` | Already incorporated into GitHub `main` |
| `feat/aether-focus-sensor` | Already incorporated into GitHub `main` |
| `feat/living-core-widgets` | Unmerged feature work |
| `fix/team-audit-2026-08-02` | Older security, performance and data fixes to reassess |
| `phase1/engagement-execution-engine` | Older engagement branch to reconcile |
| Several FreeBuff branches | Historical or experimental work requiring disposition |

Four stashes also contain older work, including PowerShell automation edits and engagement changes.

The original root checkout has five untracked files:

- `PR-AUDIT-2026-10-29.md`
- `mythos/ci.log`
- `mythos/docs/GAP-ANALYSIS-2026-09-02.md`
- `opencode.jsonc`
- `root-ci.log`

---

## 3. Development methodology (for every implementation issue)

| Step | Skill / practice | Deliverable |
|---|---|---|
| 1 | `/kee audit` | Reproduce the reported defect on the current baseline |
| 2 | `/devteam` | Assign bounded ownership and acceptance criteria |
| 3 | `/systematic-debugging` | Establish the actual root cause |
| 4 | `/tdd-workflow` | Regression test observed failing |
| 5 | `/kee fix` | Minimal implementation |
| 6 | `/kee review` | Related call-site and edge-case review |
| 7 | Mutation testing | Deliberately break the fix and observe the correct test fail |
| 8 | `/kee preflight` | Verify the merged candidate |
| 9 | Live verification | Exercise the affected feature in the running application |
| 10 | `/release` | CI, independent review and operator-approved merge |

Every PR gets its own branch. Each completed phase gets a checkpoint recording the commit, verified outcomes and remaining issues.

---

## 4. Master execution plan

```mermaid
flowchart TD
    A["Phase 0 — Recover local work"] --> B["Phase 1 — Establish trustworthy test and release gates"]
    B --> C["Phase 2 — Critical security and authority"]
    B --> D["Phase 3 — Existing engagement repairs"]
    C --> E["Phase 4 — CUA integration and live verification"]
    D --> E
    E --> F["Phase 5 — Runtime reliability and accounting"]
    F --> G["Phase 6 — Dependencies and deployment hardening"]
    G --> H["Phase 7 — Coverage, maintenance and documentation"]
    H --> I["Phase 8 — Golden path and release qualification"]
```

## Phase 0 — Recover and establish the baseline

**Priority: P0 | Team: Devteam Harden**
**Status: DONE (2026-12-19)**

- [x] 0.1 Preserve the unfinished `fix160` merge, including its staged conflict resolutions. Evidence: `recovery/fix160-merge` @ `718c2d7d`; `.worktrees/landing` cleaned back to `main` @ `b92a6633`.
- [x] 0.2 Inspect and validate the eight local `main` commits against GitHub `main`.
  - Validated: four feature commits (`90e8110b`, `1ed3ab4b`, `469f9bc6`, `82e53099`) and four clean merge commits (`63096d63`, `fe4cae95`, `66358f5f`, `b92a6633`). Branch ancestry verified; review found and fixed the broken `rescore-w6-fixtures.js` dependency on the deleted spike (`393e27a9`), stale doc line/version refs, and BUG-446 branch wording.
- [x] 0.3 Recover the candidate changes onto appropriate integration branches.
  - `stabilization/phase-0-recovery` carries the recovered baseline at `393e27a9` (`718c2d7d` + tracker `e20f4e1c` + recovery fixes). CUA and engagement stacks remain preserved on their own branches for Phases 3 and 4.
- [x] 0.4 Inventory the engagement and CUA stacks and retain their dependencies.
  - CUA stack: linear chain of 8 branches / 31 commits from `2b89c0ea` to `fdbf5ebb`; the first seven are published, `fix/cua-gate-residuals` is local and belongs to the active release-gate session.
  - Engagement stack: 10-commit mainline plus a fork; `codex/fix-engagement-verification` (`3aed0996`, `ab658006`) is not an ancestor of `codex/engagement-stage-approval` and must be integrated before the mainline can land.
- [x] 0.5 Inspect the four stashes and historical branches for unique, still-relevant fixes.
  - Dispositions recorded below; unique items preserved rather than deleted.
- [x] 0.6 Establish a passing baseline with the full test suite and an actual Electron boot.
  - Full suite (clean env, project-local long-form temp, free ports): **9029 tests, 9024 pass, 0 fail, 5 skipped**.
  - `npm run docs:check` PASS — `sync-test-count --check`, `lint-bug-registry`, `build-index --check`, `build-capability-map --check`, `lint-env-flags` all clean.
  - Electron boot probe: `/health` `{ok:true}`, `MYTHOS` window handle 2557692 responding, server ready in 1502 ms, clean window close, no leftover app processes.
  - BUG-422 hang-fixture flake fixed in `393e27a9`: the 600 ms deadline was too tight for the replacement child under full-suite load; the fixture now uses 3000 ms and prints `out.second.error` on failure.

### Phase 0 recovery dispositions

| Item | Disposition | Evidence / next step |
|---|---|---|
| `fix160` merge | RECOVERED | Preserved as `recovery/fix160-merge` @ `718c2d7d`; 19 files, tree `f072b413`; merge review found composition sound. Merge-only `launch-policy.js` scheduler-scan waiver and its test adaptation are intentional and recorded for the PR note. |
| Local `main` eight commits | VALIDATED + FIXED | Feature branches coherent; `rescore-w6-fixtures.js` repaired via `mythos/scripts/w6-spike-prompts.js` plus guard test; docs synced. |
| CUA stack (8 branches) | PRESERVED FOR PHASE 4 | Linear 31-commit chain; merge/rebase only after Phase 2 hardening and release-gate session clears. |
| Engagement stack (5 branches) | PRESERVED FOR PHASE 3 | Do not land only `cd791e09`; first integrate the two #198 review commits from `ab658006`. |
| `freebuff/kee-this-entire-all-the-pr-s-...` @ `191b98f1` | PRESERVE; EXTRACT | Unique BUG-479 operator-authority `dictated()` order/negation fix + tests + review doc; branch also carries large logs to drop. |
| `fix/team-audit-2026-08-02` @ `2647c017` | ARCHIVE; REASSESS | Four months stale; residual candidate `vault-lock.js`; rest already superseded. |
| `feat/living-core-widgets` @ `33d05e59` | ARCHIVE/DELETE | Six unique commits superseded by current widget architecture; cleanup under Phase 7 #223. |
| `phase1/engagement-execution-engine` @ `8706ccc5` | DELETE | Superseded by current engagement engine; cleanup under Phase 7 #223. |
| `security-bundle-rebased` @ `620b8bcd`, `feat/aether-focus-sensor` @ `08f9a283` | ALREADY MERGED | Zero unique commits vs `origin/main`; branch cleanup later. |
| Other FreeBuff branches | DELETE/ARCHIVE | Eleven have zero unique commits vs main; two are unrelated WIP docs/experiments; cleanup under Phase 7 #223. |
| `fix151`..`fix159` refs | DELETE LATER | Already integrated; cleanup under Phase 7 #223. |
| `stash@{0}` (`f936b0ca`, rejected sentient HUD) | ARCHIVE OR DELETE | Only copy of sentient assets; rejected from current HUD. |
| `stash@{1}` (`4963df23`, team-audit WIP) | PRESERVE CANDIDATE | Contains unique root `LICENSE` and stale docs edits; decide license disposition before cleanup. |
| `stash@{2}` (`f75bc408`, PowerShell/orb) | DELETE LATER | Superseded by current `ps-automation.ps1` and `core-orb.js`. |
| `stash@{3}` (`7af0dd8b`, engagement WIP) | DELETE LATER | Superseded by current code. |
| Original root untracked files | HELD (#223) | `PR-AUDIT-2026-10-29.md` and `mythos/docs/GAP-ANALYSIS-2026-09-02.md` are historical records; `mythos/ci.log`, `root-ci.log`, `opencode.jsonc` need cleanup decisions; `.worktrees/landing/.kee-lock-hash` is tool state. Disposition held for operator confirmation under #223 (Phase 7 inventory delivered read-only). |

**Exit gate:** Met — every existing change has a known disposition, and the integration baseline at `stabilization/phase-0-recovery` is verified by the full suite, docs checks, and an actual Electron boot.

## Phase 1 — Make the verification gates trustworthy

**Priority: P0 | Team: Devteam Harden and Release**
**Status: DONE (2026-12-19)**

| Issue | Required work | Status | Evidence |
|---|---|---|---|
| [#206](https://github.com/HailLucifer666/Agent_OS/issues/206) | Require passing tests before release publishing. | DONE | `fix/206-release-test-gate` @ `f380b8e9`; `release.yml` test job + `publish: needs: test`; `release.js` runs the suite before preflight/tag. |
| [#213](https://github.com/HailLucifer666/Agent_OS/issues/213) | Detect unexpected skips, incomplete test execution and false-green fixtures. | DONE (core; residual noted) | `fix/213-test-gate-blind-spots` @ `d9cdd890`; `tap-verdict` requires complete summaries + count invariant, bounds skips at 2 by default, reports skip names; removed 3 fixture-dependent allowlist skips via synthetic regular-file stat; Chrome-dependent DOM guards fail on CI when Chrome is absent; removed all `assert.ok(true)` placeholders and added a guard. Residual: broad source-model strictness (174 source-reading test files) and the 70-empty-catch test sweep remain a follow-up under Phase 7 #230/#218. |
| [#211](https://github.com/HailLucifer666/Agent_OS/issues/211) | Correct golden-path failure precedence and turn-specific action attribution. | DONE | `fix/211-golden-path-verdict` @ `cccc86bd` + `5a7b7191`; FAIL outranks PREREQ; `traceId` flows through `dispatchAction` and the server action relay; `captureTurn` credits only frames matching its own reqId. |
| [#214](https://github.com/HailLucifer666/Agent_OS/issues/214) | Gate deployment on passing CI, pin GitHub Actions and harden dependency update policy. | DONE (per plan recommendation) | `fix/214-ci-supply-chain` @ `0966f32e`; all Actions pinned to 40-hex SHAs with version comments + `persist-credentials: false`; dependabot 7-day cooldown + github-actions updater; PR-to-main trigger restored (push:main stays off to avoid double billing); 8.3 short TEMP/TMP rejected in both CI jobs; Render `autoDeploy: false`. |
| [#229](https://github.com/HailLucifer666/Agent_OS/issues/229) | Restrict CI token permissions. | DONE | `fix/229-ci-token-permissions` @ `9e1d5ac6`; workflow-level `contents: read` only. |

**Integration:** `stabilization/phase-1-verification-gates` merges all five issue branches. Full suite: **9050 tests, 9048 pass, 0 fail, 2 skipped**; `npm run docs:check` exit 0; file-size ratchet `mythos/server/index.js` at its 4680-line ceiling.

**Proof required:** A deliberately failing test must prevent publishing. A failed golden-path step must break the success streak. Actions from unrelated requests cannot count toward success.

- Publishing gate: `release.js` `evaluatePreflight` blocks `testsPassed: false` and missing verdicts (`test/release-script.test.js`); `release.yml` test job runs `node --test --test-reporter=tap`, `tap-verdict`, all docs gates and `publish` has `needs: test` (covered by `release-script.test.js`). No live GitHub Actions run yet (nothing pushed); the first tag push will exercise it.
- Golden-path failure precedence: `overallVerdict` puts `FAIL` above `PREREQ-MISSING` and the test asserts `[FAIL, PREREQ] -> FAIL`; `streakOf` keeps skipping PREREQ but breaks on FAIL/UNVERIFIED.
- Turn attribution: `golden-path-action-attribution.test.js` runs a real WS server with an interleaved action carrying `traceId: 'another-connection'` and verifies `captureTurn` records only its own reqId's action; `dispatchAction` and the server relay carry `traceId`.
- Residual for #213 is recorded above; no claim that source-model guards are now fail-closed or that all empty catches were removed.

## Phase 2 — Critical security and operator authority

**Priority: P0 | Team: Security Auditor and Devteam Harden**
**Status: DONE (2026-12-20)**

### 2A — Direct execution boundaries

| Issue | Required work | Status / Evidence |
|---|---|---|
| [#201](https://github.com/HailLucifer666/Agent_OS/issues/201) | Close command allowlist bypasses through arguments and subcommands. | DONE — `fix/201-command-allowlist` @ `3b07be03`. Strict argument allowlist: bare entry = zero args; every arg (flag or positional) must be listed; multi-word phrases pin order; installer keeps membership for its code-fixed stages, strict matcher for caller healthCommand. test 14/14 red-first; 4 probes RED. |
| [#202](https://github.com/HailLucifer666/Agent_OS/issues/202) | Guard browser navigation against private networks, loopback addresses and unsafe redirects. | DONE — `fix/202-browser-ssrf` @ `5307a0f9`. `browser-ssrf-guard.js` reuses `net-address`: pre-flight check + context-level Playwright route for redirect hops and subresources; unresolved hostnames deferred to the request-time layer (fail closed); `/vault/` mapping exempt. test 20/20 red-first; probes P1–P7 RED. |
| [#205](https://github.com/HailLucifer666/Agent_OS/issues/205) | Enforce skill path containment and the configured allowlist. | DONE — `fix/205-skill-containment` @ `66ddbf73`. Name regex + relPath checks + containment + allowlist-gated reads; `use_skill` repeats the checks with precise refusals. test 8/8 red-first; probes M1–M5 / M2b RED. |
| [#220](https://github.com/HailLucifer666/Agent_OS/issues/220) | Restrict model-supplied browser JavaScript execution. | DONE — `fix/220-browser-evaluate` @ `6fde76d4` (on #202). Refuses non-http(s)/private/loopback/.local pages; expression-only evaluation (statements throw, IIFEs work); T4 unchanged. test 14/14 red-first; probes M1–M3 RED. |
| [#226](https://github.com/HailLucifer666/Agent_OS/issues/226) | Establish an untrusted-content boundary for webpages, emails, documents and external tools. | DONE — `fix/226-untrusted-content` @ `6a28075e`. UNTRUSTED CONTENT RULE in RULES (both prompts); `<untrusted-content origin=...>` envelope with delimiter escaping for batch TOOL RESULTS; Live functionResponse contentTrust/origin fields. test 6/6 red-first; probes M1–M5 RED. |

### 2B — Server and data boundaries

| Issue | Required work | Status / Evidence |
|---|---|---|
| [#203](https://github.com/HailLucifer666/Agent_OS/issues/203) | Apply authentication, origin and rate-limit protections before expensive body parsing where applicable. | DONE — `fix/203-preauth-body-parse` @ `08a5c6e6`. JSON parser after origin + global limit + auth; `/api/auth/session` parses after its exchange limiter. test 6/6 red-first; probes M1–M4 RED. |
| [#221](https://github.com/HailLucifer666/Agent_OS/issues/221) | Correct rate limiting behind trusted proxies. | DONE — `fix/221-trusted-proxy-rate-limit` @ `d3fd774e` (on #203). `TRUST_PROXY_HOPS` (default 0); app.set trust proxy when > 0; render.yaml sets 1. test 3/3; probes RED. |
| [#228](https://github.com/HailLucifer666/Agent_OS/issues/228) | Ensure session cookies use secure transport behind TLS-terminating proxies. | DONE — `fix/228-secure-cookie-proxy` @ `478dbec2` (on #221). Behaviour via #221 trust proxy; test 3/3 + probe RED. |
| [#225](https://github.com/HailLucifer666/Agent_OS/issues/225) | Redact sensitive tool arguments before logs leave the application. | DONE — `fix/225-log-redaction` @ `69abb4eb` (on #228). `log-redact.js`; logger.emit redacts before any write; relay uses the same module; duplicate-signature logs argsHash. test 4/4 red-first; probes M1–M5 RED. |
| [#216](https://github.com/HailLucifer666/Agent_OS/issues/216) | Protect local credential files and conduct a targeted exposure assessment. | DONE — `fix/216-credential-file-protection` @ `3c03d5c0`. `*.env` in `.gitignore`, `.dockerignore`, `build.files`; test reads no secrets. Exposure (names only): `mythos/.env`, `Nvidia NIM.env`, `Hermes Agent/.env` exist untracked, ignored, absent from git history, excluded from packages — rotation is an operator action. |
| [#219](https://github.com/HailLucifer666/Agent_OS/issues/219) | Strengthen enforced Content Security Policy and protect renderer HTML insertion. | DONE — `fix/219-csp-and-html-guard` @ `b71e025b` (on #225). One enforced CSP (`script-src 'self' 'wasm-unsafe-eval'`; weather hosts in connect-src; `data:` in media-src); report-only removed; HUD HTML-sink guard with `xss-safe` markers. test 3/3 red-first + guard 2/2; probes P1–P4 RED. |

### 2C — Existing authorization PRs

- [x] [PR #160](https://github.com/HailLucifer666/Agent_OS/pull/160) — VERIFIED ALREADY IN BASELINE: `f0721647` (PR head) and the local follow-up `42acc92d` are ancestors of `718c2d7d` / the Phase 1 baseline. No unlanded PR work; the origin PR head is 3 of the 4 commits and CONFLICTING — operator decides whether to update/close it (nothing pushed).
- [x] [PR #162](https://github.com/HailLucifer666/Agent_OS/pull/162) — MERGED as `eb054ceb` with three conflicts resolved: `server/index.js` confirm-accept consent = `approvalConsentFor(decision) || consentForClickedConfirm(decision, surface)`; `authority-gate.js` union of B2a + BUG-446 goal + BUG-464 note consent regimes; `memory/index.js` keeps BUG-451 `inheritsDoubt` and BUG-464 `withoutOperatorLines`. Tests adapted: `notes-store` (c) uses the `take()` consent helper; `bug-464-background-writers` (d2) derives the union of the three regimes; `launch-app-authorization` accepts the two-minter line.
- [x] [PR #161](https://github.com/HailLucifer666/Agent_OS/pull/161) — MERGED clean as `dcee31ff`; 174/174 of its tests green on the integrated tree; the MODEL_BILLING_POLICY schema comment was compressed to hold the 870-line ratchet.

**Integration evidence (2026-12-20, `stabilization/phase-2-security-authority` @ `09c390fc` + this tracker commit):**

- Merge order / commits: #201 `8093cc5e`; #205 `ba24f7ec`; #220 (+#202) `3b6ba6b3`; #226 `24e69999`; #219 stack (#203,#221,#228,#225,#219) `002db003`; #216 `eb2b47e3`; PR #161 `dcee31ff`; PR #162 `eb054ceb`; docs sync `09c390fc`; review fixes `1d9c8a4d`; final docs sync + this tracker commit. The only textual conflict in 2A/2B was `live-tool-adapter.js`'s import line (kept both same-line imports to hold the ratchet).
- Full suite (TAP, free ports, long-form TEMP/TMP, `.cache/full-phase2-final.tap`): **9206 tests, 9204 pass, 0 fail, 2 skipped** (the two known Chrome/DOM skips), exit 0; the pre-review run was 9199/9197/0/2; every commit's pre-commit hook suite (branches, merge resolutions, review-fix commit) was 0 failures.
- `npm run docs:check` (TAP on stdin): exit 0 — sync-test-count, lint-bug-registry, build-index, build-capability-map, lint-env-flags all OK.
- Live server proof (`src/main.js`, real HTTP on a free port, throwaway vault, test token; 11/11): boot + `/health`; enforced CSP with `script-src` and no report-only header; unauthenticated malformed JSON → 401; unauthenticated route → 401; authenticated malformed JSON → 400; `POST /api/auth/session` → 200 + HttpOnly/SameSite=Strict cookie (no Secure over plain HTTP); that cookie authenticates `GET /api/status`; authenticated valid JSON → 200.
- Ratchets: prose ratchet ran with one dated RULES-block SWAP (still 9 sites); file-size ratchet at or under ceiling for every clamped file (server/index.js 4596/4680, schema 870/870, from-pc 1390/1390, live-tool-adapter 1448/1449, voice-agent 905/906, from-browser 1608/1610).
- `/kee preflight`-style: the generic `preflight.sh` targets a different repo layout (documented gotcha); the equivalent checks were run directly — suite, docs:check, per-issue red/green + mutation probes, independent read-only review, live proof.
- Independent read-only review (Explore subagent, security-auditor lens; read-only): 3 IMPORTANT + 6 ADVISORY findings + notes, all triaged in `1d9c8a4d`:
  - IMPORTANT, all FIXED: (1) the #202 request guard aborted `browser_navigate`'s own `/vault/` mapping (also found in self-attack) — explicit `allowPrefix` for the code-produced vault prefix; (2) `browser_evaluate`'s target check was deterministic-only and accepted a pre-loaded private-LAN hostname page — now the DNS-aware #202 classifier (fail closed on unresolved); (3) PR #162 merge left `GOAL_TOOLS` without click-confirm consent — `consentForClickedConfirm` now covers them.
  - ADVISORY, fixed: Secure cookie now reads the proxy-appended right-most `X-Forwarded-Proto` when a trusted proxy is configured (Express reads the forgeable left-most); WS-upgrade limiter follows the same trusted-proxy client-IP rule; log redaction covers `NAME=value` assignments and depth>5 objects; skill relPath validator rejects Windows trailing dot/space segments (exported for a direct unit assertion); late-outcome / confirm-resolved system notices wrap the embedded Result JSON in the untrusted envelope; #220 expression-only wording corrected (paren wrap rejects plain statement lists, not a sandbox).
  - ADVISORY, kept as recorded residuals: PR #161 lets MCP add-ons receive paid keys (its own test (h) pins the follow-up); CSP `connect-src ws:/wss:` + `img-src`/`frame-src` breadth; HTML-sink scanner gaps (`document.write`, `srcdoc`, `h({html})`, HTML files); WS interception and DNS rebinding in the attached browser.
  - Review-fix proof: 7 new regression tests, 9/9 mutation probes RED (restored), targeted suites 338/338.

**Residual risks / what remains open:**

- #202: DNS rebinding inside the attached browser (pinning the resolver needs a proxy or `--host-resolver-rules` at launch); WebSocket requests (`routeWebSocket`) and operator-opened localhost tabs are not guarded.
- #220: the target check is DNS-aware (fail closed); the paren wrap rejects plain statement lists, but a deliberate paren breakout can still reach statements — grammar hygiene, NOT a sandbox (T4 confirm remains the authority boundary).
- #226: the prompt rule is defence in depth; "refuse an action whose only justification is external content" is stated to the model, not mechanically enforced. Late-outcome / confirm-resolved notices now wrap the Result JSON in the envelope.
- #203: per-route tts limiters still run after the (now authenticated, globally limited) parse; the body-parser 2.4 bump stays with #207.
- #225: redaction is key-list + secret-pattern/assignment based; arbitrary non-pattern text is protected only where the one raw-args log site hashes args.
- #216: the three working-tree credential files should be rotated by the operator.
- #219: the HUD HTML-sink guard is a source-text heuristic (misses `document.write`, `srcdoc`, `h({html})`, HTML files); the enforced CSP still allows `connect-src ws: wss:` and `img-src`/`frame-src` to any http(s) host; Electron/HUD rendering under the enforced CSP was not attended in this run (served HUD + headers verified over HTTP).
- PR #161: MCP add-ons can still receive paid provider keys (its own test (h) pins the follow-up; operator decision 2026-10-06).
- PRs #160/#162/#161 remain OPEN on GitHub with stale heads; nothing was pushed (per instruction).

**Exit gate:** MET at the automated/code level: unauthorized actions fail at the execution boundary (command arguments, browser targets, skill paths, body-parse ordering, auth/limits, CSP), the token-gated routes now enforce auth before parsing, and the memory/goal/billing consent paths (#160 in baseline; #162 and #161 merged) gate model-initiated writes and spending behind operator authority. Attended voice/Electron verification is out of scope for this run and listed above.

## Phase 3 — Engagement and autonomous execution

**Priority: P0 | Team: Devteam Implement**
**Status: DONE (2026-12-20)** — `stabilization/phase-3-engagement` @ `a709ec14` (plus docs-sync/tracker commits on top)

Reused the existing local work in its dependency order, then built the parts the handoff left unbuilt.

| Step | Existing work / issue | Status / Evidence |
|---|---|---|
| 3.1 | [#198](https://github.com/HailLucifer666/Agent_OS/issues/198) — Require actual verification before completion | DONE — `codex/fix-engagement-verification` (`1c0ffa04`, `3aed0996`, `ab658006`) merged `9b4e12ab`. Verification evidence is required before COMPLETED; a required research check with no claims fails/blocks instead of passing silently; one committed blocked signal. |
| 3.2 | [#199](https://github.com/HailLucifer666/Agent_OS/issues/199) — Resume engagement after stage approval | DONE — `codex/engagement-stage-approval` (`6e104565`, `413e9d19`, `983593f0`, `af3fbf01`) merged `bf41879a` (restacked onto 1A at merge). Approve commits EXECUTING against the durable plan-revision/checkpoint proof and resumes the runner; restart after approval does not re-ask; expiry re-prompts (`onStale`) instead of rejecting. |
| 3.3 | Integrate existing action receipts and restart-safe retry handling | DONE — `codex/engagement-action-receipts` (`e09d44ba`, `14f197b3`, `9f7f3d6c`) merged `41174363`. Durable receipts keyed `op1:<engId>:<planRevision>:<stageId>:<identity>`; confirmed skipped, proven-not-applied retried, uncertain parked or resumed only under a producer `dedupesOperation`; `POST /api/engagements/:id/reconcile` (retry/abandon). |
| 3.4 | [#204](https://github.com/HailLucifer666/Agent_OS/issues/204) — Contain expired checkpoint failures | DONE — `codex/checkpoint-expiry-containment` (`cb90b377`) merged `0c639957`; one terminal `expire()` path for sweep and resolve, contained settle with sanitized anomalies, `isExpired` `>=`; child-process crash proof. |
| 3.5 | [#200](https://github.com/HailLucifer666/Agent_OS/issues/200) — Resolve unanswerable autonomous confirmations | DONE — `fix/200-autonomous-confirm-denial` `4bdebccf` (merge `1b4d8c4b`). Cortex refuses tier-3/4 `requireConfirm` up front (`action.denied`, `autonomous-confirm-unanswerable`, guidance to request it directly; zero confirm, zero dispatch). Tier-2 system confirms remain answerable; a goal-scoped build grant and an operator-driven tier-3 confirm still work (issue-200 test). |
| 3.6 | Integrate existing interrupted-operation handling | DONE — recording half `codex/autonomous-operation-deadlines` (`cd791e09`) merged `e9406b40` (fourth world-state `aborted-in-flight` on plan steps). Owed parts built in `fix/goal-operation-identity` `d80a980c` (merge `116a256a`): durable goal-level operation receipts `gop1:<goalId>:<tool>:<hash(args)>` written before invoke and settled with 1C's `classify()`; an open/uncertain receipt blocks the same action at the dispatch boundary and pauses the goal (`operation-uncertain`); operator resume = retry once; crash-left `attempted` → `uncertain` on load; Forge created-project vs finished-build pinned by `forge-created-vs-finished.test.js`. |
| 3.7 | [#210](https://github.com/HailLucifer666/Agent_OS/issues/210) — Resolve the cortex timeout and orphaned execution problem | DONE — `fix/210-cortex-operation-signal` `4f565dc0` (merge `e78e0135`). `operationSignal(tool, budgetMs, cancelSignal)` gives self-timed tools NO dispatcher deadline (own budget governs), ordinary tools their deadline, both the session cancellation via `AbortSignal.any`; cortex owns a per-session `AbortController` and `stop()` aborts it so an in-flight dispatch is cancelled separately from its deadline. |
| — | State-machine checklist gap found while testing rejection | DONE — `fix/stage-approval-rejection-continuation` `e667579b` (merge `a709ec14`): a rejected stage approval used to strand the record in REPAIRING forever; now the continuation spends one repair unit through `runRepair`, re-enters the stage loop (re-prompts), and blocks at the repair cap. |

### Required state-machine tests

- [x] Approval accepted, rejected and expired. — accepted/expired: `engagements/stage-approval.test.js`; rejected: `phase3-state-machine-contract.test.js` (reject → re-prompt → cap → BLOCKED; reject then approve → COMPLETED).
- [x] Restart before and after approval. — `engagements/stage-approval.test.js` ("a restarted process re-arms the same approval rule", "a restart after the approval committed does not ask the operator again").
- [x] Action succeeds but recording its receipt fails. — `engagements/wave1c-action-receipts.test.js` (pre-dispatch write failure dispatches nothing, `receipt-write-failed:<tool>`), `engagements/wave1c-reconciliation.test.js` (settle-write failure, legacy seed write failure).
- [x] An interrupted action whose result remains unknown. — `goal-operation-uncertainty.test.js` (aborted-in-flight plan step), `goal-operation-identity.test.js` (uncertain receipt, pause, overlap block, crash recovery), `engagements/wave1c-reconciliation.test.js` (parked uncertain action + reconcile).
- [x] Verification unavailable or skipped. — `engagements/wave1a-verification.test.js` ("an unavailable required verifier leaves the engagement on disk in VERIFYING", "an explicitly optional unavailable verifier records an optional skip", breaker-open unavailable).
- [x] Retry after partial success. — `engagements/wave1c-action-receipts.test.js` ("the confirmed prep action is skipped and only the uncertain send is resumed"; confirmed first action not replayed on repair) and `goal-operation-identity.test.js` (resume = one retry).
- [x] Long-running build exceeding the default 30-second timeout. — `issue-210-cortex-operation-deadline.test.js` ("a self-timed build longer than ACTION_TIMEOUT_MS completes instead of being abandoned" — controlled budget; negative control: an ordinary tool over budget is still cut and reported aborted-in-flight).

**Integration evidence (2026-12-20, `stabilization/phase-3-engagement` @ `e824529d` — review-fix merge on top of `1da44a71` docs sync on `a709ec14`):**

- Merge order: 1A `9b4e12ab`; 1B `bf41879a`; 1C `41174363`; 1D `0c639957` + `846a6409`; 1.5A `e9406b40`; #210 `e78e0135` (branch `4f565dc0`); #200 `1b4d8c4b` (branch `4bdebccf`); goal-operation-identity `116a256a` (branch `d80a980c`); rejection continuation `a709ec14` (branch `e667579b`); docs sync `1da44a71`; review fixes `e824529d` (branch `5c9f9aa7`).
- Merge resolutions in the reused stack: `executor.js` requires + factory order (1A/1B/1C), `dispatch-action.js` kept both `traceId` (Phase 1 #211) and `notExecuted` (1C) / `abortedInFlight` (1.5A), `verifyStage` factory moved before `createActionStageRunner` (TDZ found by the 1C hook run), event-name allowlist + telemetry baseline gained `goal.operation-uncertain`.
- Cross-branch semantic adaptations (each documented in the test file): BUG-446 goal-halt fixture (`required:false`, `acquireMutex`, START_SITES), phase5 verification-repair test to 1C (confirmed action not replayed; legacy store keeps the "verification could not be repaired" branch), p9-diffs/BUG-282/BUG-446 (2o) confirm fixtures moved to tier 2 because tier-3/4 autonomous confirms are refused (#200).
- Two load-sensitive tests fixed at the root while integrating: lifecycle hard-exit timer disarmed before its `setImmediate` yield (`846a6409`, new BUG-437 (c2) test red-first) and the BUG-354 cua fake handshake answered synchronously instead of racing the 30 ms `commandTimeoutMs` (`e667579b`); the stage-approval leftover-prompt test's 60 ms TTL raced the approve call under load and now uses 1 s and waits to the persisted expiry (`846a6409`).
- Full suite (TAP, free ports, long-form TEMP/TMP, `.cache/phase3-final2.tap` after the review fixes): **9387 tests, 9385 pass, 0 fail, 2 skipped** (the two known Chrome/DOM skips), exit 0 (pre-review-fix run `.cache/phase3-final.tap`: 9382/9380/0/2).
- Docs gates: `sync-test-count --write` (README/ROADMAP 9387/9385/0/2; `build-capability-map --write` vitals.tests 9387) then the five gates exit 0 (`sync-test-count --check`, `lint-bug-registry`, `build-index --check`, `build-capability-map --check`, `lint-env-flags`).
- Live server proof (`.cache/phase3-live-proof.js`, `src/main.js` real HTTP, throwaway vault, test token; **13/13**): boot + `/health`; HUD `/`; unauthenticated `/api/goals` → 401; authenticated `GET /api/goals` 200; `POST /api/goals` 200 and persisted to `Goals/`; `POST /api/goals/:id/resume` on a non-paused goal → 409; `GET /api/engagements` 200; `POST /api/engagements` 200 (DRAFT) and `GET /api/engagements/:id` round-trip; `POST /api/engagements/:id/reconcile` → 400 (no operationId) and 404 (unknown engagement, from the executor); `GET /api/checkpoints` 200.
- Mutation probes (all RED, restored): #210 3/3 (unconditional cortex timeout, stop() not aborting, self-timed getting a deadline); #200 3/3 (denial never triggers, tier 3 not denied, guidance text dropped); goal operations 5/5 (begin never blocks, settle never pauses, resume issues no retry, crash recovery disabled, settle not called); rejection continuation 1/1; review fixes 8/8 (R1 classify reverted to `receipts.classify`, R2 resume retries attempted, R3 crash-recovery resume grants retry, R4 begin failure fails open, R5 denial throttle removed, R6 park version bump removed, R7 reject commit seam disabled, R8 init REPAIRING recovery removed).
- Independent read-only review (Explore subagent, security/correctness lens, HEAD `a709ec14`): 2 IMPORTANT + 4 ADVISORY + 1 NIT, all addressed in `5c9f9aa7` (merge `e824529d`):
  - IMPORTANT, fixed: (1) goal receipts classified with 1C's engagement `classify()` — ordinary failures and unverified successes became `uncertain` and paused the goal; now `goals/goal-operations.classifyForGoal` treats ONLY an aborted-in-flight dispatch (`effectMayHaveLanded`, or contradictory `ok:true+notExecuted`) as uncertain (`failed` / `unverified` resolve without pausing). (2) a resume granted a retry for an open `attempted` receipt (duplicate-dispatch window) and any activation counted — now only settled `uncertain` receipts get the one retry, and `crash-recovery-resumed` grants none.
  - IMPORTANT/ADVISORY, fixed: (3) rejected-approval continuation was not crash-safe (a crash after `rejectWithFeedback` left REPAIRING, and `init()` ignored REPAIRING) — `init()` now resumes REPAIRING through `runRepair` + re-entry, and `transitionEngagement` clears `pendingStageApproval` on `rejectWithFeedback`. (4) `checkpoints.resolve` reported `ok:true` for a rejected checkpoint whose transition failed — new `commitReject` seam returns `ok:false` and restores the prompt. (5) goal-receipt begin failures failed open and the block wrote no audit row — now fail closed (`goal-operation-check-failed`, reservation released, audit row). (6) tier-3/4 denial had no suppression (one `action.denied` per tick) — throttled per action key (60 s). (7) NIT: stage-approval `park()` now bumps `record.version` like other transitions.
  - Review-fix proof: 5 new/updated tests (goal-path classification incl. throw + unverified against the real GoalSystem, resume-vs-attempted, crash-recovery resume, fail-closed receipt check, denial throttle, refused-rejection honesty, REPAIRING recovery, version bump); 8/8 probes RED; 20/20 in the three updated files; 536 targeted green.
- `/kee preflight`-style: the generic `preflight.sh` targets a different repo layout (documented gotcha); the equivalent checks were run directly — suite, docs gates, per-branch red/green + mutation probes, independent read-only review, live proof.

**Residual risks / what remains open:**

- #200: an autonomous (cortex) action at tier 3/4 now never runs — it is denied with guidance (reported at most once per 60 s per action key; the planner still re-plans each tick, so the brain call is not throttled). There is no HUD surface that shows the denial yet beyond the `action.denied` event/audit trail.
- #210: the hub's `raceSignal` still stops WAITING rather than cancelling effectors that ignore `ctx.signal`; the contract now passes cancellation to the worker (effectors that honour `ctx.signal` abort), and self-timed tools are no longer cut by the cortex deadline. Forge's runner (`forge-runner.js` → dsh adapter `runTask`) does not yet forward a signal into its child process, so cancelling a running build still waits for the engine's own budget.
- Goal operation receipts: `operationIdFor` keys on goal + tool + canonical args, so two deliberate consecutive identical actions for one goal share a receipt (confirmed receipts do not block repeats, so this is only a coalescing of history/attempt counts). Uncertain receipts block only the exact same tool+args; the goal pauses so the operator sees it. A crash-recovery auto-resume (`crash-recovery-resumed`) does not clear the uncertainty — the receipt stays blocked until the operator resumes. `goal.operations` grows up to 40 receipts (unresolved are never pruned).
- 1B review finding #4 remains: no shipped HUD surface displays a stage-approval checkpoint prompt (the transport was exercised against a real booted server; the engagement view still subscribes to no checkpoint event).
- BUG-484 (confirm-parked action stage repaired/re-run then blocks) stays filed, not fixed; 1C's `reconciliationRequired` branch is a different path.
- 1C: no shipped effector declares `dedupesOperation` yet, so an uncertain engagement action parks until an operator resolves it; receipts are capped per operation but operations are never pruned; the mutex is in-process.
- 1D: the audit-before-finalize order means a throwing `auditWriter.write` leaves the record out of history (reported by anomaly, not transactionally).
- #210/1.5A: the server's `sharedDispatch` wrapper (`server/index.js`) still does not forward a caller `ctx.signal`; no server caller passes one today.

**Exit gate:** MET at the automated/live level: every workflow reaches an accurate, recoverable state — stage approvals commit and resume (accept/reject/expire all leave a live path), rejected approvals repair and re-prompt to a capped BLOCKED, expired checkpoints settle without crashing the sweep, uncertain engagement actions park for explicit reconciliation, uncertain goal operations persist, pause the goal and resume as a single retry, verification cannot be skipped into COMPLETED, and a long-running self-timed build is no longer abandoned at 30 s or left orphaned silently. Attended voice/Electron verification remains out of scope for this run and is listed above.

## Phase 4 — Land the complete CUA stack

**Priority: P1 | Team: Devteam Implement and desktop QA**
**Status: DONE (2026-12-20) — automated integration, review, tests and preflight complete; attended live verification 9/9 PASS (method caveat recorded); merged into `stabilization/phase-4-cua` @ `41c8ef85`**

This phase integrates all CUA slices, including `4f927287`, `2938eb50` and `fdbf5ebb`.

- [x] Bring the complete CUA branch up to date with the recovered and hardened `main` (merged into `stabilization/phase-4-cua` @ `4c4ce0b5`).
- [x] Review the combined diff, especially desktop input gates, PowerShell automation, tool permissions and voice evidence (3 independent reviewers; findings fixed in `25eb2b6d` + `e23c290c`).
- [x] Rerun all targeted regression tests and mutation probes (targeted 423/423; probe sets 12+20+17+30+38+6 RED; slice5 sweep dispositioned).
- [x] Review [PR #154](https://github.com/HailLucifer666/Agent_OS/pull/154) for browser connection and disconnect evidence (APPROVE — review only, not merged).
- [x] Run the full test suite, documentation checks and independent Kee preflight (9688/9686/0/2; docs gates exit 0; preflight FAIL 0, 317 CHECK answered).
- [x] Conduct attended live verification (rows 1–9 PASS; evidence `work/phase-4-attended/.cache/p4-live/evidence/`; BUG-488..491 promoted; merged `41c8ef85`).

**Execution record (2026-12-20).** Branch `stabilization/phase-4-cua` off `stabilization/phase-3-engagement` (`5e32c9db`): merge `4c4ce0b5` of `fix/cua-gate-residuals` @ `5cde3afb` (31-commit CUA stack), review fixes `25eb2b6d`, lifecycle branch pins `e23c290c`. Conflict resolutions: `server/index.js` keeps `consentForClickedConfirm` and adds `connectionId`; `from-desktop.js` keeps BUG-446 consent and adds `desktop:true`; README/ROADMAP/index regenerated; `schema.js` comments trimmed to its 870-line ratchet. Review findings fixed: missing `input-target` SHAPES for `cua_set_value`/`cua_press_key`/`cua_type_text`; hyphenated prohibitions (`don't double-click`) bypassing `prohibits()`; capture start/stop race (getDisplayMedia/video.play pending; disabled/no-key terminal close) via generation token + `terminalClosed`; `desktop_click` alreadySelected reported as verified; missing read counterparts; dead `!active` guard removed. Answered residuals (not regressions): batch voice path never runs `judgeTrustedAction` (pre-existing Phase 3 gap, merge widens to desktop_click/cua_double_click); PS 1.2 s subtree stability heuristic can miss 2–5 s tickers; `set_value` excluded from timeout-kill budget (prior pinned design); some renderer/server wiring is source-pin-only; `window_id` belongs-to-pid rests on the driver contract; `verdict('baseline')` is a deliberate unreachable backstop. PR #154 (BUG-477) reviewed: APPROVE, clean and mergeable, tests sound; not merged (outside CUA stack; operator owns PR merges). Verification: targeted 423/423; full TAP suite 9688 tests / 9686 pass / 0 fail / 2 skipped; docs gates exit 0; probes red and restored sha256-exact (`.cache/phase4-probes/SUMMARY.md`); boot proof on isolated port 61802 (`/health` ok, `/api/config/s2s` screenShare burstFps 2 / burstTailMs 3000, 198 effectors); preflight report `.cache/kee-preflight/e23c290c-20261220-071110.md` FAIL 0, 317 CHECK all answered. Nothing pushed; `main` untouched; `fix/cua-gate-residuals` never switched, edited or pushed.

**Attended live verification (2026-12-20).** Rows 1–9 all PASS on the isolated Electron app (port 62430, worktree build `g35d254f4`, isolated vault `.cache/p4-live/vault`), evidence under `.worktrees/phase-4-attended/.cache/p4-live/evidence/` (`00-boot-baseline.json`, `SUMMARY-rows5-9.json`, `row1-*` .. `row9-*`). Row 1 desktop controls: target pid/title and 7 numbered controls correct; numbered click #3 changed title to WATCHED. Row 2 pointer tools: `see_and_click` OCR-confirmed click, `cua_double_click`/`cua_right_click`/`cua_drag`/`cua_scroll` delivered (title markers CLICK_OK/DBL_OK/RIGHT_OK/DRAG_OK/SCROLL_OK). Row 3 OCR: ambiguous "Repeat label" refused listing 2 matches, unrelated "Purple elephant" refused cannot-see, window unchanged. Row 4 BUG-488: `see_and_click`/`desktop_click`/`click_at` with pre-existing expect delivered the click and returned unverified baseline reason; positive controls verified. Rows 5–7: BUG-489 close during in-flight tool forced `live-screen-rate active:false fps:0.5` and video gaps returned to ~2000 ms; BUG-490 HUD-typed Live utterance — `ui_type`/`cua_type_text` returned unverified and transcript said it could not confirm; BUG-491 old tool completion after close emitted no rate message, new session burst 2 fps → tail → 0.5 fps. Row 8 browser: `browser_launch_debug brave` → YouTube → search Big Buck Bunny → official video `aqz-KE-bpKQ`, `state.video playing:true`, currentTime 210.91 → 215.25 → 271.5, paused via snapshot. Row 9 permissions: `AUTONOMOUS_MAX_TIER=2`; tier-4 `browser_evaluate` refused `tier-4-always-confirm`; tier-3 `cua_right_click` raised confirm modal with no action before decision; Deny rejected + assistant declined, title unchanged; Approve dispatched. **Method caveat:** rows 5–9 were driven via HUD WebSocket typed utterances and CDP DOM clicks of HUD voice/confirm controls inside a real Gemini Live session — physical microphone speech (row 6) and manual operator clicks (row 9) were not exercised. **Anomaly (triage owed, no runtime patch):** after the second live-close during an in-flight tool, auto-reopen `live-open` at 13:47:51.220Z produced `live-state opening` only at 13:51:26.163Z (~3m35s, near the ~10-min session ceiling); capture stayed 0.5 fps. BUG-488..491 promoted to `fixed | currently verified` in `BUGS.md` + regenerated `index.html` (`67187be8`, `1c62ae2e`); merged into `stabilization/phase-4-cua` as `41c8ef85`.

### Live verification matrix

All rows observed and recorded on 2026-12-20 (isolated Electron app; real Gemini Live for rows 5–9; caveat above).

| Area | Required result | Status | Evidence |
|---|---|---|---|
| Desktop controls | Target and numbered control correctly identified | PASS | `row1-desktop-controls.json`, `row1-desktop_click.json` |
| Pointer tools | Click, drag, scroll and right-click delivered to intended window | PASS | `row2-pointer.json` |
| OCR | Ambiguous and unrelated text refused | PASS | `row3-ocr-refusal.json` |
| BUG-488 | Pre-existing text cannot prove a successful click | PASS | `row4-bug488-see-and-click.json`, `row4-bug488-desktop-click-and-click-at.json` |
| BUG-489 | Capture returns to base rate after close | PASS | `row5-bug489-close-during-tool.json`, `row5-7-bug489-bug491-live.json` |
| BUG-490 | Voice reports accurately reflect typing evidence | PASS | `row6-bug490-typing.json`, `row6b-bug490-cua-typing.json` |
| BUG-491 | An old operation cannot interfere with a new capture session | PASS | `row5-7-bug489-bug491-live.json`, `row7-bug491-reopened-session-burst.json` |
| Browser | YouTube navigation and playback verified | PASS | `row8-step1..13*.json` (real playback `playing:true`, currentTime advancing, paused) |
| Permissions | Operator approval boundaries enforced | PASS | `row9-approval-boundaries.json`, `row8-step9-eval-1.json` |

**Exit gate:** The full desktop stack passes both automated and real-world verification. The operator-confirmed voice allowlist remains part of the validated behavior.

## Phase 5 — Runtime reliability and accounting

**Priority: P1 | Team: Devteam Implement**
**Status: DONE (2026-12-20) — worker branch `work/phase-5-runtime` @ `28fd6758`; integrated into `stabilization/phase-5-runtime` @ `482ea5f5`**

| Issue | Required work | Status |
|---|---|---|
| [#208](https://github.com/HailLucifer666/Agent_OS/issues/208) | Calculate daily provider quotas from accurate persisted counters and provider-specific time zones. | DONE — `3f456636` (merge `7962de83`) |
| [#209](https://github.com/HailLucifer666/Agent_OS/issues/209) | Remove leaked event subscriptions when Live sessions disconnect. | DONE — `39c93e5b` (merge `09142047`) |
| [#212](https://github.com/HailLucifer666/Agent_OS/issues/212) | Prevent an offline build retry from shipping an artifact that failed verification. | DONE — `ff75ab19` (merge `8bbf7509`) |
| [#222](https://github.com/HailLucifer666/Agent_OS/issues/222) | Replace collision-prone generated entity identifiers. | DONE — `b6a05e89` (merge `75946537`) |

- [x] Review [PR #163](https://github.com/HailLucifer666/Agent_OS/pull/163) for validated speech measurement and sentence-release decisions. Its actual playback integration must be assessed before completion. — REVIEWED read-only (remote untouched): SOUND, ported locally (C0 `live-frame-trace.js`, C1 `speech-release.js` + `tool-effect.js`; `c68a04bb`, merge `d2e17d43`); playback integration assessed **NONE** (speech-release has no runtime caller, tool-effect no consumer, live-frame-trace logs only behind default-off `LIVE_FRAME_TRACE`; C2–C5/C7 not built — validated-speech protection is not active yet).

**Execution record (2026-12-20).** Worker branch `work/phase-5-runtime`: #212 `ff75ab19` (verification-retry null/offline/aborted fails the job with reason and first-pass issues; 5/5 red-first, 5 probes RED), #209 `39c93e5b` (live-tool-adapter retains bus unsubscribe, idempotent `destroy()`, server ws close releases before map delete; 4/4 red-first, 4 probes RED), #222 `b6a05e89` (9 id sites across calendar/pipeline/kanban×2/build-runner/4 server request ids → `crypto.randomUUID`; 5/5 red-first frozen-clock test, 9 probes RED; integrator applied the stalled worker's stash), #208 `3f456636` (persisted per-provider-timezone day counters in `spend.js`/`quota.js`; 5+ red-first, 8 probes RED incl. DST), PR #163 port `c68a04bb`. Preflight evidence tests `17a5e965` (+10 tests + tightened trace pin; 49 P2 rows sabotage-red on `28fd6758`); independent reviewer on `d2e17d43`: 11 findings, 0 critical/important — fixed in `3dd0fd48`/`e2752ba1` (re-attach double-count, interrupted-frame stale turn, empty online retry content, source-pin comment stripping, array byProviderDay, duplicate corrupt anomaly, bare latency line, audio mime gating), answered (resetsTz unmeasured provider premise; P7 scope); cleanup `28fd6758`. Verification on `28fd6758`: full TAP **9760 / 9758 / 0 / 2** (`.worktrees/phase-5-runtime/.cache/phase5-final3.tap`); preflight `.cache/kee-preflight/28fd6758-20261221-010125.md` FAIL 0 / CHECK 57 all answered / PASS 7; boot proof `/health {"ok":true,"authRequired":false}`, clean stop. Integration: merge `9410e794`, docs sync `482ea5f5` (README/ROADMAP/index 9760/9758/0/2, 201 effectors, 140 voice-reachable); merged full TAP 9760/9758/0/2. Residuals: `resetsTz` truth unmeasured from this checkout (provider docs/live check owed); speech-release tuning unmeasured until attended C0 run; trace source-pin is a pin (not runtime wiring); `scripts/verify-lib.js` test helper keeps its old id pattern (#222 scope).

**Exit gate:** MET — reconnects (#209), restarts (#208 persisted counters), offline providers (#212), concurrent operations (#209/#222) and failed builds (#212) produce consistent, honestly reported results.

## Phase 6 — Dependency and deployment hardening

**Priority: P1 | Team: Devteam Release and Security**
**Status: DONE (2026-12-20) — worker branch `work/phase-6-hardening` @ `ec969eb3`; integrated into `stabilization/phase-6-hardening` @ `2e528af7`**

| Issue | Required work | Status |
|---|---|---|
| [#207](https://github.com/HailLucifer666/Agent_OS/issues/207) | Reproduce the dependency vulnerability audit and apply compatible security updates. | DONE — `a06e41b7` (merge `fde1d8cf`); root 17→11 moderate (0 high/0 crit), mythos 20→5 moderate (0 high/0 crit); `DEPENDENCY-AUDIT` doc |
| [#224](https://github.com/HailLucifer666/Agent_OS/issues/224) | Harden Docker permissions, dependencies, base image, health checks and build context. | DONE — `5bf7ca66`/`e2137185` (merge `9e8fb7c9`); static conformance only (no Docker CLI — residual) |
| [#227](https://github.com/HailLucifer666/Agent_OS/issues/227) | Implement backup, restore verification, health monitoring and alerting. | DONE — `f0f1a45f`/`455c4aeb` (merge `cdae508f`); scripts + runbook, no server route |
| [#215](https://github.com/HailLucifer666/Agent_OS/issues/215) | Resolve the unsigned Windows installer and update-integrity decision. | DONE — `ab34aaaa`/`f8073fbf` (merge `7a3e1e52`); recommendation: stay unsigned + documented risk in `SECURITY.md`, buy cert before commercial; autoDownload stays true per 2026-08-11 decision |

### Existing dependency PRs

| PR | Dependency | Status |
|---|---|---|
| [#197](https://github.com/HailLucifer666/Agent_OS/pull/197) | Electron | DONE — 45.7.0 (`bce10fd8`/`97492c58`, merge `a0f34cb9`/`977655e8`); packaged boot proof |
| [#196](https://github.com/HailLucifer666/Agent_OS/pull/196) | Playwright | DONE — playwright-core 1.66.0 (`9eb778e0`, merge `e0ddddaa`) |
| [#195](https://github.com/HailLucifer666/Agent_OS/pull/195) | WebSocket | DONE — ws 8.23.2 (`dcc1d0f3`/`9f89602e`, merge `a2403a4e`) |
| [#194](https://github.com/HailLucifer666/Agent_OS/pull/194) | MediaPipe | DONE — @mediapipe/tasks-vision 1.4.0 (`5d62fdf3`/`045713f7`, merge `ae030ab5`) |
| [#177](https://github.com/HailLucifer666/Agent_OS/pull/177) | Electron Adblocker | DONE — @ghostery/adblocker-electron 2.20.3 (`f6e73f98`, merge `430d6d5b`) |
| [#176](https://github.com/HailLucifer666/Agent_OS/pull/176) | ONNX Runtime | DONE — onnxruntime-web 1.31.1 + version-keyed vendor mount (`9238371c`/`ed2c26fc`, merge `aa1e0fed`/`c2f9d256`) |

**Execution record (2026-12-20).** Worker branch `work/phase-6-hardening` @ `ec969eb3` (base `35d254f4`): every dependency PR and issue had its own branch, isolated lockfile diff, affected workflow tests and independent reviewer; two closing reviewers raised 8 findings, all fixed/answered (`45781ab5`, `9dc5e249`). Verification on `ec969eb3`: full TAP **9738 / 9736 / 0 / 2** (`.worktrees/phase-6-hardening/.cache/phase6/final2.tap`); docs gates exit 0; preflight `.cache/kee-preflight/ec969eb3-20261220-232426.md` FAIL 0 / CHECK 118 answered / PASS 8; packaged Electron 45.7.0 proof: `npm run dist` clean NSIS + `verify-package-contents` clean + `dist/win-unpacked/MYTHOS.exe` `/health` 200; React/voice/browser workflows exercised by affected test suites. Integration into `stabilization/phase-6-hardening`: merge `2e528af7` (conflicts only README/ROADMAP/index generated counts → resolved + `docs:write`), both roots `npm ci` + Electron 45.7.0 binary; merged full TAP **9810 / 9808 / 0 / 2** (`.worktrees/stabilization/.cache/phase56-full1.tap`); docs gates exit 0 (9810/9808/0/2, 201 effectors, 140 voice-reachable); live boot proof `/health {"ok":true,"authRequired":false}`; merged preflight `.cache/kee-preflight/2e528af7-20261221-014313.md` FAIL 0 / CHECK 167 all answered / PASS 8. Residuals: Docker image not built (no Docker CLI; static F4/F5 conformance + healthcheck test + omit-dev simulation only); Render `/data` ownership uid 1000; dependency-audit residual moderates (exceljs chain, electron-builder dev chain) + override-refresh obligation; attended live voice/camera + verify-wakeword harness; verify-wakeword/vendor-mounts defensive branches and missing-vendor install not test-pinned (documented residuals).

Critical and exploitable dependency fixes should be advanced into Phase 2 when the vulnerability assessment warrants it.

Each dependency update must pass the affected real workflow, particularly voice, screen analysis, browser automation and packaged Electron startup.

## Phase 7 — Maintainability and documentation

**Priority: P2 | Team: Devteam Harden**
**Status: COMPLETE, Release Readiness Gate PASS WITH NOTES (2026-12-21), and pushed to `origin` (audited head `fbb01fc9`, gate record `24107904`, gate-note fixes on top; push-only; `main` untouched) — #218 #230 #217 DONE; #223 inventory delivered, deletions HELD; H-1 resolved (GitHub private vulnerability reporting enabled); accepted notes recorded below**

| Issue | Required work | Status |
|---|---|---|
| [#218](https://github.com/HailLucifer666/Agent_OS/issues/218) | Reduce oversized modules through responsibility-based extraction and existing size guards. | DONE — `from-pc-screen.js` (from-pc.js 1389→1203, ratchet lowered 1390→1203) + `live-reasoning-strip.js` (live-session.js 1144→1004, ratchet lowered); 2 extractions, characterization tests first, review ordering fix + test |
| [#230](https://github.com/HailLucifer666/Agent_OS/issues/230) | Verify the 12 suspected coverage gaps and add behavioral tests where missing. | DONE — 5 real gaps covered: 4 new test files, 37 tests at `d5aea20d` (boot-banner 6, design-search 12, run-skill-tool 12, forge-prompts 7) + 3 boot-banner TTY child tests added by review = 40 at final head; 7 mapped as not-real (exercised via consumers; mapping below); 12 mutation probes RED (P1–P12, restored sha256-exact; `.worktrees/phase-7-maintain/.cache/phase7/probes-230-results.json`) |
| [#217](https://github.com/HailLucifer666/Agent_OS/issues/217) | Reconcile documentation, test counts, BUGS register and security contact. | DONE — AGENTS/CLAUDE/CONTRIBUTING/BUGS/SECURITY/THIRD_PARTY_NOTICES/README Deploy/.githooks; generated counts synced by integrator `docs:write` (9877/9875/0/2) |
| [#223](https://github.com/HailLucifer666/Agent_OS/issues/223) | Recover useful work and clean obsolete worktrees, logs and experiments. | INVENTORY DELIVERED (read-only) — deletions HELD pending operator confirmation |

**#230 not-real mapping (7 modules exercised through consumer tests, recorded 2026-12-21):**

| Module | Consumer test / path |
|---|---|
| `src/core/dsh-location.js` | `test/bug-402-shared-dsh-location.test.js` (setup-dsh + dsh-agent adapter) |
| `src/core/effectors/messaging-enter.js` | `test/bug-476-timed-out-send-is-fenced.test.js` (send_key Enter fence) |
| `src/core/effectors/open-file-picker.js` | `test/bug-398-cluster-a-screen-targeting.test.js` / `bug-398-cluster-b-narration.test.js` (row 11 — `open_file`) |
| `src/core/immune/known-conditions.js` | `test/bug-449-spoken-tool-syntax.test.js`, `test/bug-324-anomaly-must-report-a-cause-it-knows.test.js` (healer) |
| `src/core/server/vendor-mounts.js` | `test/static-asset-perf.test.js` (versioned mounts) |
| `src/core/voice/claim-overlap.js` | `test/bug-448-one-action-two-categories.test.js` (claim checks) |
| `src/core/voice/procedure-attribution.js` | `test/procedure-guidance.test.js` (procedure guidance) |

The oversized files need incremental decomposition through focused PRs, with tests protecting their current behavior.

**Coverage of GitHub issues: 33/33.**

**Gate notes (2026-12-21, PASS WITH NOTES — closed by post-gate fixes 2026-12-21):** H-1 FIXED — GitHub private vulnerability reporting enabled on the repo (`gh api repos/HailLucifer666/Agent_OS/private-vulnerability-reporting` → `{"enabled":true}`), so `SECURITY.md`'s channel is live. M-1 FIXED — `probes-230.js` re-run; `.worktrees/phase-7-maintain/.cache/phase7/probes-230-results.json` now holds P1–P12 all RED, files restored exact. Code-audit MEDIUM FIXED — `forge-prompts.js` `extractJsonObject` brace scan skips quoted-string bodies, tests added for string-embedded braces/brackets and escaped quotes. Code-audit LOWs FIXED — `data-loader.js` `searchDomain` own-property guard + prototype-key tests; stale comment pointers in `live-session.js:551` and `reasoning-leak-2026-08-12-fixtures.test.js` re-pointed to `live-reasoning-strip.js`; security LOW fixture name replaced with `Example Person`. Gap L-1 FIXED — seven-row mapping added above. Gap L-2 FIXED — §2 row reworded HELD (#223). Clean-room CI FIXED/PASS — `gh workflow run ci.yml --ref stabilization/phase-7-maintain`: run `50823766026` failed at the #214 TEMP guard → `518f6758` pins a long-form workspace-root `.cache/ci-temp`; run `50829461271` passed e2e and found 3 test-job failures → `8894ba7f` resolves temp from `GITHUB_WORKSPACE`, adds test-side ref'd keepalives for BUG-456 `(k)` / BUG-457 `(l)`, and records `@img/sharp-wasm32` in EXCEPTIONS + THIRD_PARTY_NOTICES; run `50839091836` PASS (test 9877/9877/0/0 + e2e, Node 22). Remaining accepted notes (not code fixes): `ci.yml` runs 1-of-5 docs gates (pre-existing by design), public handle in repo URLs, perf/test-wall LOWs, e2e non-defect LOWs, L-3 immutable commit message, pre-existing LOW nits, carried Phase 6 residuals. Full report: `.worktrees/stabilization/.cache/release-gate-2026-12-21-phase7/readiness-2026-12-21-phase7.md`.

## Phase 8 — Final golden path and release qualification

**Priority: Release gate | Team: Devteam Release**
**Status: PENDING**

Return to the existing Stage 1 qualification contract.

> Open YouTube, play the third video, pause, resume and play the next video using spoken commands.

Required evidence:

- [ ] 10 consecutive attended spoken successes.
- [ ] Two cold boots.
- [ ] Qualification across a full week.
- [ ] Acknowledgement p95 within 2 seconds.
- [ ] Local stop within 250 ms.
- [ ] Spoken cancellation within 1.5 seconds.
- [ ] Full test suite and documentation checks passed.
- [ ] Packaged Electron application boots and performs the real workflow.
- [ ] Independent security and release-readiness review.

The existing `RESUME.md` records a success streak of zero. Stages 2–7 of the original MYTHOS roadmap remain gated by that qualification.

---

## 5. Decisions required before execution

| Decision | Recommendation | Status |
|---|---|---|
| CI costs versus automatic verification | Require CI before merge and deployment, using focused PR checks where practical. | APPLIED PER RECOMMENDATION (Phase 1, #214) — PR trigger restored, push:main stays off, Render autoDeploy disabled. Confirm before pushing/merging; cost allowance remains the operator's call. |
| Commercial Windows code signing | Adopt signing before commercial distribution and assess interim update behavior. | OPEN |
| Historical experimental features | Preserve and defer them until Stage 1 achieves live qualification. | OPEN |
| Local credential rotation (#216) | Rotate `mythos/.env`, `Nvidia NIM.env`, `Hermes Agent/.env` (treated as exposed to local tooling); `*.env` ignore rules are now in place. | OPEN — operator action |
| Render proxy topology (#221/#228) | `render.yaml` sets `TRUST_PROXY_HOPS: "1"` for Render's single TLS-terminating proxy; set the real hop count if the topology differs. | APPLIED PER RECOMMENDATION — confirm |
| browser_evaluate expression-only (#220) | Model scripts now evaluate as one expression (statements throw; IIFEs work). | APPLIED — confirm acceptable |
| GitHub PRs #160/#162/#161 | Local Phase 2 branch contains #162/#161 and #160's follow-up; origin PR heads are stale/conflicting. Operator decides whether to update or close them (nothing pushed). | OPEN — operator decision |
| Cortex deadline ownership (#210) | Self-timed tools (builds, pipelines, scraping) are no longer cut at the cortex's 30 s `ACTION_TIMEOUT_MS`; their own budget governs. Ordinary tools keep the 30 s deadline; `cortex.stop()` cancels in-flight work. | APPLIED PER ISSUE'S SUGGESTED FIX + HANDOFF — confirm |
| Autonomous tier-3/4 confirmations (#200) | Cortex refuses a tier-3/4 action that requires confirmation up front (`action.denied`, guidance to ask the operator directly). The autonomous loop never prompts for T3/T4; the operator must request the action. Tier-2 confirms and plan-approval grants still work. | APPLIED PER HANDOFF (Wave 1.5B) — confirm |
| Rejected stage approval | Rejecting a stage prompt spends one repair unit and re-prompts the stage; the rejection past the repair cap blocks the engagement (BLOCKED). | APPLIED — confirm (was stranded in REPAIRING) |
| Uncertain goal operation | An autonomous action abandoned in flight (timeout/cancel/throw) pauses its goal with reason `operation-uncertain`; the existing goal Resume is the retry (exactly one more attempt). | APPLIED PER HANDOFF — confirm |
| Phase 4 review residual: batch voice authority | Phase 3's batch voice path (`voice-agent.executeAction`) never runs `judgeTrustedAction`; the merge widens it to `desktop_click`/`cua_double_click`. Pre-existing, not a merge regression. | OPEN — recommend a dedicated authority pass (next hardening slice), not widening Phase 4. |
| Phase 4 review residuals: PS heuristic, set_value timeout, source pins | PS 1.2 s subtree stability heuristic can miss 2–5 s tickers (advisory); `set_value` excluded from the timeout-kill budget (prior pinned design); some renderer/server wiring is source-pin-only; `window_id` belongs-to-pid rests on the driver contract. | RECORDED RESIDUALS — next desktop/CUA slice or attended live check. |
| PR #154 (BUG-477 browser evidence) | Reviewed 2026-12-20: APPROVE — branch clean/mergeable, 3 test files sound, wrapper compatible with merged adapter. Not merged (Phase 4 scope = CUA stack; operator owns PR merges). | REVIEWED — operator to merge or close. |
| Phase 4 attended live verification | Rows 1–9 all PASS 2026-12-20 on the isolated Electron app (evidence `.worktrees/phase-4-attended/.cache/p4-live/evidence/`; BUG-488..491 promoted fixed \| currently verified; merged `41c8ef85`). | COMPLETED WITH CAVEAT — rows 5–9 driven via HUD WebSocket typed utterances + CDP DOM clicks inside a real Gemini Live session (not physical microphone speech or manual operator clicks); physical-mic/manual-click re-check if required. |
| Phase 4 attended anomaly: auto-reopen delay | After the second live-close during an in-flight tool, HUD `live-open` at 13:47:51.220Z produced `live-state opening` only at 13:51:26.163Z (~3m35s, near the ~10-min session ceiling); capture stayed 0.5 fps. Recorded in BUG-489 remaining-evidence note + `SUMMARY-rows5-9.json`; no runtime patch. | OPEN — triage owed (next desktop/voice slice). |
| Phase 5 provider `resetsTz` premise | `PROVIDER_QUOTAS.resetsTz` is an inherited NOVA assertion that cannot be measured from this checkout; day bucket + reset time follow the declared IANA zone (DST-tested). | OPEN — verify against provider docs / live check. |
| PR #163 validated-speech port | Reviewed read-only; C0/C1 ported (`c68a04bb`) and tested; playback integration assessed NONE (no runtime caller; live-frame-trace behind default-off `LIVE_FRAME_TRACE`; C2–C5/C7 not built). Remote PR untouched. | REVIEWED/PORTED — validated-speech protection not active; speech-release tuning unmeasured until attended C0 run. |
| #215 update-integrity | Recommendation implemented in docs/`SECURITY.md`: stay unsigned + documented risk; buy a code-signing certificate before commercial distribution; `autoDownload` remains true per the 2026-08-11 operator decision; safe local hardening done. | RECOMMENDATION APPLIED — operator decision on certificate purchase open. |
| Phase 6 deployment residuals | Docker image not built (no Docker CLI on this machine; static F4/F5 conformance tests + healthcheck test + omit-dev simulation only); Render `/data` ownership by uid 1000; dependency-audit residual moderates (exceljs chain, electron-builder dev chain) + override-refresh obligation; attended live voice/camera + verify-wakeword harness; verify-wakeword/vendor-mounts defensive branches not test-pinned. | RECORDED RESIDUALS — Docker build needs operator/CI environment. |

The existing licensing gate for commercial distribution also remains applicable.

---

## Tracker maintenance rules

- Update the **Current position** table and append to the **Progress log** after every completed phase or material checkpoint.
- Mark a phase `DONE` only when its exit gate has evidence, and record the commit SHA or command output in the log.
- Keep phase statuses as `PENDING`, `IN PROGRESS`, `BLOCKED` or `DONE`.
- Never run two full test suites concurrently with the release-gate session.
- Keep personal and machine-specific absolute paths out of tracked files.
