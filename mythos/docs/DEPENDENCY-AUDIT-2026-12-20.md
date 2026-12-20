# Dependency security audit — 2026-12-20 (#207)

Issue #207 reported the 2026-12-17 red-team audit result (root: 1 critical,
3 high; mythos: 11 high). This records the measured remediation on
`work/phase-6-hardening`: what was reproduced, what changed, what was accepted,
and how it was verified. `npm audit fix --force` was deliberately **not** run —
it proposes downgrades (electron-builder 25.1.0, exceljs 1.7.0) that are not
fixes.

## Reproduced baseline

Measured with `npm audit --json` in each root on 2026-12-20. "Before" is
`stabilization/phase-4-cua` (`35d254f4`); "after dependency PRs" is the Phase 6
tree with #195/#196/#194/#177/#176/#197 merged, immediately before this
branch's audit fixes.

| Manifest | Before (`35d254f4`) | After dependency PRs (pre-#207 head) |
|---|---|---|
| root | 17: 1 critical, 3 high, 13 moderate | 16: 3 high, 13 moderate (cross-spawn critical still present) |
| mythos | 20: 11 high, 9 moderate | 19: 10 high, 9 moderate (ws high cleared by #195) |

## What changed in this branch

1. **Compatible `npm audit fix` (no `--force`) in both roots.** This cleared
   the root critical and every advisory with an in-range patch:
   - root: `cross-spawn` 7.0.6 -> 7.1.2 (the critical Windows command
     injection), `js-yaml` 4.3.0 -> 4.3.3, `undici` 7.29.0 -> 7.30.5
     (node-gyp's nested `undici` 6.29.1 -> 6.29.2), `semver` 7.8.5 -> 7.8.6,
     `brace-expansion` 1.1.21 -> 1.1.22 / 2.1.7 -> 2.1.8,
     `electron-builder` family 26.18.0 -> 26.18.1, `form-data`, `node-abi`,
     `sanitize-filename`, `tslib` patch bumps.
   - mythos: `body-parser` 2.3.0 -> 2.4.0 (express 5.3.0 declares
     `body-parser ^2.3.0`, so 2.4.0 resolves in range), `qs` 6.16.0 ->
     6.17.2, `protobufjs` 7.6.5 -> 7.6.6, `semver` 7.8.5 -> 7.8.6,
     `brace-expansion` 1.1.18 -> 1.1.22 / 2.1.4 -> 2.1.8.
2. **Explicit `overrides` for the remaining fixable advisories** (the lock
   resolves newer than the parent's declared range allows):
   - mythos `overrides`:
     - `sharp` `0.35.6` — fixes the libvips/libheif/librsvg CVEs
       (GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c, GHSA-wq5f-xc86-pv6w). Now in
       range for @huggingface/transformers ^0.35.4; the base tree carried sharp
       0.34.5 and a nested 0.35.5 under @huggingface/transformers, and the
       override unifies every copy (including kokoro-js's nested transformers
       3.8.1) at 0.35.6.
     - `tar` `8.1.10` — fixes the node-tar extraction containment/DoS
       advisories (fixed only in 8.x, which the parent chain does not allow).
     - `unzipper` `0.12.5` — fixes the Zip Slip arbitrary write
       (GHSA-2756-j7rr-9464); exceljs still declares ^0.10.11.
     - `image-size` `2.4.0` — fixes the JXL/HEIF/ICNS parser infinite-loop DoS
       (GHSA-5p2g-fcmc-qvqq, GHSA-w3rx-r6r6-pgpr); pptxgenjs declares ^1.2.1.
     - `uuid` `11.1.1` — fixes the missing buffer bounds check
       (GHSA-w5hq-g745-h8pq); exceljs declares ^8.3.0 (uses v4).
   - root `overrides`:
     - `tar` `8.1.10` — same advisory line; dev build chain only
       (app-builder-lib / node-gyp).
     - `app-builder-lib.semver` and `electron-updater.semver` `7.8.6` — the two
       nested 7.7.4 copies that in-range bumps could not reach (ReDoS
       GHSA-rfgr-cjwv-66j6).
   - Side effect: lifting unzipper to 0.12.5 dropped the old
     `unzipper > binary > buffers` dependency, so `buffers@0.1.1` (no declared
     licence) is gone from the shipped tree and its EXCEPTIONS entry +
     THIRD_PARTY_NOTICES section were removed (`test/licence-audit.test.js`
     caught the stale entry).
3. **Verification of the overridden tree:**
   - `npm ci` from the edited lockfile succeeded in both roots (no lifecycle
     errors; Electron 45.7.0 binary re-extracted into a project-local cache).
   - `test/dependency-audit-floors.test.js` pins every floor above across ALL
     lock entries, including nested copies, and pins the exact override blocks.
   - Affected real workflows pass: `test/phase2-docs-generation.test.js`
     (real exceljs .xlsx write + re-read, real pptxgenjs .pptx write),
     `test/kokoro-tts-provider.test.js`,
     `test/bug-422-kokoro-runs-out-of-process.test.js`,
     `test/licence-audit.test.js`, plus the direct dependency floors — 41/41.
     `sharp` 0.35.6 round-trips a PNG; `unzipper.Open`, `uuid.v4`,
     `image-size` and `exceljs`/`pptxgenjs` constructors load.
   - `npm run dist` with the overrides builds the NSIS installer and passes
     `verify-package-contents` (tar 8.1.10 under electron-builder 26.18.1).

### Unproven paths (accepted, flagged for follow-up)

- `image-size` 1.x -> 2.4.0 under pptxgenjs: the require/constructor path, a
  real .pptx write without images, and (verified manually in the closing
  review) `pptxgenjs.addImage` with a real 32x24 PNG all work — the deck
  contained `ppt/media/image-1-1.png`, and `image-size@2.4`'s `imageSize()`
  returned `{width:32, height:24, type:'png'}`. Still no automated test covers
  the addImage path; add one if pptxgenjs gains image features.
- `sharp` 0.35.6 under kokoro-js's transformers 3.8.1 is proven via
  kokoro provider/worker tests and a direct PNG round-trip, not through the
  transformers image pipeline.
- `tar` 8.1.10 under electron-builder/node-gyp: the packaging run exercised
  the Windows NSIS path and unzipper-based electron zip extraction; the tar
  gzip/xz paths (macOS/Linux targets, node-gyp source builds) were not
  exercised, and node-gyp source builds never run here (Electron ships
  prebuilt).
- The Docker image itself was never built (no Docker CLI on the authoring
  machine); `--ignore-scripts` rests on reading onnxruntime-node's install
  script (CUDA-only download on linux/x64) and a Windows `npm ci
  --omit=dev --ignore-scripts` simulation. Follow-up: a CI `docker build` +
  linux-musl `require('sharp'|'onnxruntime-node')` smoke.
- Exact-pinned overrides freeze those packages against automatic bumps: a new
  advisory on sharp 0.35.6 / tar 8.1.10 / etc. needs a deliberate override bump
  AND matching floor edit in `test/dependency-audit-floors.test.js` (and its
  override-literal assertion). Review the override list on every audit run.

## Result (measured after this branch)

| Manifest | Before | After |
|---|---|---|
| root | 17 (1 critical, 3 high, 13 moderate) | **11 moderate, 0 high, 0 critical** |
| mythos | 20 (11 high, 9 moderate) | **5 moderate, 0 high, 0 critical** |

## Accepted residuals (documented, not silently dropped)

- **mythos — exceljs 4.4.0 chain (5 moderate):** `archiver` 5.3.2,
  `archiver-utils` 2.1.0 / 3.0.4, `glob` 7.2.3, `zip-stream` 4.1.1. The latest
  exceljs (4.4.0) still declares `archiver ^5.0.0`; no patched release exists in
  its range, and `npm audit fix --force` proposes a downgrade to 1.7.0.
  Exploitability is low (local document generation from operator content, not
  remote input), and the zip side now goes through unzipper 0.12.5 for reads;
  the archiver chain remains for xlsx *writing*. Follow-up options: replace
  exceljs's writer or track an upstream release that lifts archiver.
- **root — electron-builder 26.18.1 dev-chain (11 moderate):** `@electron/asar`
  3.4.1, `@electron/universal` 2.0.3, `app-builder-lib`, `dmg-builder`,
  `electron-builder`, `electron-builder-squirrel-windows`, `electron-winstaller`,
  `glob` 7.2.3 / `minimatch` / `rimraf` 2.6.3 / `temp`. These are transitive
  devDependencies of the packaging toolchain, never shipped inside the app or
  loaded at runtime; the latest electron-builder 26.18.1 is still flagged and
  its suggested "fix" is a downgrade to 25.1.0. Monitor upstream; no runtime
  exposure.

## Reproduce

(`npm audit` needs network access; on a machine with a MYTHOS instance running
use isolated ports/TEMP as the repo README describes.)

```
cd mythos && npm audit && cd .. && npm audit
cd mythos && node --test test/dependency-audit-floors.test.js test/dependency-security-floors.test.js
cd mythos && node --test test/phase2-docs-generation.test.js test/licence-audit.test.js test/kokoro-tts-provider.test.js test/bug-422-kokoro-runs-out-of-process.test.js
```
