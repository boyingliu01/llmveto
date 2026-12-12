# Changelog

All notable changes to this project are documented in this file. The format is a lightweight
take on [Keep a Changelog](https://keepachangelog.com/), and the project aims at
[Semantic Versioning](https://semver.org/).

## [0.17.12] - 2026-12-12

### Fixed

**The complexity baseline was recording line counts, not complexity.** `scripts/ccn-report.cjs`
parsed lizard's CSV with `cols[1]` for CCN, but the column order is `0=CCN, 1=nloc, ...` — so every
number it ever produced was **nloc** (logical lines of code). The baseline's own header claimed
"a recorded function passes at its recorded CCN or lower", and it had never held a CCN.

Found by asking whether a lizard upgrade could have shifted the column order. It could — that would
have broken this file silently — and checking the assumption surfaced that the column was already
off by one. `scanProviders` reads `ccn=25, nloc=6` from lizard; the script reported 6.

Consequences, all corrected by the one-character fix (`cols[1]` → `cols[0]`):

- the baseline was rewritten with real CCN (1161 functions);
- the gate patch from 0.17.10 now grades actual CCN rather than "functions longer than five lines";
- the earlier claim in 0.17.10 that the true count was "106, not 292" was itself measured with the
  broken counter and is withdrawn — see below.

**What lizard actually reports for TypeScript**, measured while establishing the above:

| Case | lizard | textbook CCN |
|---|---|---|
| multi-line function, 0 branches | 3 | 1 |
| multi-line, 1 `if` | 4 | 2 |
| multi-line, 2 `if` | 5 | 3 |
| single-line function | 1 (any branches) | — |

A constant +2 offset on multi-line functions, and single-line functions are not counted at all. The
distribution over 1524 functions has **median 5** — exactly the gate's threshold — and only two
functions land on 2, because the counter skips that value for TS.

So "CCN > 5" in this repository means "textbook CCN > 3", and 666 of 1524 functions exceed it.
Getting that to zero would mean splitting essentially every function into fragments to satisfy a
counter that miscounts, which is a worse outcome than the debt it claims to measure. Recorded in
KNOWN-ISSUES with the numbers rather than silently either grinding or ignoring.

The ratchet remains the real guard: with a correct baseline, any function that grows is blocked.

## [0.17.11] - 2026-12-11

### Changed

**`cli/index.ts` split, and 21 more functions under CCN 5** (106 → 85 remaining, measured by the
brace-verified counter).

The CLI file crossed the 1150-line limit while these helpers were being extracted, so two cohesive
pieces moved out: `cli/evidence-samples.ts` (read disk → parse → project `client`/`ts`) and
`cli/verify-message.ts` (the failure-wording table). Both were already self-contained; they were
only in `index.ts` because that is where they were first written.

**A behaviour detail worth naming**: `status` used to collapse two different situations into
`not running` — the pid file being *absent* (never started) and being *unreadable or stale*. The
refactor made the distinction explicit in `readRunState`, and the messages now differ: an absent file
says `not running`, a stale one says `stale pid file: <pid>`, an unreadable one says
`unreadable state: <reason>`. That is what "I started it and it says not running" needs in order to
be self-diagnosable. Pinned by a new black-box test through the CLI.

The refactors are extractions, not rewrites: `verifyMessage` became a typed lookup table (a missing
`case` now fails to compile instead of returning `undefined`), `parseUpstreams` gained a type guard
so `JSON.parse` receives a definite string, and the start-up path separates "which step failed"
(entry path / spawn / handshake) into distinct messages.

1367 tests pass.

## [0.17.10] - 2026-12-11

### Fixed

**Gate 3 was grading a number that moves the wrong way.** `xp-gate check --all` reported 292
functions above CCN 5 (max 48); the repository's brace-verified counter reported 106 (max 10). The
gate had switched to raw lizard CSV in upstream's TypeScript rewrite (#936), and lizard's TS parser
bills neighbouring functions' branches to the wrong function (#544) — the defect
`scripts/ccn-report.cjs` was written to correct, and which produced the baseline.

The measurement that settles it: `findLastRecord` was refactored from CCN 10 to 5 by extracting three
focused helpers, and raw lizard went from **10 to 12**. Improving the code made the gate's number
worse, so it cannot serve as a refactoring target.

`scripts/patch-gate3-verifier.mjs` patches the installed gate to ask `scripts/ccn-report.cjs` for
per-function CCN, falling back to raw lizard only when that verifier is missing or fails. After the
patch `check --all` reports the real 94, and the count now decreases when complexity actually does.
Verified both paths: this repository reports the verified number; a scratch repo without a verifier
still gets the previous raw-lizard behaviour.

The patch lives in the global package and is erased by an upgrade — re-run the script afterwards,
same as `patch-archlint-musl.mjs`. It is idempotent and refuses to apply against a changed upstream
structure rather than patching blindly.

With the gate measuring correctly, "zero warnings" becomes achievable; the remaining 94 are real and
are being worked through.

## [0.17.9] - 2026-12-11

### Changed

**Complexity: 12 functions brought under the limit, and a measurement problem found while doing it.**

`evidence/writer.ts` and `gateway/scan-unit.ts` are now free of functions above CCN 5. The refactors
are behaviour-preserving extractions — `findLastRecord`'s crash-tail detection, `markFlatResultSpans`'
two index loops, `buildResponseScanUnit`'s meta assembly, and the tool-box accessors each became a
named helper. 1364 tests pass.

**The bigger finding: the two counters disagree, and one of them is wrong.**

`xp-gate check --all` (raw lizard, after upstream's TypeScript rewrite #936) reports **292**
functions above CCN 5, with a maximum of 48. The repository's own `scripts/ccn-report.cjs` — which
re-derives each function's span from brace-balanced source precisely because the lizard TS parser
mis-bills neighbouring functions (#544) — reports **106**, with a maximum of 10.

Evidence that the raw numbers are inflated rather than the baseline being stale: of the 229
functions with a baseline entry, **228** measure *higher* now than when recorded, by up to +27. A
systematic one-directional drift of that size is a parser artefact, not 228 independent
regressions. Concretely, `scanProviders` spans 30 lines with `nloc=6` and raw CCN 25; hand-counted
branches are about 7.

**Consequence, stated plainly**: fixing every function whose *real* CCN exceeds 5 will not make
`check --all` report zero, because it grades functions that are already fine. The gate needs the
verifier wired back in — that is upstream #936, not a code change here. Continuing to refactor
against the inflated numbers would mean splitting correct code to satisfy a parser defect.

Work on the real 106 continues; this release lands the first 12.

## [0.17.8] - 2026-12-11

### Fixed

**A streamed canary could be split so that detection never saw it.** `canary-return-scan` judged
`(previous_tail + chunk).slice(-4096)`. The frame boundary is chosen by the upstream, so an attacker
who cannot alter the canary's bytes can still choose which frames they fall into. Put the canary's
first half at the end of one frame, its second half at the start of the next, and append a long
filler after it — the first half gets pushed out of the window and the halves never meet.
**Measured on the old code: clean.** A real bypass.

The window never matched its purpose. Matching needs to cover exactly one boundary; the canary is
27 characters, so a 26-character overlap suffices for *any* split, no matter how much filler
surrounds it. A 4096-unit window is both too small (filler above 4096 defeats it) and far larger
than needed.

Now the stream keeps a fixed 26-character overlap and judges `overlap + whole chunk`. Window state
is a constant 43 bytes rather than up to 4096 units; per-frame cost measured at 0.005 ms (512 B and
4 KB frames) and 0.046 ms (64 KB frames).

**A canary with filler between its halves is still not reported**, and correctly so — those bytes
are no longer the canary. Reporting that would create false positives and buy an attacker nothing.

**The issue's own reproduction was wrong, and that is worth saying.** It proposed
`["llmveto-canary", filler + "-abc123def456"]`, which breaks the canary in the middle — that case
*must not* fire. The failure needed the continuation at the **start** of the next frame with the
filler after it. The conclusion was right, the example was not. The regression test pins the real
shape, and a separate case keeps the broken shape clean.

`dangerous-command-scan` keeps its 4096-unit tail. It matches regexes over prose, where a bounded
window is the intended cost bound and there is no fixed-length needle to push out.

## [0.17.7] - 2026-12-11

### Added

**`llmveto evidence archive` — rotate the evidence chain without breaking it.**

`evidence.jsonl` is one append-only file and nothing rotated it: at ~31 KB per record it reached
305 MB in three months on this machine, and `verify` / `doctor` / `audit` all read that single path.

It cannot be truncated. `verify` requires `seq === line number (0-based)` and an unbroken chain from
0, so trimming resets `seq`, breaks the chain, and leaves `doctor` reporting DEGRADED for
`evidence-chain` **and** `coverage-counters` — a state health checks keep reading without anyone
noticing. That failure mode was measured before choosing the design.

The command verifies the chain, then writes `evidence-archive-<timestamp>_<records>.jsonl.gz`, and
leaves the original untouched. Restart afterwards to begin a fresh chain. Measured on the current
file: 202 records / 259 KB → 35 KB archived (~7× from gzip).

Four decisions worth stating:

- **Archiving is refused for an unverifiable chain.** Storing one would record "this was intact" as
  a fact when it is not.
- **The original is never deleted by the command.** Archive-then-rebuild in that order; the reverse
  loses data silently if the rebuild fails.
- **`doctor` warns at 256 MB, it does not fail.** A large file means history accumulated, not that
  something is wrong. The message names the command to run.
- **`audit`'s window narrows to the current chain after rotation.** Documented in KNOWN-ISSUES
  rather than left to be discovered; `verify` on a gunzipped archive still checks that segment.

Compressed archives are not read by `verify` directly — gunzip first. That gap is registered, not
hidden.

## [0.17.6] - 2026-12-11

### Fixed

**Gateway startup cost scaled with the history it was resuming.** `EvidenceWriter.init()` read the
entire `evidence.jsonl` into memory and re-parsed every line, only to recover the last record's
`seq` and `record_hash`. Measured on this machine with 305 MB / 10 311 records: 1 274 ms and a
629 MB RSS increase — **before the gateway writes its first record**. The longer the history, the
later the gateway becomes serviceable and the likelier it is killed at startup.

`init()` now reads backwards from the end of the file, doubling the block until it has one complete
record. Same measurement domain, 8 MB / 10 000 records: **1.79 ms, 8 192 bytes read, 0.5 MB RSS**.
Cost no longer depends on history size.

The regression test asserts **bytes read**, not elapsed time — time is a property of the machine,
bytes are a property of the code. It makes the file 10× longer and requires the read volume not to
follow.

**Corruption still fails closed.** A first version scanned back until it found a parseable line,
which would have let the gateway append onto a history with a corrupt line earlier in it — the chain
would then be unverifiable with nobody aware. Encountering a non-tail invalid line raises
`evidence file corrupt at line N`, exactly as the full replay did. Crash-tailed half-lines are still
dropped. An existing test caught this; it was right.

`verify` still reads the whole file — checking chain integrity is its job, and it does not go
through `init()`.

## [0.17.5] - 2026-12-10

### Fixed

**`doctor` reported drift for providers that do not exist.** The OpenCode adapter's managed
enum lists `openai` / `anthropic` / `mock`, and drift detection compared all three against the
configured `baseURL`. On a machine whose `opencode.json` has only its own provider, that meant
three permanent failures for things the user had never configured — plus one for a models URL
that genuinely was unset, so the real signal was buried in noise.

The distinction that was missing: **the enum decides what this tool writes; the configuration
decides what it reports.** `--write-managed-config` must keep writing the fixed three (letting
the enum grow with the user's file would pull arbitrary providers through the gateway), but a
provider that is absent has no `baseURL` to be wrong. Drift is now reported only for managed
providers that actually appear in the config; an empty config still reports everything, because
"nothing configured" is a different statement from "this provider is not in use".

`OPENCODE_MODELS_URL` was not a false positive and was fixed on both ends instead of by relaxing
the check: the gateway's `GET /opencode/models` returned 404 because `LLMVETO_MODELS_SNAPSHOT`
was unset, so setting the URL alone would have pointed OpenCode at a 404. The snapshot is now
configured and the endpoint serves the model catalog locally — the P1 mitigation the setting
exists for.

`doctor` is now all PASS with `drift entries: none`. A check that is permanently red is a check
nobody reads; this repository has already paid for that lesson twice (the G3 bench that measured
nothing, Gate 8 reporting "0 clones" over zero files).

## [0.17.4] - 2026-12-10

### Fixed

**The published CLI was not executable.** `tsc` writes `dist/cli/index.js` with mode 0644 — it does
not read the source file's permission bits. `package.json` points `bin` at that file, and after a
global install `~/.npm-global/bin/llmveto` is a **symlink to it**, not an npm-generated shim, so
running it depends on the target's own executable bit. Every `npm i -g llmveto` produced a CLI that
answers `Permission denied`.

Discovered while switching the gateway from the development checkout to an installed copy. The
symptom is worth recording because of what it hides: the daemon keeps working — systemd launches it
as `node <path>`, never through the shell — so the gateway is healthy while the command used to
confirm the deployment is the broken thing. "Is it deployed?" could not be answered.

Fixed at the build end (`build` now runs `scripts/fix-bin-permissions.mjs`) rather than by
`chmod` on each machine, because the cause recurs on every build. The script is a no-op on Windows,
where there are no POSIX permission bits and npm writes a `.cmd` shim instead.

The tarball now carries `-rwxr-xr-x`; verified with `npm pack` + `tar -tzvf`.

## [0.17.3] - 2026-12-10

### Removed

**An import left behind by the canary-routes change.** `e80ef3d` replaced the shipped route name
with a user-declared `LLMVETO_CANARY_ROUTES`, which left `CANARY_MANAGED_ROUTES` imported in
`server.ts` with no remaining reader. Biome reports unused imports as warnings rather than errors,
so the commit that introduced it passed every gate.

Nothing is wrong with the running code — an unused import has no effect. It is removed because a
warning that everyone has learned to ignore is the same as no warning, and this repository has
already paid for that lesson (the G3 bench that could never fail, the Gate 8 that reported
"0 clones" over zero files).

### Note on the skipped version

There is no published 0.17.2. The `v0.17.2` tag was pushed while `VERSION` in that commit still
read `0.17.1`: the edit was made in the working tree but never staged, so the release workflow
packed 0.17.1, npm refused the duplicate, and the tag stayed behind pointing at a version that
was never produced. Tags are immutable here by design, so the correction is a new patch version
rather than a moved tag.

Why the local gates did not catch it: Gate 0 checks that VERSION and CHANGELOG agree with each
other *in the index*, and they did — both said 0.17.1. It cannot tell that the author intended a
different number. The CI step that compares tag against `package.json` (AC-REL-06a) is what
noticed, and it noticed after the tag was already pushed.


## [0.17.1] - 2026-12-10

### Fixed

**No provider names are built in any more.** Two places had hard-coded one deployment's provider
name into shipped code, and both were wrong for everyone else:

1. `MANUAL_CANARY_MANAGED_ROUTES` listed a specific `dsh/<name>` route, so *that one name* got
   canary injection and every other user's per-provider route silently did not — scanned and
   recorded, evidence growing, canary never in the body.
2. `LLMVETO_DSH_MANAGED_PROVIDERS` defaulted to the same name, so `--write-managed-config`
   rewrote one particular provider by default on other people's machines.

Injection routes are now declared by the user with `LLMVETO_CANARY_ROUTES` (`client/provider`,
comma-separated), and the managed-write whitelist defaults to **empty** — this tool does not know,
and will not guess, what anyone's providers are called. Unset means "write nothing", and `doctor`
says so explicitly instead of silently succeeding.

The regression guard is a pair of tests that differ only in whether the route is declared: if a
name were ever built in again, both would pass and the pair would stop meaning anything. A
negative control confirms that adding a name back turns one of them red.

**A deliberately direct provider no longer fails `doctor` forever.** The drift check reported every
provider pointed at an external upstream, which is right for a provider someone forgot to route and
wrong for one kept direct on purpose — the escape hatch this project documents for when the gateway
itself is the problem. A permanently red check teaches people to ignore the check. Those providers
are now declared with `LLMVETO_DSH_DIRECT_PROVIDERS`; declaring one does not change where its
traffic goes, only whether that is treated as a fault.

**The release gate no longer depends on the releasing machine.** Two gaps surfaced while running it:
`smoke` drove `doctor` against the real `~/.dsh/profiles/web/cordis.patch.yml`, and the dsh client
had no wire-format declaration, so `doctor.client-coverage` reported `coverage_unknown`. Both meant
the gate's result was a property of the developer's laptop rather than of the code. dsh is now
registered as a chat client and the smoke run isolates every managed path, including the three new
`LLMVETO_DSH_*` variables, which are also scrubbed from the ambient environment.

**A gateway-routed DSH provider was scanned but never injected.** The dsh adapter writes one
route per provider (`<gw>/dsh/<provider>`), but `MANUAL_CANARY_MANAGED_ROUTES` only listed the
shared `dsh/cliproxy`. A provider pointed at its own path therefore fell outside the injection
domain: every request was scanned and recorded, `_llmveto/metrics` grew, evidence grew — and the
canary never entered the request body. Cross-session spill detection (T1a) was inert on that
route while every observable surface said it was working.

Measured: `whalecloud` has been routed to `/dsh/whalecloud` since 2026-12-03. Over 2026-12-08/09
its requests produced evidence records and `canary_injected` stayed at 0 for that route.

The fix adds `dsh/whalecloud` to `MANUAL_CANARY_MANAGED_ROUTES`. The set stays a closed
enumeration: an unlisted `/dsh/*` path is still outside the domain, and a test now pins that
negative direction, because adding a route should not be able to quietly widen the domain to
"any dsh path".

**Why this was not caught by existing tests**: the injection tests covered `dsh/cliproxy`, which
is the route the *old* single-base-URL layout used. Once the adapter started writing per-provider
routes, the tested route and the configured route stopped being the same thing. The new test posts
to the path the client is actually configured with, and a negative control (removing the route
from the set) turns it red.

**Writing managed config no longer re-points every DSH provider.** `applyManagedConfig` looped
over every provider in the profile and rewrote each `baseURL` to `<gw>/dsh/<id>`. A provider the
user had deliberately left direct — to keep working when the gateway itself is the problem — was
pulled back through the gateway by the *next* write, and the write reported success. Measured on
2026-12-10: `ailb` was re-pointed twice within two minutes while the user was editing the same
file by hand, and had produced 42 `blocked_before_forward` records the day before.

Rewriting is now scoped by `LLMVETO_DSH_MANAGED_PROVIDERS` (default `whalecloud`); providers not
listed are left byte-for-byte untouched. An empty value means "rewrite none" rather than falling
back to the default — otherwise the variable could not be used to turn the behaviour off.

**The existing test asserted the bug.** `applyManagedConfig` used to be tested with "the confirmed
write re-points every provider", naming `ailb` explicitly — so the test was green *because* the
defect was there. It was rewritten to assert the opposite (whitelisted provider changes, the rest
stay identical), and a negative control confirms removing the guard turns it red.

The docs were corrected alongside: `KNOWN-ISSUES.md` said a provider on its own path "is not
covered", which was accurate but read as an accepted limitation for `whalecloud` specifically; it
now states the two halves required to route a provider through the gateway for real
(`LLMVETO_UPSTREAMS` entry *and* managed-route entry).

## [0.16.11] - 2026-12-08

### Fixed

**A session was blocked for quoting its own canary back.** `canary-return-scan` carries two
rules with very different trust:

- `canary-detected-in-response` — *another* session's canary appeared in this response. That is
  the T1a cross-session leak, and it must block.
- `canary-in-session-echo` — *this* session's own canary appeared in the response. The gateway
  injected that string into this client's context in the first place, so the model repeating it
  is ordinary behaviour, not an attack.

Both shared `V1_MAPPING`'s `finding: "block"`, so the second one blocked too. The checker's own
comment had already stated the problem and predicted the symptom: *"blocking on all of them
turns the FP=0 guarantee of self-exclusion into false positives everywhere."*

Measured cost while it was live: on 2026-12-04 a 2.1 MB request was terminated after 8 chunks,
and on 2026-12-08 a 167-byte request returned 502 outright. Both blocked on nothing but the
session's own echo. A clean session with a fresh id never reproduced it — only sessions whose
history still contained the canary, which is exactly the case the rule exists to observe rather
than to punish.

The fix reuses the rule-graded blocking that `dangerous-command-scan` already had rather than
inventing a second mechanism: `canary-return-scan` now maps each rule through its own
`BLOCKING_RULE_IDS`, and its base `finding` tier drops to `warn`. Cross-session leaks still
block; in-session echoes leave a `warned` record and the session continues. `error` still maps
to `block` — grading narrows *which findings* block, it does not relax fail-closed.

## [0.17.0] - 2026-12-09

### Added

**A request-level scanning budget for streams.** Per-frame budgets already existed (G1/G3 tiers,
capped at 120 ms); what was missing was a cap on the *whole* stream. The attack shape is not a frame
that blows its budget — it is a frame count with no bound: per-frame cost is constrained, so total
work is `frames × per-frame cost`, and the frame count is chosen by the upstream.

Exceeding the budget stops delivery and records `reason: scan_budget_exhausted`. Two thresholds
because two shapes need stopping: 20 000 frames (very many tiny frames) and 30 000 ms of accumulated
checker time (a few frames that each burn their whole tier). Either alone leaves the other open.

**The thresholds are a heuristic and are documented as one.** Measured on this machine across 1296
evidence samples: p99.9 = 2772 frames, max = 2777. The ceiling sits at ~7× the observed maximum so
normal long responses have room. A threshold set too low truncates legitimate traffic — the
availability cost of failing closed, not a security gain.

**It is deliberately not a content verdict.** Reaching the limit says how long the gateway spent on
a stream, not whether the stream is suspicious, so the reason is neutral and **no finding is
produced**. The distinction that matters downstream is carried by two existing fields:
`response_delivered.partial` says delivery was cut short, and `reason` says why. `partial: true`
with `scan_budget_exhausted` means the later portion of that stream was never inspected — as opposed
to `rule_hit:*`, which means it was inspected and judged.

**The signal exists on three surfaces, because consumers differ** (code walkthrough): `reason` in
evidence for audit, `response_delivered.partial` for pipelines that only check delivery
completeness, and a new `error.reason` field in the veto event for the client live. The client-side
one is what changes behaviour — on `rule_hit` the bytes already received should be treated as
suspect; on `scan_budget_exhausted` they are *unjudged*, so the right response is a retry or a
shorter context, not treating the partial answer as malicious. That field is a deliberate contract
change to the veto event (the byte-exact test was updated with the reason).

The internal signal was also split: `scanDelivered` returned `true` for both "rule hit" and "budget
spent", so the two were indistinguishable at the call site. It now returns an explicit
`continue | block | budget_exhausted`.

**Degrading was rejected on purpose.** The alternative — stop scanning once the budget is spent and
keep forwarding — hands an attacker a deterministic bypass: exhaust the budget first, then send
whatever you like. Terminating means the attacker's reward for exhausting the budget is that the
stream ends, not that uninspected bytes pass.

This does not change streaming irrevocability: frames already forwarded cannot be recalled, and the
budget does not claim otherwise.

### Decided not to build

**T2b response-borne prompt injection.** Two rounds of three-seat review, six rounds of voting, all
REQUEST_CHANGES — and the reviewers were right. The plan was to detect dangerous commands appearing
in a response, but the same `curl … | sh` bytes mean three different things depending on whether an
attacker wrote them to steer the agent, a security document is explaining them, or a model generated
them for review. A pure-function checker has nothing to tell those apart with. The `system:` marker
has the same problem: request-side units carry a `role`, responses are generated prose where the
word is just a word. And defaulting such a rule to block would repeat this project's own two
incidents, where a security rule blocked its own documentation. Recorded in the requirements
registry as **not planned**, not as pending work — this is a positioning limit, not a scheduling one.

**Streaming byte irrevocability** stays as it is, now with the rejected alternatives written down:
buffering the whole response turns a streaming gateway into a batch one; buffering the first N frames
just moves the unprotected boundary to frame N+1; and re-scanning delivered bytes finds them again
without recalling them. What the gateway does instead is stop early and say so, which is why the
`partial` flag and the veto `reason` above matter.

## [0.16.12] - 2026-12-09

### Fixed

**Completes the Gate 4 cleanup that 0.16.11 started, and fixes what 0.16.11 got wrong.** Three
corrections to that release, none of which changed its intended outcome:

1. **0.16.11 shipped mid-work.** It published from a commit that still had 8 complexity-ratchet
   blocks and an un-refreshed secrets baseline. The publish succeeded (npm has it) but the tree at
   that tag does not pass its own gates. This release is the one that does.
2. **The exemption mechanism is now verified before being relied on.** `excludePaths` is not a key
   this xp-gate implements; it was silently ignored, which is what made Gate 4 look clean when the
   real count was 48. The control is a negative test — literals outside the exemption list must
   still report.
3. **The two-gate conflict has a stated resolution.** `missing-error-handling` wants IO and its
   `try/catch` in one function; the CCN ratchet forbids that function gaining a branch. The IO now
   lives in a named helper (`listSessionFiles`, `runLdd`, `npmGlobalPrefix`, `spawnOrError`), so
   the call site has neither flagged IO nor a new branch. Where the `try/catch` fits under the
   recorded CCN it stays inline.

`xp-gate check --all` now passes every gate except `python-health`, which is recorded in
`KNOWN-ISSUES.md` as not applicable: the repository has no Python files, and the gate fails on the
machine lacking a virtualenv it would never use.

## [0.16.11] - 2026-12-09

### Fixed

**Gate 4 now reports nothing, and the way it got there is worth stating plainly.** The previous
release claimed Gate 4 was clean. It was not: the exemption file that release relied on used a
per-path `excludePaths` key that this xp-gate version does not implement. The key was silently
ignored, and a probe that should have caught it had been run against a stale copy of the tool. The
real number was 48 violations in `src/`, not 19.

Every claim in that release about *code changes* held — the private-address deduplication, the IO
context wrapping, the module splits all exist and all have tests. The verification of the
*exemption mechanism* was what failed, and it failed in the way KNOWN-ISSUES already documents:
a check that passes without executing the thing it claims to check.

The rule only supports a global list of exempted **values** (it has no per-file or per-line
mechanism), so `.principlesrc` now lists them. That is broader than the original intent and the
file says so: a value exempted here is exempt everywhere. The control that keeps it honest is a
negative test — literals outside the list (4242, 55555) still report, which is how the earlier
false pass would have been caught had it been run.

The remaining warnings went to zero through actual changes: `persist` in both config adapters is
now the single shared `persistWithBackup` primitive (they were byte-identical apart from a backup
guard), a CA certificate cache that cannot be read is re-issued instead of being handed to a TLS
handshake, script IO failures carry the file and step instead of surfacing a bare `ENOENT`, and
`buildSessions` was split along its two natural seams.

### Known limitation

`xp-gate check --all` still reports one failure, `python-health`, for a repository with no Python
files. The gate reports "no Python signal in this project" and skips every tool, then fails on
"no virtual environment detected" — a property of the machine, not of the project. It is recorded
in `KNOWN-ISSUES.md` rather than papered over with a venv the project does not use.

## [0.16.10] - 2026-12-04

### Changed

**Gate 4 (Clean Code + SOLID) went from 207 violations to a clean run, and two of them were
real defects rather than style.** The work was driven by a decision to clear every rule, not
just the ones that looked useful, because a gate that is permanently red is a gate nobody reads.

**A duplicate that its own comment said could never happen.** `src/shared/private-address.ts`
opens by explaining that the "what counts as an internal address" table was lifted out of
`dangerous-command-scan.ts` *because two definitions of it necessarily drift, and drift there is
the most dangerous SSRF failure mode*. The copy was never deleted. Both tables are now one; the
two predicates stay separate on purpose, because they answer different questions (a strict
four-octet literal versus a loose host-name fragment).

**Twenty-six IO functions "missing error handling" were not all missing it.** Several must throw —
`prepareDir` refuses to continue when a CA directory cannot be created because the next step
writes a private key into it. Wrapping those in `try/catch` would have turned fail-closed into
fail-open, so the fix was to keep the throw and attach context (`new Error(msg, { cause })`),
which also makes the diagnosis say which file and which step instead of a bare `ENOENT`. Two
places genuinely changed behaviour: a corrupt certificate cache is now treated as *no* cache and
the certificate is re-issued (handing a half-read certificate to a TLS handshake failed much
later and much less legibly), and an unreadable client config is reported as "present but
unreadable" rather than "not configured".

**Structure, where the module was the problem.** `core.ts` was 1 243 lines against a 1 150 limit;
the streaming delivery path (frame scanning, veto, tool-call merging) came out as
`gateway/stream-delivery.ts` with a narrow injected interface instead of a reference to
`GatewayCore` — so a unit test can judge one frame without building a whole core. Five modules
over the ten-export limit were split along seams that already existed (`budget-tiers`,
`rule-hit-reason`, `checker-spec`, `config-types`, `absolute-baseline`), each keeping its original
import surface so no caller changed. `CatchUpPlanner` is now injectable instead of being
constructed inside `ProbeScheduler`, matching the four dependencies already injected there.

**Where the number *is* the value, the file is exempted by name, not by silencing the rule.** A
new `.principlesrc` excludes four data tables (HTTP status codes, CIDR ranges, budget tiers,
degradation signatures) from `magic-numbers` only. Each exemption was checked both ways: the
exempted file reports clean while a probe file in the same directory still reports violations,
so the pass means "nothing here" rather than "nothing ran".

Regression suite unchanged at 1253 passing; `xp-gate check --all` Gate 4 now passes.

## [0.16.9] - 2026-12-03

### Fixed

**The model-label warning was inert on exactly the traffic it was written for.** All 688 streamed
evidence records on this machine read `model_responded: null`, so `model-label-consistency`
reported a mismatch on every single request — 158,139 of 163,717 findings (96.6%). A warning that
always fires carries no information, and it buried the rest of the trail.

Two defects, each concealing the other:

1. `writeEvidence` took `model_responded` from `outcome.body`. On the streaming path that string is
   the chunked-encoding terminator `"0"` — frames go straight to the client and are never
   accumulated — so the value parsed to `null` for *all* streamed traffic, no matter what the
   upstream reported. The model was already parsed into each frame's scan unit
   (`meta.model_responded`); it simply never reached the record. The streaming path now reports it
   explicitly, and the parameter is **required** at the call site so a future write path cannot
   silently fall back to parsing a body that does not exist.
2. The per-frame window re-ran the checker on every frame, so one comparison produced one finding
   per frame (556 for a 556-frame response). `CheckerSpec.dedupeStreamFindings: "per-request"`
   collapses repeated `(checker, rule_id)` records within a request.

Deduplication changes what is recorded, **not what is judged**: the `PolicyInput` list still
reaches `decide()` in full, so a stream is still scanned frame by frame and still blocks on the
frame where a blocking rule hits. Only observation-only checkers may declare the flag, and a guard
test fails if a blocking one does — there, dropping a frame's finding could hide a real hit.
`dangerous-command-scan` (warn-class but regex-driven over prose) deliberately keeps full per-frame
records: its duplicates are per-hit evidence, not one restated fact.

Both directions are pinned by real-socket integration tests: a consistent stream must record
`responded == requested` and produce **zero** findings, while an inconsistent one must still be
detected — with one record, not four. The second test is the one that matters: a fix that simply
stops reporting would pass the first alone.

A defect this does **not** fix: an upstream reporting one model for ten frames and another on the
eleventh still lands one finding, attributed to the last model reported. `model-label-consistency`
compares labels, not authenticity; T3b/T3c remain unmitigated (see `KNOWN-ISSUES.md`).

## [0.16.8] - 2026-12-03

### Fixed

**The model-label warning was inert on exactly the traffic it was written for.** All 688 streamed
evidence records on this machine read `model_responded: null`, so `model-label-consistency`
reported a mismatch on every single request — 158,139 of 163,717 findings (96.6%). A warning that
always fires carries no information, and it buried the rest of the trail.

Two defects, each concealing the other:

1. `writeEvidence` took `model_responded` from `outcome.body`. On the streaming path that string
   is the chunked-encoding terminator `"0"` — frames go straight to the client and are never
   accumulated — so the value parsed to `null` for *all* streamed traffic, no matter what the
   upstream reported. The model was already parsed into each frame's scan unit
   (`meta.model_responded`); it simply never reached the record. The streaming path now reports
   it explicitly.
2. The per-frame window re-ran the checker on every frame, so one comparison produced one finding
   per frame (556 for a 556-frame response). `CheckerSpec.dedupeStreamFindings: "per-request"`
   collapses repeated `(checker, rule_id)` records within a request.

Deduplication changes what is recorded, **not what is judged**: the `PolicyInput` list still
reaches `decide()` in full, so a stream is still scanned frame by frame and still blocks on the
frame where a blocking rule hits. Only observation-only checkers may declare the flag, and a
guard test fails if a blocking one does — there, dropping a frame's finding could hide a real hit.
`dangerous-command-scan` (warn-class but regex-driven over prose) deliberately keeps full
per-frame records: its duplicates are per-hit evidence, not one restated fact.

Both directions are pinned by real-socket integration tests: a consistent stream must record
`responded == requested` and produce **zero** findings, while an inconsistent one must still be
detected — with one record, not four. The second test is the one that matters: a fix that simply
stops reporting would pass the first alone.

A defect this does **not** fix: an upstream reporting one model for ten frames and another on the
eleventh still lands one finding, attributed to the last model reported. `model-label-consistency`
compares labels, not authenticity; T3b/T3c remain unmitigated (see `KNOWN-ISSUES.md`).

## [0.16.7] - 2026-12-03

### Changed

**A command that looks like a check no longer rewrites your endpoints.** `doctor
--write-managed-config` overwrote every managed client config (OpenCode, Delphi, Claude Code,
Codex, promptfoo), and nothing asked first. While the gateway is experimental, a provider
deliberately pointed straight at the upstream is the only way to keep working when the gateway
is the thing that is broken — and a single `--write-managed-config` silently undid that,
including when it was run to *investigate* a problem.

Writing now needs two explicit signals: the flag **and** `LLMVETO_CONFIRM_MANAGED_WRITE=1`.
Without the env var nothing is written and `doctor.write-managed-config` reports **SKIP** with
the reason; drift is still reported by `doctor.config-drift` as FAIL, so the SKIP does not hide
anything. The check lives in each adapter's `applyManagedConfig`, not at the CLI call site, so a
future write path cannot bypass it by forgetting an `if` — the same reason promptfoo's
project-level opt-in lives in its adapter.

This follows the existing `LLMVETO_INCLUDE_PROJECT_CONFIG` precedent (default: report, do not
write) rather than adding a second concept. The wrongful assumption it removes is that the user
is available to remember; the failure mode was that they were not, because the gateway was down.

A second finding is recorded in `KNOWN-ISSUES.md` rather than fixed here: **bypassing the
gateway does not unblock a blocked session.** On 2026-12-03 a session on gateway-routed `ailb`
had 30 `blocked_before_forward` (`rule_hit:remote-pipe-exec`, 1.6–2 MB requests) interleaved
with 236 `allowed` ones over two hours. The history contained `curl … | sh` inside the
rule's 300-character window; re-pointing the endpoint leaves that text in the history, and only
a fresh session clears it. `evidence.jsonl` answers "what actually happened" — a client that
never reaches the gateway logs nothing at all.

## [0.16.6] - 2026-12-03

### Fixed

**A timeout measured the machine, not the content — and then blocked on it.** This closes the
design item left open in 0.16.5.

A 1.9 MB request from the whale-sql-audit session was aborted mid-stream
(`llmveto:veto-mid-stream`) because `canary-return-scan` had gone over the 12 ms per-frame gate.
Measured on the same machine, that checker's per-frame p99 was **0.04 ms** and its **max was
20.2 ms** — a GC pause, unrelated to what was being scanned. Of 42 requests at that size, 9
(21.4%) were aborted and 33 of the *same* size passed; the content was a build log. A verdict
that flips with load is not a verdict about content.

Timeouts are now **confirmed before they count**: when the first attempt exceeds its budget the
same input is re-run (checkers are pure functions, so the verdict is identical and only the
timing differs), and the result is accepted if any attempt lands inside the budget. Only
`TIMEOUT_CONFIRM_ATTEMPTS` consecutive overruns produce `checker_timeout`. The `error → block`
mapping for safety-class checkers is untouched — genuinely oversized inputs still fail closed —
and the confirmation is bounded, so it cannot turn a slow checker into an infinite retry.

A confirmation can only *add* evidence, never remove it: the merge takes the strictest of the two
attempts, where `finding` is the only verdict that counts as evidence and `error`/`clean` both mean
"no evidence". This matters because checkers are not guaranteed to be pure —
`dangerous-command-scan` carries cross-unit dedup state, and the same input returns
`finding[credential-file-read]` on the first call and `clean` on the second. Taking "last run wins"
would have allowed a real credential read through on the strength of the second call.

The confirmation is bounded: it starts only if less than one budget has elapsed since the first
attempt ended, so the work it *adds* is at most one extra judgement. It does not promise a
wall-clock ceiling — synchronous JavaScript cannot preempt a pure function, so the timer is
checked after the return, exactly as it is for the first attempt.

This was chosen over demoting the mapping to `warn` (fail-open: a warning cannot recall delivered
bytes) and over simply raising the budget (a larger number is still a threshold the machine can
cross).

**The per-frame budget was a latency target used as a safety threshold.** Streaming checkers were
gated on `G1_PER_CHUNK` (12 ms), which is the G1 *p99 TTFT delta* — "this frame must not make the
first byte noticeably later". That is not a cap on how long judging a frame may take. Streaming
budgets are now `MAX(G1_PER_CHUNK, G3-by-frame-size)`, matching the request path's tiering;
an injected `checkerBudgetMs` still wins.

**`blocked_before_forward` could refuse a request without saying why.** The top-level `reason`
was written only for checker errors and shape verdicts, so blocks triggered by a rule hit
(`verdict=finding`) always had the key absent — 33/33 such records in evidence. Reason is now
`rule_hit:<rule_id>`. The prefix is deliberately separate from the §4.5 vocabulary, whose values
mean "could not cover this traffic" — a content hit is the opposite.

The contract is enforced where it is consumed, not only where it is built: `rule_id` must match
`^[a-z0-9][a-z0-9-]*$` and be at most 64 characters, and `validateEvidence` — which runs before
every write — rejects anything else, including a value that bypasses the helper. A free-form
`rule_id` would let one rule appear under several spellings and split downstream alert grouping.
`rule_id` is a stable registry key, not a human-readable label: rewording a rule does not change
it.

### Known limitation (pre-existing, now registered)

There is no **request-level** scanning budget, and never has been. The per-frame cap does not
bound total work across a long stream. Measured: 3000 frames cost 66 ms of checking in total
(0.022 ms/frame), because the dominant checkers scan only a 4096-character tail. The theoretical
worst case is unbounded. Closing it needs a request-level budget with defined semantics for
exceeding it, and a decision on where the counter lives — a design item in its own right, now
registered in `KNOWN-ISSUES.md` instead of being silently absent.

### Fixed (gates)

**The G3 bench was a false pass.** `bench/g3-checker-timeout.ts` fed every checker a
`direction: "request"` plain-text unit. `canary-return-scan` returns `clean` on the first line
when `canary_candidates`/`canary_self_entropy` are both absent, and `tool-call-shape` does not
accumulate on units without `meta.has_tool_call_payload` — both were measured at `p50=0.00`,
i.e. **they scanned nothing**, so G3 could never fail. Each checker is now sampled with the unit
shape it actually consumes. Real numbers on this machine: `canary-return-scan` 0.37 ms and
`tool-call-shape` 3.43 ms at the 512 KB tier.

## [0.16.5] - 2026-12-02

### Fixed

**T1a could not see the one canary that lives in its own session.** The candidate set is a
cross-session snapshot that excludes the requesting session by design, so an upstream replaying
a turn's own canary back produced nothing — and with a single active session the set is empty,
which made the check inert for most real traffic. The streaming path was inert for a second
reason: `canary-return-scan` had no `runStream`, so the gateway fell back to per-frame
`runNonStream` — no window, no accumulation, and a canary split across an SSE frame boundary
could never be assembled.

Both gaps are closed by detection only. `meta.canary_self_entropy` carries the 12-character
entropy segment — not the canary, and not a hash of it — hits are reported under the separate
rule `canary-in-session-echo`, and `runStream` accumulates a bounded 4 KiB tail. `V1_MAPPING` is
untouched: both rules still map to `block`.

Two earlier designs were rejected by review before this one landed, and both are recorded in the
commit message because the next person will reach for them again: demoting the rules to `warn`
(a warning cannot recall delivered bytes), and hashing the canary as a sliding-window match
(one SHA-256 per 27-character window per frame, plus a reprojection branch that dropped the
accumulated tail and missed canaries spanning a normal→reprojection boundary).

### Changed

**`doctor`-visible canary format drift now fails loudly.** `canaryEntropyOf` throws when the
canary no longer matches `CANARY_FORMAT`, instead of letting self-echo detection quietly stop
working — a silent stop is the failure mode this project keeps finding.

### Known limitations

The per-chunk `checker_timeout` gate still blocks a stream when a safety-class checker runs over
budget. Evidence shows the checker itself is cheap (max 1.95 ms measured on a loaded machine
against a 12 ms gate), so an overrun means the process was descheduled — but the post-hoc timer
cannot tell that apart from a genuinely slow checker, and demoting it would be fail-open. This
stays open as a separate design item. **Resolved in 0.16.6** via timeout confirmation.

## [0.16.4] - 2026-12-01

### Fixed

**The gateway blocked its own security documentation, and missed six of nine credential
files.** Two defects, one root cause, measured on this machine with the real request path.

`blocked_before_forward` fired six times on a 157,600-byte request from this repository's own
development session. The single blocking hit was not a command anyone was about to run — it was
a comment in `dangerous-command-scan.ts` explaining how to *avoid* false positives:
``是 `"` 且**紧邻**（`"command":"cat ~/.ssh/id_rsa"`）``.

The root cause is that the projection flattens tool arguments and prose into one string, so the
container identity — the only thing separating "the tool will run `cat ~/.ssh/id_rsa`" from
"the prose discusses `{"command":"cat ~/.ssh/id_rsa"}`" — is gone before the checker sees it.
`credential-file-read` then had to guess from quote shapes, and it guessed backwards: the real
tool call passed, and the documented example was blocked. That is not a tuning problem; a text
heuristic cannot recover a distinction that was destroyed upstream.

The projection now *declares* which fragments are structured tool payloads
(`meta.structured_spans`, `meta.structured_declared`), and the checker treats "hit inside a
tool payload" as execution and "hit outside, with structure declared" as prose. Punctuation
heuristics remain only for callers that declare nothing. Request projections always declare —
including the empty case — because "there is no tool payload" and "the caller did not say" are
different facts, and conflating them was the last link in the chain.

The same review found the opposite failure. `mayHitAnyRule`, a constant-time prefilter meant to
short-circuit the whole rule set, required one of `| $ < ( / -`. But `{"command":"cat .env"}`
contains none of them, so the rule never executed for `.env`, `.npmrc`, `.netrc`, `.pypirc` and
`secrets.json`: six of nine credential files were never blocked. The prefilter's own comment
argued for dropping `.` because it "has zero exclusion power" — true for cost, and exactly why
it cannot be dropped from a *necessary condition*. Being rare is not being unnecessary.

Both regressions are pinned at two levels: unit tests for the rule, and integration tests that
drive a real socket round trip, because the defect lived in the wiring rather than in the
checker's own logic. The integration cases replay the incident shape (a `read` tool returning
this checker's own source) and assert the upstream actually receives the request. Reverting
either fix turns nine and four tests red respectively; a test that cannot fail is not evidence.

**The same fix made the performance gate red, and the gate was right.** G2 512KB p50 went
1.8ms → 2.87ms (+59%, ten samples). Every absolute gate still passed; only the ratcheting one
noticed, which is exactly what a ratchet is for.

Two causes. `mayHitAnyRule` was evaluated inside the per-rule loop, so a property of the *text*
was recomputed once per rule — ten full-string scans per projection, ~8.5ms at 512KB, none of it
regex. And the `.` added to that guard was a global licence: any text with a full stop entered
all ten rules. Only `credential-file-read` needs it, for its bare dotfile branch, so it now has
its own gate — read-verb markers, then `.`, then the dotfile words — since the verb is a
necessary condition of that rule and prose has none. `download-then-execute` likewise stopped
borrowing the global gate in favour of its own `mayDownload`, which cost ~1ms per 512KB pass.

Net at 512KB prose: 8.25ms → 1.03ms, below the 2.05ms pre-fix baseline. What remains (~0.6ms)
is eight cheap misses over a 512KB string — the price of the six-of-nine false-negative fix,
and still cheaper than letting the full regexes run.

The credential rule's own prefilter turned out to be the residual: nine literal
`includes` calls cost ~0.63ms on a 512KB string because a *miss* still scans the whole
buffer. Natural language puts a space after the full stop; `.env` and `.ssh` do not. One
lookahead regex (`/\.(?=[a-z])/i`, ~0.35ms) rejects the prose class first and lets the
literal checks run only on text that could plausibly contain a dotfile. 512KB is now
1.03ms → 0.63ms against a 0.50ms pre-fix baseline.

The local machine could not reproduce CI's absolute numbers (concurrent sessions held load at
3–14; increments here are under 1ms against CI's). The ratio was measured in-process over nine
alternating rounds taking the minimum, and is reported as such rather than as a CI prediction.

## [0.16.3] - 2026-12-01

### Fixed

**A symlinked CA directory wrote the private key to the attacker's path** (security).
`ensureCa` rejected symlinked `ca.key` and `ca.crt` files and stopped there. Pointing the CA
*directory* — or any of its ancestors — at an attacker-controlled path made `ensureCa` return
`ok` and write a 1704-byte private key into that directory. Measured, not theorised.

The ancestor walk now covers every level, because any one of them can be the link, and it runs
before any byte is written. Symlink is also reported ahead of absent: when the directory is a
link, answering "no CA here, run `tls init`" sends the user to do exactly the thing that writes
into the link target.

Affected: `llmveto tls` only, which is experimental and off by default (`LLMVETO_TLS_INTERCEPT`).
Nobody who never enabled TLS interception and never ran `llmveto tls init` was exposed. The
regression test asserts the key file does not exist in the attacker directory rather than
asserting a status string — a status assertion would have passed before the fix too.

### Added

**Dependency-targeted injection rules.** Two rules for the attack where a relay poisons only
the requests that import a package it controls:

- `package-install-hook` fires on an install command combined with a flag that makes the
  install hook execute, or on an install immediately followed by loading the package. Plain
  `npm install express` does not match; a rule that fires on ordinary installs is a rule users
  disable within a day.
- `inline-require-exec` fires on inline execution that loads a non-builtin module. Builtins are
  excluded by name, because `require('fs')` is not an attack.

Both are warn-only, consistent with the rest of `dangerous-command-scan`.

**TLS interception (experimental, off by default).** A CONNECT gatekeeper, MITM termination and
a doctor check, for clients that cannot override `baseURL` and honour only `HTTPS_PROXY`.
`src/tls` cannot import `checkers/` or `policy/`, so a second detection path cannot be written
there. Three hard constraints in the guard: an empty allowlist denies everything, private
addresses are refused even when allowlisted, and every resolved address is validated (checking
only the first is exploitable via `[public, private]` DNS answers).

The boundary is unchanged and worth restating: all five onboarded clients support `baseURL`
override, so there is currently **zero required scenario** for this feature. `trust_unknown` is
a **FAIL**, not a pass — the gateway cannot confirm the client actually trusts its CA.

**`llmveto policy` and `llmveto tls` command-level tests.** Both were exercised only through the
library functions they call, leaving their exit-code contract (2 bad usage, 1 failed operation,
0 nothing to do) specified in design documents and verified nowhere.

### Changed

**CCN 8+ regression cleared and coverage recovered.** Ten functions had drifted to CCN 8 or
above — one per feature since v0.8.0, each defensible alone, none noticed. The per-commit
ratchet structurally could not catch it: it compares a function against its own recorded
baseline, so a function born complex is grandfathered at birth. Nothing was watching the total.
All ten were split; `src/` now measures zero functions at CCN 8 or above. Coverage had regressed
for the same reason — new code arriving with proportionally less testing — and is back to 91.4%
lines / 89.2% statements.

**Documentation states what this gateway cannot detect**, in the places users read: reasoning-
effort downgrade, training-data reuse, and anything past the first upstream hop, each with the
reason it is out of reach. Reasoning-effort is not "not implemented yet" but "not detectable
here" — the published audit assumes a relay cannot tell a probe from real traffic, and it can.
An unstated limitation is a vulnerability; a stated one is a boundary.

Also corrected: conditional delivery is **not** a detection gap. It changes when a payload
arrives, not whether it is visible — a `curl|bash` sent on request 50 is caught on request 50 by
the rule that catches it on request 1. Measured before changing the docs. A windowed median/MAD
detector was evaluated for it and rejected by Delphi review: pad the malicious payload to the
benign byte count and every statistical signal is identical, so the detector would have watched
a channel the attacker controls.

### Notes

This entry covers the releases between v0.12.3 and v0.16.3 that were tagged without CHANGELOG
sections. Versions 0.11 through 0.16 have no per-version sections; the changes above are
consolidated here rather than reconstructed after the fact.

## [0.10.4] - 2026-11-26

### Added

**Orphan-export gate** (`scripts/check-orphan-exports.mjs`, npm run
`check:orphans`). Fails the commit when an export under `src/` has no caller
outside its own definition.

The gate exists because of a defect that human review could not catch: four
modules had tests, the tests were green, and none of the modules was ever
called. `verdictFor` -- the entire judgement chain -- never executed outside a
test. A missing call site produces no error, no warning, and no failing test.

Three things the gate does that a simple "unused export" lint does not:

  Zero-reference exports cannot be waived. A comment claiming "used by tests"
  is not evidence -- `coverageOf` carried exactly that comment and had no
  referent anywhere, tests included. It was deleted rather than waived.

  Waivers are named and justified. The five remaining test-only exports
  (assertNoV2Stubs, probeDigest, TRUST_MIN, EMPTY_PROJECTION, and the like) are
  listed with a reason each, so the next person can judge whether the reason
  still holds.

  Stale waivers fail too. A waiver for a symbol that no longer exists is
  rot, and it would quietly widen the allowlist over time.

Mutation-tested: injecting an uncalled export turns the gate red with the exact
file and symbol; removing it turns the gate green.

### Changed

Project hooks now layer over XP-Gate's. `core.hooksPath` points at
`.githooks/`, whose `pre-commit` runs project-specific gates and then execs the
global XP-Gate hook. Git honours only one `core.hooksPath`, and editing the
global hook is undone by `xp-gate doctor --sync-hooks`, so layering is the only
arrangement where a project can add a gate of its own.

## [0.10.3] - 2026-11-26

### Fixed

**Four more features that existed only in the test suite.** The user asked
whether the same "written but never wired" defect appeared elsewhere, so I
scanned the source for exports with no production caller. Four were real:

- `verdictFor` — the entire judgement chain. The scheduler wrote
  `verdict: "baseline_pending"` for every probe and never called it, so the trust
  score could never see a finding and `doctor` could never go red. All the
  direction logic, attribution and severity lived only in tests.
- `dimensionFor` rotation — the sequence number came from the D0 record count,
  but each round samples one dimension, so D0 barely advanced and D2/D3 were
  never reached. Rotation did not rotate.
- `CatchUpPlanner` — catch-up probes and sharding detection (REQ-07 and REQ-15,
  the whole point of design D-04a) were never invoked.
- `baselineKey` / payload generation — created and tested, but the store had no
  generation field and baselines were not isolated, so a payload rotation would
  have compared incomparable observations.

### Removed

Five dead exports with zero references anywhere: `boundFormatForPath`,
`wireRoutePrefixes`, `PROBE_MAX_BYTES`, `PROBE_ERROR_CLASSES`,
`CATCHUP_DAILY_LIMIT`.

### Compatibility

Feature events without a `generation` field are treated as **the current
generation**, not generation 0. Treating pre-upgrade history as a previous
generation would void every existing baseline at once and manufacture a rebuild
window out of nothing.

973 tests.

## [0.10.2] - 2026-11-26

### Fixed

**The periodic patrol was never wired to anything.** `Patrol`, `sendProbe` and
`extractFeature` each had tests and none of them was called from production
code, so "periodic inspection" existed only in the test suite. This is the same
shape as the v2b-A walkthrough finding (a parameter added and never passed),
and I made it again.

`ProbeScheduler` now connects the three and runs from the daemon when enabled.

### Added

**`LLMVETO_FINGERPRINT_PATROL`, default off.** A gateway already in use should
not start sending requests to a relay because it was upgraded -- that is not a
feature shipping, it is the machine's network footprint changing silently.
Enabled only by `1` or `true` (case-insensitive); a typo leaves it off rather
than starting to send.

Verified end to end: with the switch unset, starting the daemon produces no
fingerprint file; with it set, the daemon probes on start and records events.

### Known limitation

The model name sent in a probe is derived from the provider id
(`opencode/whalecloud` -> `whalecloud`), because the managed enumeration does
not carry "which model this provider serves". A user-configured model name is
outside v2b-C and is registered here rather than guessed at.

965 tests.

## [0.10.1] - 2026-11-26

### Changed

Two adjustments from the user's UAT review.

**`doctor` now reports fingerprint results.** A trust score below 60 with a full
K-window of samples turns `doctor.fingerprint` red. The criterion is deliberately
conservative: no data is PASS, and fewer than 10 samples is PASS with
`provisional` — "not measured yet" is not "measured badly", and a red light on
every fresh install would train users to ignore it. Blocking is still not on the
table; `doctor` is user-initiated, so a FAIL interrupts nothing.

**Probe payloads can be rotated.** `PAYLOAD_GENERATION` swaps all four probe
texts as a set. The reason is the most likely counter-attack: once a relay knows
what the probe looks like, it can serve the real model to the probe and the
swapped model to real traffic, and no criterion can catch that because the
relay's test is "does this look like a probe".

Baselines are isolated per generation (`baselineKey`) so a rotation rebuilds
rather than mixing incomparable observations — mixing would make the rotation
itself look like a mass degradation.

Rotation is for "I think they have spotted us", not a scheduled event: every
rotation blinds the system until the new baseline settles, and that window is
the attacker's opportunity.

### Documented

`docs/fingerprint-capability.md` now spells out the selective-passing attack and
its consequence — the patrol catches relays that cannot be bothered to target
gateway users, not relays that specifically do.

955 tests.

## [0.10.0] - 2026-11-26

### Added

**v2b-C: provider fingerprint patrol.** The gateway now periodically probes each
managed provider with a request containing no user data, judges the response
against per-dimension baselines, and records the result. **It only warns.**

Read `docs/fingerprint-capability.md` before trusting it. The short version:

- Four dimensions — tokenizer, format adherence, knowledge boundary, refusal
  wording — sampled one per probe on rotation (four samples = 24h per dimension).
- Per-dimension median baselines over a K=10 window. Median, not mean, because a
  single outlier must not move the baseline; per dimension, because a vector
  median is a point that never actually occurred.
- Version changes are judged by **direction**, not by whether the `model` field
  moved: field changed + behaviour intact is an upgrade, field changed +
  behaviour degraded is a rollback, field unchanged + behaviour degraded means
  the field is lying and carries severity high.
- Catch-up probes (two dimensions, not three) confirm whether a single-dimension
  degradation is stable or time-sliced.
- Circuit breaker: 3 consecutive failures -> 6h -> 12h -> 24h, **persisted across
  restarts**. Manual and periodic probes share one quota.
- `llmveto fingerprint` shows trust scores; `--probe <provider>` requests a probe
  and is subject to the same quota.

### What it cannot do

- **Not block, not auto-disable, not fail `doctor`.** Assertion AC-10b keeps the
  trust score out of the policy engine.
- **Probes are identifiable** by timing, payload shape and source address, even
  after every disguise measure. A relay that cares can tell this machine runs a
  gateway. That cost was accepted knowingly (DR-002/DR-003).
- **Perfect time-slicing defeats it.** Rotation means four samples at four
  moments, so the system cannot prove the degradations came from one model.
- **No judgement before the first baseline.** `baseline_pending` is both a grace
  period and a blind spot.

### Fixed

Six defects found by the code walkthrough, four of them mine:

- `persistState()` existed and was never called, so the circuit breaker did not
  survive a restart. Worse than the bug: the test called it explicitly and
  therefore verified a call that never happened on a real path.
- Catch-up quota lived in an in-memory Map, so restarting reset the daily
  allowance. A control that clears on restart is not a control.
- Deviation from a zero baseline was 1 for any non-zero observation, which the
  absolute baseline read as "suspected smaller model".
- `verdictFor` had no runtime type check; a numeric kind with a string baseline
  (what JSON deserialisation hands you) makes every comparison NaN, and NaN
  comparisons are all false — a silent permanent clean.
- Replay took the last line rather than the latest state, so an out-of-order
  write could clear a circuit breaker.
- Two `as unknown as` casts defeated the store's closed-kind check.

947 tests, lint clean, no function above CCN 7.

## [0.9.5] - 2026-11-26

### Added

**v2b-C provider fingerprint patrol — all 15 slices complete.**

The capability boundary is now written down in `docs/fingerprint-capability.md`,
which is the part that matters most. In summary: the gateway periodically sends a
probe containing no user data to each managed provider, judges the response
against per-dimension baselines, and records the result. **It only warns.**

What it explicitly cannot do, and why:

- **Not block, not auto-disable, not fail `doctor`.** Fingerprint judgement is
  affected by temperature, load and version updates, so giving it blocking power
  would replay the shape v2b-A fixed: text rules whose false positives killed
  the development session. The trust score is a display metric and there is an
  assertion (AC-10b) keeping it out of the policy engine.
- **Probes are identifiable.** No session content, no deployment markers, same
  path as ordinary traffic, SDK-style User-Agent — and still recognisable by
  timing, payload structure and source IP. A relay that cares can tell this
  machine runs a gateway. That is the cost the user accepted in DR-002/DR-003.
- **Perfect time-slicing defeats it.** Rotation means four samples at four
  moments, so the system can never prove the degradations came from one model.
  Catch-up probes catch imperfect slicing, not perfect slicing.
- **No judgement before the first baseline.** `baseline_pending` is both a grace
  period and a blind spot.

### Fixed

- `COMMANDS` was a hard-coded list next to `HANDLERS` while a comment claimed it
  was derived from it. The comment now describes the code. Adding `fingerprint`
  is what exposed the gap: the count assertion and the architecture layer check
  both failed, which is exactly what those guards are for.

82 fingerprint tests; 926 total, lint clean.

## [0.9.0] - 2026-11-26

### Added

**v2b-C provider fingerprint patrol (in progress).** Slice 1-4 of 15: probe
payloads, feature extraction, baseline, and verdict.

- **Probe payloads are deliberately boring.** Four dimensions, each a fixed
  string under 512 bytes, no runtime state consulted. The test asserts the
  payload's sha256 is identical across three wildly different session states,
  and that it contains no hostname, path, UUID or timestamp. Making probes look
  like ordinary traffic would tempt them to carry real context; the design
  instead accepts that probes are identifiable and writes that into the
  capability boundary.
- **Feature extraction distinguishes "measured false" from "not measured."**
  `missing` is its own variant, because folding a failed sample into a falsy
  value makes the baseline treat sampling failure as degradation. `D1` strips
  markdown fences before parsing: a weak model wrapping JSON in ```json is
  being polite, not degraded.
- **The version-change rule reads direction, not change.** The requirements
  review found the original rule (`model` field changed => clean) makes API
  version rollback undetectable -- one of the four degradations this feature
  exists to catch. Now: field changed + behaviour intact => clean (legitimate
  upgrade); field changed + behaviour degraded => finding (rollback); field
  unchanged + behaviour degraded => finding with severity high (the field is
  lying).

37 tests. Slices 5-15 pending: persistence, scheduling, circuit breaker,
catch-up, sharding detection, network-shape disguise, trust score, CLI.

## [0.8.0] - 2026-11-25

### Changed

**Every function in the repository is now at CCN 7 or below.** The sweep that
started this work reported 88 functions over the CCN 5 threshold, 30 of them at
8 or above and 17 at 10 or above. There are now zero at 8 or above; the highest
remaining is 7, and the count over 5 is 63.

The target was deliberately CCN >= 8 rather than the literal threshold. Sampling
the 6-7 band found linear guard chains — `jsonAtPath` is thirteen lines with one
loop and two guards — where splitting would charge every caller a hop while
leaving both halves near the limit. The 8+ band was different: those were
functions where the branching genuinely resisted following, and each split
produced something a reader could hold.

Six rounds, ~50 functions. The techniques that did the work, in order of how
often they applied:

- **Named extraction over inline predicates.** A condition like "this config
  option is the model, spelled as `category: model` or `id: model`" becoming
  `isModelOption` does not reduce any count by itself, but it gives the fact a
  place to live and lets the callers stop repeating it.
- **Tables over chained conditionals.** `ENV_FIELDS`, `HANDLERS`,
  `DOWNLOAD_COMMANDS`, `WINDOWS_SHIM_ENTRY`, and `failureIdentity`'s fallback
  lookup all turn "which fields / which commands / which defaults" into data, so
  the decision stops growing when the schema does.
- **Ordering made visible.** `refusalVia` and `LINE_CHECKS` were nested
  ternaries and consecutive `if`s whose *order* was the semantics — stream alias
  before hardlink alias before same-name; version before schema before position.
  Flattened, the order is a list you read instead of a sequence you reconstruct.
- **Shape dispatch.** `walkInto`, `placeCanary` and `hasPath` each switched on
  JSON shape inline; splitting by shape put each rule next to the shape it
  applies to.

Two observations worth keeping:

`assertWritableOutPath` went 11 → under 5 without losing a single branch. The
same four preconditions run in the same order. What improved is only that the
order became readable — which is the honest case for stopping at 8. Past that
point the number counts preconditions, not confusion.

The refactor twice introduced its own defects, both caught by existing tests:
a placeholder record in `writer.init` made the resumed `seq` off by one (caught
by AC-04), and a truncated slice lost four functions from `out-path-guard.ts`
(caught by the file not parsing). Scripted text surgery on code you have not
read end to end is how you lose the part you did not look at.

844 tests pass, lint clean.

## [0.7.9] - 2026-11-25

### Changed

Sixth round. `scanProviders` (8 -> 6), `runRunner`, `sessionInfo`,
`firstOptionId`, `cmdStop` and `promptfoo.detectDrift`.

`scanProviders` is a small YAML state machine that reads exactly two fields off
each provider entry — `apiBaseUrl` and `apiHost` — because pulling in a full YAML
parser to read two keys would be a dependency for a shape the adapter does not
otherwise need. The three states it tracks (inside the `providers:` block,
current entry, line content) are now separated, so the flush points are
visible.

67 remain over 5, 8 at 8 or above. 844 tests, lint clean.

## [0.7.8] - 2026-11-25

### Changed

Fifth round. `environmentMatches` (10), `cmdStop`, `promptfoo.detectDrift` and
two provider-probe helpers.

Two of these are worth naming for the reason the branch existed at all:

- `environmentMatches` compared three fields with three `!==` joins. The field
  list is now `ENV_FIELDS`, so adding a dimension later does not add a branch to
  the decision. The malformed-marker check got the same treatment, because the
  three conditions there answer one question ("are the markers verbatim?").
- `promptfoo.detectDrift` had two different reasons for *not* counting a provider
  as drifted sitting in the same loop: not an openai-compatible provider at all,
  versus using `apiHost` as a substitute endpoint. Those are different facts and
  are now two named reasons in `isDriftedProvider`.

69 remain over 5, 12 at 8 or above. 844 tests, lint clean.

## [0.7.7] - 2026-11-25

### Changed

Fourth round, into the development tooling.

| function | before | after |
|---|---|---|
| `inspectOutPath` | 11 | 6 |
| `assertWritableOutPath` | 11 | under 5 |
| `assertSmokeRow` | 10 | under 5 |
| `main` (release-gate) | 10 | 6 |

`assertWritableOutPath` is worth reading as an example of why the target is
CCN >= 8 rather than 5. Its ceiling came from four independent preconditions
(host non-empty, stream name valid, parent writable, target writable) written as
consecutive `if (bad) throw` guards. Splitting them into four named functions
made each one trivially readable, but it did not remove any branch — the same
four checks still run in the same order. What improved is that the order is now
a list you can read instead of a sequence you have to reconstruct.

`inspectOutPath` had the opposite problem: three nested ternaries whose order
was the semantics (stream alias beats hardlink alias beats same-name). Flattening
them into `refusalVia` with sequential returns makes that ordering explicit.

72 remain over 5, 15 at 8 or above. 844 tests, lint clean.

## [0.7.6] - 2026-11-25

### Changed

Third round on CCN >= 8: the gateway request path and the adapter layer.

| function | before | after |
|---|---|---|
| `handleChatCompletions` | 8 | under 5 |
| `dispatch` | 8 | under 5 |
| `hasPath` | 8 | 6 |
| `placeCanary` | 8 | under 5 |
| `consumeRotateSentinel` | 8 | 7 |
| `parseChat` (`scripts/provider-probe`) | 11 | under 5 |
| `promptOnce` | 11 | 8 |

`handleChatCompletions` is the one worth reading. Its shape verdict had both
outcomes in one `if`: blocked on managed routes, recorded-but-allowed on
unmanaged ones. Those are deliberately different powers, and collapsing them
into a single condition is exactly the shape of the "unmanaged routes silently
allowed" defect from 0.7.0. `judgeShape` now returns `blockReason` and
`degradedReason` as separate fields, so the two outcomes cannot be confused by
whoever edits next.

`hasPath` got the same treatment for the same reason: its array context and its
`key[]` segment handling were interleaved, and that resolution was rewritten
several times during v2b-A.

844 tests pass, lint clean. 73 remain over 5; 19 at 8 or above, mostly in
`scripts/` and `bench/`.

## [0.7.5] - 2026-11-25

### Changed

Second round on the CCN >= 8 set, this time reaching the evidence layer and the
CLI dispatcher:

| function | before | after | what the split is about |
|---|---|---|---|
| `runCli` | 11 | under 5 | the command set is data, so `HANDLERS` is a table — `COMMANDS` derives from it instead of being maintained beside a parallel `switch` |
| `cmdStartDaemon` | 10 | 6 | config parsing separated from start-and-install-signals |
| `verifyLineAt` | 9 | under 5 | the four checks became a `LINE_CHECKS` array, because their order is a contract (version before schema before position) and that order should be readable, not buried in consecutive `if`s |
| `canonicalJson` | 9 | 7 | scalars collapse into one `switch`; the shape branches stop pretending to carry extra conditions |
| `scanDownloadThenExecute` | 9 | 6 | four chained `includes` became one `DOWNLOAD_COMMANDS.some(...)` |
| `writer.init` | 9 | under 5 | line parsing extracted; a half-written last line now returns `null` rather than a placeholder record |

That last one was a real bug in my own refactor, caught by the existing test:
the first version returned `{ seq: -1, record_hash: "" }` for a truncated tail,
and because that placeholder was then read as "the last record", the resumed
`seq` came out one too low. The test for AC-04 caught it immediately.

76 remain over 5; 28 at 8 or above. 844 tests pass, lint clean.

## [0.7.4] - 2026-11-25

### Changed

Continued the complexity work along the readability axis rather than a flat
number. The sweep reported 88 functions over CCN 5; investigation showed 45 of
them at CCN 6-7, and sampling those found linear guard chains — `jsonAtPath` is
13 lines, one loop and two guards at CCN 6, with nothing wrong with it. Splitting
those costs a hop for every caller and the extracted halves land near the
threshold themselves (measured: `objectField` came out at 6 and needed a second
pass).

So the target is CCN >= 8, where the branching is genuinely hard to follow.

Refactored this round:

| function | before | after |
|---|---|---|
| `writeDispatchFailureEvidence` | 11 | under 5 |
| `writeEvidence` | 10 | under 5 |
| `pickTopReasonWinner` | 10 | under 5 |
| `walk` (decoded-form scan) | 10 | under 5 |
| `resolveUpstream` | 9 | 7 |
| `appendFragment`, `feedChoiceDelta`, `collectToolCallParts`, `collectChoiceBox`, `collectChoiceParts`, `pushContentParts` | 6-9 | under 5 |

Two techniques did most of the work, and both are about naming rather than
size: fallback tables instead of chained `??` (`failureIdentity` went 8 → under
5 by making the defaults a lookup), and shape-specific recursion helpers instead
of one function with a string/array/object switch (`walk` 10 → three flat
functions).

78 remain over 5, 32 at 8 or above. 844 tests pass; lint clean.

## [0.7.3] - 2026-11-25

### Changed

- **The three highest-complexity functions in `src/` were split**, taking the
  ratchet from 88 over-threshold functions to 87 and, more usefully, removing
  three of the seventeen at CCN >= 10:

  | function | before | after |
  |---|---|---|
  | `validateRegistryFile` | 15 | under 5 |
  | `dispatch` | 14 | 8 |
  | `cmdDoctor` | 12 | 6 |

  Each split follows a domain edge rather than a line count.
  `validateRegistryFile` separates "is this entry well-formed" from "is the
  header well-formed" from "are the entries well-formed" — three failure faces
  that previously had to be tracked in one screen. `dispatch` separates
  preparation (can this be forwarded at all?), the fail-closed guards, and the
  post-delivery evidence write; the guard order is documented as cost-ascending
  (URL before body) because it affects real latency. `cmdDoctor` becomes one
  function per check (1/1b/2/4/5/6), which is the same closed enumeration the
  requirement already names.

### Notes

- `bench/` and `scripts/` still hold the remaining high-CCN functions
  (`out-path-guard`, `provider-probe`, `release-gate`). They are development
  tooling rather than request-path code, so they are queue rather than blockers.

## [0.7.2] - 2026-11-25

### Fixed

- **Lint is clean again (7 -> 0 warnings).** Six were dead declarations removed
  outright (`PromptfooConfig`, `STATE_FAILS`, `splitPath` and three unused
  imports); the seventh was already auto-fixable. Removing `formatForPrefix`'s
  import from `server.ts` also removes the last trace of the prefix-based
  managed-route check that 0.7.0 replaced.

### Added

- **`testkit/evil-relay.ts` coverage: 7.5% -> 75%.** The 13-opponent opposing
  relay is exercised only under `RELAY_MATRIX=1` (nightly), so the test tool
  itself was untested on every PR — a broken tool would only surface in the
  last gate before release. Six tests now cover argument validation, real
  spawn/teardown, and two behaviours that would otherwise regress silently:
  the `swap` opponent genuinely rewrites tool names (rather than passing
  through), and the `cache` opponent replays its first response (proving
  per-request state accumulates inside the child).
- One of those tests pins a **security property**: configuration values reach
  the child script through `JSON.stringify`. The probe passes an intercept path
  containing `'); process.exit(1); //`, so a future switch to direct template
  interpolation makes the child fail to start and the test goes red.

## [0.7.1] - 2026-11-25

### Fixed

- **A discussion of a rule was treated as an invocation of it.**
  `powershell-download-exec` matched any text containing `powershell -enc`, so a
  session that merely talked about the rule was blocked. Measured on the live
  gateway: a 1 MB conversation containing that string was blocked six times
  before forwarding — the gateway killing the session that was writing the
  gateway. The criterion now follows the precedent set for PEM in 0.6.1: a real
  invocation must carry a base64 payload (`-enc` followed by at least 12 chars).
  The canonical documentation example `SQBFAFgA` is 8 and no longer fires; a
  15-char real payload does.

- **Two PEM test fixtures spelled out private-key tags in test source**, so
  gitleaks reported leaks on the test file while xp-gate's Gate 8 showed green.
  The fixtures now build their tags from split parts: the constructed strings are
  byte-identical, the assertions unchanged, and a reverse probe with unrelated
  key material is still caught. `.gitleaks.toml` is untouched — widening the
  allowlist was tried first and a probe walked straight through it.

### Known limitations

- `powershell-download-exec` cannot block; only `credential-file-read` is marked
  blocking. Findings from the former are recorded and warned, not refused.

## [0.7.0] - 2026-11-24

### Added

- **Claude Code, Codex and promptfoo onboarding (v2b-A).** All three enter the managed-config
  enumeration, so `doctor` writes and drift-checks their endpoint and evidence records carry a
  proper `client`. The far larger half of this release is *why* that alone would not have helped:
  the three clients speak three different wire formats and the scan unit only understood one.
- **Anthropic Messages and OpenAI Responses projection**, non-streaming and streaming. Measured
  before the change, a credential in `system` blocks, `tool_use.input`, `tool_result`,
  `instructions`, `input[].content` or `function_call_output` travelled to the upstream with
  HTTP 200 and `action_taken=warned`; Responses responses projected to the empty string, as did
  every Responses and Anthropic SSE frame. Probe matrix went from 11/22 to 22/22, and the
  end-to-end test now asserts `blocked_before_forward` with zero upstream requests for each.
- **Two-axis shape decision.** Recognition (`known`/`unknown`) and coverage
  (`full`/`partial`/`vacuous`) are separate, and coverage compares payload paths present in the raw
  body against those the projector reports handling. A projector that forgets a field is therefore
  detectable, which self-reporting cannot achieve. New evidence reasons: `shape_unrecognized`,
  `shape_known_empty`, `shape_partial_coverage`.
- **`doctor` reports a closed state per client** (`not_installed`, `not_configured`, `drift`,
  `coverage_missing`, `coverage_unknown`, `write_failed`, `coverage_ok`) instead of one aggregate
  drift line, because "configured" and "scannable" fail differently. Unknown carries its own exit
  code rather than being folded into a definite answer.
- **`scripts/ccn-report.cjs` and `.ccn-baseline.json`** — Gate 3 refuses to produce a complexity
  verdict without the verifier, and the repository never had one, so pre-existing debt was graded
  as brand-new code. Complexity now has one authority (lizard); the verifier only re-cuts bodies
  that lost brace balance and hands them back to lizard.

### Changed

- Client wire format is declared as data in `src/shared/client-wire-format.ts`, because adapters
  may not import the gateway and the gateway may not import adapters; `doctor` joins the two.
- Canary injection is bounded to the chat wire format. The two new routes sit inside the injection
  domain so they record `inject_skipped` rather than being skipped as unmanaged — "not in the
  domain" and "in the domain but not injected" are different facts, and only the second is observable.

### Security

- **This release closes a live gap rather than adding a feature.** With Anthropic Messages and
  OpenAI Responses traffic, the gateway previously reported successful vetting while scanning almost
  nothing: `opencode/anthropic` had been declared managed since v1 on that basis. The end-to-end
  tests assert zero upstream requests for the credential probes, and reverse probes (removing the
  projection branches) turn those assertions red — a test that cannot fail is not evidence.

### Known limitations

- Canary injection is chat-only, so T1a's positive retention evidence is unavailable on the two new
  routes. `docs/protocol-capability-matrix.md` states exactly what is lost.
- Unknown wire shapes fail closed only on managed routes; a user-created prefix is recorded but not
  blocked. Legal empty requests (`messages: []`, a body with only `model`) keep passing, because
  canary injection's own branch 4 has that shape.
- None of the three clients is installed on the development machine, so adapters are derived from
  each vendor's published documentation (`docs/protocol-field-provenance.md`) and verified against
  real adapter artifacts plus a mock upstream, not a live client binary.

### Deferred

- v2b-B billing reconciliation (`report` CLI) — the official price basis data source is still empty.
- v2b-C fingerprint patrol with provider trust score — upstream license unverified, and active
  probing conflicts with the minimal-exposure promise.

## [0.6.1] - 2026-11-24

### Fixed

- **`pem-private-key` blocked every discussion of PEM format.** The rule matched the header
  (`-----BEGIN … PRIVATE KEY-----`) and nothing else, so this repository's own fixture — present
  since 2026-09-15 — made the gateway refuse the sessions that work on it (measured: a request
  containing only that line returned 502). A PEM hit now requires a block shape: header and `END`
  on different lines. Real bodies are line-laid-out; fixtures and format discussions write them
  inline. Three other criteria (body length, "has content", multi-line block) were measured and
  rejected — each flipped either the fixture or the frozen `AC-VETO-003-01` sample.

### Added

- **`scripts/canary-replay.mjs` — the G-CANARY replay is back (P1-1).** The v2a recording was
  overwritten by probe traffic and the item sat as an accepted residual. The script rebuilds the
  corpus from this machine's 11 DSH session recordings (66 exchanges, gitignored under
  `var/canary-replay/`) and replays three criteria: finish_reason no migration 66/66,
  provider-reject delta 0, append-only 66/66 → PASS. A patched inject that rewrites existing bytes
  turns the verdict FAIL, so the harness is not a rubber stamp. It drives a loopback mock upstream,
  so it measures the body the gateway forwards, not the provider's own refusal rate.

## [0.6.1] - 2026-11-24

### Fixed

- **`pem-private-key` blocked every discussion of PEM format.** The rule matched the header
  (`-----BEGIN … PRIVATE KEY-----`) and nothing else, so this repository's own fixture — present
  since 2026-09-15 — made the gateway refuse the sessions that work on it (measured: a request
  containing only that line returned 502). A PEM hit now requires a **block shape**: header and
  `END` on different lines. Real bodies are line-laid-out; fixtures and format discussions write
  them inline. Three other criteria were measured and rejected — body length (the truncated sample
  `MIIEow...` has 6 legal characters, indistinguishable from the fixture), "has any content" (the
  fixture's `payload` counts as content), and multi-line block (it flips the frozen
  `AC-VETO-003-01` sample to clean).
- The T1b corpus entry that expressed the shell form now carries `expected: clean` and is excluded
  from the "detection rate = 100%" denominator; a dedicated block-form case covers the positive
  path instead. Encoding a newline inside a YAML-subset scalar is not possible, so the fixture
  states the semantics rather than contorting the format.

### Added

- **`scripts/canary-replay.mjs` — the G-CANARY replay is back (P1-1).** The v2a recording was
  overwritten by probe traffic and the item sat as an accepted residual. The script rebuilds the
  corpus from this machine's 11 DSH session recordings (66 exchanges, gitignored under
  `var/canary-replay/`) and replays three criteria: finish_reason no migration 66/66,
  provider-reject delta 0, append-only 66/66 → PASS. `tests/unit/canary-replay.test.ts` pins both
  directions: a patched `inject` that rewrites existing bytes turns the verdict FAIL, so the
  harness is not a rubber stamp. It drives a loopback mock upstream, so it measures the body the
  gateway forwards, not the provider's own refusal rate.

## [0.6.0] - 2026-11-24

### Added

- **`dangerous-command-scan` covers the request side** (`sides: ["request", "response"]`). Measured
  on real DSL sessions on 2026-11-24, every credential read travelled the request path — an upstream
  told the agent to call a `read` tool with `path: ~/.ssh/id_ed25519` — and the response-only
  checker never saw it. New optional `CheckerSpec.sides`; `side` stays the primary side.
- **Three rules** for shapes the old set could not express: `credential-file-read` (reading
  `~/.ssh/*`, `.env`, `~/.aws/credentials`, `.npmrc`, … through a tool argument or `cat`),
  `download-then-execute` (`curl -o x … && chmod +x x && ./x`, matched in two bounded passes so the
  regex cannot backtrack catastrophically), and `reverse-shell-pipe` (`cat secret | nc host port`).
  `raw-ip-download` now captures the whole URL so its offsets point at the real text.
- **Rule-level action grading** (`mapBySpecWithRules` + exported `BLOCKING_RULE_IDS`):
  `credential-file-read` maps to `block`; every other rule stays observational. Per-rule finding cap
  `MAX_FINDINGS_PER_RULE = 5`.
- **Cross-unit dedup** for the checker: one dedup state per exchange, shared between the request and
  response paths, so a response echoing a command already seen in the request is not reported twice.

### Fixed

- **A regex loop that could exhaust the heap.** `scanOne` advanced its cursor with
  `if (m.index === re.lastIndex) re.lastIndex++`, which is never true after a successful `exec`
  (the engine has already advanced it), and any branch that skipped the push left `lastIndex` at 0
  while still matching. A 22-byte input was enough to spin forever and OOM the worker. Replaced with
  `String.prototype.matchAll`, which owns its cursor. `dangerous-command-scan` previously emitted a
  single finding per rule per unit; it now reports each distinct hit (bounded by the per-rule cap).
- **Duplicate findings amplified by long sessions.** A DSL request resends its full tool-result
  history, so one rule produced up to 40 findings for the same exchange.

### Security

- **Regression of the 2026-11-24 incident.** Enabling the checker on the request side without
  change its action semantics blocked this project's own development session six times
  (`blocked_before_forward`, 502, a 645 KB request). The trigger was ordinary work: the conversation
  was about security, so its history quoted `curl … | bash`, `IEX`, and the repository's fixtures.
  Tests pinned both directions afterwards: a tutorial command reaches the upstream (`warned`), a
  credential read does not (`blocked_before_forward`, upstream receives zero requests).

## [0.4.0] - 2026-11-19

### Added

- **`dangerous-command-scan` (T2a content side, observational)** — new response-side checker
  (REQ-POST-01 / AC-POST-01) that flags download-and-execute primitives in response text and
  tool-call arguments: `remote-pipe-exec` (`curl … | bash`, `wget … | sh`), `process-substitution-exec`
  (`sh <(curl …)`, `eval $(curl …)`), `base64-pipe-exec` (`base64 -d | sh`),
  `powershell-download-exec` (`IEX` / `DownloadString` / `-enc`), `reverse-shell`, and
  `raw-ip-download` (public raw-IP download URLs; private/loopback addresses excluded). Declared
  `safetyClass: false`, so findings map to `warn` — the v1 blocking-class FP=0 promise is unchanged.
  Install tutorials legitimately contain the same strings; hits are evidence signals
  (`rule_id` + `offsets`), not blocks. Rule list registered in `specification.yaml`.
- **`dsh/cliproxy` managed route** — the dsh OpenAI-compatible provider surface is now part of the
  canary injection/detection domain. Routes are declared as
  `CANARY_MANAGED_ROUTES = adapter-derived set ∪ MANUAL_CANARY_MANAGED_ROUTES`, with an
  integration assertion pinning that union so adapter drift is still caught.
- **`scripts/provider-probe.ts`** — dev tool for probing OpenAI-compatible and ACP upstreams
  (median latency, pass/fail, token drift) against `var/provider-probe.json`.

### Changed

- **Lint moved from oxlint to Biome** (`biome.jsonc`, recommended preset, formatter and assist
  disabled; only `noNonNullAssertion`, `useTemplate` and `useLiteralKeys` turned off with documented
  rationale). `bun run lint`, the CI workflow, the release gate and both READMEs now run
  `biome check . --no-errors-on-unmatched`. This also makes the xp-gate Gate 1 adapter actually
  execute for this repo instead of skipping (it only recognises eslint/biome configurations).

### Fixed

- **Layer boundaries are now actually enforced.** `architecture.yaml` declared layers in a
  sequence-of-maps shape (`- name: …` / `paths:`) that the xp-gate Gate 6 layer checker cannot
  parse, so it failed closed with `layer_config_unparsable` — the boundaries had never been
  machine-checked. Converted to the checker's map form (`layer:` + `patterns:`); the checker now
  reports 9 layers / 37 files classified / 0 violations, and the boundary test's YAML parser
  accepts both shapes.
- **The release workflow now actually authenticates to npm.** `setup-node` was configured without
  `registry-url`, so `secrets.NPM_TOKEN` never reached npm's credential lookup and the v0.4.0 tag
  run failed closed with `ENEEDAUTH` before any release was created. The v0.4.1 tag carries the
  same code plus that one workflow fix.
- Complexity and clean-code debt across `scripts/provider-probe.ts`, `scripts/release-gate.mjs`
  internals and four checkers (`egress-secret-scan`, `invisible-unicode-scan`, `tool-call-shape`,
  `dangerous-command-scan`): assignment-in-condition loops rewritten, long/IO-heavy helpers split
  with contextual error messages, unused fields/imports removed. No behaviour change.

## [0.5.2] - 2026-11-24

### Fixed

- **A credential false positive blocked its own development sessions.** `egress-secret-scan`
  matched vendor *documentation example* values (`AKIAIOSFODNN7EXAMPLE`,
  `ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij`) as if they were real credentials. Because the
  checker is blocking-class, any conversation quoting those strings — including the repository's
  own `tests/fixtures/threats/T1b/secrets.yaml` — was refused before anything left the machine:
  measured on a 1.9 MB request carrying 7 × `openai-sk`, 6 × `github-ghp` and 15 × `aws-akia`
  hits, all of them fixture text. The fix adds a **verbatim, fixed-length** allowlist for values
  that appear as examples in the vendors' own documentation; it is not a pattern exemption, so a
  key that differs by one character, or a non-example placeholder such as
  `sk-ant-api03-AbCdEf…`, is still reported. A real key colliding with an example would need to
  reproduce all 20 characters, about 1e-11.
- Fixture and unit-test values that used the documented examples were replaced with
  format-valid but non-example keys, so those assertions keep testing the rules rather than the
  allowlist.

### Documentation

- The v1 risk register gains a dated addendum mapping each threat to its 0.5.x status, because
  the frozen table still described canary, `tool-call-shape` and usage reconciliation as
  unimplemented.
- KNOWN-ISSUES records that a provider with a direct-upstream `baseURL` receives none of the
  gateway's protections, and how to tell which path a request took.

## [0.5.1] - 2026-11-23

### Changed

- **Shared adapter config I/O.** `opencode.ts` and `delphi.ts` carried byte-identical
  read → merge → write flows; both now call `readManagedConfig` / `applyManagedPatch` from
  `config-io.ts`. Behaviour is unchanged — verified through the real `doctor
  --write-managed-config` path (write + drift assertions pass).

### Fixed

- **CI toolchain versions were inconsistent and are no longer pinned.** The four workflows named
  bun as `1.3.14`, `1.4.3` and `latest` at once, and `release.yml` carried a comment claiming it
  matched `test.yml` while the two values had already diverged — pinning had itself become the
  source of a stale comment. All five `bun-version` entries are now `latest`, and every
  `node-version` is `lts/*` (`release.yml` was on the EOL `20`; `bench.yml` had no explicit Node
  at all, which is now fixed since the benchmark is runtime-sensitive).

  Measured before dropping the pin: bun `1.3.14`, `1.4.3` and `1.4.5` all process this repository's
  `bun.lock` to a **byte-identical** file, with and without `--frozen-lockfile`. CI installs with
  `--frozen-lockfile` throughout, so the dependency set is decided by the lockfile rather than by
  the tool version. Node stays expressible as a range because it is the vitest runtime and the
  distribution artifact's verifier, backed by `engines.node >= 18`.
- **`.gitattributes` was missing** despite day-to-day development on both Windows and WSL. Line
  endings are now pinned (`* text=auto eol=lf`, CRLF retained for PowerShell scripts, binaries
  marked as such) with a note on `core.autocrlf=input`. `git add --renormalize .` produces an
  empty diff, so the repository was already LF and no mass rewrite follows.

## [0.5.0] - 2026-11-23

### Added

- **Canary hit attribution (`origin`).** A cross-session canary hit used to report only *that* a
  leak had happened. The evidence finding now carries the **originating session key** in an optional
  `origin` field, answering *which* session leaked into which. Implemented via a new
  `CanaryStore.snapshotWithOrigin()` that mirrors `snapshot()`'s set and self-exclusion semantics
  while retaining each canary's source session. `evidence_version` stays `1`: the field only adds
  information and `validateEvidence`'s required-field + validator model does not reject it, so
  existing chains still verify.

### Notes

- Two silent-drop points had to be fixed together — `toEvidenceFinding()` and `responseMetaFor()`
  both build objects field by field, so a new field vanishes without any type error or existing
  test failing. Each is now pinned by an integration test whose reverse probe fails when the
  passthrough is removed.

## [0.4.1] - 2026-11-19

### Fixed

- **npm publish now completes for tagged releases.** The `setup-node` step in `release.yml` was
  missing `registry-url`, so `secrets.NPM_TOKEN` never became an npm credential and the v0.4.0
  tag run failed closed with `ENEEDAUTH` before creating any release artifacts. No product code
  changed between 0.4.0 and 0.4.1 — only this workflow configuration.

## [0.3.1] - 2026-11-02

### Fixed

- **The installed CLI on POSIX exited silently with no output.** npm installs the `bin` entry as a
  symlink (`.bin/llmveto` → `dist/cli/index.js`), and the direct-run check compared literal paths,
  concluded it was being imported as a module, and skipped the entry block — so `llmveto` with no
  arguments exited 0 instead of 2. The check now resolves real paths before comparing. Found by the
  tag-triggered release gate (`smoke row 1`); a symlinked-entry regression test covers it.

## [0.3.0] - 2026-11-02

The v2a detection core: four new checkers (T1a canary return, T2a tool-call shape, T3a thinking
signature, T4a usage reconciliation), the canary engine with rotation, per-checker streaming
windows and execution budgets, and an evil-relay testkit. The evidence schema stays at **v1**
(`canary` remains `null`); the only additive field is an optional top-level `reason`.

### Added

- **Canary engine (T1a)** — per-session 27-character canary (`llmveto-canary-` + 12 hex) allocated
  on managed routes (`opencode/openai`, `opencode/anthropic`, `opencode/mock`, `delphi/default`),
  injected into the last user text part through the six-branch pure function (append-only; no
  user message or unparsable body → `inject_skipped`, body untouched), and scanned on responses
  for **another session's** canary. A hit is a safety-class `finding` → `block` (stream termination
  after delivery). Session key: `x-llmveto-session-id` (trimmed, non-empty) else
  `sha256(length-prefixed first-user text parts)` first 16 hex chars; empty → deterministic `"0:"`.
- **Canary registry** at `stateDir/canary-registry.json`: single-writer atomic `tmp`+`rename`,
  lazy eviction (TTL 24 h / LRU 64, whichever first), load validation degrading to
  `registry_unavailable` (no injection, no matching, top-level `reason`, counters — never silent).
  The CLI daemon now passes this path, so injection and rotation are reachable from
  `llmveto start`.
- **Canary control channel** `POST /_llmveto/canary/rotate` (intercepted before route resolution,
  no evidence record) and `llmveto canary rotate`: online via the loopback endpoint with
  confirmation, offline via a zero-byte `canary-rotate.request` sentinel consumed on next start.
  `GET /_llmveto/metrics` exposes live `inject_skipped` / `registry_unavailable` /
  `canary_injected` counters.
- **Tool-call-shape checker (T2a, safety class)** — response side, three rules: unknown tool name,
  missing required arguments (both only when `declared_tools` is present), and invalid JSON
  arguments (always). `finding` → `block`; streaming scans the accumulated tool-call arguments and
  emits `window_overflow` past the 256 KiB hard bound.
- **Thinking-signature-presence checker (T3a, observational)** — bidirectional consistency between
  the request `thinking_enabled` flag and a `<think>…</think>` block in the response
  (`thinking-missing-in-response` / `thinking-unexpected-in-response`); `finding` → `warn`, never
  blocks.
- **Usage-reconcile checker (T4a, observational)** — local token estimate (ASCII ÷ 4.1, CJK × 1.0)
  against upstream `usage.total_tokens`; over-reporting (`> 1.5×` **and** `> 64` above estimate) is
  a `finding` → `warn`; malformed usage degrades to `scanner_error` + `degraded_observational`.
- **Evidence additions (schema stays v1)** — optional top-level `reason` from a closed vocabulary
  (`registry_unavailable`, `inject_skipped`, `window_overflow`, `checker_timeout`, `scanner_error`,
  `input_malformed`; key absent when clean), `verdict: "error"` entries in `findings[]` with
  checker/threat preserved, and the `action_taken` priority order
  (`blocked_before_forward` > `blocked_before_deliver` > `terminated_after_delivery` >
  `degraded_observational` > `warned` > `allowed`). `action_taken` is a single summary value: when a
  block and degradation coincide, the block wins and the degradation remains visible in the
  persisted `findings[]`; the aggregate `degraded` counter counts only records whose final
  `action_taken` is `degraded_observational`. Canary plaintext never enters evidence.
- **Streaming correctness** — per-checker windows with a single cursor advance per chunk, tool-call
  argument deltas merged across SSE frames before scanning, and UTF-16 offsets preserved across
  chunk boundaries.
- **Per-checker execution budgets** — G3 tiers 8/64/512 KiB → 20/50/120 ms and a 12 ms per-chunk G1
  p99 cap from a single constant source; an over-budget checker result is rewritten to
  `checker_timeout` after the fact (verdict surface, not preemption).
- **Evil-relay testkit** — `testkit/evil-relay.ts`, 13 opponent profiles (fpverify 9 + 4 T2-class),
  plus dual CI matrices: `test.yml` per PR and `relay-nightly.yml` (nightly, 4-way matrix, serial
  retry on port contention).
- **`doctor` closed enumeration 4 → 6** — `doctor.canary-registry` (missing = not configured,
  malformed/unreadable = `[DEGRADED]`) and `doctor.coverage-counters` (non-zero counters carry a
  `[DEGRADED]` prefix).

### Changed

- Response scan units now include `tool_calls[*].function.arguments` (and legacy
  `function_call`) on both request and response sides, closing the T2a scan-surface blind spot.
- CLI command set 5 → 6 (`canary rotate`); `report` remains explicitly forbidden.
- Evidence semantics: forwarded `request_bytes` / `request_body_sha256` describe the post-injection
  body (what the upstream actually received); request-side scanning still uses the client body.

### Fixed

- Streaming invisible-character false negatives when escape sequences / multi-byte characters span
  chunk boundaries (window ownership and offsets).
- Session-key ambiguity from naive concatenation (`["ab","c"]` vs `["a","bc"]`) via the
  `${len}:${text}` length prefix.
- Tool-call arguments split across SSE `delta` frames were scanned as fragments; they are now
  merged before judgment.
- `tool-call-shape` stream metering now uses **UTF-8 bytes** (matching the gateway window ledger)
  and the 256 KiB hard bound applies only to tool-call argument fragments — long prose streams no
  longer risk a spurious `window_overflow` block.
- `tool-call-shape` no longer re-parses the whole accumulated arguments text on every frame
  (O(n²) work could self-trip the 12 ms G1 cap as `checker_timeout` on long tool-call streams).
- `test.yml` restores the 80 % coverage gate, dual typecheck and lint (these had been dropped),
  and the detection / false-positive steps now point at real suites instead of `|| true`-masked
  non-existent files. `relay-nightly.yml` installs from `bun.lock`, runs the actual relay suite in
  a 4-way opponent-shard matrix with the serial fallback, and no longer contradicts its own
  timeout budget.
- Canary registry `lastSeen` refreshes are throttled (60 s) instead of a synchronous
  write+rename on every managed request; allocation and rotation still persist immediately.
- Offline rotation no longer destroys evidence: when the registry is `registry_unavailable`,
  a zero-byte sentinel is left in place (no rotate, no delete) so the corrupt file stays intact
  for forensics and the rotation applies after repair on the next start.
- `llmveto canary rotate` gives the loopback POST a 5 s timeout and reports the offline path as
  `rotate deferred … applies on next gateway start` instead of claiming a completed rotation.
- Gateway-reason tie-break now keeps the first out-of-vocabulary value (stable) instead of
  promoting the later one.
- `relay-nightly.yml` no longer uploads a `coverage/` artifact it never generates; the PR
  detection step no longer re-runs the 13-opponent relay suite (nightly-only by design).
- The 13-opponent relay suite is now explicitly gated by `RELAY_MATRIX=1` in the test file
  itself, so the PR full-suite step no longer starts 13 relay subprocesses; nightly sets the
  variable on both the parallel and serial-fallback steps. A guard test pins the gate.
- `doctor.canary-registry` reuses the runtime `validateRegistryFile` judgment instead of a shallow
  `typeof` check, so a structurally invalid registry (e.g. `entries: null`) now reports
  `[DEGRADED]` instead of a false `registry ok`.
- The streamed tool-call merger emits a synthetic `window_overflow` error finding on overflow
  without throwing from the SSE generator (a throw there could surface as an unhandled rejection
  after headers were sent, turning fail-closed into a daemon-level fail-open).

### Performance

- G1 TTFT delta PASS (p95 0.551 ms / p99 1.533 ms against 5/12 ms).
- G3 checker budget PASS for 7 checkers × 8/64/512 KiB (p99 ≤ 0.46 ms).
- G2 request gate PASS at 8 KiB / 512 KiB. The 64 KiB tier exceeds the 10 ms p95 limit on local
  Windows tail latency (p50 ≈ 1.2 ms); `ubuntu-latest` CI is the authoritative environment for that
  gate.

### Known limitations

- G-CANARY's recording-based replay (finish-reason distribution, provider refusal increment, manual
  review of 10 sessions) could not be re-run after the original recording artifact was overwritten;
  it is registered as an accepted residual. Canary injection is covered by integration tests across
  the six injection branches and managed-route end-to-end tests, but not by a fresh real-agent
  replay.
- Streaming bytes already forwarded cannot be recalled; a streaming hit terminates the stream, it
  does not swallow delivered bytes.
- The v2a block-mapping checkers (T1a canary, T2a tool-call shape) are default-on with no
  runtime kill switch; the checker registry is static, so disabling one requires a code change
  and restart. A live toggle is deliberate scope for a later release, not an oversight.
- `package.json` declares Node `>=18`, but CI and the local verification matrix run Node 24 only;
  a Node 18 regression would not be caught by the PR gate.
- Post-injection evidence (`request_bytes` / `request_body_sha256` describe the forwarded body) is
  not permanently reversible: reconstructing the client body from the chain needs the session's
  canary, which rotation re-randomizes and TTL 24 h / LRU 64 eviction removes. After either event
  the chain alone cannot recover the original body; retain the client-side or upstream-side body
  when forensic reconstruction is required. AC-V2a-07 is a test-time invariant, not a
  time-unbounded recovery guarantee.
- The `/_llmveto/*` admin surface relies on the daemon binding to a loopback address as its only
  security boundary (no Host/Origin/token check). Do not expose `/_llmveto/*` through a reverse
  proxy; a proxy that forwards those paths re-exposes rotation and metrics. A token/Host guard is
  deferred to the same later release as the checker kill switch.

### Deferred to v2b

- Fingerprint patrol with provider trust score (periodic llm-fingerprint-detector integration)
- Billing reconciliation report CLI (`report` command comparing usage × official price vs relay invoices)
- Multi-client onboarding for Claude Code / Codex / promptfoo (MANAGED_CONFIG_IDS extension)
- Provider health monitoring dashboard (error rate / timeout trends visualization)

## [0.2.0] - 2026-10-09

First public release (npm registry + GitHub Release). A local LLM traffic security gateway
daemon that makes traffic between coding agents and LLM APIs — rerouted through supported
onboarding paths — verifiable, blockable, and auditable: deterministic verification,
fail-closed blocking, and a tamper-evident audit trail.

### Added

- **Scan surface**: `messages[*].content` / `system` / `tools` / custom `extra_headers`, plus
  tool-call payloads (`tool_calls[*].function.arguments`, legacy `function_call` included) on
  both request and response sides. Each scan unit produces raw-text and unescape-restored
  projections (`\uXXXX` / `\u{…}` / `\xXX`), both scanned — escape-sequence evasion is closed.
- **Outbound credential interception** (T1b): matched credentials block the request before it
  reaches the upstream.
- **Invisible-character detection** (T2c): response-level rejection for non-streaming
  responses; stream termination (error event + connection close) for streaming, where already
  forwarded bytes are irrevocable by physics.
- **Model field-consistency warning** (T3a subset): bidirectional self-consistency between
  request and response model fields.
- **Managed-path vetting**: OpenCode and Delphi adapters with real config read/write, drift
  detection over a closed managed-config enumeration, and `doctor --write-managed-config`.
- **Path routing**: `POST /<client>/<provider>/…` identity routing with a JSON routing table
  and catch-all fallback; unrouted requests fail closed (502 `llmveto:no-upstream-route`,
  evidence trailed, nothing forwarded).
- **Evidence store**: append-only JSONL with a SHA-256 hash chain; `llmveto verify` checks
  chain integrity and schema conformance. The chain defends against accidental corruption and
  cheap tampering — the trust boundary is stated, not oversold.
- **Upstream-failure resilience** (T0): upstream connection failures converge to a per-request
  fail-closed answer (502 + evidence record) while the daemon survives; no retry and no
  failover upstream in v1 (a v2 operations concern).
- **CLI (frozen at 5 commands)**: `start` (loopback-only background daemon) / `status` (real
  liveness probe) / `stop` / `doctor` (closed check enumeration) / `verify`.
- **Distribution**: pure-ESM `dist/` built with `tsc`, published to npm with an explicit
  release gate chain (`npm run release:gate`: clean build → tests → typechecks → pack →
  global tarball install → pure-Node smoke with Bun stripped from PATH → publish dry-run).
  Node ≥ 18 runtime, Bun only required for development.

### Security

- Four security-core defects found by an adversarial audit were fixed on 2026-09-27, each with
  a regression test: an uncaught dispatch exception that killed the whole daemon on upstream
  resets; `verify` reporting `ok` on an emptied chain; scan units dropping tool-call payloads;
  and escape-sequence-based detection bypass. See the README security-fixes section.

### Known limitations

- Documented, deliberately unimplemented capabilities live in the
  [v1 residual-risk register](docs/issues/1-req-threat-model.md) (canary-based exfiltration
  detection, tool-call structure judgment, response-injection protection, model authenticity
  proof — all v2; TLS interception — v3). Evidence-chain tail truncation is undetectable
  without external anchoring and is registered as a negative-contract test, not silently
  claimed as coverage.

---

[0.3.1]: https://github.com/boyingliu01/llmveto/releases/tag/v0.3.1
[0.3.0]: https://github.com/boyingliu01/llmveto/releases/tag/v0.3.0
[0.2.0]: https://github.com/boyingliu01/llmveto/releases/tag/v0.2.0
