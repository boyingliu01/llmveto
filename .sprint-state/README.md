# `.sprint-state/` — internal review workspace, not product documentation

**Read [`docs/`](../docs) for product documentation.** This directory is the working record of
llmveto's internal review process (Sprint-Flow): anonymous multi-seat Delphi review transcripts
(`review/r1-expert-A.md`, `r2-consensus.md`, …), phase outputs (`phase-outputs/`), decision logs,
and internal tooling (`tools/*.ps1`). It is kept for traceability — so a later reader can see
*why* a boundary was drawn the way it was — not because it is spec.

Nothing here is a contract. If this directory and `docs/` disagree, `docs/` wins; if both and
`src/` disagree, the code and its tests win. **Do not treat a sentence here as a claim about
behaviour.**

## Why it is in the public repository

The review transcripts are the audit trail for the project's own decisions, and a few files here
are **inputs to gates and tests** that must resolve in a clone:

| file | who reads it |
|---|---|
| `bench-backlog.md` | `tests/unit/backlog-integrity.test.ts` — the sole persistent register for bench-surface Minor IDs (it fails if the file is missing or `git ls-files` does not list it) |
| `slices-manifest.json` | `tests/unit/protocol-coverage.test.ts` via `tests/utils/docs.ts:readManifest` |
| `phase-outputs/req-ids.json` | xp-gate Gate 5c REQ-ID validation (a flat array of IDs; an object makes the gate unable to read it) |
| `sprint-state.json`, `delphi-reviewed.json` | xp-gate Gate 11 Sprint Flow (both at this directory's root; missing → the gate SKIPs as "non-sprint") |

Removing the directory is therefore not a `git rm -r` — it is a change to the gates. If that is
what you want to do, start by reading `tests/unit/backlog-integrity.test.ts` and
`docs/sprint-flow` references; a green run after the removal has to be demonstrated, not assumed.

## What is *not* expected of a contributor

- No need to update anything here when changing product code; nothing in `src/` or
  `docs/*.md` (the product docs) links to a transcript for a claim.
- New sprint runs add files here — it grows by design, and it is not cleaned up.

## Provenance, briefly

These transcripts are written by external reviewer models (see
[`docs/delphi-panel.md`](../docs/delphi-panel.md)) and recorded verbatim. They may quote working
directories, command output, or repository paths from the machine that ran the review. They
contain no credentials; `detect-secrets` (Gate 8) scans the tracked tree on every commit.
