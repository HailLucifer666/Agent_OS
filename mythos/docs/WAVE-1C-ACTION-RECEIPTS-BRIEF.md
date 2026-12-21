# Wave 1C — action receipts: persist before dispatch, reconcile after

**Mode:** FIX-MODE slice. **Branch:** `codex/engagement-action-receipts`. **Base:** `af3fbf01` (Wave 1B head).
**Authoritative spec:** `.cache/handoffs/MYTHOS-Wave-1B-through-4.md` §1C (lines 146-171). **Gates:** `GATES.md` A-F, `FIX-PROTOCOL.md` stages 1-4.
Every count and test result below was measured in this worktree (Node v24.18.0, `TEMP`/`TMP` set to the long form of `%LOCALAPPDATA%\Temp`); every line reference was read here.

## 1. Contract

**Inputs.** An engagement record in `EXECUTING` whose `plan.revision` is the 1B server-minted identity (`plan-revision.js:56-68`; not the sha256 in `verification-evidence.js:5-7`, which includes `currentStageIndex`); action stages carrying `actions:[{tool,args}]` (`plan-builder.js:165-166`, no action ids today); per-tool producer capability from the real registry `effectors.get(tool)` (`hub.js:129-131`) over effectors registered as `{id, invoke, describeMeta?}` (`hub.js:109-115`); and the dispatch result (`dispatch-action.js:64-325`, `hub.js:241-367`): `ok`, `result`, `notExecuted`, `effectMayHaveLanded`, `unverified`.

**Outputs (durable on the record, readable via `GET /api/engagements/:id`, `routes/engagements.js:39-50`).** `execution.actionReceipts[]` (append-only, never pruned, so old attempts stay reviewable across revisions); `execution.reconciliation` (the current park and its visible reason); `ctx.operationId` on every action dispatch (`dispatch-action.js:112-118` → `hub.js:283` → effector); `health.anomaly` on park, missing provenance and legacy fallback; `POST /api/engagements/:id/reconcile` for the operator decision.

**Failure modes with a policy:** no result, pre-dispatch refusal (`notExecuted`), uncertain outcome (`effectMayHaveLanded`), success without delivery evidence (`unverified`), a throw from dispatch, a failed receipt write before dispatch, a failed receipt write after it. Gate C is the full cross.

**Consumers.** The executor (skip/attempt/park); the operator and automation reading the record; the reconcile route; tests. HUD rendering is not 1C (§8).

## 2. Gate A — measure the premise

**Command:** `cd mythos && node --test test/engagements/wave1c-action-receipts.test.js`. The parent staged this file; it is **untracked** at the time of writing and must be committed with the fix. Measured on `af3fbf01`: **4 tests, 0 pass, 4 fail.**

| test | actual on `af3fbf01` | wanted |
|---|---|---|
| repair replay (`:85`) | `['first','second','first','second']` | `['first','second','second']` |
| plain failure (`:106`) | `['maybe-landed','maybe-landed','maybe-landed']` | `['maybe-landed']` |
| restart after lost reply (`:121`) | `['done','lost','done','lost','done','lost']` | `[]` |
| dedupe declared (`:148`) | `['prep','send','prep','send','prep','send']` | `['send']` |

**Why the tree does that.** `runActionStage` starts at index 0 on every entry (`executor.js:302`) and returns on the first non-`ok` result (`:318-320`); the repair loop re-calls `runStage` (`:218`) and `repairVerification` does the same after a failed check (`:593`), so every action before the failure re-dispatches. `init()` resumes `EXECUTING` by calling `runEngagement` (`:726-731`), reaching that same index-0 loop — row 3 shows the repair loop re-running the whole stage three times (budget 2), so a lost reply is replayed by both paths. `init()` admits it: "the stage re-runs from its start … idempotent-enough for v1" (`:706-711`). No receipt exists: `grep -rn receipt mythos/src/core` finds comments only (`store.js:47`, plus the unrelated voice-notice `receiptKey` duplicate refusal at `voice/notice-queue.js:136-137` — a shape precedent, not an engagement receipt). `execution` carries only `stageResults`, `currentStageId`, `repairBudget` (`executor.js:671-704`, `schema.js:433-440`).

**Restart reproduction, literally.** Run `runStage(record, stage)` once over a two-action stage whose second action returns `{ok:false, result:'tool-timeout', effectMayHaveLanded:true}` — this models the process that died after the reply was lost (`['done','lost']`). Then call `runEngagement(id)` on the same executor over the same vault without editing the record: measured `['done','lost','done','lost','done','lost']`. That is row 3. Pre-fix an `attempted` receipt cannot be shown because none is written; post-fix (5.5 step 4) the variant that increments the adapter counter and then throws must yield **zero** calls on a fresh executor plus `init()` — that is T5, and it is the proof the slice exists for.

**Correction to the dispatch facts.** `effectMayHaveLanded` is minted by `hub.js:311-317` on the `raceSignal` timeout, not by `dispatch-action.js`, which only carries `unverified` (`:179`) and emits it (`:254-258`). `notExecuted:true` is `dispatch-action.js:102`; `circuit-open` has no `notExecuted` at `dispatch-action.js:84` or `hub.js:267`. Everything else in the dispatch briefs checks out line for line.

## 3. Gate B — derive the set from the reason

**Property (one sentence).** Every action dispatch that can be entered a second time within the same plan revision must consult a persisted receipt before invoking the effector.

**Every call site that can re-enter `runActionStage` (confirmed, not corrected):** (1) `runStages:170`, the first attempt and the entry after `init()`'s resume (`:726-731`); (2) `runStages:218`, the repair loop after a stage failure (replay proven in Gate A); (3) `repairVerification:593`, verification repair re-running the stage — for an action stage with a `command` check the actions already succeeded and are re-dispatched; (4) a second `runEngagement` after the first settles — `inFlight` guards only concurrency (`:112-113`), completed stages are skipped by `stageResults` (`:146-147`), but a stage that died mid-run has no stage marker, so receipts are its only guard; (5) direct `runStage`/`runStages` callers (`:747-748`; tests, `build-engine-routing.test.js:154,165`).

**Out of scope, named:** `retryVerification:751` is checks-only and does not run stages, but `runCommandVerification` still dispatches `run_command` through `dispatchAction` (`:467`) and can mutate the world. That is 1A's surface; 1C must neither receipt it nor claim it is covered.

**Sibling that must not be copied.** `runActionStage` returns `parked:true` for leash-confirm parking (`:310`) but `runStages` inspects only `outcome.ok` (`:174`), so a confirm-parked stage is repaired and eventually blocked. That pre-existing bug stays (record it in BUGS.md); 1C's reconciliation park gets its own `reconciliationRequired` branch so it cannot inherit it.

## 4. Gate C — persist-state × dispatch-outcome

Rows are the receipt state before the action; columns are what dispatch produced. Every cell has a policy.
Tokens: `conf→next` settle confirmed, continue. `pna→retry` settle proven-not-applied, stage fails, ordinary repair re-enters (`notExecuted` is the only failure the ordinary policy retries). `unc→fail|park` settle uncertain — dedupe declared means the stage fails and repair re-enters with the same key, otherwise park. `unc→fail`/`unc→park` the same with the branch fixed by the row. `att` pre-write succeeded, settle write failed → disk stays `attempted`, stop the stage, the next run re-decides from `attempted`. `0calls` pre-dispatch write failed → zero effectors invoked, receipt unchanged, stage fails. `today` no receipt path (legacy), current result handling.

| state before the action | missing | notExecuted | effectMayHaveLanded | ok+unverified | ok+verified | throw | settle write fails | before write fails |
|---|---|---|---|---|---|---|---|---|
| none | unc→fail\|park | pna→retry | unc→fail\|park | unc→fail\|park | conf→next | unc→fail\|park | att | 0calls |
| attempted + dedupe | unc→fail | pna→retry | unc→fail | unc→fail | conf→next | unc→fail | att | 0calls |
| attempted + no dedupe | n/a park | n/a park | n/a park | n/a park | n/a park | n/a park | n/a park | n/a park |
| confirmed | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip |
| proven-not-applied | unc→fail\|park | pna→retry | unc→fail\|park | unc→fail\|park | conf→next | unc→fail\|park | att | 0calls |
| uncertain + dedupe | unc→fail | pna→retry | unc→fail | unc→fail | conf→next | unc→fail | att | 0calls |
| uncertain + no dedupe | n/a park | n/a park | n/a park | n/a park | n/a park | n/a park | n/a park | n/a park |
| uncertain + resolution retry, attempt unspent | unc→park | pna→retry | unc→park | unc→park | conf→next | unc→park | att | 0calls |
| uncertain + resolution abandon | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip | n/a skip |
| legacy (no `plan.revision`) | today | today | today | today | today | today | n/a | n/a |

Pre-dispatch refusals (leash denied, confirm parked) are not in the table: they write no receipt and invoke nothing. A resolution authorises exactly one attempt — `attempts.length` must equal `resolution.attemptsAtDecision`, or the row reverts to plain uncertain.

## 5. Design

**5.1 Operation ID.** `op1:<engagementId>:<plan.revision>:<stageId>:a<index>`; use `id:<action.id>` instead of `a<index>` when the plan supplies one (it does not today). Position is safe only because the revision freezes it: `planContent` canonicalises the whole plan including `actions` and excludes only `revision` and `currentStageIndex` (`plan-revision.js:39-45`), so any edit or reorder mints a new revision and new keys. The ID is opaque; the receipt stores `stageId`, `actionIndex`, `actionId` for display and nothing parses it. If `plan.revision` is absent (hand-built record or fake store, e.g. `phase1-…test.js:40-50`), `operationId` is `null` and the legacy path (5.8) applies.

**5.2 Receipt record** (in `execution.actionReceipts[]`, replaced by `operationId`):

```js
{ operationId, planRevision, stageId, actionIndex, actionId: null, tool,
  state: 'attempted'|'confirmed'|'proven-not-applied'|'uncertain',
  attemptCount,                                   // honest even when attempts is capped
  attempts: [{ n, at, settledAt|null, state,
               evidence: { ok, notExecuted, effectMayHaveLanded, unverified, reason } }],
  resolution: null | { decision: 'retry'|'abandon', at, note, attemptsAtDecision },
  createdAt, updatedAt }
```

`attempts` keeps the newest 20; `reason` is truncated to 200 chars. Old operations (other revisions) are never removed — that is the "review of old attempts across revisions" requirement.

**5.3 Classification (pure).** 1C invents no second evidence standard: `unverified` is the existing contract's "not proven" marker (`dispatch-action.js:170-182`).

```js
if (!result || typeof result !== 'object') return 'uncertain';
if (result.effectMayHaveLanded === true) return 'uncertain';
if (result.ok === true) {
  if (result.notExecuted === true) return 'uncertain';   // contradictory shape
  return result.unverified === true ? 'uncertain' : 'confirmed';
}
if (result.notExecuted === true) return 'proven-not-applied';
return 'uncertain';
```

**5.4 Decision (pure).** `attempted` and `uncertain` share one branch: a crash after the pre-write but before the settle may have invoked, so it is treated as uncertain.

```js
if (!receipt) return 'attempt';
if (receipt.resolution?.decision === 'abandon') return 'skip';
if (receipt.state === 'confirmed') return 'skip';
if (receipt.state === 'proven-not-applied') return 'attempt';
if (receipt.resolution?.decision === 'retry'
    && receipt.attempts.length === receipt.resolution.attemptsAtDecision) return 'attempt';
return dedupesOperation ? 'attempt' : 'reconcile';
```

`resume-with-same-key` is not a separate mode — the operation ID is always the same, so a retry *is* the same key. An uncertain action never resumes inside the same pass: it fails the stage and the ordinary repair loop re-enters, which bounds the retry by `MAX_REPAIRS` and is what the staged tests expect.

**5.5 Per-action flow** (replaces `executor.js:301-321`; the leash block stays at `:305-315`, before any write). (1) Derive `operationId`; `receipt = find(exec.actionReceipts, operationId)`. (2) `decide` → `skip`: continue. `reconcile`: write `execution.reconciliation = {state:'pending', operationId, stageId, actionIndex, tool, reason, at}` under the lock, emit an anomaly, return `{ok:false, parked:true, reconciliationRequired:true, error:'reconcile-required:'+tool}`. (3) Leash check, unchanged — a refusal returns as today and writes no receipt. (4) Locked transaction: upsert receipt to `state:'attempted'`, push the attempt; a throw returns `{ok:false, error:'receipt-write-failed:'+tool}` **before** `dispatchAction` (zero calls). (5) `ctx = makeDispatchCtx(record, operationId)`; `result = await dispatchAction(decision, ctx)` inside try/catch — a throw settles `uncertain` and becomes `{ok:false, error:'action-threw:'+tool}`, never `runStage`'s catch at `:288-290`. (6) Locked transaction: set state from `classify` and complete the attempt; a throw returns `{ok:false, error:'receipt-settle-write-failed:'+tool}` and disk stays `attempted`, which the next run's `decide` treats as uncertain — never as the outcome the settle tried to write. (7) `confirmed` → next; `proven-not-applied` → `{ok:false, error:'action-failed:'+tool}` (today's wording); `uncertain` → dedupe declared ? `{ok:false, error:'action-uncertain:'+tool}` : the park write from step 2. (8) All confirmed/skipped → existing `verifyStage` return (`:323-324`).

The transaction helper (`withReceipts`) lives in the executor: `acquireMutex(id)` (`store.js:108-122`), read, mutate, `write`, release. `write` carries `plan.revision` because the plan is unchanged (`store.js:56-63`). It must **not** bump `version` or `updatedAt` — progress writes already behave this way (`executor.js:671-704`), and a version bump would let a receipt write invalidate a 1A verification snapshot.

**5.6 Producer dedupe declaration (gate D).** The effector object carries `dedupesOperation: true`; the executor resolves it per tool via `effectors.get(tool)?.dedupesOperation === true`, guarded for a hub without `get` (`phase1-…test.js:110-121`). Nothing in the executor enumerates tools. `adapter.js` surfaces it from the wrapped tool (`dedupesOperation: tool.dedupesOperation === true`, beside `approvalFor`, `:84-97`); direct `hub.register` effectors already carry it. A producer that declares it must dedupe on `ctx.operationId` and return its recorded result for a duplicate key; `wave1c…test.js:148-174` is the reference implementation.

**5.7 Provenance of "never invoked".** Refusals before `invoke` must say so, or the classifier parks on permanent errors. Add `notExecuted:true` at `dispatch-action.js:84` (breaker refusal — the engagement path checks here first), `hub.js:246-255` (unknown tool) and `hub.js:261-264` (terminal/dead tool). Do **not** add it at `hub.js:266-268`: four tests deepEqual that exact shape (`effectors-hub.test.js:72`, `integration-cortex-effectors.test.js:69`, `bug-272-tool-honesty.test.js:164`, `integration-cortex-real-effector-failure.test.js:86`); a race landing there is uncertain and parks safely. That is the deliberate non-change, with its reason.

**5.8 Legacy rule.** No `plan.revision` → no receipt, today's behaviour, one anomaly per engagement per process (`engagement-operation-id-unavailable`); that keeps `phase1-…test.js` (fake store, no revision minting) honest and untouched. With a revision but no receipt for the current stage, dispatch: nothing proves an attempt was interrupted. The conservative case is a stage whose `stageResults` entry is `failed`/`repairing` — mid-attempt under pre-1C code — so its untracked side-effecting actions settle `uncertain` and park instead of dispatching. Completed stages keep `success`/`verified` (`runStages:146-147` already skips them) and `currentStageIndex` is never rewound. `init()` mints a revision before resuming: for an `EXECUTING` record without one, call `engagementStore.write(rec)` once (it mints because there is no previous revision, `plan-revision.js:62-64`) and re-read. Production records otherwise always have one, because every persistence path goes through `store.write` (`store.js:50-64`).

**5.9 Park, resolution, restart.** `runStages` gets three checks: before announcing a stage, return if `execution.reconciliation?.state === 'pending'` for that stage; after `:170` and after `:218`, return on `outcome.reconciliationRequired` / `retry.reconciliationRequired`. A park therefore burns no repair budget, never reaches `REPAIRING`/`BLOCKED`, and leaves status `EXECUTING` with `currentStageIndex` unchanged.

`executor.resolveReconciliation(id, operationId, decision, note)` (exported, called by the route): `acquireMutex(id)`, read, find the receipt, require `state ∈ {attempted, uncertain}` and no resolution — otherwise `{ok:false, code:'not-reconcilable'}` (route 409; unknown engagement or operation 404). Write `receipt.resolution = {decision, at, note, attemptsAtDecision: receipt.attempts.length}` and set `execution.reconciliation.state = 'resolved'`, keeping `operationId`/`decision` for audit; `state` is never rewritten. Release, then if the record is `EXECUTING` call `runEngagement(id)` fire-and-forget (like `index.js:30-35`) for both decisions: `retry` re-attempts with the same key, `abandon` skips the action and continues the stage so the verification sweep judges the postcondition. Blocking forever on `abandon` would have no exit, and actions are independent dispatches by construction.

Restart is disk-only: no in-memory state is consulted; `attempted` reads as uncertain, a resolved receipt is honoured, a confirmed one is skipped, and a pending park re-parks with zero calls.

## 6. File ownership (no overlap)

| file | change |
|---|---|
| `mythos/src/core/engagements/receipts.js` **new, pure** | operation ID, classifier, `decide`, receipt lookup/upsert/settle. No fs, no bus. |
| `mythos/src/core/engagements/executor.js` | per-action flow, locked transactions, park branches, `makeDispatchCtx(record, operationId)`, `init()` revision mint, `resolveReconciliation`. |
| `mythos/src/core/effectors/dispatch-action.js` | `operationId` into the invoke ctx (`:112-118`); `notExecuted:true` at `:84`. Nothing else. |
| `mythos/src/core/effectors/hub.js` | `notExecuted:true` at `:246-255` and `:261-264` only. |
| `mythos/src/core/effectors/adapter.js` | pass through `dedupesOperation`. |
| `mythos/server/routes/engagements.js` | `POST /api/engagements/:id/reconcile` (body `{operationId, decision, note}`), sanitised, 400/404/409 mapping. |
| `mythos/src/core/engagements/schema.js` | `execution.actionReceipts: []` default; validate a present array (operationId string, state enum). |
| tests | `test/engagements/wave1c-action-receipts.test.js` (staged, commit it), new `test/engagements/receipts.test.js`, additions to the wave1c file. |

**Not touched:** `verify-repair.js`/`verification-evidence.js` (1A), `stage-approval.js` and the approval proof in `index.js:158-196` (1B), `store.js` (mutex + `write` suffice — say so in the commit), `pc-child`/PowerShell, `ui/public/**` (HUD), `state-machine.js` (no new state).

## 7. Test matrix and mutations

**Tests (T1-T4 are the staged red tests; do not renumber).** T1 `wave1c:85` repair skips confirmed and retries proven-not-applied. T2 `wave1c:106` plain `ok:false` is uncertain, parks, one call, `reconciliation.state==='pending'`. T3 `wave1c:121` restart after a lost reply: zero calls, `operationId` on the park. T4 `wave1c:148` dedupe declared: only `send` resumes, same key, effect count 1. T5 attempted-then-crash: adapter increments then throws; fresh executor + `init()` → zero further calls, receipt `attempted` not `confirmed`. T6 classification table: missing, `notExecuted`, `effectMayHaveLanded`, `ok+unverified`, `ok+verified`, plain `ok:false`, contradictory `ok:true+notExecuted` (pure). T7 decide table: every state × dedupe/no-dedupe × retry(unspent/spent)/abandon (pure). T8 before-dispatch write failure: store throws on the attempted write → effector calls 0, error names `receipt-write-failed`. T9 settle-write failure: only the settle throws → disk `attempted`, next run parks (no dedupe). T10 resolve-retry then second restart: park → resolve → confirmed → restart → zero calls, resolution recorded. T11 resolve-abandon: action skipped, later actions run, receipt `uncertain` plus resolution kept. T12 park does not burn budget or leave `EXECUTING`, and does not re-run a completed sibling: two-stage plan, stage 1 success, stage 2 parks; assert `repairBudget.used===0`, status `EXECUTING`, stage 1 dispatched once across the park and a restart. T13 receipt write leaves `version` and `plan.revision` unchanged. T14 provenance through the real hub: breaker-refused and unknown-tool dispatches never invoke (counter 0) and settle `proven-not-applied`. T15 operation ID: stable across a receipt write, changes with the revision, distinct for two identical actions, `action.id` wins when present (pure).

**Mutations — each seen red for the stated reason, mutation diffed before the failure is trusted.** (1) Ignore receipts (always attempt) → T1 `['first','second','first','second']`. (2) `decide` returns attempt for uncertain with no dedupe → T2 three calls, T3 six calls. (3) Drop `operationId` from the invoke ctx (`dispatch-action.js:112-118`) → T4 `missing-operation-id`. (4) Classify plain `ok:false` as proven-not-applied → T2 retries. (5) Remove the `reconciliationRequired` return in `runStages` → T12 red (status leaves `EXECUTING`, budget spent), **not** T2, which still shows one call — that is why T12 exists. (6) Move the `attempted` write after `dispatchAction` → T8 shows one call instead of zero. (7) Accept any receipt in `resolveReconciliation` → T10 returns 200 on the second resolve, expected 409. (8) Remove `notExecuted` from `dispatch-action.js:84` → T14 parks instead of settling proven-not-applied.

**Row coverage and negative controls.** no receipt → T8/T14; attempted → T5/T9; confirmed → T1/T3/T12; proven-not-applied → T1; uncertain with and without dedupe → T2/T3/T4; uncertain plus resolution → T10/T11; legacy → the untouched `phase1-…test.js` suite plus T15. The negative controls are: T2 proves T1's retry is not retry-everything; T3's zero-call assertion proves the park really parks; T12's stage-1-dispatched-once proves a park does not rewind the cursor or re-run a completed sibling; T15's revision-change case proves key stability is doing work; T6's `ok+verified` case (still `confirmed`) proves the policy is not park-everything.

Then `cd mythos && node --test` with the AGENTS.md port overrides (`MYTHOS_PORT=4999 EDGE_TTS_PORT=5099 EDGE_TTS_URL=http://127.0.0.1:5099`), report literal counts, and launch the app once and exercise an action engagement — the suite cannot prove boot.

## 8. What 1C does not cover

HUD rendering of receipts or the reconciliation prompt (record-only, no `ui/public` change). Real producers honouring operation IDs: **no shipped effector declares `dedupesOperation`** (`grep -rn "dedupe\|idempoten" mythos/src/core` finds only unrelated comments), so until one does every uncertain action parks — deliberate and visible. Verification checks (1A): `runCommandVerification` dispatches `run_command` with no receipt (`executor.js:467`), so a checks-only `retryVerification` can still repeat a mutating check. HA-C-2 (per 1E, stays on its 4.5 branch). Receipt expiry/compaction: `actionReceipts` grows with revisions (attempts capped at 20 per operation; operations never pruned by design) — no GC in 1C. Cross-process safety: `acquireMutex` is an in-process map (`store.js:10-14`); two processes over one vault still race. The confirm-parking repair-loop bug (`executor.js:310` vs `:174`) and build/research content generation (not an action dispatch).

## 9. Riskiest assumption, tested first

The policy is only as good as the provenance fields: that a refusal site knows the effector was never invoked, and that `ok:true` without `unverified` means the producer asserts delivery. If a producer returns `ok:true` before its effect lands, 1C records a false `confirmed` and skips a re-attempt that should have happened — the one failure this slice could *cause* rather than fix. Test it first: T14 through the real hub and real adapter (invoke counter 0 at each refusal), plus T6's `ok+unverified` cell, before touching `runActionStage`. Second assumption: key stability — a revision churn between attempts would orphan receipts and duplicate an effect — pinned by T13 and T15. Named limit: 1C consumes the evidence contract; it does not strengthen it.
