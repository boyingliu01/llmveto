# Changelog

All notable changes to this project are documented in this file. The format is a lightweight
take on [Keep a Changelog](https://keepachangelog.com/), and the project aims at
[Semantic Versioning](https://semver.org/).

## [0.17.12] - 2026-12-12

### Corrected

**I reported false findings about the complexity counter in 0.17.10, and this release retracts
them.** The investigation began with a good question — could a lizard upgrade shift its CSV columns
and silently break the baseline? — and ended with me inverting the columns myself and believing the
result.

`lizard --csv` emits `NLOC, CCN, token, PARAM, length, …`: column **0 is NLOC**, column 1 is CCN.
`scripts/ccn-report.cjs` read `cols[1]`, which was correct. I changed it to `cols[0]`, then explained
the resulting numbers as evidence that lizard miscounts TypeScript.

Retracted claims, and what actually holds:

| 0.17.10 said | Reality |
|---|---|
| "the baseline recorded line counts, not complexity" | It recorded CCN; my change made it record NLOC |
| "lizard adds a +2 offset and ignores single-line functions" | Neither; I was reading NLOC. A one-`if` function measures CCN 2, as it should |
| "the gate's 292 is phantom; the real count is 106" | The gate reads `columns[1]` = CCN and was correct |
| "`scanProviders` has CCN 25" | It has CCN 6; 25 was its NLOC |

Reverted and verified: `ccn-report.cjs` reads `cols[1]` again, the baseline is regenerated from
correct values (1161 functions, `scanProviders` = 6), the local gate patch is deleted, and pristine
xp-gate is reinstalled. The gate reports **119** functions above CCN 5 across the whole tree.

The one thing that was genuinely wrong is the thing I did: **when two counters disagreed I decided
which to believe instead of reading the format definition.** `lizard_ext/csvoutput.py` states the
column order in its header; one look would have ended it before any change was made.

`scripts/patch-gate3-verifier.mjs` is removed — beyond being unnecessary, it narrowed the scan to
four roots and would have hidden `tests/` and `var/` violations.

#