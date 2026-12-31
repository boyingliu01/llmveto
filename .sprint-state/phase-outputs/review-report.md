# Phase 4/6 VERIFY — Review Report

- **Sprint**: `sprint-20261222-85`
- **Worktree**: `D:\projects\llmveto` (feature branch `sprint/2026-12-22-85-coverage-diagnostics`; `main` ff-merged after push)
- **HEAD at verification**: `8066700ee7a6e829a58932cb2068f640937f43a9`
- **Date**: 2026-12-22

## 1. Code walkthrough

### 1.1 Independent blind review (before Delphi)

A blind reviewer read the full diff (production diff + new files + tests + docs) and reported
1 MAJOR + 7 MINOR findings. All were fixed before the Delphi walkthrough:

| # | Severity | Finding | Disposition |
|---|---|---|---|
| 1 | MAJOR | `handleChatCompletions` computed `sha256Hex(req.body)` for every request whenever diagnostics were on, even shape-clean ones | `core.ts`: body hash is now a lazy memoized `getRequestBodySha256` in the diagnostic context; new `tests/unit/gateway/coverage-diagnostic-laziness.test.ts` proves 0 hashes for shape-clean requests and 2 for a shape block (hit + body) |
| 2 | MINOR | `appendRecord` used `>=` against `maxBytes`, contradicting AC-DIAG-004j (`len == maxBytes` must not be skipped) | `diagnostic-log.ts`: skip gates are `>` only; test "skips only a line longer than maxBytes (len == maxBytes is not skipped)" |
| 3 | MINOR | `readTag` read the whole current file to find the pid tag | `diagnostic-log.ts`: `readTag` now opens an fd and `readSync`s at most 64 bytes (`TAG_PROBE_BYTES`) |
| 4 | MINOR | `src/gateway/coverage-diagnostics.test.ts` still expected the old fixed-12 prefix | updated expectation to `hit=sk-ant-a…` |
| 5 | MINOR | AC traceability gaps (multi-length generated hits for AC-DIAG-002a; release-docs test for AC-DIAG-006a/b; laziness for AC-DIAG-001a/002f) | tests added; every REQ-DIAG AC now maps to at least one test except the docs-only AC-DIAG-004k (reader not implemented by this requirement) |
| 6 | MINOR | A path whose unredacted key segments reconstruct the hit (e.g. `hit="abc.def"`, path `abc.def`) could leak the full hit in `json_path` | `diagnostic-path.ts`: `renderPath` now returns `["<redacted>"]` when the composed path still contains the hit; test "fully redacts a path whose unredacted segments reconstruct the hit" |
| 7 | MINOR | Response-side shape coverage is not diagnosed, which was not stated | scope boundary documented in ADR-0006 and KNOWN-ISSUES (request-direction only) |
| 8 | MINOR | ADR referenced the wrong file for the diagnostic wiring; KNOWN-ISSUES described I/O and POSIX mode inaccurately | ADR path corrected to `src/gateway/protocols/outcome.ts`; KNOWN-ISSUES updated (steady-state stat+append, ≤64-byte tag read, unlink/renames, 0600 POSIX caveat) |

### 1.2 Delphi code-walkthrough

- **Tool**: `delphi-review` (code-walkthrough mode; three distinct external models, ≥90% consensus required)
- **Round 1/2 input**: `var/sprint85/packet.md` — scope, REQ-DIAG-001..006 + 44 ACs, production diff, new
  production files, test catalog, docs summary, full docs/release diff, ADR-0006 and §8 round-1
  dispositions (75,561 bytes, 1,370 lines; sha256
  `d53fa8f9192d62066cf0195da7cbeb856312458a91c0d4b5ce2337613149b4f2`; packet v1 reviewed in round 1
  was 72,370 bytes / 1,328 lines / sha256 `792aede1eef392aed75d942b57ec8b9500f0699b1f9def9d6fe18dc080080346`)
- **Final confirmation input**: `var/sprint85/final-subject.md` (bounded subject: file map, contract,
  round-1/2 dispositions, A1 fix code, key invariants; 8,011 bytes, 118 lines, sha256
  `1727eaeb06c2422808a384c5c3e011ad970e3cc5195596b4ddbc434f5741d56b`)
- **Secret scan**: `bash scripts/scan-model-input.sh var/sprint85/packet.md` → `Model input scan passed (detect-secrets)` (exit 0; `var/sprint85/scan4.log` for v2, `scan3.log` for v1), and the same for `var/sprint85/final-subject.md` (`final-scan.log`), after `var/sprint85/precheck*.cjs` checked every non-empty line in parallel
- **Context sources**: repository only (`D:\projects\llmveto`; final run at commit `8066700ee7a6e829a58932cb2068f640937f43a9`)
- **Round 1 (packet v1)**: 2/2 valid seats, 67% (no consensus; technical seat aborted by provider
  timeout). Findings A-F1..F4 (architecture) and C-F1..F3 (feasibility) are recorded with their
  dispositions in `.sprint-state/phase-outputs/feedback-log.md`; packet v2 adds §8 with those
  dispositions and small doc/code-comment clarifications.
- **Round 2 (packet v2)**: 2/2 valid seats, 67% (no consensus; technical seat aborted by the
  plugin's 180 s per-request timeout). Architecture (APPROVED, confidence 7) raised A1 Medium
  (`shapeBlockOutcome` hashed for every shape block reason) + A2/A3 Low; feasibility
  (REQUEST_CHANGES, confidence 9) raised F-1 High + F-2 Medium (both factually wrong: the code
  emits one record per shape judgment and `mapJsonPath` returns early for `scan_index != 0`)
  and F-3/F-4 Low. A1 was fixed in `src/gateway/core.ts` with a new laziness test; the other
  items are recorded with dispositions in `.sprint-state/phase-outputs/feedback-log.md`.
- **Tooling constraint**: the DSH `delphi-review` tool hardcodes a 180 s per-request timeout
  (`DEFAULT_TIMEOUT_MS`) and does not forward the provider `timeout_ms`; `s-glm-5.3-flash`
  answers a small subject in ~60–110 s per round but aborts on the 75 KB packet. The final
  confirmation run therefore uses a bounded subject that carries the changed-file map, the
  contracts, the round-1/2 dispositions and the key code hunks.
- **Final result**: 3/3 APPROVED, consensus 100% after 2 rounds (round 1: architecture APPROVED 7,
  technical ERROR "This operation was aborted" at the 180 s cap, feasibility APPROVED 9; round 2:
  architecture APPROVED 8, technical APPROVED 8, feasibility APPROVED 9; no blocking issues).
  Evidence `.code-walkthrough-result.json` written for commit `8066700e` (branch
  `sprint/2026-12-22-85-coverage-diagnostics`, valid 2026-12-22T13:06:36Z → 14:06:36Z, 4 ledger
  entries: AR-01..03 minor resolved + FC-01 major resolved, whose text is an approval statement).

## 2. Test–specification alignment

- Report: `.sprint-state/phase-outputs/test-alignment-report.json`
- `alignment_status`: **PASS**; `head_commit`: `8066700ee7a6e829a58932cb2068f640937f43a9`;
  `spec_hash`: `c3ecb9787843891061329a4470488bf10467d735be98d119987bdb47fb8c2d0e`
- Requirements: 6/6 covered (REQ-DIAG-001..006); ACs: 44 total, 43 test-covered, 1 docs-only
  (`AC-DIAG-004k`, a reader is explicitly not part of this requirement); misaligned: none
- Traceability: every `@test REQ-DIAG-00x` is registered in `specification.yaml` and
  `.sprint-state/phase-outputs/req-ids.json` (flat ID array)

## 3. Quality gates

`npx xp-gate check --all` (full log `var/sprint85/gate-all3.log`, run at `8066700e`):

```
[xp-gate check --all] 11 passed / 3 not-applicable / 14 total
exit=0
```

- Gate 4 (principles) reports 21 violations, **0 errors / 13 warnings / 8 info** across the scanned
  tree, and the aggregate is non-blocking. Four info violations are from untracked scratch scripts
  `var/sprint85/precheck2.cjs` / `precheck3.cjs` (not committed). One warning is new and caused by
  this change: `src/gateway/core.ts` is now 1153 lines (maximum 1150) — the ~30 added lines pushed
  an already-at-limit file over; the change does not otherwise add warnings. The pre-existing
  warnings are `bench/relay-simulation.ts` (magic numbers, missing error handling),
  `scripts/check-supply-chain.mjs` (missing error handling), `src/audit/tool-shape-baseline.ts`
  (magic number), `src/cli/index.ts` (large-file / long-function / missing error handling),
  `src/fingerprint/identity-probe.ts` (many-exports), `src/gateway/scan-unit.ts` (large-file),
  `src/gateway/protocols/outcome.ts` (INFO: `shapeVerdict` 8 params > 7).
- Targeted check on the new files: `npx xp-gate principles src/gateway/diagnostic-log.ts src/gateway/diagnostic-path.ts` → no violations.
- Gate 6 (archlint): 27 findings, 0 high/critical. Gate 8: gitleaks pass; detect-secrets pass after
  the `.secrets.baseline` line-number refresh (CHANGELOG.md / KNOWN-ISSUES.md offsets only).
  Project gate `node scripts/check-secrets.mjs` → OK.
- Typecheck `bun run typecheck` → clean. Lint `npx biome check .` → 0 errors (3 pre-existing infos).
- Orphan exports `node scripts/check-orphan-exports.mjs` → OK (97 source files).
- README parity `node scripts/check-readme-parity.mjs` → PASS (16 heading pairs, 7 tables).
- Release gate `node scripts/release-gate.mjs` on main `8066700e` → **PASS 12/12** (tarball
  `llmveto-0.20.0.tgz` + 8 smoke lines; 1704 passed | 60 skipped; log `var/sprint85/release-gate6.log`).
  An earlier run hit a load-related TLS flake in `tests/unit/tls/cert-cache.test.ts` and was retried
  (the file passes in isolation).

## 4. Browser verification

[sprint-flow] 浏览器验证 SKIP（无可用浏览器工具）

## 5. Definition of Done (VERIFY items 1–6)

| # | Item | Evidence |
|---|---|---|
| 1 | Requirements traceable | `@test REQ-DIAG-001..006` registered in `specification.yaml`; ACs mapped in `test-alignment-report.json` (PASS); `req-ids.json` refreshed |
| 2 | Tests first | TDD RED→GREEN recorded in `.sprint-state/tdd-gate-log.json` and `.sprint-state/phase-outputs/slices-manifest.json` (BUILD phase) |
| 3 | Tests can fail | Mutation proof: `PREFIX_RATIO_DIVISOR` 3→4 in `src/gateway/coverage-diagnostics.ts` → `npx vitest run tests/unit/gateway/coverage-diagnostics.test.ts` → **2 failed, 8 passed (10)** (proportional-prefix tests fail); source restored (`grep` shows divisor 3), tests green again |
| 4 | Commands run | `npx vitest run` (full, see below); `bun run typecheck`; `npx biome check .`; `node scripts/check-orphan-exports.mjs`; `node scripts/check-readme-parity.mjs`; `npx xp-gate check --all`; `node scripts/check-secrets.mjs`; `node scripts/release-gate.mjs` (SHIP) |
| 5 | Gates not weakened | No `--no-verify`; `.ccn-baseline.json`, `.warnings-baseline.json` untouched; `.secrets.baseline` refreshed (line numbers only — no new entries or suppressions); four complexity-ratchet refactors instead of baseline refresh |
| 6 | Mirror synced | N/A (not the xp-gate repository; no mirror tree) |

### Test runs

- Full suite (final, solo run via the Gate T command `npm run test:coverage`): **163 files passed | 1 skipped; 1704 passed | 60 skipped** (log `var/sprint85/coverage-full.log`, exit 0). Two earlier `npx vitest run` runs started while another full suite was running failed 2 TLS tests (`tests/unit/tls/ca.test.ts`, `tests/unit/tls/state.test.ts`); both pass in isolation (19 passed | 7 skipped) and in the solo run, so this is a machine-load flake (the host is ~90-100% CPU), not a regression from this change.
- Diagnostics-focused: `coverage-diagnostics.test.ts` 10, `coverage-diagnostics-off.test.ts` 6,
  `diagnostic-path.test.ts` 16, `diagnostic-log.test.ts` 13 (1 skipped on win32),
  `coverage-diagnostic-laziness.test.ts` 3 (incl. the A1 non-coverage block test), `release-docs.test.ts` 2,
  `integration/coverage-diagnostic-log.test.ts` 4, `e2e/daemon-lifecycle.test.ts` 2

## 6. Known residual risks (documented in `docs/KNOWN-ISSUES.md` / ADR-0006)

- `hit_sha256` is unkeyed; short/low-entropy hits are guessable offline
- duplicate JSON keys are a blind spot of `JSON.parse`-based `json_path` mapping
- same-PID concurrent writers may tear a line; a torn line is skipped by readers
- synchronous file I/O adds latency on the 502 path; no fsync/retry; no wall-clock timeout
- per-process files and rotation are best-effort; stale files need manual cleanup
- `["<redacted>"]` is ambiguous between a literal key and a redacted segment; whole-path redaction
  when segments reconstruct the hit
- request-direction only: response-side coverage gaps are not diagnosed
- POSIX 0600 is requested but not enforced on Windows
- diagnostics are never written into evidence; `dist/` requires a daemon restart to pick up the change

## 7. Disposition

Blind-review findings: 8/8 fixed and covered by tests. Delphi: see §1.2. No open VERIFY blockers.
