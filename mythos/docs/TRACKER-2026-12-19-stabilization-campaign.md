# MYTHOS — Local work recovery and stabilization tracker

**Status:** ACTIVE — Phases 0–1 complete; Phase 2 next
**Started:** 2026-12-19
**Source:** 2026-12-19 local recovery and issue-resolution plan (read-only planning session)
**Integration branch:** `stabilization/phase-1-verification-gates`
**Worktree:** `.worktrees/stabilization`

> Concurrent-session note: another active session is handling the release gate on
> `fix/cua-gate-residuals`. Do not push that branch, switch it, or run a second
> full test suite concurrently. All stabilization work stays on its own branches
> and worktrees until the release-gate session is finished.

---

## Current position

| Field | Value |
|---|---|
| Current phase | Phase 0 — COMPLETE; Phase 1 — COMPLETE; Phase 2 next |
| Current branch | `stabilization/phase-1-verification-gates` at `42fbf529` (plus this tracker update) |
| Integration baseline | Phase 0 `stabilization/phase-0-recovery` @ `393e27a9`; Phase 1 integration @ `42fbf529` |
| GitHub `main` | `2b89c0ea` (published baseline) |
| Local `main` | `b92a6633` (8 commits ahead of GitHub `main`, clean after recovery) |
| Preserved merge | `recovery/fix160-merge` = `718c2d7d` (parents `b92a6633`, `42acc92d`) |
| Next action | Start Phase 2 — critical security and operator authority (#201, #202, #205, #220, #226, #203, #221, #228, #225, #216, #219; PRs #160/#162/#161) |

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
| Original root untracked files | PRESERVE/DISPOSE IN PHASE 7 | `PR-AUDIT-2026-10-29.md` and `mythos/docs/GAP-ANALYSIS-2026-09-02.md` are historical records; `mythos/ci.log`, `root-ci.log`, `opencode.jsonc` need cleanup decisions; `.worktrees/landing/.kee-lock-hash` is tool state. |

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
**Status: PENDING**

### 2A — Direct execution boundaries

| Issue | Required work | Status |
|---|---|---|
| [#201](https://github.com/HailLucifer666/Agent_OS/issues/201) | Close command allowlist bypasses through arguments and subcommands. | PENDING |
| [#202](https://github.com/HailLucifer666/Agent_OS/issues/202) | Guard browser navigation against private networks, loopback addresses and unsafe redirects. | PENDING |
| [#205](https://github.com/HailLucifer666/Agent_OS/issues/205) | Enforce skill path containment and the configured allowlist. | PENDING |
| [#220](https://github.com/HailLucifer666/Agent_OS/issues/220) | Restrict model-supplied browser JavaScript execution. | PENDING |
| [#226](https://github.com/HailLucifer666/Agent_OS/issues/226) | Establish an untrusted-content boundary for webpages, emails, documents and external tools. | PENDING |

### 2B — Server and data boundaries

| Issue | Required work | Status |
|---|---|---|
| [#203](https://github.com/HailLucifer666/Agent_OS/issues/203) | Apply authentication, origin and rate-limit protections before expensive body parsing where applicable. | PENDING |
| [#221](https://github.com/HailLucifer666/Agent_OS/issues/221) | Correct rate limiting behind trusted proxies. | PENDING |
| [#228](https://github.com/HailLucifer666/Agent_OS/issues/228) | Ensure session cookies use secure transport behind TLS-terminating proxies. | PENDING |
| [#225](https://github.com/HailLucifer666/Agent_OS/issues/225) | Redact sensitive tool arguments before logs leave the application. | PENDING |
| [#216](https://github.com/HailLucifer666/Agent_OS/issues/216) | Protect local credential files and conduct a targeted exposure assessment. | PENDING |
| [#219](https://github.com/HailLucifer666/Agent_OS/issues/219) | Strengthen enforced Content Security Policy and protect renderer HTML insertion. | PENDING |

### 2C — Existing authorization PRs

Review and integrate in dependency order.

- [ ] [PR #160](https://github.com/HailLucifer666/Agent_OS/pull/160) — Goals require explicit operator authority, including the local follow-up.
- [ ] [PR #162](https://github.com/HailLucifer666/Agent_OS/pull/162) — Memory persistence requires operator consent.
- [ ] [PR #161](https://github.com/HailLucifer666/Agent_OS/pull/161) — Model billing choices remain operator-controlled.

**Exit gate:** Unauthorized actions fail at the execution boundary, including when model instructions are influenced by external content. Legitimate operator-authorized workflows continue to work.

## Phase 3 — Engagement and autonomous execution

**Priority: P0 | Team: Devteam Implement**
**Status: PENDING**

Reuse the existing local work in its dependency order.

| Step | Existing work / issue | Status |
|---|---|---|
| 3.1 | [#198](https://github.com/HailLucifer666/Agent_OS/issues/198) — Require actual verification before reporting completion | PENDING |
| 3.2 | [#199](https://github.com/HailLucifer666/Agent_OS/issues/199) — Resume engagement after stage approval | PENDING |
| 3.3 | Integrate existing action receipts and restart-safe retry handling | PENDING |
| 3.4 | [#204](https://github.com/HailLucifer666/Agent_OS/issues/204) — Contain expired checkpoint failures | PENDING |
| 3.5 | [#200](https://github.com/HailLucifer666/Agent_OS/issues/200) — Resolve unanswerable autonomous confirmations | PENDING |
| 3.6 | Integrate existing interrupted-operation handling | PENDING |
| 3.7 | [#210](https://github.com/HailLucifer666/Agent_OS/issues/210) — Resolve the cortex timeout and orphaned execution problem | PENDING |

### Required state-machine tests

- [ ] Approval accepted, rejected and expired.
- [ ] Restart before and after approval.
- [ ] Action succeeds but recording its receipt fails.
- [ ] An interrupted action whose result remains unknown.
- [ ] Verification unavailable or skipped.
- [ ] Retry after partial success.
- [ ] Long-running build exceeding the default 30-second timeout.

**Exit gate:** Every workflow reaches an accurate, recoverable state without falsely reporting success, repeating completed actions or crashing the application.

## Phase 4 — Land the complete CUA stack

**Priority: P1 | Team: Devteam Implement and desktop QA**
**Status: PENDING**

This phase integrates all CUA slices, including `4f927287`, `2938eb50` and `fdbf5ebb`.

- [ ] Bring the complete CUA branch up to date with the recovered and hardened `main`.
- [ ] Review the combined diff, especially desktop input gates, PowerShell automation, tool permissions and voice evidence.
- [ ] Rerun all targeted regression tests and mutation probes.
- [ ] Review [PR #154](https://github.com/HailLucifer666/Agent_OS/pull/154) for browser connection and disconnect evidence.
- [ ] Run the full test suite, documentation checks and independent Kee preflight.
- [ ] Conduct attended hardware and voice verification.

### Live verification matrix

| Area | Required result | Status |
|---|---|---|
| Desktop controls | Target and numbered control correctly identified | PENDING |
| Pointer tools | Click, drag, scroll and right-click delivered to intended window | PENDING |
| OCR | Ambiguous and unrelated text refused | PENDING |
| BUG-488 | Pre-existing text cannot prove a successful click | PENDING |
| BUG-489 | Capture returns to base rate after close | PENDING |
| BUG-490 | Voice reports accurately reflect typing evidence | PENDING |
| BUG-491 | An old operation cannot interfere with a new capture session | PENDING |
| Browser | YouTube navigation and playback verified | PENDING |
| Permissions | Operator approval boundaries enforced | PENDING |

**Exit gate:** The full desktop stack passes both automated and real-world verification. The operator-confirmed voice allowlist remains part of the validated behavior.

## Phase 5 — Runtime reliability and accounting

**Priority: P1 | Team: Devteam Implement**
**Status: PENDING**

| Issue | Required work | Status |
|---|---|---|
| [#208](https://github.com/HailLucifer666/Agent_OS/issues/208) | Calculate daily provider quotas from accurate persisted counters and provider-specific time zones. | PENDING |
| [#209](https://github.com/HailLucifer666/Agent_OS/issues/209) | Remove leaked event subscriptions when Live sessions disconnect. | PENDING |
| [#212](https://github.com/HailLucifer666/Agent_OS/issues/212) | Prevent an offline build retry from shipping an artifact that failed verification. | PENDING |
| [#222](https://github.com/HailLucifer666/Agent_OS/issues/222) | Replace collision-prone generated entity identifiers. | PENDING |

- [ ] Review [PR #163](https://github.com/HailLucifer666/Agent_OS/pull/163) for validated speech measurement and sentence-release decisions. Its actual playback integration must be assessed before completion.

**Exit gate:** Reconnects, restarts, offline providers, concurrent operations and failed builds produce consistent results.

## Phase 6 — Dependency and deployment hardening

**Priority: P1 | Team: Devteam Release and Security**
**Status: PENDING**

| Issue | Required work | Status |
|---|---|---|
| [#207](https://github.com/HailLucifer666/Agent_OS/issues/207) | Reproduce the dependency vulnerability audit and apply compatible security updates. | PENDING |
| [#224](https://github.com/HailLucifer666/Agent_OS/issues/224) | Harden Docker permissions, dependencies, base image, health checks and build context. | PENDING |
| [#227](https://github.com/HailLucifer666/Agent_OS/issues/227) | Implement backup, restore verification, health monitoring and alerting. | PENDING |
| [#215](https://github.com/HailLucifer666/Agent_OS/issues/215) | Resolve the unsigned Windows installer and update-integrity decision. | PENDING |

### Existing dependency PRs

| PR | Dependency | Status |
|---|---|---|
| [#197](https://github.com/HailLucifer666/Agent_OS/pull/197) | Electron | PENDING |
| [#196](https://github.com/HailLucifer666/Agent_OS/pull/196) | Playwright | PENDING |
| [#195](https://github.com/HailLucifer666/Agent_OS/pull/195) | WebSocket | PENDING |
| [#194](https://github.com/HailLucifer666/Agent_OS/pull/194) | MediaPipe | PENDING |
| [#177](https://github.com/HailLucifer666/Agent_OS/pull/177) | Electron Adblocker | PENDING |
| [#176](https://github.com/HailLucifer666/Agent_OS/pull/176) | ONNX Runtime | PENDING |

Critical and exploitable dependency fixes should be advanced into Phase 2 when the vulnerability assessment warrants it.

Each dependency update must pass the affected real workflow, particularly voice, screen analysis, browser automation and packaged Electron startup.

## Phase 7 — Maintainability and documentation

**Priority: P2 | Team: Devteam Harden**
**Status: PENDING**

| Issue | Required work | Status |
|---|---|---|
| [#218](https://github.com/HailLucifer666/Agent_OS/issues/218) | Reduce oversized modules through responsibility-based extraction and existing size guards. | PENDING |
| [#230](https://github.com/HailLucifer666/Agent_OS/issues/230) | Verify the 12 suspected coverage gaps and add behavioral tests where missing. | PENDING |
| [#217](https://github.com/HailLucifer666/Agent_OS/issues/217) | Reconcile documentation, test counts, BUGS register and security contact. | PENDING |
| [#223](https://github.com/HailLucifer666/Agent_OS/issues/223) | Recover useful work and clean obsolete worktrees, logs and experiments. | PENDING |

The oversized files need incremental decomposition through focused PRs, with tests protecting their current behavior.

**Coverage of GitHub issues: 33/33.**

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

The existing licensing gate for commercial distribution also remains applicable.

---

## Tracker maintenance rules

- Update the **Current position** table and append to the **Progress log** after every completed phase or material checkpoint.
- Mark a phase `DONE` only when its exit gate has evidence, and record the commit SHA or command output in the log.
- Keep phase statuses as `PENDING`, `IN PROGRESS`, `BLOCKED` or `DONE`.
- Never run two full test suites concurrently with the release-gate session.
- Keep personal and machine-specific absolute paths out of tracked files.
