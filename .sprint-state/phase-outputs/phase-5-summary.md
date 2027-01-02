# Phase 5/6: SHIP (发布)

status: completed (recorded retroactively 2027-01-01; releases published 2026-12-29)
sprint: sprint-20261224-19

## Delivery

- Delivered directly to `main` (this repo's practice — no PR): `5b2cff9` = **v0.21.0** (feature), `cce5969` = **v0.21.1** (secret-scan false-positive fix), `67c99e4` (sprint-state bookkeeping + gitleaks archive allowlist).
- Versions `0.21.0` / `0.21.1` synced across `VERSION`, `package.json`, `CHANGELOG.md`.
- Tags `v0.21.0`, `v0.21.1` pushed to origin; GitHub releases published; npm `llmveto@0.21.1` = current dist-tag (verified via `npm view`).
- Release workflow run `52750783148`: **success** (publish + propagation re-check).
- Release gate `node scripts/release-gate.mjs`: **PASS 12/12** at v0.21.0 (`.sprint-state/release-gate.log`; tarball install + 8-line smoke incl. seed evidence).
- Runtime: installed CLI 0.21.1, daemon pid 28576 on `127.0.0.1:8787`, `/v1/models` → 200.

## Notes

- The worktree branch `sprint/2026-12-24-01` was never PR-merged: its delivered content shipped via the main commits above; the stale draft (HEAD `2c180d4`) was archived to `.sprint-history/sprint-20261224-19/` and the branch + worktree removed. No open PR and no remote branch remain (`git ls-remote` empty).
- Post-release bookkeeping commit `67c99e4` changed no production code; no empty version was cut for it.
