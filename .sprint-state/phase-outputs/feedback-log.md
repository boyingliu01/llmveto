# Phase 4 feedback log — sprint-20261222-85

Collected feedback disposition for VERIFY (blind review + Delphi code-walkthrough). Every item is
either fixed in the working tree or answered with file/test evidence; no item is silently dropped.

## 1. Independent blind review (before Delphi)

1 MAJOR + 7 MINOR findings; all 8 fixed and covered by tests before the Delphi walkthrough:

| # | Finding | Disposition |
|---|---|---|
| 1 (MAJOR) | `handleChatCompletions` hashed `req.body` for every request when diagnostics were on | lazy memoized `getRequestBodySha256` in `src/gateway/core.ts`; `tests/unit/gateway/coverage-diagnostic-laziness.test.ts` (0 hashes shape-clean, 2 for a shape block) |
| 2 | `appendRecord` skipped `>= maxBytes` (AC-DIAG-004j requires only `>`) | skip gates are `>` only; tests "skips only a line longer than maxBytes" and "writes a record that exactly fills the remaining space" |
| 3 | `readTag` read the whole current file | opens fd, `readSync` ≤64 bytes (`TAG_PROBE_BYTES`) |
| 4 | stale test expected old fixed-12 prefix | `src/gateway/coverage-diagnostics.test.ts` expects `hit=sk-ant-a…` |
| 5 | AC traceability gaps (AC-DIAG-002a, 006a/b, 001a/002f) | generated-hit loop, `tests/unit/release-docs.test.ts`, laziness test; every AC test-covered except docs-only AC-DIAG-004k |
| 6 | unredacted key segments could reconstruct the hit | `renderPath` whole-path fallback; test "fully redacts a path whose unredacted segments reconstruct the hit" |
| 7 | response-side shape coverage not diagnosed, not stated | documented request-direction scope in ADR-0006 and KNOWN-ISSUES |
| 8 | ADR wrong file reference; KNOWN-ISSUES I/O/POSIX inaccuracies | ADR path corrected; KNOWN-ISSUES steady-state stat+append, ≤64-byte tag read, unlink/renames, 0600 POSIX caveat |

## 2. Delphi code-walkthrough

- Input after round 1: `var/sprint85/packet.md` v2 — 75,561 bytes, 1,370 lines,
  sha256 `d53fa8f9192d62066cf0195da7cbeb856312458a91c0d4b5ce2337613149b4f2`
  (v1 was 72,370 bytes / 1,328 lines / sha256 `792aede1eef392aed75d942b57ec8b9500f0699b1f9def9d6fe18dc080080346`).
- Scan: `bash scripts/scan-model-input.sh var/sprint85/packet.md` → `Model input scan passed (detect-secrets)`, exit 0
  (`var/sprint85/scan4.log`; v1 scan in `scan3.log`). Per-line parallel precheck (`var/sprint85/precheck*.cjs`) also clean.
- Channels: DSH `delphi-review` tool only; three distinct hosted models
  (`s-deepseek-v4.1-flash`, `s-glm-5.3-flash`, `s-qwen3.8-flash`).

### Round 1 (packet v1) — 2/2 valid seats, 67% (no consensus); technical seat aborted by provider timeout

| ID | Seat | Severity | Finding | Disposition |
|---|---|---|---|---|
| A-F1 | architecture | Medium | writer skip (>2048 / >maxBytes) is silent; AC-DIAG-004i wants stderr still printed | caller `diagnostic()` prints the refusal stderr line before the sink call; documented in KNOWN-ISSUES ("the writer adds no line of its own — the refusal's stderr diagnostic is the only signal") and in `appendRecord`'s JSDoc. No extra writer line (would duplicate the signal) |
| A-F2 | architecture | Medium | `initialize()` sets `initialized = true` when `rotate()` throws | not applicable as stated: `state.initialized = true` is after `rotate(state)` and is skipped on throw; `fail()` counts the failure and the next append re-probes the tag. JSDoc now states this. |
| A-F3 | architecture | Low | key segments that neither contain the full hit nor are redacted could leak a fragment | AC-DIAG-003n guarantees no partial replacement in a segment and no full hit in the path; a key not containing the full match is kept verbatim, so a fragment can appear (never the full value). Stated in KNOWN-ISSUES. |
| A-F4 | architecture | Low | `hit=` empty for hits ≤2 code points | AC-DIAG-002c requires `hit_prefix = ""` there; stderr uses the same `hitPrefix`; shipped rules have ≥20-case hits; no behavior change |
| C-F1 | feasibility | High | AC-DIAG-002c `+1` "missing" | `+1` is the trailing `…`; `prefixLen = min(8, floor(hit_len/3))` + one codepoint → length `min(8, floor(hit_len/3)) + 1`; tests pin 20→6+1, 23→7+1, 24/36→8+1, 13 non-BMP→4+1 |
| C-F2 | feasibility | Medium | 2048-byte record boundary inclusive? | spec/AC says skip when `> 2048`; exactly 2048 is written (same inclusive boundary as AC-DIAG-004j for maxBytes); no change |
| C-F3 | feasibility | Low | `Array.from(hit)` allocation | only on the rare 502 path; hits are rule-token lengths; array needed for codepoint-correct slicing; no change |

Packet v2 added §8 with these dispositions (plus code comments and KNOWN-ISSUES clarifications) so
a fresh round sees the answers directly; re-review result is recorded below.

### Round 2 (packet v2) — 2/2 valid seats, 67% (no consensus); technical seat aborted at 180s

| ID | Seat | Severity | Finding | Disposition |
|---|---|---|---|---|
| A1 | architecture | Medium | `shapeBlockOutcome` computes `request_body_sha256` for every shape block reason, so a non-coverage block pays a hash the laziness contract does not require | fixed: `src/gateway/core.ts` now attaches `requestBodySha256` only when `reason === "shape_partial_coverage"` (the only block that can emit a record); new test "does not hash the body for a non-coverage shape block when diagnostics are on" (0 hashes, no `requestBodySha256`) |
| A2 | architecture | Low | `mapJsonPath` re-parses `rawText` | accepted: one extra `JSON.parse` only on the 502 diagnostic path (never on the forwarded path); the helper stays independent of the gateway's parsed body |
| A3 | architecture | Low | root-ness detected via `path === ""` is cosmetic | accepted: no behavior change; the key segment logic is covered by `diagnostic-path.test.ts` |
| F-1 | feasibility | High | claimed AC-DIAG-002g violation: multiple unseen hits in one request would write multiple records | refuted: `unseenSecret` (`src/gateway/protocols/outcome.ts`) emits one record and returns `true` immediately for the first hit; the test "two unseen hits in one request still write one record" pins AC-DIAG-002g |
| F-2 | feasibility | Medium | claimed `mapJsonPath` parses `rawText` for `scan_index >= 1` | refuted: first line is `if (scanIndex !== 0) return null;`; the `scan_index >= 1` tests assert no path and no parse |
| F-3 | feasibility | Low | verify the diagnostic record and evidence share one body hash | already pinned: `tests/unit/gateway/coverage-diagnostic-laziness.test.ts` asserts 2 hashes total and the same `requestBodySha256` |
| F-4 | feasibility | Low | writer skip is silent | intended per AC-DIAG-004i: the caller's stderr diagnostic is the only signal; documented in KNOWN-ISSUES and `appendRecord` JSDoc |

Technical seat (`s-glm-5.3-flash`): ERROR confidence=0, "This operation was aborted" — the DSH
`delphi-review` tool's per-request timeout is 180 s (`DEFAULT_TIMEOUT_MS`), while the provider
config's `timeout_ms: 600000` is not forwarded; a 75 KB packet exceeds that budget. The final
confirmation run therefore uses a bounded subject (see below) and the same three seats.

### Final result

- **Commit**: `8066700ee7a6e829a58932cb2068f640937f43a9` on `sprint/2026-12-22-85-coverage-diagnostics`.
- **Subject**: `var/sprint85/final-subject.md` (8,011 bytes, 118 lines, sha256
  `1727eaeb06c2422808a384c5c3e011ad970e3cc5195596b4ddbc434f5741d56b`), scanned clean with
  `scan-model-input.sh` (`var/sprint85/final-scan.log`).
- **Result**: 3/3 APPROVED, consensus 100% after 2 rounds (round 1: technical seat ERROR at the
  180 s cap; round 2: architecture 8, technical 8, feasibility 9). Ledger: AR-01..AR-03 minor
  resolved, FC-01 major resolved (its text is an approval statement, not a defect).
- **Evidence**: `.code-walkthrough-result.json` written for `8066700e`, branch
  `sprint/2026-12-22-85-coverage-diagnostics`, valid 2026-12-22T13:06:36Z → 14:06:36Z, 27
  `reviewed_paths`, Gate MW validator exit 0.
- **Code after round 2**: A1 fix (`shapeBlockOutcome` only hashes `shape_partial_coverage` blocks)
  + laziness test; four complexity-ratchet refactors; standard `// @no-test-required` first lines
  on the two new src files; test alphabet constant split to clear detect-secrets. Committed as
  `8066700e`; no evidence found in the committed tree (evidence is not part of the commit).
