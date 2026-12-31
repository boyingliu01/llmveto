# Phase 5/6 SHIP — Summary (sprint-20261222-85)

## Delivery
- Feature commit `8066700ee7a6e829a58932cb2068f640937f43a9`; branch
  `sprint/2026-12-22-85-coverage-diagnostics` pushed, then fast-forwarded to `main` and pushed.
- Version `0.20.0` (`VERSION`, `package.json`, `CHANGELOG.md`).
- Tag `v0.20.0` → `8066700e`; GitHub release
  https://github.com/boyingliu01/llmveto/releases/tag/v0.20.0 ; npm `llmveto@0.20.0`.
- Release workflow run `51069124413`: **success** (publish + propagation re-check).
- Release gate `node scripts/release-gate.mjs`: **PASS 12/12** (`var/sprint85/release-gate6.log`;
  tarball + 8 smoke lines; 1704 passed | 60 skipped).

## Push gates
- Feature branch push: Gate MW APPROVED (evidence commit `8066700e`, 3/3, 100%, valid
  13:06:36Z → 14:06:36Z, 27 reviewed paths, validator exit 0); Gate T PASS (coverage 91.64%).
- Main push: Gate MW skipped by design (main); Gate T PASS with `VITEST_MAX_WORKERS=1` after two
  load-related TLS flakes; no `--no-verify`.
- Tag push: no new code content; walkthrough skipped, tag accepted.

## Notes
- The host runs at ~90–100% CPU; local suites occasionally flake in TLS tests
  (`ca`/`state`/`cert-cache`). Each passes in isolation and the final release-gate run passed.
- `.sprint-state` / `.xp-gate` are not committed; archived to `.sprint-history/sprint-20261222-85/`
  before CLOSE cleanup (210 files).
- No security weakening, no default change, no new runtime dependency; diagnostics remain opt-in
  (`LLMVETO_COVERAGE_DIAGNOSTICS=1|true`).
