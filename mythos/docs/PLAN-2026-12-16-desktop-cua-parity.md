# PLAN — Desktop/CUA parity (2026-12-16)

Slice plan for the desktop/CUA targeting loop in MYTHOS. This is a working plan, not
a fourth roadmap; the three roadmap documents in `mythos/Plans/` keep precedence for
existing scope. Base branch: `feat/cua-tool-surface` (two unmerged commits
`a73c9dd9`, `c75186d0`). Operator owns merges, tags and pushes.

## Operator decisions (already taken)

- Live screen frames: **opt-in + burst**. Default stays off; no always-on streaming.
- OpenSky: **port code with MIT notice** — do not replace cua-driver and do not fork
  the OpenSky app.
- Model-facing controls: **numbered list only** — no on-screen badge overlay.

## Non-goals

- Do not replace cua-driver or fork the OpenSky app.
- Do not add a Skydive-style annotation/drawing overlay, audio-streaming changes, or
  macOS/Linux desktop support.
- Do not wire cua's browser-family tools (`from-browser.js` owns CDP).
- Do not change `main`; every slice is its own branch/PR stacked on
  `feat/cua-tool-surface`, merge order bottom-up. One purpose per PR.
- Leave unrelated open rows (BUG-469, 477, 476, 472) alone.

## Process

- Read `kee` / `devteam` implement playbook; run gates A–F and `/kee preflight`
  before calling any slice PR ready.
- Each slice: contract with executable acceptance checks, failing test watched red
  for the stated reason, mutation probes recorded in the test header, full suite
  with `MYTHOS_PORT=4999 EDGE_TTS_PORT=5099 EDGE_TTS_URL=http://127.0.0.1:5099`
  and long-form `TEMP`/`TMP`, `npm run docs:check`, and a live check.
- Never alter the harness or hand-edit test counts; run
  `node scripts/sync-test-count.js --write` when counts change.

---

## Slice 0 — Measure the premise / reproduce (COMPLETE 2026-12-16; no production code)

Baseline before any slice: `cd mythos && node --test` (with the env overrides
above) = **9,046 tests, 9,042 pass, 0 fail, 4 skipped, 0 todo, exit 0, 165.9 s**.
Evidence: `mythos/.cache/desktop-audit-2026-12-16/baseline-full-suite.log`.
Documentation gate after the BUGS rows and this plan: `cd mythos && npm run docs:check`
exit 0, full suite 9,046/9,042/0/4, with the generated `index.html` register and
capability-map islands rewritten (`docs-check-final2.log`).

Live setup: `node src/main.js` with `MYTHOS_TEST_HATCH=1` on loopback (port 4478),
cua-driver binary 0.12.6, pc-child ONLINE, isolated Brave profile against a local
probe page (`chromium-probe.html`: en-dash title, `Watch video` button with a
visible result, nested deep control, below-the-fold target at y≈3170) and blank
Notepad. All probes went through the running app's WS test hatch →
`dispatchAction`, except the independent PowerShell controls used to isolate the
input bug. Raw evidence stays gitignored under
`mythos/.cache/desktop-audit-2026-12-16/`.

### Reproduction table (2026-12-16, live)

| Probe | Result (measured) | Verdict / mechanism |
|---|---|---|
| `cua-driver health_report` | 247 ms; `overall: ok`, version 0.12.6, 8 checks, platform win32; binary version check passes. | Driver healthy. |
| Live screen config (`/api/config/s2s`) | `LIVE_SCREEN_SHARE_ENABLED=false` (default), `LIVE_SCREEN_FPS=0.5` (default), quality 0.6; all keys origin `default`, no `.env` override. | Premise confirmed: screen sharing off and 0.5 fps baseline. |
| `cua_get_window_state` latency (Brave 32 elements) | First call after focus **10,429 ms**; next two **410 ms**, **398 ms**. Notepad (44 elements): **693 ms**. | A cold snapshot reproduces the 10–14 s latency window from BUG-439. |
| `cua_click` across batches (fresh state → later call) | Fresh snapshot element 24 (`Got it`); separate call `cua_click` 777 ms → post_message click at (905,119); OCR afterwards has no `Got it`. Also a 50 ms-concurrent `cua_get_window_state` + `cua_click`: state 699 ms, click 1,027 ms, no stale error; click reported `effect:unverifiable`, OCR still showed `Deep action idle`. | Sequential cross-batch click after a fresh snapshot works and dismisses its target. Concurrent probe did not reproduce the stale-index error; ordering latch still required (Slice 4). |
| `ui_elements` shallow vs deep (Chromium) | depth 2: 109 ms, 3 elements, `truncated:1`, max path 1. depth 16: 540 ms, 74 elements, max path 9; `Deep Chromium Action` is a Hyperlink at path `["1","0","0","1","1","0","1","4"]`. | Shallow walk truncates before web content; depth 16 reaches it. |
| `ui_click` on deep Chromium control | `ui_click({pid, name:"Deep Chromium Action"})`: 2,435 ms, `ok:true`, `unverified:true`, reason `invoke-side-effect ... before windows 1, children 2 ... after windows 1, children 2 ...`. OCR immediately after: `Deep Chromium Action Activated`. Same for `Watch video`: `unverified:true` but OCR shows `Now watching: Zoom Zoom`. | Invoke path reaches the Chromium control and works, but the UIA oracle only watches top-level window/child counts and reports a false negative. New BUG-486. |
| `see_and_click` on Chromium (`Watch video`, `expect:"Now watching: Zoom Zoom"`) | 1,949 ms then 1,676 ms; `ok:true`, `unverified:true`, `clicked:"Watch video"` at (172,376); reason "screen reads exactly the same afterwards". OCR confirms the status text never appeared. | Grounding succeeded; delivery failed. Root cause BUG-485 (`click_at` is a no-op). |
| `see_and_click` on Chromium en-dash title (query hyphen) | 1,740 ms; matched `Tyga, Ariana Grande – Zoom Zoom` at (393,213), `unverified:true`. | Current shared normalizer folds the dash on this sample; no "cannot see" failure. |
| `see_and_click` on Notepad | 1,551 ms; `clicked:"Untitled"` at (1366,260), `unverified:true`; OCR unchanged. | Found label and reported no change (click no-op). Note: Win11 Notepad restored pre-existing operator tabs alongside the new active `Untitled` document; only the active blank tab was read, never any other tab. |
| `click_at` at visible title, `expect:"Below Fold Target Activated"` | 2,035 ms (3 attempts); `ok:true`, `unverified:true`; cursor was not at the target and OCR was identical. | `click_at` reports `clicked:true` while no click is delivered (BUG-485). |
| `click_at` at below-fold target coordinates (202,3200) | 7 ms; `ok:false`, `target-refused: Nothing was sent: the window under the point could not be identified (no window is there).` | Truthful refusal for an off-screen point. |
| `click_at` with description `expect:"Video starts playing"` | 2,999 ms; `ok:true`, `unverified:true`; reason includes `"Video starts playing" reads like a description ... not checkable`. | Description-expect wording is honest (Slice 3 keeps it). |
| Root cause of missed clicks | PowerShell 5.1: constructing `NativeInput+INPUT` elements and assigning `$inputs[0].type` / `$inputs[0].u.mi.dx` does not persist (readback `type=0 flags=0 dx=0`); `SendInput` still returned 3, `Click-AtScreenCoords` ignores the return, `Handle-ClickAt` returns `clicked:true`. Standalone `SetCursorPos` + `mouse_event` at the same point changed the page text. | New BUG-485. Same construction is used by `Send-VkKey*`, `Send-VkCombo`, `Handle-ScrollAt`, `Handle-RightClickAt` and `Handle-Drag`. |
| `screen_look` latency | 849 ms, `ok:false`: "Vision providers are offline — cannot describe the screen." Log: Mistral 429 rate limit; Ollama vision models `400 does not support chat`; 3 attempts, 697 ms vision.call. | Vision latency not measurable in this session; environment limit, not a code regression. |

### Measurement-side lessons

- The original BUG-471 "dash mismatch" did not reproduce on this fixture: the
  current `normalizeOcrText` already folds en dash to hyphen. The missed clicks
  reproduced for a different, deeper reason (BUG-485).
- `ui_click`'s reported unverified state on Chromium is a false negative for the
  action (OCR proves the DOM change), so Slice 4's evidence work must not treat
  `unverified` as proof the click failed.
- Slice 3/4 live verification of `see_and_click` / `click_at` is blocked until
  BUG-485 is fixed; its PowerShell struct construction fix belongs before or with
  the click-at work.
- The Notepad target is not isolated by pid on Win11: `launch_app("notepad")`
  restored the operator's pre-existing tabs and added a fresh `Untitled` tab.
  Future probes must scope to the active blank tab or use an owned scratch host,
  never a title/pid match (same class as BUG-482).

---

## Slice 1 — Wire cua pointer acts (BUG-483 "scheduled next")

- `mythos/src/core/effectors/from-cua.js`: add `cua_double_click`,
  `cua_right_click`, `cua_drag`, `cua_scroll` using exact driver tool names from
  `cua-driver list-tools` (`double_click`, `right_click`, `drag`, `scroll`) and
  driver argument schema. Keep `launch_app` deferred unless a live probe shows it
  beats pc-child's `launch_app`; record the decision in BUG-483's class table.
- `mythos/adapters/cua-driver/index.js`: add input-injecting names to
  `INPUT_INJECTING_TOOLS`; keep `READ_ONLY_TOOLS`/`CUA_NOT_INPUT` derived equality
  intact.
- `mythos/src/core/effectors/input-target.js` `SHAPES`: add pid-required shapes
  mirroring `cua_click`; no silent null.
- `mythos/src/core/leash/tiers.js` `TIER_TABLE`: explicit entries mirroring
  pc-child counterparts (`right_click_at:3`, `drag:3`, scroll tier as `scroll_at`);
  cua-coverage and tier-conformance tests force this.
- `mythos/src/core/voice/live-tools.js`: add to `DEFAULT_ALLOWLIST` and
  `ACT_TOOL_READ_COUNTERPARTS` (`→ cua_list_windows`, `cua_get_window_state`).
- Tests: update `test/from-cua.test.js` exact id list/count,
  `test/cua-tool-surface-expansion.test.js` wired-set/declaration assertions,
  `test/cua-adapter-input-gate.test.js`; add behavior tests with mocked driver
  (passthrough args, offline, driver error) and backend-message test; mutation
  probes recorded in test headers. Update BUG-483 row/table.

**Progress 2026-12-17 — COMPLETE locally on branch `feat/cua-pointer-acts`
(stacked on `feat/cua-tool-surface` @ `836840d2`; pushed to `origin` 2026-12-18 at `88d8984d`).** The four acts
live in `from-cua-pointer.js` (a factory injected from `from-cua.js`, keeping
that file at 783 lines under the 800-line ratchet and preserving the
mocked-adapter require seam): T3/T3/T3 in `tiers.js` (matching click_at,
right_click_at, drag), `cua_scroll` T2 with scroll_at; adapter
`INPUT_INJECTING_TOOLS` covers double_click/right_click/drag/scroll;
`input-target.js` SHAPES are pid-addressed via `cuaWindowOf`; Live allowlist
and `ACT_TOOL_READ_COUNTERPARTS` carry all four. `launch_app` stays deferred in
BUG-483 (no live probe shows it beating pc-child's `launch_app`, which already
resolves the real windowed process — commit `30385d7`). Every delivered call
returns `evidence.unverified`; local refusals cover missing pid, missing
window_id for a bare element_index, both/neither addressing modes, bad
coordinates, bad direction/by, and driver-schema bounds (button enum,
duration_ms 0-10000, steps 1-200, amount 1-50; finite-number checks and empty
optional strings treated as absent). When delivery_mode is not explicitly set
and the driver refuses background delivery (0.12.6's message is "Background
delivery is not available ... on this event kind"), the effector escalates
once to foreground — the same ladder as cua_click/from-spotify. A `verified:false`
ok response is NOT retried (only mocked for these acts; a retry could
double-fire) — the unverified receipt names the foreground re-issue. Pointer
acts are in the Live adapter's `REPEATABLE_CLICK_TOOLS` and `SLOW_TOOLS`
(all four membership tested); `cua_double_click` is operator-present-trusted
(with its `TOOL_OPERATION: 'pointer'` family) while right_click/drag stay
confirm-gated like their pc-child twins; `cua_scroll`, `cua_right_click` and
`cua_drag` are on DEFAULT_ALLOWLIST per this plan's Slice 1 instruction — a
plan-level override of scroll_at's exemption and a new voice reachability for
the pc-child twins, recorded in live-tools.js and CONFIRMED by the operator
2026-12-19 ("allowed via voice").

Mutation probes (recorded in `test/cua-pointer-acts.test.js`): 7 applied,
verified, red on the named tests, restored — window_id passthrough (4 red),
drag `steps` (1), bare `ok` instead of `evidence.unverified` (5),
`INPUT_INJECTING_TOOLS` minus drag (2), `TIER_TABLE` minus `cua_drag` (3),
`SHAPES` minus `cua_scroll` (1), `DEFAULT_ALLOWLIST` minus `cua_scroll` (3).
Full suite: **9,081 tests, 9,077 pass, 0 fail, 4 skipped**; `docs:check`
green after regenerating README catalog (199 effectors, from-cua.js 14),
index.html register/capability map and ROADMAP counts.

Live (cua-driver 0.12.6, isolated mshta HTA scratch host, killed by the probe):
- direct effector probe: `cua_double_click` background → title `DBL_OK`;
  `cua_right_click` background → `RIGHT_OK`; `cua_drag` background → `DRAG_OK`;
  `cua_scroll` with no delivery_mode → internal foreground escalation →
  `SCROLL_OK` (measured: background scroll returns the driver's "Background
  delivery is not available ..." error on this host).
- element_index addressing: `cua_double_click` and `cua_right_click` on the
  window Pane element_index both changed the title (`DBL_OK`/`RIGHT_OK`).
- through the running app's WS test hatch (port 4489, leash + dispatchAction):
  tiers 3/3/3/2, same title oracles all matched.
- Not exercised live: `element_token` addressing (driver schema only) and a
  Chromium/Electron host (the Slice 0 page is gone; background pointer delivery
  to Chromium is known to be dropped, which the foreground escalation covers by
  contract and is tested with mocked `background_unavailable` / verified:false
  responses). Evidence: `mythos/.cache/desktop-audit-2026-12-16/pointer-live-run6.json`,
  `pointer-element-results.json`, `pointer-app-results.json`.
- Independent reviewer findings (two independent reviews on the PR: 10 first,
  then 9 on the fix commit — overlap plus allowlist-override wording, SLOW
  test coverage, verified:false retry risk, token test args, hand-kept outcome
  map, claim backing residual, stale line count, absent/finite validation) all
  fixed or answered: duplicate-click suppression, voice OUTCOME_CLAIMED_TOOLS
  (now exported and derived-tested against every *click* tier), clicking claim
  regex (double/right-click, spaced, double-tap), background escalation,
  schema validation + finite/absent handling, SLOW_TOOLS test across all four
  + late-outcome notice + fast control, palette/validate tests,
  trust/TOOL_OPERATION, token-precedence in the reason + sent args, core CLAUDE
  list, plan-level allowlist wording; accepted residual recorded: clicking
  category backing is category-wide (a plain click can back "I right-clicked").

## Slice 2 — OpenSky controls port: bounded snapshot + numbered tools

Port (not fork) `app/controls/windows.js` + `numbers.js` under MIT; retain notice
in adapted files; add OpenSky entry in `mythos/THIRD_PARTY_NOTICES.md` (URL, MIT,
copyright, what was adapted).

- **PS (`mythos/adapters/pc-child/ps-automation.ps1`)** — add commands next to
  existing `Walk-UIA`/`Handle-UiElements`/`Handle-UiClick`, reusing
  `Resolve-TargetWindow`/`Find-UIAWindow` and the pattern ladder:
  - `controls_snapshot`: active window (`GetForegroundWindow`) or given pid/hwnd;
    bounded walk (600 ms budget, ≤512 nodes, depth 32, ≤96 returned, role allowlist
    Button/Hyperlink/TabItem/CheckBox/RadioButton/MenuItem/Switch; exclude
    disabled/offscreen/password/Edit/ComboBox/Spinner); returns `snapshotId`, window
    `{pid,title,hwnd}`, controls `[{index, token, role, name, rect}]` with stable
    hashed identity; snapshot in PS process memory, 20 s TTL; new snapshot
    supersedes old.
  - `controls_click {snapshot, index, token}`: input gate via existing
    `Test-InputAllowed`/`Test-InputLandingAllowed` (register in cmd lists by
    shape); re-validate snapshot alive + window still foreground/same + hit-test
    matches cached identity + enabled; invoke via existing UIA pattern ladder;
    return `ui-pattern-state` oracle evidence; structured stale/refusal errors,
    never fabricated success.
  - Dispatch arms; `Write-Response` id echo unchanged.
- **JS** — new `mythos/src/core/effectors/from-desktop-pick.js` + pure
  `desktop-pick-model.js` (numbering, cap 48, collision skip 36×32px, expiry,
  unique-match validation) and shared `desktop-snapshot.js` registry (maps
  snapshotId → pid/hwnd for input-target):
  - `desktop_controls` (T0 read; optional `pid`/`hwnd`): compact numbered list
    (cap names; mark truncation structurally like `ui-target.truncationAdvice`);
    register in `mythos/src/main.js`.
  - `desktop_click` (T3 act; `snapshot`, `index`, optional `expect`):
    `input-target.js` SHAPES resolves snapshot→pid; delegates to pc-child; if
    `expect`, reuse `see-and-click-settle.settleForChange` + `clickVerdict` for
    OCR proof; otherwise trust only PS UIA oracle, else `evidence.unverified` with
    reason. Add to `tiers.js`, `live-tools.js` allowlist + counterpart
    (`desktop_click → desktop_controls`), reuse existing oracles (`ui-pattern-state`,
    `ocr`) — no new oracle unless provably needed.
- Tests: pure model unit tests (48 cap, expiry, collision, ambiguous/mismatched
  index, bad token); effector tests mocked pc-child (offline, stale snapshot,
  refusal surfaces, verified/unverified shape); PS source-shape tests via
  `psFunctionBody` pinning bounded constants/role allowlist; mutations (a)-(q)
  recorded. Live probe: Chromium page (YouTube) and Notepad — snapshot → click →
  oracle proves; two rapid snapshots force stale-token refusal; record in plan doc
  + BUG row.

**Progress 2026-12-17 — COMPLETE locally on branch `feat/cua-desktop-controls`
(stacked on `feat/cua-pointer-acts` @ `88d8984d`; pushed to `origin` 2026-12-18 at `dca792f9`).** Shipped as planned: `desktop-pick-model.js`
(numbering 1-based, 48 cap, 36x32 collision skip, name cap 80, snapshot/token
validation, truncation advice), `desktop-snapshot.js` (single-slot 20 s registry,
supersede + consume), `from-desktop-pick.js` (`desktop_controls` T0,
`desktop_click` T3), PS `controls_snapshot` + `controls_click` (bounded walk,
role allowlist, hashed runtime-id token, FromPoint hit-test, strict
window/element revalidation, consume-before-invoke, `Handle-UiClick` accepts the
pre-resolved element as its 6th param), `controls_click` in `InputPidCmds` with
the gate reading the authoritative snapshot window, tiers, Live allowlist +
counterpart, claim-check clicking category, voice-agent OUTCOME_CLAIMED_TOOLS,
main.js registration, sync-test-count label. Three live-probe fixes: (1)
`settleForChange` with `expect` now keeps polling past an unrelated repaint
(bug-396 tests + mutation (o)); (2) `ControlType.Window` nodes are traversed
(not stops) — WinUI3 Calculator/Notepad content lives under a child Window; (3)
a cold Chromium lazy a11y tree is re-walked once inside the snapshot (a second
pass in the same 600 ms budget, or a fresh budget if the first pass was
time-limited), with `truncated`/`limitedBy` honesty when still partial.

Live evidence (`mythos/.cache/desktop-audit-2026-12-16/desktop-pick-*.json`):
HTA scratch host — 5 controls, `Watch video` clicked verified via OCR expect
`Now watching`, title WATCHED; two rapid snapshots -> first refused
`stale-snapshot`; consumed snapshot refused. Isolated Brave profile on
`chromium-probe.html` — 15 controls first snapshot incl Watch video and Deep
Chromium Action; both clicked and OCR-verified (`Now watching`,
`Deep Chromium Action Activated`). Compiled WinForms scratch exe — CheckBox
verified via `ui-pattern-state` (`toggle-state Off -> On`), RadioButton verified
(`is-selected false -> true`), Button invoke honestly unverified (BUG-486 oracle
gap), consumed snapshot refused; PowerShell-hosted WinForms click refused as a
command window by the input gate. Calculator WinUI3 snapshot after warm-up 34
controls. Notepad click not re-run — launching Win11 Notepad restored operator
tabs (Slice 0 warning); WinUI3 path verified on Calculator. Windows OCR reads
the colon in `Now watching: Zoom Zoom` as a period, so `expect` must be literal
words OCR reads (recorded for Slice 3's strict matcher).

Mutations (a)-(q) recorded in the three new test files' headers: 17 probes,
each applied by exact replacement, sha256-verified, run on its named test file,
red, restored byte-exact. Preflight P2 branch sweep over all 59 added branch
lines: all red after adding coverage for 20 initially surviving guards.
Independent reviewer findings (1 critical, 1 important, 2 advisory, 2 nit) all
fixed: desktop_click is operator-present-trusted like ui_click/click_at plus
TOOL_OPERATION 'pointer' and FOCUS_FIRST (so an approved/confirmed click brings
its snapshot window forward after the HUD modal); `controls_click` added to
pc-child `INPUT_INJECTING_CMDS` (timeout kill + confirm inhibit) with a timeout
test; SHAPES trims the snapshot id like the effector; desktop_controls
description says clicking needs the window in front; BUG-487 parent branch
corrected; JS registry follows a shorter PS TTL and the corrupted-token test is
named honestly. Full suite/docs results recorded in the commit / closeout
entry.

## Slice 3 — Strict OCR matching + `see_and_click`/`click_at` fixes (BUG-471)

- Port `pointing.js` matching rules into `mythos/src/core/effectors/ocr-text-match.js`
  and `see-and-click-match.js`: normalize (lowercase, non-alphanumerics→space,
  trim), strip leading "the", accept full phrase or phrase minus trailing
  button/tab/link, match on full OCR line first (then normalized prefix/includes
  fallback), require unique match, reject too-short/non-ASCII-excluded targets, keep
  `looksLikeOutcomeDescription` refused. Windows.Media.Ocr has no per-word confidence,
  so OpenSky's 0.78 gate is not portable without a new OCR dependency — do not add
  one.
- Fix BUG-471 failure modes measured in Slice 0: **BUG-485** (`click_at` no-op
  from PowerShell INPUT struct construction — fix before live-verifying this slice),
  exact line preference (title vs thumbnail), dash/quote normalization, `expect`
  description handling. Reuse `click-at-evidence.makeClickAt`/`settleForChange`;
  add regression tests matching the 2026-09-25 scenario (dash, quotes, ambiguous
  title); mutation probes; live-verify with the app and update BUG-471.

**Progress 2026-12-17 — COMPLETE locally on branch `feat/cua-strict-ocr` (stacked on `feat/cua-desktop-controls` @ `dca792f9`; pushed to `origin` 2026-12-18 at `5d62bcf9`).**
BUG-485 fixed first: `NativeInput` gained C# `MakeMouse`/`MakeKey` factories (PowerShell 5.1 zeroed both array-element and nested-variable INPUT field assignments — the executable probe reproduces the old zero as a negative control), all 8 SendInput sites use them, and click/scroll/right-click/drag handlers capture the injected count and return a failure string when short. Slice 3 then ported the OpenSky `pointing.js` rules into `ocr-text-match.js`/`see-and-click-match.js`: lowercase + non-alphanumerics->space + trim after folding the visual dash/quote families; leading "the " stripped; full phrase or phrase minus trailing button/tab/link accepted; too-short (<2 chars) and non-ASCII-after-fold targets refused with a `labelMissReason` reason instead of "cannot see"; exact full-line match before prefix/includes; ambiguity still refused unless `occurrence`; `expect` shares the normaliser (colon matches OCR period); `looksLikeOutcomeDescription` kept; no OCR confidence gate / no new dependency. `from-pc.js` stayed at its 1390-line ratchet ceiling (two lines edited in place). Live 2026-12-17 (cache `mythos/.cache/desktop-audit-2026-12-16/`): direct pc-child `right_click_at` -> title `RIGHT_OK`, `drag` -> `DRAG_OK`, `scroll_at` -> `SCROLL_OK`, `click_at` -> `SECOND`, `send_key` -> `KEY_OK`; app WS hatch (isolated Brave on `slice3-probe.html`) `see_and_click` hyphen query matched OCR en-dash title and confirmed `Title clicked`, `"the Watch video button"` confirmed `Now watching: Zoom Zoom`, `click_at` OCR-verified `Second pressed` (`slice3-live-results.json`, `slice3-key-probe.js`). Tests: `test/bug-485-ps-input-struct.test.js` (source shape + executable PowerShell 5.1 probe), `test/slice3-strict-ocr-match.test.js` (27 tests), updated `test/bug-471-click-text-match.test.js` for the one deliberate dash-separator change; 30 mutation probes (P-a..P-h, O-a..O-k, M-a..M-i, F-a..F-b) all red on their named tests and restored byte-exact; full suite 9174 tests / 9170 pass / 0 fail / 4 skipped; docs:check green. Independent reviewer pass (two fresh reviewers): fixed clipped trailing-role stem leaking into prefix/includes (loose tiers now FULL phrase only, full-phrase exact beats clipped exact), non-ASCII expect truncation (`Café` matched `Cafeteria`; now `expectProblem` refuses and `expectMissNote` reports not checkable), invalid query now refused before focus/OCR/list_windows, PS source guard broadened + negative control corrected (top-level `.type` persists on 5.1, nested union fields lost), ASCII-query/accented-OCR-line cleaning pinned as a deliberate OpenSky disposition. Scope notes: original attended YouTube page not re-run; title-vs-thumbnail exact-line preference unit-tested only; media_key SMTC fallback and ui_type Unicode leg not separately live-probed (shared MakeKey factory covered by the executable probe).

## Slice 4 — One honest action loop + ordering (BUG-439, BUG-441, BUG-468, BUG-486)

- Extend evidence contract to new/cua acts: every input act returns `verifiedOk`
  only with a real oracle; optional `expect` on cua acts runs `settleForChange`;
  otherwise `evidence.unverified` with reason. Keep adapter/voice refusal wording
  classes intact (tests may pin; update deliberately). Address BUG-486's
  Chromium false-negative oracle rather than narrating a working click as failed.
- BUG-439: reproduce first; make ordering unrepresentable — a per-cua-session
  pending-read latch (in `from-cua.js` or the adapter's one door) so any `cua_*`
  act waits for an in-flight `get_window_state`/`list_windows` promise before
  dispatch; retain coded self-heal; unit-test with fake timers + mutation;
  live-verify. Slice 0 measured a 10.4 s cold state and no reproduced stale error
  in short probes; the latch is still required.
- BUG-441: live-verify the coded narration fix in an attended session; if still
  reproducing, fix in `narration-claims.js`/`live-tool-adapter.js` against the
  operator's 2026-09-26 decision; add regression test.
- BUG-468: make `open_web` YouTube newtab either produce a surface or refuse
  honestly with a remedy (no newtab card without surface) — decide from code;
  test; verify live.

**Progress 2026-12-18 — COMPLETE locally on branch `feat/cua-action-loop` (stacked on `feat/cua-strict-ocr` @ `5d62bcf9`; pushed to `origin` 2026-12-18 at `322172fc`).**
Six commits: `d0bbebb2` (latch + evidence loop), `adaa3b99` (BUG-486 subtree oracle), `3cc64730` (review rows/tests/docs), `f52758a2` (preflight P2 coverage), `4101d503` (reviewer fixes), plus the probe-record commit that followed. (1) BUG-439 pending-read latch: `cua-read-latch.js` registers each read effector's whole promise (`cua_list_windows`, `cua_get_window_state`) in a process-wide Set; every `cua_*` act (`cua_click`, `cua_bring_to_front`, `cua_set_value`, `cua_press_key`, `cua_type_text`, and the four pointer acts via `sendPointer`) awaits reads already in flight before dispatch; a read started after `wait()` begins is not awaited. The coded refresh-once self-heal stays. BUG-439 stays `coded | blocked`: the concurrent app-hatch probe (471-520 ms, both ok, no stale error) does not reproduce the race and cannot observe dispatch order; live proof with an instrumented slow read is still owed. (2) Honest evidence loop: `cua-act-evidence.js` wraps every cua_* input act — `verifiedOk` only with a real oracle (existing read-back for `set_value`/`type_text`, or optional OCR `expect` running `settleForChange` + `expectMissNote`), otherwise `evidence.unverified` with a reason; `cua_click` no longer returns a bare ok:true; a refusal/failed delivery stays a failure; no expect means no OCR read, and expect is stripped before the driver. Reviewer fixes (2026-12-18): an expect already visible in the baseline is refused as proof; the OCR read is scoped to the act's pid (BUG-108's lesson); a failed baseline read keeps an existing unverified reason in front instead of overwriting it. (3) BUG-486 Chromium oracle: `ps-automation.ps1` `Get-UiaSubtreeSignature`/`Add-UiaSignatureNodes` (depth 16, 240 nodes, 600 ms budget, offscreen subtrees skipped, SHA256 of node names, `limitedBy` for time/nodes/unreadable incl. depth-bound truncation), scoped by `Get-UiaDocumentRoot` to the invoked element's Document ancestor when present so browser-chrome churn (Brave's changing "Memory usage ..." tooltip) cannot fake a click; the Invoke rung warms, baselines before `Invoke()`, only runs the after-read when the four old signals did not move, and accepts a digest change only when a re-read 1.2 s later matches (a page still ticking is rejected; failed reads are named in the oracle). `from-pc.js` required no change. (4) BUG-441: `test/bug-441-cua-unverified-narration.test.js` drives the real `cua_click` through the real `live-tool-adapter` (unverified reply wording, delivered click backs "I clicked" per 2026-09-26, worked claim retracted, failed click retracted); attended Gemini Live session still owed. (5) BUG-468: existing code fix (71b5099a/cfed3d5a) confirmed by added surface/refusal tests and a live forked-server IPC handshake probe on the shared NO_EMBED newtab route (`type:"web"` on github.com — same openNewtab/handToBrowser path as youtube newtab, a `type:"youtube"` query was NOT run): hand-off message delivered, ack → `confirmedStep`-bearing unverified (OS-default Comet is not drivable), refusal → `ok:false` + reason + remedy; attended Electron `type:"youtube"` request still owed. Mutation probes recorded in each test header; preflight P2 sweep covers every added branch (M1-M4, L28, N1-N5, E33-E114, O1-O4, P1-P2 and the reviewer-fix rows). Live 2026-12-18 (cache `mythos/.cache/desktop-audit-2026-12-16/`): Chromium `ui_click` Watch video → confirmed:true, subtree 8 nodes c5622c4c → 9 nodes 49611f0a (2.8 s), Deep Chromium Action → confirmed:true 9 nodes 49611f0a → 9 nodes 341550cd (2.6 s), no-op button → same 2 nodes/digest `confirmed:false`, 1 Hz ticker page → `confirmed:false` "(still changing)" (`bug486-ui-click-subtree-results.json`, `bug486-negative-results.json`, `bug486-ticker-results.json`); app-hatch `ui_click` returned verifiedOk oracle `ui-pattern-state` (`bug486-app-ui-click-results.json`); through the app WS hatch `cua_click` with `expect:"Now watching"` → `verifiedOk`, oracle `ocr`, attempts 1, while `cua_click` without expect → `unverified`; concurrent `cua_get_window_state` + `cua_scroll` both ok in 471 ms (`slice4-cua-expect-results.json`). Residuals: real YouTube/Electron tree size unmeasured against the 240-node/600 ms bounds (a partial read is reported and never compared, so BUG-486 stays unverified there); attended voice/Electron runs still owed; the no-baseline-expect weakness shared by click_at/desktop_click via settleForChange is untouched outside this slice.

## Slice 5 — Live screen burst (opt-in + burst)

- `mythos/src/core/config/schema.js`: add `LIVE_SCREEN_BURST_FPS` (number, default
  2, min 1, max 4) and `LIVE_SCREEN_BURST_TAIL_MS` (number, default 3000, min 0,
  max 30000). Keep `LIVE_SCREEN_SHARE_ENABLED` default false and `LIVE_SCREEN_FPS`
  0.5. Document both in `.env.example` next to the Live screen-share block.
- Server (`mythos/server/index.js`, `routes/config.js` `/api/config/s2s`): track
  burst state around desktop-tool dispatch (derived selector: tool entries declare
  `desktop: true`, exposed through `adapter.js` `describeMeta` and read from hub
  catalog — not a typed list). On burst start/stop when a Live session is open and
  sharing enabled, send WS rate message; `live-session.js` `sendVideoFrame` uses
  burst interval while active and never arms idle. Cap/validation tests for bad
  config.
- Renderer (`mythos/ui/public/js/voice/screen-share.js`, `s2s-bridge.js`, `app.js`):
  accept rate message, adjust capture timer (clamped to schema), burst tail
  timer, clean stop on live-close; no capture-source change.
- Tests: server burst start/tail/stop state machine, rate clamping, config schema
  bounds, renderer pure timer logic; mutation probes; attended live check (log
  shows 2 fps during a desktop tool, back to 0.5 after tail).

**Progress 2026-12-18 — COMPLETE locally on branch `feat/cua-live-screen-burst` (stacked on `feat/cua-action-loop` @ `322172fc`; pushed to `origin` 2026-12-18 at `adead208`), unattended Electron/Gemini check still owed.** (1) Config: schema gains `LIVE_SCREEN_BURST_FPS` (default 2, min 1, max 4) and `LIVE_SCREEN_BURST_TAIL_MS` (default 3000, min 0, max 30000); both documented in `.env.example`; `/api/config/s2s` reports clamped `burstFps`/`burstTailMs` (defaults 2/3000; bad values clamp to bounds). `LIVE_SCREEN_SHARE_ENABLED` stays false and `LIVE_SCREEN_FPS` 0.5. (2) Derived desktop selector: tool declarations in `from-cua.js`, `from-cua-pointer.js`, `from-pc.js` (UI/window/screen surface only — volume/media/note tools deliberately not flagged), `from-computer.js` (open_file/open_folder), `from-desktop-pick.js` and `from-desktop.js` declare `desktop: true`; `adapter.js` `describeMeta()` exposes `desktop`; `hub.catalog()` carries it; `live-screen-burst.js` reads only that metadata (no tool-name list). (3) Server: `createLiveScreenBursts` attaches one burst state machine per WS connection in `server/index.js`; `dispatchAction` wraps `sharedDispatch` with `screenBursts.run(connectionId, tool, …)`; `handleConfirmReply` now carries `connectionId` so a confirmed desktop tool on the same Live connection bursts too; `live-close` calls `reset`, socket close calls `detach`. State machine: `begin()` (clears tail; one start notify), `end()` (tail timer; 0 ms stops immediately), parallel in-flight tools stay active, `reset()` notifies stop, `dispose()` cancels silently; `notify` gates on live session open + `LIVE_SCREEN_SHARE_ENABLED === true` and sends `{type:'live-screen-rate', active, fps, tailMs}` plus `liveSession.setScreenBurst(active)`. (4) `live-session.js`: security guards and burst interval extracted to `live-video-gate.js` (keeps live-session under its line ratchet); `sendVideoFrame` wrapper stays, never arms idle; leaving open clears burst (`setState`); burst fps clamped to 1..4, base 0.1..4. (5) Renderer: new pure ESM `screen-rate.js` controller clamps fps/tail to schema bounds, reschedules on rate change and auto-reverts to base after `tailMs` even if stop is lost; `screen-share.js` subscribes/unsubscribes `live-screen-rate`, owns the burst tail timer via the controller and reschedules its capture interval; `s2s-bridge.js` forwards `burstFps`/`burstTailMs` and stops capture on `live-state` closed; `app.js` already forwards the whole `screenShare` block. (6) Tests: new `test/slice5-live-screen-burst.test.js` (24 tests: schema bounds + validate, hub/adapter metadata + real tool families, state machine incl. tail/parallel/reset/dispose/clamping, registry dispatch gating + throw/reject cleanup, gate rate + burst clamping + live-session reset, renderer pure timer, real-server WS + fake Gemini socket integration) plus one added `config-s2s-route` clamp test; 20 mutation probes P1–P20 all watched RED and restored byte-exact (P6/P7 first runs survived and are recorded honestly — P6 needed a pending-timer assertion, P7's first `--test-name-pattern` selected no tests; P20 covers the confirm-accept `connectionId` path); targeted affected suites 148/148 green. (7) Live check: real `node src/main.js` boot on port 4998 returned `screenShare:{enabled:true,fps:0.5,quality:0.6,burstFps:2,burstTailMs:3000}`; WS integration proves start `active:true fps:2` → tail → stop `active:false fps:0.5`, non-desktop tool silent, closed Live session silent. **Owed:** attended Electron + real Gemini session log showing 2 fps during a desktop tool and back to 0.5 after the tail (no Gemini key on this machine; attended session). Verification: full suite `cd mythos && MYTHOS_PORT=4999 EDGE_TTS_PORT=5099 EDGE_TTS_URL=http://127.0.0.1:5099 node --test --test-reporter=tap` green at **9,239 tests / 9,235 pass / 0 fail / 4 skipped, exit 0, 213.6 s** (`mythos/.cache/desktop-audit-2026-12-16/slice5-full-suite-green2.log`); `sync-test-count --write` updated README/ROADMAP/index counts, then `sync-test-count --check`, `lint-bug-registry`, `build-index --check`, `build-capability-map --write/--check`, `lint-env-flags` all exit 0. Earlier full-suite runs during the operator's game (`oo2reck`) CPU load showed unrelated timing flakes (boot, Kokoro child-process, compiled host, ps-automation, from-mcp, cortex loop) — each passed alone and the quiet-host run is clean. **Independent preflight reviewer fixes (9 findings):** `holding:true` rate protocol keeps the renderer at burst across tools longer than `tailMs` and tails only from tool end (cross-clock test); `reset()` keeps `inFlight` so a stale tool end cannot stop a later tool; server resets burst on every non-open Live state; active rate is `max(base, burst)`; gate fails closed without `getState`; derived from-pc desktop classification; new `test/slice5-live-screen-burst-followup.test.js` (8 tests → 32 Slice 5 tests total). Final full suite at the gate follow-up **9,248 tests / 9,244 pass / 0 fail / 4 skipped, exit 0, 136.6 s** (`slice5-full-suite-green4.log`); docs gates re-synced to 9248/9244/0/4 and green. Release-gate follow-up: transient `live-state` closed must NOT stop capture (BUG-059 auto-reopen); only `disabled`/`no-key` terminal closes and operator `stop()` tear it down — pinned in `slice5-live-screen-burst-followup.test.js`; P16 header retired. Release-gate open follow-ups tracked as BUG-488 (H2, the Slice 4 recorded residual), BUG-489 (M1), BUG-490 (M2) and BUG-491 (M3); the gate report is `mythos/.cache/desktop-audit-2026-12-16/slice5-release-readiness-2026-12-18.md` (gitignored).

## Slice 6 — Closeout

- Update `BUGS.md` rows (BUG-483 table, 479/480 unchanged, 471, 439, 441, 468,
  new rows including 485/486), `mythos/THIRD_PARTY_NOTICES.md` (OpenSky MIT),
  this plan, `RESUME.md` pointer if applicable; run
  `node scripts/sync-test-count.js --write` and `npm run docs:check`; final
  full-suite counts; `/kee preflight` + independent reviewer agent on each PR.

**Progress 2026-12-18 — COMPLETE locally on branch `feat/cua-closeout` (stacked on `feat/cua-live-screen-burst` @ `adead208`; pushed to `origin` 2026-12-18 at `1a7aac27`).** Closeout audit: the BUG-483 decision table is re-checked unchanged (14 of 40 cua-driver tools wired — Slices 2–5 wired no additional driver tools; Slice 2's `desktop_controls`/`desktop_click` are pc-child effectors recorded as BUG-487, now linked from BUG-483); BUG-479 and BUG-480 verified rows are unchanged; BUG-471/485/486/487 are `verified | currently verified` and BUG-439/441/468 remain `coded | blocked` with their owed attended proof named. Four open follow-up rows are filed from the 2026-12-18 release-readiness gate (see Slice 5 progress; tracked as BUG-488..491): BUG-488 (H2 — `desktop_click`/`click_at`/`see_and_click` accept an `expect` already on screen before the action and the OCR read is not pid-scoped), BUG-489 (M1 — a Live close during an in-flight desktop tool can leave the renderer stuck at burst fps), BUG-490 (M2 — `cua_type_text` missing from the voice honesty layer), BUG-491 (M3 — `reset()` keeping `inFlight` lets a hung tool hold a later burst). `mythos/THIRD_PARTY_NOTICES.md` OpenSky MIT notice (URL, copyright, adapted files; Slices 2–3) verified present; `mythos/Plans/RESUME.md` already points at this plan (98 lines, under the 100-line rule). Stack release record: all six slice branches pushed to `origin` on 2026-12-18 — `feat/cua-tool-surface` `836840d2`, `feat/cua-pointer-acts` `88d8984d`, `feat/cua-desktop-controls` `dca792f9`, `feat/cua-strict-ocr` `5d62bcf9`, `feat/cua-action-loop` `322172fc`, `feat/cua-live-screen-burst` `adead208`; `main` untouched. Release-readiness gates: the independent 1017-model gate at `f44feda4` returned PASS WITH NOTES (H1 auto-reopen capture loss found and fixed in `f44feda4`/`adead208`; H2 open residual accepted with owner/follow-up); the reconvened 1017 gate at `adead208` returned PASS with the open follow-ups carried — H2 as the accepted residual (BUG-488) and M1–M3 as accepted follow-ups (BUG-489..491), four LOWs accepted; the gate report is `mythos/.cache/desktop-audit-2026-12-16/slice5-release-readiness-2026-12-18.md` (gitignored). Verification: `cd mythos && MYTHOS_PORT=4999 EDGE_TTS_PORT=5099 EDGE_TTS_URL=http://127.0.0.1:5099 node --test --test-reporter=tap` with long-form `TEMP`/`TMP` green at **9,248 tests / 9,244 pass / 0 fail / 4 skipped, exit 0, 140.4 s** (`mythos/.cache/desktop-audit-2026-12-16/slice6-full-suite-green.log`); one earlier full run hit an unrelated ephemeral-port `EADDRINUSE` in `test/aether-scanner-proxy.test.js` H13 (port 65361) — that file passed 14/14 in isolation and the next full run was green (`slice6-full-suite-flake1.log`). `sync-test-count --write` already in sync (9248/9244/0/4); `npm run docs:check` (TAP fed from the green log) all gates OK — bug registry 338 declared (new BUG-488..491 open), index, capability map (94 nodes / 201 tools), env flags (`undocumented=0`). `/kee preflight` on the closeout head: FAIL 0 / CHECK 7 / PASS 9 with every CHECK row answered (report under `.cache/kee-preflight/`, gitignored); two independent read-only reviewer passes (given PREFLIGHT.md, the report and the diff) verified the BUG-488..491 line references, gates and push SHAs and returned eight doc-accuracy/consistency findings between them (five in the first pass, three in the second) — first pass: gate verdict wording against open BUG-488..491, preflight/reviewer evidence wording, see-and-click-settle line ref, untracked addendum pointer, BUG-489 reset wording (fixed in `0c10cf01`); second pass: BUG-486 stale pre-fix counts/remaining-evidence text, BUG-489 `2-4 fps` vs the 1-4 fps clamp, BUG-488 pid-scope feasibility per tool (fixed in the final closeout commit). All fixed; findings recorded in the preflight REV row.

## Gate follow-up — BUG-488..491 resolved (2026-12-19)

Branch `fix/cua-gate-residuals`, stacked on `feat/cua-closeout` @ `1a7aac27`.

- **BUG-488 (H2) fixed.** Shared `baselineContainsExpect` rule (`ocr-text-match.js`) applied inside `settleForChange`: an `expect` already in the BEFORE OCR text returns `kind:'baseline'` before any after-read, reported unverified by `clickVerdict` / `seeAndClickUnverifiedReason`; `cua-act-evidence.js` uses the same helper. Pid-scoped OCR: `desktop_click` passes `rec.window.pid` to both reads; `see_and_click` uses its optional pid; `click_at` gains an optional `pid` (scope decision: omitted keeps the whole-desktop read, supplied scopes both reads). pc-child `screen_read_text` resolves a pid to the process MAIN window, so a secondary-window/new-window expect stays honestly unverified; a dead pid widens to the whole screen (BUG-126 scope/note) and all three settle readers now refuse that as unreadable (release-gate code-audit finding 2026-12-19). Tests `test/bug-488-expect-baseline.test.js` (14) + `cua-act-evidence.test.js` widened refusal, eight mutation probes red.
- **BUG-489 (M1) fixed.** `reset()` sends a forced `active:false` frame regardless of Live-open; Live-open gate kept on start/tail and `setScreenBurst`; sharing-disabled silent; capture lifetime untouched; `screen-share.js` also resets its rate from base on any ws transport state other than `open` (the dropped-socket path the server frame cannot reach; reviewer finding). Tests `test/bug-489-burst-stops-on-close.test.js` (4), four mutation probes red.
- **BUG-490 (M2) fixed.** The value-write class (`cua_type_text`, `browser_type`, `browser_fill_form`, `cua_set_value`) added to `claim-check.js` `sending.backingTools` and `voice-agent.js` `OUTCOME_CLAIMED_TOOLS`; derived tests pin every TIER_TABLE write verb (type/fill_form/set_value) and pin non-control writes out. Reviewer finding: the first `*type*` substring filter missed `browser_fill_form` + `cua_set_value`. Tests `test/bug-490-typing-voice-honesty.test.js` (7), four mutation probes red. Release-gate code-audit finding (2026-12-19): an unverified real-wire row (`{ok:false, unverified:true, dispatchOk:true}`) does NOT back the effect claim ("I sent the text" — STRENGTH rule, same as `ui_type`); the corrective pass handles it. The first test's impossible `{ok:true, unverified:true}` fixture was fixed.
- **BUG-491 (M3) fixed.** Generation token replaces the bare `inFlight` count: `begin()` returns the generation, `run()` passes it to `end(token)`, `reset()`/`dispose()` bump the generation and zero the count; `end` requires the token (untokened ends ignored — reviewer finding), stale ends ignored. Tests `test/bug-491-burst-generation-token.test.js` (7), four mutation probes red; the Slice 5 tests updated to pass tokens.
- **Independent preflight reviewer (2026-12-19)** returned four findings, all verified and fixed on this branch: value-write siblings in BUG-490 (browser_fill_form + cua_set_value), main-window pid-scope wording/limit in BUG-488, ws-drop reset in BUG-489, required generation token in BUG-491.
- **Still owed (attended):** live click check for BUG-488, Electron+Gemini close/burst check for BUG-489/491, attended voice check for BUG-490. The Slice 1 voice allowlist override for `cua_scroll`/`cua_right_click`/`cua_drag` was CONFIRMED by the operator 2026-12-19 ("allowed via voice"); `gh workflow run ci.yml` is still manual before merge.

---

## Verification (every slice)

- Failing test first, watched red for the stated reason; mutation probes recorded
  in the test header (target, expected failing test, adjacent cases that stay
  green).
- Targeted: `cd mythos && node --test <files>`; full:
  `cd mythos && MYTHOS_PORT=4999 EDGE_TTS_PORT=5099 EDGE_TTS_URL=http://127.0.0.1:5099 node --test`
  with long-form `TEMP`/`TMP`; `npm run docs:check`;
  `node scripts/sync-test-count.js --write`.
- Live: launch the Electron app and exercise each changed path —
  `desktop_controls`/`desktop_click` on Chromium and Notepad; `cua_*` pointer
  acts; `see_and_click` title/video; burst frames visible in
  `mythos-server.log` + WS trace; re-run BUG-439/441/471/468 scenarios.
- `/kee preflight` (`bash ~/.claude/skills/kee/scripts/preflight.sh --base <parent>`)
  with every CHECK row answered by command+result; independent read-only reviewer
  agent; no merge/push without operator.

## Known limits (state in the write-up)

- Windows-only; macOS/Linux desktop unchanged.
- No OCR confidence gate (Windows OCR lacks it); no on-screen numbered badges; no
  Skydive annotation/drawing.
- Burst vision consumes billed image tokens only while enabled; default stays off.
- Slice 3/4 live results depend on an attended session; anything not live-verified
  stays `coded`/`blocked` in BUGS.md, not claimed fixed.
- Slice 5 release-gate follow-ups BUG-488..491 are fixed on `fix/cua-gate-residuals` (2026-12-19; see the gate-follow-up section); the attended proofs named there remain owed. The operator confirmed the voice allowlist override for `cua_scroll`, `cua_right_click`, `cua_drag` on 2026-12-19 ("allowed via voice"); run the
  manual CI workflow (`gh workflow run ci.yml`) before merge. Attended
  Electron/Gemini runs (burst 2 fps during a desktop tool and 0.5 after tail,
  Electron YouTube newtab, Gemini Live narration) remain owed for Slices 3–5.
- Slice 0 screen_look vision latency was unmeasurable because all configured
  vision providers were offline (Mistral 429, Ollama models do not support chat).
- PID-scoped OCR resolves a pid to the process MAIN window (`screen_read_text` -> `MainWindowHandle`),
  not an arbitrary hwnd: an expect visible only in a secondary window of a multi-window
  process, or in a NEW window opened by the click, stays honestly unverified (fail-safe;
  dead-pid widened reads are refused). An hwnd-aware `screen_read_text` is a follow-up.
