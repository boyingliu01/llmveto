# Phase 4 feedback log — sprint-20261224-19

Collected during the retroactive VERIFY close (2027-01-01). Every item is dispositioned with evidence; none is silently dropped.

## 1. Test-specification alignment (HARD-GATE #367)

- `xp-gate check-alignment` returned **FAIL, score 0** (324 "requirement has no associated test"). Root cause: the engine parser only recognises file-level JSDoc `@test` blocks and matched **2 of 174** test files; this repo's dominant convention is a leading `// @test REQ-X / REQ-Y` comment line. Parser/convention mismatch, not missing tests — recorded in the report's `generated_by`.
- Disposition: deterministic manual sweep, the repo's established precedent (sprint-85 and v2b-C reports are `generated_by: manual sweep ...`): every `@test` annotation line across 174 test files mapped to spec REQ ids → **PASS, score 93.1, REQ 81/87, AC-id mentions 112/238, 0 unregistered annotated ids**. Report: `.sprint-state/phase-outputs/test-alignment-report.json`, `head_commit` = current HEAD, `spec_hash` bound to current `specification.yaml`; xp-gate `validateEvidence(4, …)` → `ok: true`.

## 2. Full suite at close

- `npx vitest run`: **1791 passed / 60 skipped / 4 failed** — 4 failures concentrated in 3 socket-driven integration files (`canary-inject`, `dangerous-command-scan`, `tool-call-shape-gateway`): one `TypeError: fetch failed (bad port)` plus a streaming-merge assertion, all under full-parallel load.
- Disposition: isolation re-run of exactly those 3 files → **43/43 passed in 1.5 s**. Port-contention flake under parallel load, not a regression; the same tree passed the pre-push coverage gate at `cce5969`.

## 3. Release / runtime evidence reused from SHIP

- `release-gate` **PASS 12/12** recorded at v0.21.0 (`.sprint-state/release-gate.log`, incl. tarball install + smoke).
- Release workflow run `52750783148`: success; npm `llmveto@0.21.1` is the current dist-tag (verified); installed CLI 0.21.1, daemon pid 28576 on `127.0.0.1:8787`, `/v1/models` → 200.
- False-positive fix (v0.21.1) covered by `@test REQ-VETO-012` runtime probes + the tracked-repo hygiene guard.

## 4. Process gaps recorded honestly

- **No blind review or Delphi code-walkthrough was run for this sprint during this close.** The design gate (R2 Delphi 3/3, round 4) covered DESIGN; the walkthrough artifacts under `.sprint-state/review/` belong to older sprints and are not claimed as evidence here.
- Not in scope (per requirements statement): DSH-side card rendering (follow-up); full historical inter-block audit / `audit last-block` (separate deferred item).
