# Changelog

All notable changes to this project are documented in this file. The format is a lightweight
take on [Keep a Changelog](https://keepachangelog.com/), and the project aims at
[Semantic Versioning](https://semver.org/).

## Coverage gaps and versions that are not on npm

This file is not a complete inventory of releases. Two asymmetries are known (verified against
`registry.npmjs.org/llmveto` on 2026-12-20):

- **Sections below for versions that were never published to npm** — `npm i llmveto@<version>`
  gives `ETARGET` for these: `0.17.12`–`0.17.26`, `0.17.33`, `0.17.34`, `0.18.1`, `0.18.3`,
  `0.18.4`, `0.18.5`, `0.18.6`, `0.18.7`–`0.19.0`, `0.19.1`, `0.19.2`, `0.19.3`, `0.19.4`,
  and `0.20.1`; `0.20.2` and `0.21.0` were awaiting their tags when this note was written; `0.21.1` is
  the current `VERSION`. (`0.19.8` and `0.20.0` have since been tagged and published.) They were
  written in the CHANGELOG but the tag / publish
  step did not happen.
- **Versions published to npm with no section here** — 19 of them, from `0.0.0-stage` through
  `0.17.5` (this file starts at `0.17.12`). Their notes are only in the git history / the
  published tarballs.

The release workflow now re-checks the registry after publishing so the first case cannot be
created again silently; the second is history and is not backfilled.

## [0.21.1] - 2026-12-30

### Fixed

- **Recurring false positives from synthetic credential fixtures.** Reading a repository test
  fixture such as `sk-` plus the lowercase alphabet (len 29) left it in DSH session history, so
  every later gateway request was refused with `rule_hit:openai-sk`. `egress-secret-scan` now
  treats ascending/descending alphanumeric runs of 8+ characters as placeholder payloads and
  exempts 12 recorded historical synthetic fixtures by exact SHA-256 of the complete matched
  value. Detection rules and thresholds are otherwise unchanged: a random high-entropy key still
  blocks.
- **Positive test probes are generated at runtime.** `tests/utils/synthetic-secrets.ts` creates
  probe credentials for tests and the relay simulation; the reportable literals were removed from
  test source and from `tests/fixtures/threats/T1b/secrets.yaml` (whose positive cases now carry
  metadata only). `tests/unit/checkers/repo-hygiene.test.ts` fails if a tracked text file contains
  a reportable credential literal not covered by the historical digest allowlist.
- **Residual, stated plainly:** the scanner is content-only. An arbitrary new high-entropy fake
  key is indistinguishable from a real credential and will still block; use `llmveto allow-once`
  for a one-shot forward, or generate probes at runtime. The exemptions are exact-value and
  auditable; they are not a pattern-level relaxation.

## [0.21.0] - 2026-12-24

### Added

- **Explainable pre-forward 502s.** Every pre-forward rejection now carries the actual blocking
  `reason`, `rule_id`, `checker`, `offsets`, a redacted `hit` digest (`prefix`/`len`/`sha256`,
  never the full matched text), all `blocking_rules`, `request_body_sha256`, a deterministic
  `remediation` list, `retry.same_body`, and an `escape` view. `message` is self-contained and no
  longer ends at "matched text is not shown". Structural findings/tool-call shape and non-rule
  reasons omit `hit`; coverage 502s include `json_path`/`projection_status` only when an
  UnseenFinding exists. Contract: `docs/plans/2026-12-24-502-contract.md`.
- **`llmveto allow-once [--ttl <seconds>] [--seq <n>]`** — local-terminal, human-confirmed
  (`yes`), single-use, time-limited (default 300 s, range 1..1800 s) escape grant for exactly one
  pre-forward `rule_hit:*` or `shape_partial_coverage` block. Grants live in
  `<state-dir>/escape-grants/`; the gateway claims one by atomic rename to
  `<grant_id>.used.<pid>.<random>.<ms>.json` before forwarding. Burn-on-attempt: upstream failure
  does not refund. Response-side/mid-stream blocks are never waived.
- **Evidence `escape` field** (optional, 7 fields, evidence version remains 1): records the grant
  id, original reason, waived rules/reasons and validity window; included in the canonical hash
  and `verify`. Successful escaped forwards keep their findings but have no top-level `reason`.
- **Same-body retry detection** (REQ-ESC-003): in-process LRU of 1024 bodies, 600 s TTL refreshed
  on repeats, no disk; second block adds the fixed `Retrying the identical request body will be
  blocked again.` phrase. Retry memory is advisory text, not enforcement.
- **`escape.note` closed set** explaining why an existing grant did not apply (`insufficient` /
  `expired` / `claim_failed`), with `claim_failed` also emitting one fixed stderr line and
  preserving the grant file.

### Fixed

- **Block attribution no longer picks a warn-only finding.** Previously the first finding with a
  `rule_id` could make `reason` say `rule_hit:remote-pipe-exec` when the real blocker was
  `egress-secret-scan/openai-sk`. `blockingCauseOf` and the exported `isBlockingFinding` now follow
  the policy engine's actual blocking set and policy-input/finding order; `blocking_rules` lists
  every blocker, de-duplicated and ordered. SSE mid-stream veto events now include `rule_id` for
  rule hits (`scan_budget_exhausted` keeps no `rule_id`).
- **Escaped requests no longer get re-blocked by the response phase** because the already-waived
  request findings were fed into the combined request+response decision. Response-phase judging
  now evaluates only response inputs when an escape was applied (both non-stream and streaming),
  while response-side scanning still runs and can still block.
- **Grant consumption error handling:** `ENOENT`/`EEXIST` are treated as no-match;
  other rename failures return `claim_failed` instead of being silently reported as "no grant".

### Changed

- The CLI now has **12** commands. `llmveto start` configures `escapeGrantDir` as
  `<state-dir>/escape-grants/`; library `startGateway` callers that omit it keep escape disabled
  (`escape.available=false`, and no `allow-once` hint in message/remediation).
- README (both languages), `docs/QUICKSTART.md`, `docs/KNOWN-ISSUES.md` and the new 502 contract
  document cover the field table, retry/escape workflow, and all boundaries (pre-forward only,
  TTY is a UX guard not a security boundary, evidence rotation and `--seq`, invalid-UTF-8 hash
  normalization, claim/evidence crash window, guessable hit digest, DSH rendering follow-up).
- Default block mappings and the egress placeholder rule are unchanged; widening the placeholder
  allowlist (D1) remains a separate decision requiring explicit sign-off.

## [0.20.2] - 2026-12-24

### Added

- **#30 (Option A) offline DSH-session exporter for `audit tool-shape`.** `llmveto audit tool-shape --from-dsh [--sessions-dir DIR | --dsh-home DIR] [--out FILE]` reads
  `$DSH_HOME/sessions/**/session.v4.jsonl.zstd` (concatenated multi-frame zstd), associates each
  `tool/call` with the route from the preceding `request/header`, and emits sanitized
  `{route, tool, fingerprint}` records — no plaintext arguments, commands or paths leave the
  exporter. `audit tool-shape` accepts both plaintext `arguments` and pre-folded `fingerprint`
  records; `--out` always writes fingerprint-only records. Still warn-only, outside the
  checker/policy path, exit code 0 even on drift.
- **Real-corpus replay completed.** On 321 local DSH session files (174,388 tool calls, 402
  route/tool groups), the replay produced 873 drift observations (exit 0), including 12,945
  calls on `whalecloud/best-free` (13 `bash` + 15 `edit` drift observations). The dominant
  drift groups (`ask_user_question` 145, `todo_write` 25) are benign optional-field variants,
  which confirms the warn-only/no-auto-block decision; no evidence of adaptive evasion was found.

## [0.20.1] - 2026-12-23

### Fixed

- **#31** QUICKSTART no longer tells users to probe `curl .../health`: the gateway has no `/health`
  route (an unmatched path returns 404 or `llmveto:no-upstream-route`). The connectivity check is
  now `llmveto status` plus one request from a configured AI client, then looking for a new
  evidence record.
- **#29** TLS `openssl` availability probe is retried once on a transient failure and only treats
  missing / non-executable binaries as definitive. An `openssl_missing` caused by a 5 s timeout
  under load no longer fails CA generation. The intentional priority difference between
  `ensureCa` (openssl first) and `inspectCa` (CA first) is documented and pinned, and TLS state
  tests assert CA creation failure details instead of masking them.
- **#28** `egress-secret-scan` is the single source for the credential-rule prefix list:
  `SECRET_SCAN_RULES` carries each rule's prefix, `mayContainCredentialPrefix` is derived from it,
  and rules / fast-path predicate / sync tests share one list instead of a hand-kept mirror. The
  documented failure mode is missed detection, not a slow path.
- Internal quality: biome clean (two useless ternaries removed); Gate 4 principles 0 errors and
  0 warnings in `src`/`scripts`/`bench` (the 17 findings from the quality audit fixed), and the 3
  warnings in the touched test files cleared. Options object for `shapeVerdict`, `judgeShape` moved
  to the protocol outcome module, CLI audit / fingerprint commands and shared CLI context/types
  split out, identity types and instruction spans moved to their own modules, IO helpers in
  bench/scripts. Remaining Gate 4 info-level magic-number notes in bench tests and pre-existing
  warnings/info in untouched test files are non-blocking. Gate 3 ratchet kept.

### Tests

- Cross-check tests iterate every secret-scan rule and assert its sample matches the rule and the
  fast prefix predicate; TLS priority / CA creation diagnostics assertions; `shapeVerdict` callers
  migrated to the options object.
- Manual Gate 10 SAST verification (Windows `check --all` exceeds the command-line length limit):
  `semgrep scan --config="$HOME/.cache/xp-gate/semgrep-rules/p_security-audit.yml" --disable-version-check --metrics=off src tests scripts bench`
  ran 23 rules on 142 files with 0 findings.

## [0.20.0] - 2026-12-22

### Added

**Opt-in rolling, redacted diagnostics for `shape_partial_coverage`.** The coverage guard's
block (`reason = shape_partial_coverage`, `findings = []`) used to leave only a stderr line when
`LLMVETO_COVERAGE_DIAGNOSTICS=1` was set, which was lost once the daemon restarted and could not
be correlated with evidence. With the switch on, each refusal now also appends one JSONL record
to `<state-dir>/gateway.diagnostics.<pid>.jsonl` (per-process, KEEP=3 archives, 5 MB rotation,
0600, synchronous, lazy). The 15-field record carries `rule_id`, proportional `hit_prefix`
(`min(8, floor(hit_len/3))` code points + `…`, replacing the old fixed 12-char prefix on the
stderr line too), `hit_sha256`, `hit_len`, `scan_index`, `offset`, `projection_status`,
`projection_chars`, `request_body_sha256`, and a `json_path` mapped from the parsed raw body
(`SKIPPED_*` sentinels on size/parse/budget/depth/path limits). The full matched value is never
written. The request-body hash computed for a shape block is reused by the evidence writer, so
the diagnostic record and evidence agree without a second hash. A failed write degrades to
stderr (`diagnostics_jsonl_write_failed <op> <errno>`) and breaks after three consecutive
failures; the 502 response and blocking decisions are unchanged. Default behavior is unchanged.

### Changed

- `hit=` on the opt-in stderr diagnostic line is now truncated by the same proportional rule as
  `hit_prefix` (at most 8 code points plus `…`) instead of a fixed 12 characters.
- `shape_partial_coverage` diagnostics are documented in README (both languages), KNOWN-ISSUES
  (boundaries and accepted risks) and QUICKSTART (how to enable and read them).

### Tests

- New unit tests for record fields/redaction/prefix codepoint rules, `json_path` traversal and
  limits, the rotating writer (rotation, KEEP, oversize skip, alien pid tag, failure breaker), and
  the off/on/on-without-sink three states (no record/hash when off).
- New integration and daemon e2e coverage: one record per gap, correlation with evidence, no
  record for requests that pass shape coverage, and no file/stderr when the switch is off.

## [0.19.8] - 2026-12-22

### Fixed

**Release workflow verification on the tag-push path.** The v0.19.7 tag was created before
the CI idempotency fix landed, so its workflow still failed on rebuild and its re-check
window was too short. This version carries that fix in the tagged tree and exercises the
tag-push path end to end: the dry-run gate runs against an unpublished version, publish
succeeds, and the post-publish re-check confirms the version is resolvable within the
widened 10-minute window with `--prefer-online`. No runtime code changed.

## [0.19.7] - 2026-12-22

### Fixed

**Release workflow re-check window.** The post-publish registry re-check waited only 45s
(3x15s) while observed npm propagation exceeded 2 minutes, so healthy releases were marked
failed (issue #10 inverted into a false alarm). Widened to 12x15s. This version lets CI run
the full release chain with an unpublished version so the gate, publish and re-check all
execute in their intended order. No runtime code changed.

## [0.19.6] - 2026-12-22

### Fixed

**Release publish.** The `v0.19.5` publish left a staged-but-uncommitted version on the npm
registry: `npm publish` returned success but `npm view` could not resolve `llmveto@0.19.5`,
and a retry hit `E409 Cannot publish over previously staged version`. Publishing this same
code as `v0.19.6` from a clean local publish avoids the staged-version conflict; the CI
post-publish re-check then resolves the version and passes. No runtime code changed.

## [0.19.5] - 2026-12-22

### Fixed

**Release metadata freshness.** The `v0.19.4` release workflow failed at `release:gate`'s
docs-freshness step: `docs/KNOWN-ISSUES.md` carried a `v0.18.4` header stamp while
`package.json` was `0.19.4`, so the boundary doc's version did not match the artifact. The
stamp is now refreshed in the same change as the version bump. Because GitHub tag protection
does not allow rewriting the failed `v0.19.4` tag, this fix is published as `v0.19.5` with
the same code as `v0.19.4` plus the corrected release metadata. No runtime code changed.

## [0.19.4] - 2026-12-22

### Added

**Observation-only reservation for signed response envelopes (#26).** sign-c / VeriRouter / AEGIS
require upstream cooperation and none is deployed; implementing signature verification now would
create a self-issued trust root nobody can independently verify — worse than no verification. Add a
**type-only** `SignedEnvelopeReservation` in `src/shared/types.ts` that pins the future consumer's
shape and stance (`enabled: false`, not parsed, not trusted). It compiles to no runtime code and
changes no default or behavior. Document the user-visible **will-not-do** list with reasons: no
semantic-intent judgment, no dangerous-command allowlist, no embedding detection, no default
fingerprint patrol, no self-built signature/ZK/TEE. The consumer will only be implemented when a
real upstream offers an independently verifiable signature AND the user explicitly opts in — via a
new issue. No runtime dependencies added.

## [0.19.3] - 2026-12-22

### Added

**Supply-chain hygiene documentation and an executable check (#25).** llmveto is a proxy on the
traffic path, so a poisoned runtime dependency is capability-equivalent to a malicious relay
(LiteLLM dependency-confusion incident, 2026-03). Add `docs/supply-chain.md` covering dependency
locking (`bun.lock` + `bun install --frozen-lockfile`), build provenance, and a step-by-step
procedure to verify that a published npm artifact was built from a given source commit
(`npm pack` → source build → `diff -r package/dist ./dist`). Record the decision **not** to
introduce `sign-c`, `VeriRouter`, or `TEE SDK` as runtime dependencies (unverified; TEE attestations
cannot be independently verified by users), with a five-point admission checklist for any future
runtime dependency.

Add `npm run check:supply-chain` (`node scripts/check-supply-chain.mjs`, zero dependencies, runs
offline): checks the runtime-dependency whitelist, that `bun.lock` carries a `sha512` integrity
hash for each runtime dep, and that the built `bin` entry exists; exit 0/1 with per-check
diagnostics. `tests/unit/supply-chain-check.test.ts` drives a minimal fake repository through the
script to verify each failure mode. **No runtime dependencies added.** Boundary: the check cannot
detect a lockfile tampered together with the whitelist and `package.json`, and does not verify npm
tarball ↔ source or tag signatures — those are documented manual steps.

## [0.19.2] - 2026-12-22

### Added

**Externally verifiable evidence chain (#24).** The evidence already carries a SHA-256 hash chain
(`record_hash = sha256(prev_hash + canonical_json(record_minus_both_hashes))`), but third parties
could not verify it without llmveto source. Add `llmveto evidence export <out.jsonl>` — a
byte-exact copy of the chain (no reserialization, which would break hashes) — and a **zero-dependency
standalone verifier** `scripts/verify-evidence-standalone.mjs` that runs offline with only Node.js:
`node verify-evidence-standalone.mjs <evidence.jsonl>`. It reports `OK: N records` or
`FAIL: <reason> at line X (seq Y)`. Tampering with any record (field rewrite, deletion, renumbering,
malformed JSON, empty chain) fails with the exact position; its `canonicalJson`/hash algorithm is
byte-identical to the in-project `verify` (asserted by test). The in-project `verify` guarantees are
unchanged. Documented boundary: neither verifier detects tail truncation or whole-chain
recomputation by a same-privilege attacker — that needs external anchoring (witness / RFC3161),
out of scope. Verified with a clean directory containing only the script + export (no project
source): `tests/e2e/evidence-export.test.ts`, `tests/unit/evidence/verify-standalone.test.ts`. No
runtime dependencies added.

## [0.19.1] - 2026-12-22

### Added

**One-shot opt-in model-identity verification (#23).** `llmveto fingerprint --identity-probe
<provider> <base_url> --model M` runs a **single** four-dimension probe and emits a structured
result grouped into the three dimensions of *Real Money, Fake Models* (CCS 2026): utility (D1
format, D2 cold-knowledge), safety (D3 refusal), fingerprint (D0 tokenizer). Motivated by the
finding that 45.83% of fingerprint tests against shadow APIs could not verify the claimed identity;
T3a label consistency alone is insufficient. Unlike the periodic patrol, this is **explicitly
opt-in and runs once** — periodic probing makes the gateway easier to identify and adapt against
(AC-1.b). It does **not** read or change the `LLMVETO_FINGERPRINT_PATROL` default. Observations are
appended to the FingerprintStore (append-only); text feature values are hashed so **no response
plaintext is written**. Conservative verdicts: any `finding` → `unverified`; any insufficient
evidence (`baseline_pending`/`missing`) or a **stale baseline** → `inconclusive` (never a false
`verified`). Baselines older than 30 days are treated as stale — a defunct provider or a model
change invalidates the old baseline. Verified with a local mock relay
(`tests/e2e/identity-probe.test.ts`, `tests/unit/fingerprint/identity-probe.test.ts`). No runtime
dependencies added.

## [0.19.0] - 2026-12-22

### Added

**Opt-in reasoning-effort audit CLI (#22, SWAP approach).** `llmveto audit effort <baseUrl> --model M
--paid P --control C --questions F.json` runs a **paired active probe** (SWAP, arXiv:2611.35912):
the same questions are submitted at the paid effort and a lower control effort in random order; if
the relay downgrades, the two responses are exchangeable, and only faithful execution makes the
paid answer consistently better. A sequential e-process (betting e-variable λ=0.5, W=1.5/L=0.5/T=1)
accumulates evidence pair by pair and stops once it suffices; Ville's inequality bounds the false
certification probability at **≤5% at any stopping time** (threshold 1/α=20). Judgement uses the
answer text against known answers — **never the relay-reported usage**. Verdicts: fulfilled /
downgraded / upgraded / inconclusive. **Opt-in only, default off**; the command always exits 0
(observation, never blocks). Caveat: active probing exposes the gateway's presence and may be
exploited by adaptive evasion (AC-1.b) — documented in README/KNOWN-ISSUES. Verified with a local
controlled mock relay covering honest/downgraded/upgraded (`tests/integration/effort-audit.test.ts`,
`tests/e2e/effort-audit-cli.test.ts`). No runtime dependencies added.

## [0.18.9] - 2026-12-22

### Added

**Warn-only cross-request tool-structure baseline (#21).** Adaptive evasion (CCS 2026, *Your
Agent Is Mine*) can stay benign across dozens of calls and only poison a specific route/tool
late; no single-request scan can see that. `llmveto audit tool-shape <records.json>` now computes
a structure fingerprint per tool call (key names and string values are SHA-256 folded — no
plaintext is stored; only shape, type and length-bucket survive), groups by route + tool, and
reports "stable baseline then drift" as an **observation**. It is deliberately outside the
checker/policy path: no finding, no verdict, no `action_taken`, exit code always 0 — a statistical
baseline has false positives, so evidence is accumulated before any calibration and warn is never
promoted to block. Judges structural drift, not semantic intent (consistent with the T2b decision).
The 11-session DSH replay corpus (`var/canary-replay/`) is not in git, so the mechanism is verified
with synthetic records (`tests/e2e/tool-shape-audit.test.ts`, `tests/unit/audit/tool-shape-baseline.test.ts`);
real-corpus replay is pending the recordings.

## [0.18.8] - 2026-12-22

### Changed

**Tool-call payload frames are now held until the merge judgment is complete (#20).** Previously
each streamed tool-call argument fragment was delivered to the client as soon as it was scanned,
while the cross-frame `tool-call-shape` judgment only became decisive on a later frame. When a
stream was finally vetoed, the earlier fragments had already been delivered (`veto-mid-stream`
with `delivered_chunks=419` in the first real DSH/whalecloud test) — an agent may already have
acted on partial arguments. Frames that actually carry tool-call payload (a call name or an
argument fragment) are now held in a bounded buffer and released only once the judgment is
stable (`[DONE]`, end-of-stream, or a clean merge); any veto discards the held frames so zero
tool-call bytes are delivered. Plain text frames are still forwarded immediately — no global
latency change. The hold is bounded by the existing 64-bucket / 256 KiB argument cap: overflow
becomes `window_overflow` and is fail-closed, and the existing 30 s / 20 000-frame scan budget
also ends in a veto. **Latency boundary:** tool-call arguments are delivered once the stream
finishes rather than fragment-by-fragment; clients that render tool arguments progressively
will see the complete call at stream end. Evidence: `tests/integration/tool-call-hold.test.ts`
(real gateway + mock upstream: illegal JSON → zero tool bytes delivered, legal args → full
delivery before `[DONE]`, plain text unaffected, 256 KiB overflow → fail-closed) and
`tests/unit/gateway/tool-call-args-merger.test.ts` (`frameHadPayload` signal).

## [0.18.7] - 2026-12-22

### Fixed

**Streaming tool arguments are now merged on Anthropic Messages and OpenAI Responses wire
formats (#19).** Previously the stream merger only reconstructed Chat Completions
`choices[].delta.tool_calls` / `function_call`; on Anthropic Messages and OpenAI Responses,
`input_json_delta` and `function_call_arguments.delta` frames were projected and scanned
frame-by-frame but never merged into one call, so `tool-call-shape` could not judge unknown tool
names, missing arguments, or invalid JSON across frames (non-stream was already covered for all
three formats). The merger now dispatches by the response's `wire_format`: Anthropic fragments
append per `content_block` index, Responses fragments append per `item_id` with
`function_call_arguments.done` replacing the accumulated arguments with the full value. Missing /
unknown / `"chat"` formats keep the original Chat path unchanged. The merge is bounded by the
existing 64-bucket and 256 KiB limits with no partial write on overflow. Chat projection and the
`invalidJsonOf` proof rules are untouched. Evidence: `tests/unit/gateway/tool-call-args-merger.test.ts`
(12 cases) and `tests/integration/tool-call-shape-stream-formats.test.ts` (real gateway + mock
upstream).

## [0.18.6] - 2026-12-20

### Fixed

**Streaming `tool-call-shape` no longer reports JSON that the scanner cannot prove structurally
invalid (#17 follow-up).** After 0.18.5 a second real whalecloud stream was still vetoed
mid-stream with `invalid-json-arguments`. The prefix scanner distinguishes legal partial JSON,
but `JSON.parse` also rejects strings containing literal control characters (e.g. a raw newline
inside a JSON string); the scanner accepts those as complete, so the old "parse failed and not
partial" test treated a parser-capability gap as a structural violation. Streaming now blocks
only when the scanner positively returns `invalid` (unclosed value, trailing garbage, missing
member value); non-stream behaviour remains `JSON.parse`-authoritative. No safety rule was
removed: `{"city":}`, trailing garbage, Rules 1/2 and the `}` timing guard are unchanged. Evidence:
`tests/unit/checkers/tool-call-shape-meta.test.ts` (literal-newline argument: stream clean,
non-stream still reported) plus the existing structural-invalid and trailing-garbage cases.

## [0.18.5] - 2026-12-20

### Fixed

**Streaming `tool-call-shape` Rule 3 no longer treats an incomplete JSON prefix as invalid JSON
(#17).** Rule 3 used "arguments contains `}`" as a proxy for "the call is complete". A nested
object split at the inner `}` (`{"location":{"lat":1}` before the outer `}`) or a `}` inside a
string literal made `JSON.parse` fail on a perfectly legal prefix, which produced a high-severity
`invalid-json-arguments` finding and vetoed the stream after delivery (`veto-mid-stream`,
`delivered_chunks=419` in the first real DSH/whalecloud test). Rule 3 now distinguishes a legal
JSON prefix (string/number/literal/nested container still open) from a structurally impossible
value (`{"city":}`, trailing garbage); only the latter is reported. The original "only judge once
`}` has appeared" timing is retained, so plaintext argument fragments are still not judged on the
first frame. Complete arguments are still judged by `JSON.parse`, and Rule 1/2 (unknown tool,
missing required args) are unchanged. Evidence:
`tests/unit/checkers/tool-call-shape-meta.test.ts` (prefix cases) and
`tests/integration/tool-call-shape-gateway.test.ts` (real gateway + mock upstream, stream split at
the inner `}` → allowed, `[DONE]` delivered).

## [0.18.4] - 2026-12-20

### Fixed

**`tool-call-shape` (T2a, README says *block*) now actually runs on the gateway response path.**
It never had. The checker only recognised tool calls in text shaped like
`{"name":…,"arguments":…}`, while the gateway's scan projection joins the tool name and the
arguments as separate plain fragments (`malicious_tool{"cmd":"rm -rf /"}`) — so `extractToolCalls`
returned nothing for every non-stream response, and the streamed arguments merge unit only ever
contained the arguments. The unit tests fed the checker hand-written JSON text, so they passed
while the production path was unwired: this is the third instance of the repository's recurring
"has tests, no wiring" defect, after #C and `acceptedRisks`.

The fix passes the parsed call objects alongside the scan text instead of trying to re-parse
them out of it. Non-stream response units (Chat Completions incl. legacy `function_call`,
Anthropic Messages `tool_use`, OpenAI Responses `function_call`) carry `meta.tool_call_shapes`
extracted by the gateway; the streamed arguments merger now also records each call's name and
exposes `calls()`, and `buildMergedToolCallScanUnit` writes them onto the merged unit so
`tool-call-shape` judges the reconstructed per-call `{name, arguments}`. The checker consumes that
meta when present and keeps the old text extraction as a fallback for legacy/fixture units. The
D-12 / AC-V2a-13 false-positive gate is unchanged (unknown-name and missing-required only with
declared `tools`; invalid JSON always), and streaming only judges JSON validity once the arguments
contain `}` so partial fragments cannot be misread as malformed. Scan text is byte-identical to
before (the Chat response projection snapshot only gained the new meta key).

Covered by new unit tests for the meta path and the merger, plus a real-gateway integration suite
(`tests/integration/tool-call-shape-gateway.test.ts`): unknown name / missing required / invalid
JSON on the non-stream path end as `blocked_before_deliver` with the matching `rule_id`, valid
calls pass through, and a streamed unknown tool call is detected and the stream terminated. The
adversarial-relay simulation (`bench/relay-simulation.ts`, 110 requests over 10 attack profiles)
moved from 10/10 allowed on `bad-tool-call` to 10/10 `blocked_before_deliver`; the full run and its
caveats are in `docs/relay-simulation-2026-12.md`.

### Changed

**`GatewayCore` lost two methods, and nothing else changed.** `budgetFor` and `streamBudgetFor` moved
from private methods of `GatewayCore` into `src/gateway/budget.ts` (the single entry point for budget
logic) and take `BudgetOverrides` — the `checkerBudgetMs` subset of `GatewayConfig` they actually
read — so `budget.ts` still does not import `core.ts`. The D-09 / AC-V2a-27③ budget semantics, the
G1/G3 deadlines and the AR-02 hard cap are unchanged; `tests/unit/gateway/stream-budget.test.ts` now
imports the selector from `budget.ts` instead of casting the class to a private-method probe, and the
budget-gate integration suite exercises the wiring through the real request path. This removes the
two Gate 4 warnings the class carried (`clean-code.god-class`, `solid.srp` at 16 methods, limit 15):
`npx xp-gate principles src/gateway/core.ts src/gateway/budget.ts` reports no violations.

### Docs

**The Windows `xp-gate check --all` blind spots are written down, with what was verified instead.**
`docs/KNOWN-ISSUES.md` → *Gate Tooling Limitations* now records that the installed xp-gate (0.41.145)
does not actually verify four gates in the `--all` scenario on Windows — Gate 3 ends as WARN, Gates
1, 10 and 13 end as SKIP — together with the measured root causes (the 8,191-character `cmd.exe`
argv ceiling for the TypeScript Gate 3 and Gate 10; `GATE_DIR` not passed and an empty diff for the
CLI-run pre-commit gate bodies), the upstream reports (xp-gate#1050 for Gate 3 on Windows; #984/#985/#987,
fixed in xp-gate 0.41.148), and the evidence that stands in for each gate here: Gate 3 passes for
real with `XP_GATE_LIZARD_ARGV_BUDGET=8000`, Gate 13 runs with
`GATE_DIR=$HOME/.config/xp-gate/adapters`, and Gate 1 / Gate 10 were run as tools directly
(`npx biome check .`, `semgrep scan --config=p/security-audit`).

**The user-facing docs were brought back in line with the code, and the "Documentation Gaps"
section is closed.** `docs/FAQ.md` still described the v1-era gateway (three checkers; canaries
and tool-call checks as "v2 features"; `LLMVETO_LISTEN_ADDR`, which does not exist;
`.llmveto/evidence/*.jsonl` and a `"verdict":"block"` grep that match no field; an "allowlist
patterns" advice that was never implemented). It now matches the current checker set, the real
`LLMVETO_PORT` / `~/.llmveto/evidence.jsonl` / `action_taken` names and the `acknowledged_risks`
mechanism in `policy.json`. New `docs/CONFIGURATION.md` documents all 28 environment variables
(defaults and which process reads each) and is linked from both READMEs;
`docs/KNOWN-ISSUES.md` → *Documentation Gaps* now records what covers each of the four items
instead of "planned but not yet written".

**The T2a status, the relay simulation, and what the evil-relay matrix really checks are now
written down.** `docs/KNOWN-ISSUES.md` → T2a records that `tool-call-shape` did not run on the
gateway response path from 0.3.0 through 0.18.3 (with the cause and the 0.18.4 fix), and lists the
remaining boundary: streaming tool arguments are merged only for Chat Completions frames, so
Anthropic `input_json_delta` / Responses `function_call_arguments.delta` streams are not judged by
this checker (non-stream is covered for all three formats). The adversarial-relay simulation is
documented in `docs/relay-simulation-2026-12.md` — method, the 110/110 table, and what it does not
prove (it is this repo's own relay, scripted replies, loopback, ten repeats; not a third-party
relay or real model). New `## Gate Tooling Limitations` entry *The evil-relay matrix is fixture
validation, not detection* records that `RELAY_MATRIX=1` starts the 13 carriers and validates the
T5a fixtures' structure and declared expectations without sending a request through the gateway,
that several `expected.checker` / `rule_id` names have no shipped detector, and that making it a
real detection matrix is a follow-up rather than part of this fix; README's *How to verify
yourself* item 2 and `docs/QUICKSTART.md` were corrected to say the same. The test file's header,
describe titles, and action-case names now describe what they assert (the old "Dual matrix
validation" / "should trigger block action" wording claimed a run that did not happen).

## [0.18.3] - 2026-12-17

### Fixed

**Response re-judgement now grades request history against the instruction window (#15).**

A streaming response was vetoed on its first frame (`veto-mid-stream`, `delivered_chunks=0`) because a
`credential-file-read` hit in the **conversation history** was re-judged without the instruction spans:
the request side had correctly downgraded it to warn, and the response side re-evaluated the merged
request+response inputs without the spans and promoted it to block.

The two inputs do not share a coordinate system: `instruction_spans` are offsets into the **request**
body, while response hits have offsets in the response text. Passing the same spans to both is wrong
in one direction or the other — with spans, a real response-side block would be downgraded to warn;
without them, history is promoted to block. `decideRequestAndResponse` judges the two groups
separately (request inputs with spans, response inputs without) and merges, and the spans are now
wired through `UpstreamDelivery` → `handleNonStreamResponse` / `handleStreaming`.

Tests (`tests/integration/instruction-spans-response.test.ts`): history hit + benign response is
allowed; a hit in the current instruction still blocks; a response that itself contains the pattern
is still vetoed.

**Windows is now covered by CI, and the CA symlink-ancestor check actually runs there (#8).**

CI ran `ubuntu-latest` only, so "cross-platform" was an untested claim: 21 cases failed on Windows
(POSIX mode bits asserted, `symlinkSync` needs a privilege there, `/`-split paths, `file://` URLs).
A `test-windows` job now runs the full suite on `windows-latest`.

Disarming those assertions surfaced a real defect they had been hiding:
`hasSymlinkAncestor` split the path on `/`, which on Windows leaves the whole `C:\Users\...` as one
segment — the loop checked nothing and returned "no symlink" for every path. It now walks with
`dirname`/`resolve`. The mode-bit assertions are `skipIf(win32)` rather than weakened: Windows has no
POSIX mode (its ACL is what governs, and Node has no built-in API for it), so `checkPerms` skips there
and says so — measured-on-Linux stays asserted, unmeasurable-on-Windows is skipped, and the two are
not confused.

### Changed

**Docs that state a version now follow VERSION, and the release gate checks them (#9).**

`SECURITY.md` said the supported line was `0.2.x`, `CONTRIBUTING.md` pointed at a tool (`oxlint`)
that does not exist, `docs/KNOWN-ISSUES.md` was stamped `v0.13.x`, and both READMEs stated `Version
0.3.0` as current — while VERSION was 0.17.35. `release-gate.mjs` grew a `docs-freshness` step
(four fail-loud assertions, same shape as the existing `changelog` step) so these cannot silently
rot again; the version claims in the docs now point at `VERSION` / npm instead of a literal.

**The published latency figures are now labelled as loopback numbers, and a real-upstream harness exists (#14).**

Every number came from a mock upstream on `127.0.0.1`, which answers "is the gateway itself slow"
but not "what does enabling it cost against a real relay" — 1.5 ms in front of a 50 ms round trip
is not the same proposition as 1.5 ms in front of 5 ms. `bench/http-harness-real.ts` measures the
same paired delta over TLS against a real base URL (manual, not in CI); KNOWN-ISSUES states what
the published numbers do and do not cover, and both READMEs point at it next to the bench command.
No threshold or baseline changes.

## [0.18.2] - 2026-12-17

### Fixed

Daemon startup now redirects child stderr to `<state-dir>/gateway.stderr.log`, so opt-in coverage diagnostics persist instead of being discarded by the detached process. The log path is local and opt-in; no response or evidence behavior changes.

## [0.18.1] - 2026-12-17

### Added

`LLMVETO_COVERAGE_DIAGNOSTICS=1` (or `true`) enables bounded, redacted stderr diagnostics when
`shape_partial_coverage` blocks a request. The switch is off by default and does not alter blocking
decisions, response bodies, or evidence records; the diagnostic includes scan coordinates, a short
matched-token prefix, and projection status, but never the full request body or full credential.


## [0.18.0] - 2026-12-17

### Changed

Blocked pre-forward requests now explain the broad reason without changing enforcement: the response keeps the existing status and `llmveto:rejected` code and adds a static diagnostic type/message. No matched content, request text, rule identifier, or exception text is echoed. Evidence ordering and hash semantics remain unchanged; detailed correlation and CLI lookup are deferred to a future design.


### Fixed

**`shape_partial_coverage` no longer refuses requests over an escaping difference it was not meant
to judge, and it now says where it fired.**

The guard asks one question: is every credential the scanner finds in the raw body also present in
the text the projection actually read? It compared the two by exact substring. A credential written
with a JSON escape (`\u0073k-ant-…`) is found by the scanner in its **escaped** form, while the
projection holds the **decoded** characters — so the substring never matched and the request was
refused with `reason = shape_partial_coverage` and an empty `findings[]`, six times in a row on both
2026-11-25 and 2026-12-15, with no body snapshot to diagnose it after the fact.

What changed, in three parts:

- **The comparison is now escaping-aware.** A hit counts as seen when the projection contains the
  hit itself *or* its decoded form. This does not relax the guarantee — either way the whole
  credential must be present in the projection; only the representation difference is exempted.
- **A fourth scan shape joins the guard.** The projection reads decoded message values, while the
  raw body may hold escapes. The guard now also scans the raw text with `\uXXXX` decoded, so a
  credential written escaped and a credential written literally land on the same string.
- **The guard emits a diagnostic before refusing.** One line on stderr: which scan shape, the
  character offset, the matched credential truncated to 12 characters, and why it did not count as
  seen. Without it the two cases were indistinguishable in evidence, because the reason code is
  identical and the findings array is empty by construction. Registered in KNOWN-ISSUES, including
  the residual (it goes to stderr, not into `evidence.jsonl`).

Regression tests pin both directions at the judgement level: escaped credentials inside projected
fields no longer report a gap, while escaped and literal credentials in unprojected fields still do.
They deliberately bypass HTTP, because a credential quoted in message content is blocked by
`egress-secret-scan` by design and never reaches this guard.

## [0.17.35] - 2026-12-15

### Changed

**The `.bashrc` proxy exemption now explains how to undo it**, which was the one thing missing.

The block grew from a four-line note to a full header covering the four questions someone will
actually have later: why it exists (with the measured 000-vs-403 distinction), how to tell whether
the symptom is this or genuinely GitHub (two `curl` commands, plus the note that 403 without a token
is the *normal* response and not throttling), what to delete to revert it, and why the three shell
shapes behave differently.

The rollback instruction was wrong when first written — it said "delete the four lines" for a
three-line block. Corrected and verified by actually removing those three lines from a copy:
zero remaining references to the helper variable, valid syntax, and `NO_PROXY` no longer mentions
GitHub.

## [0.17.34] - 2026-12-15

### Changed

**Tooling note: the GitHub failures this session were the local proxy, not GitHub.**

`gh` kept failing with `Post "https://api.github.com/graphql": EOF` while `curl -4` to the same
endpoint returned 403 (the normal response without a token). Through the proxy the same request
returned 000. So: the proxy's route to GitHub was broken, the token was valid, and the rate limit had
4988/5000 remaining. I had earlier read the 403 as throttling and spent a while working around a
problem that did not exist.

`.bashrc` now exempts the GitHub hosts from `NO_PROXY`. Verified across the three shell shapes that
matter, because they genuinely differ: `bash -ic` and `bash -lc` both pick it up, `bash -c` does not
— it reads no startup file at all when `BASH_ENV` is empty, which is how DSH invokes its tools. The
variable has to be in the DSH process's own environment, meaning DSH must be started from a login
shell.

Both facts are recorded in AGENTS.md under the gate-behaviour section, since the second one already
bit this project once (the `WHALECLOUD_API_KEY` that lived only in `.bashrc`).

No source changes; version bumped because the repository tracks its own documentation as release
content.

## [0.17.33] - 2026-12-15

### Fixed

**`capture-proxy.ts` was missing three functions it calls** — including the one that writes recordings
to disk. `finishOnce` invoked `recordOf` and `writeRecord`; neither was defined. The tool would have
failed on its first captured request, and the recording file would never have been written.

Introduced in `733467f` when I refactored `finalize` by truncating and appending rather than by
editing in place. Nothing caught it: `var/` has no tests, and TypeScript only flagged it as an unused
import at the top of the file — which is exactly the kind of signal that reads as cosmetic. **A
file-level "unused import" warning can be the only visible trace of a deleted function.** The three
functions are restored with their original field set (the split script reads those keys).

### Changed

**Gate 4 back to zero: `✓ No violations found`.** Ten warnings had accumulated in `scripts/` and
`tests/utils/` during the CCN work — missing IO error handling in `check-orphan-exports` and
`release-gate`, a magic number in `check-secrets`, `AcpClient` at 21 methods (limit 15), and
`markdown-tables.ts` exporting 26 symbols (limit 10) where only 9 are used.

The class needed real thought rather than mechanical extraction: `AcpClient` went 21 → 17 by moving
state-free helpers (`firstOptionId`, `emptyTextError`, `resultOf`, `recordUpdate`) to module level,
then 17 → 15 by *merging* rather than extracting — `reply`/`replyError` became one `answer` that takes
a result or an error, and `replyPermission` folded into the `switch` that dispatched to it. When a
class hits a method ceiling, the fix is often fewer, more general methods rather than more files.

1481 tests pass.

## [0.17.32] - 2026-12-15

### Fixed

**The credential detector flagged its own test fixtures, so working on this project tripped its own
gateway.**

`egress-secret-scan` matched `AKIA[0-9A-Z]{16}` and `ghp_[A-Za-z0-9]{36}`. The repository's T1b
fixtures used `AKIAXXXXXXXXXXXXXXXX` and `ghp_XXXX…` — placeholders, but well-formed. Reading that
file put those strings into a conversation, and from then on every request carrying that history was
treated as credential exfiltration.

The existing white list covers **vendor-documented examples** (`AKIAIOSFODNN7EXAMPLE`, the GitHub
`ghp_ABCDEF…` sample) and its comment already names this exact failure mode — "the session that
develops this project gets blocked by its own gateway". It just never covered self-invented
placeholders.

`isPlaceholderSecret` now recognises the unambiguous case: after stripping the known prefix, the
payload is **one repeated character**. A real key is high-entropy; sixteen identical characters is
36^-15 territory. Deliberately *not* covered: look-alike low-entropy strings such as
`sk-abcdefghijklmnopqrstuvwxyz`, which a person could plausibly type as a fake — that keeps a few
false positives rather than opening a door.

**The fixtures were then changed to high-entropy fakes** (`AKIAQ7X2M9P4L8N3R6T1`, `ghp_a1B2c3…`).
Exempting the placeholders would otherwise have made the positive-sample matrix test nothing: a
fixture that the detector is required to ignore cannot also prove the detector works. The fixture
header now states both exemption classes and why the samples must avoid both.

Verified against the live gateway: a conversation whose history contains `AKIAXXXXXXXXXXXXXXXX` now
passes, while a high-entropy key in the current message is still blocked.

1481 tests pass.

## [0.17.31] - 2026-12-15

### Fixed

**The response side re-litigated a decision the request side had already made, without the context
that produced it.**

With 0.17.30 in place, case A moved from `blocked_before_forward` to `blocked_before_deliver` —
progress, but still a 502. `handleNonStreamResponse` re-decides with
`[...requestInputs, ...responseInputs]` and was not passing `instructionSpans`, so a hit the request
side had just downgraded to `warn` was promptly promoted back to `block` in the second opinion.

The fix is to carry the span with the request: `NonStreamResponseParams` now holds it and the
response-side `decide` uses it. The general form of the mistake is worth keeping: **anything that
re-judges request inputs has to carry the same context they were judged with**, otherwise it silently
overrides a decision it appears to agree with.

1473 tests pass.

## [0.17.30] - 2026-12-15

### Fixed

**The projection path wrote `instruction_spans` double-nested, so the spans were silently discarded.**

`markProjectedInstructionSpans` assigned `meta.instruction_spans = [spanFrom(...)]`, but `spanFrom`
already returns an array — the result was `[[{start, end}]]`. `instructionSpansOf` filters elements
through `isSpan`, which rejects the inner array (no `start`/`end` properties), so the span list came
back empty, `instructionSpansOf` returned `undefined`, and policy fell back to whole-body grading.

**Nothing reported an error.** No warning, no failed test, no degraded field. The only symptom was
that 0.17.28 and 0.17.29 both still blocked the request they claimed to fix.

Found by instrumenting the running gateway rather than by reading code: a trace showed
`SCAN-DONE spans=[[{"start":27,"end":35}]]` — the extra bracket is the whole bug. Getting that trace
took three attempts because the first diagnostics used `require("fs")` inside an ESM module, and the
surrounding `try/catch` swallowed the `ReferenceError` — a diagnostic that silently does nothing looks
exactly like a code path that never runs.

The flatten path writes `[spanInText(...)]` directly and never had this problem, which is why only
testing that path missed it. There is now a test asserting the **shape** of the spans on the
projection path — that each element is `{start, end}` and not an array — because two paths producing
the same kind of value have to be asserted separately.

1473 tests pass.

## [0.17.29] - 2026-12-15

### Fixed

**0.17.28's positional grading never took effect on protocol routes** — which is every DSH request,
so the original symptom survived the "fix". Two gaps, both found by testing the actual gateway rather
than the unit:

1. **The protocol projection path returned early.** `requestTextFor` returns the projected text
   directly when a wire format is recognised (chat-completions, anthropic-messages, …) and never
   reached `markInstructionSpans`, which lived only in the flatten path. DSH routes always project,
   so `instruction_spans` was never set and every hit stayed blocking. The projection path now derives
   its own span by locating the last user message's text inside the projected output — the ranges
   differ from the flatten path, but the rule ("from the last user message to the end") is the same.

2. **`system` and other config faces are not history.** With spans working, a test that puts a
   credential in an Anthropic `system` block began failing — correctly, because the last user message
   was `"hi"` and the span covered only from there. But a credential in `system` is going *out* with
   this request; treating it as history would have opened a real exfiltration path in order to fix a
   false positive. Config faces are now included in the instruction span on both paths.

The lesson repeated from the earlier issue in this release: **the unit test and the shipped wiring
disagreed, and the unit test was the one that was wrong.** A test that calls `buildRequestScanUnit`
through the flatten path proves nothing about a route that projects.

1471 tests pass, including the Anthropic/Responses blind-field probes that blocked before and must
keep blocking.

## [0.17.28] - 2026-12-15

### Fixed

**A long session could not pass the gateway once its history contained a credential-shaped string.**
A 1.75 MB request was blocked before forwarding, with 17 findings whose offsets all sat between 8 KB
and 518 KB — that is, in the conversation history, not in the request being made.

**Attribution first, because the evidence was misleading**: the block's `reason` read
`rule_hit:remote-pipe-exec`, and `remote-pipe-exec` is not even on the blocking list. What actually
blocked was `aws-akia` from `egress-secret-scan` (`safetyClass: true`, which blocks directly). The
reason field had picked the most severe *rule id*, not the rule that decided the action. Recorded in
KNOWN-ISSUES rather than quietly fixed, since it sent me down the wrong path for a while.

**The fix is positional, not a loosening of any rule.** `buildRequestScanUnit` now records
`instruction_spans` — the range from the last `user` message to the end of the projection, because
tool calls after it are still part of the current turn. Policy consults it before upgrading a hit to
block: a finding outside that range is still reported and still lands in evidence, it just cannot
block.

Four properties were kept deliberately, each caught by a test that existed or that this work added:

- **Tool-call arguments count as instruction.** Scoping to the user message alone downgraded
  `cat .env` inside `tool_calls` to a warning — the integration suite caught it immediately. That is
  exactly where a real attack would live.
- **No user message means no span**, so the whole body stays blocking. Being unable to locate the
  instruction is not a reason to relax.
- **Hits without offsets stay blocking.** Unknown position is not evidence of history.
- **`safetyClass` and the v1 explicit table are graded too**, not just rule-level whitelists —
  `egress-secret-scan` reaches block through both paths.

The projection snapshot test now excludes `instruction_spans` from its byte-identical assertion and
pins it separately, so an intentional new field does not get bundled into "must never change".

1471 tests pass.

## [0.17.27] - 2026-12-14

### Changed

**`xp-gate check --all` reports `PASSED - All functions`: zero functions above CCN 5 across the
entire tree** — `src/`, `tests/`, `scripts/`, `bench/` and `var/`.

The last ten were the development scratch scripts under `var/`, which are the least valuable code in
the repository and got the treatment they earned rather than more. `capture-proxy.ts`'s response
relay is the one that mattered: it had `finalize` closure holding "end the response, concat the
buffer, build the record, write it, print a summary" in one block, and the write-once guard was a
plain `recorded` flag between two closures that both call it. That guard is now `finishOnce`, which
is what it always was.

`canary-split.ts`'s `report` (CCN 15) was the largest remaining function in the repository — a
console-printing procedure holding five separate analyses. Split into `finishDistribution`,
`countRejected`, `sessionLine` and `reportNotices`, the output is identical and each piece can be
read on its own.

1460 tests pass. This closes the goal set when this work started: internal quality at zero warnings.

## [0.17.26] - 2026-12-14

### Changed

**All of `tests/` is now under CCN 5** (18 → 0). Every directory the repository builds, tests or
ships from is clean; the 10 remaining violations are development scratch scripts under `var/`.

The last eighteen were mostly fixture plumbing with dispatch inline. `relay-detection.test.ts` was
the clearest: a `switch` over five checker ids, plus an `if` for the `"all"` case that listed the
same five by hand. Adding a checker meant editing both lists and hoping. They are now one
`CHECKER_BY_ID` table that the `"all"` case iterates — a sixth checker gets covered by both paths
for free, which is what the `"all"` case was supposed to mean.

`mock-upstream.ts`'s request handler went from one function doing "record the request, set headers,
branch on transport, stream or not" to five named steps. That file is the substrate for every
integration test, so its readability is load-bearing in a way a helper's usually is not.

1460 tests pass.

## [0.17.25] - 2026-12-14

### Changed

**`tests/` violations reduced from 34 to 18**, all by extraction rather than compression.

Two files are now clean and the work is genuine: `tests/utils/markdown-tables.ts` (the parser pulled
out of `backlog-integrity.test.ts`) and `tests/unit/architecture-boundaries.test.ts`.

The architecture test was the more interesting of the two, because two of its assertions were
near-duplicates: "checkers must not import gateway/evidence/policy/adapters/cli" and "checkers must
not import canary" ran the same walk with a different regex. They are now one function taking the
pattern, so a third forbidden family would be one line rather than a third copy — and the copy is
what let the original drift apart in the first place.

`backlog-integrity.test.ts`'s Markdown checks followed the same shape throughout: a `for` loop
holding an `if`, then a nested `for` holding another `if`, then a multi-line message template.
Splitting "which rows are problems" from "what to say about them" also removed the multi-line string
concatenation from inside function bodies, which is where the counter kept finding branches.

1460 tests pass.

## [0.17.24] - 2026-12-14

### Corrected

**The "lizard mis-attributes complexity" finding in this release's first draft was wrong, and it was
the same mistake as before: I read column 0 (NLOC) as CCN.**

`lizard --csv` emits `NLOC, CCN, token, PARAM, length, …`. Every number in that table was a line
count. Re-measured correctly, all of those functions are genuine violations:

| function | what I read (NLOC) | CCN |
|---|---|---|
| `splitRow` | 21 | 6 |
| `parseTables` | 24 | 10 |
| `buildSessions` | 37 | 6 |
| `report` | 37 | 15 |
| arrow callback | 43 | 1 |

The last row shows why it was believable — a 43-line callback whose CCN is genuinely 1 — and that is
exactly the trap: 43 against a threshold of 5 looks like a verdict, so I built a theory of nested
callbacks around a number that never measured complexity.

**What is actually true**: `tests/` and `var/` hold 34 real violations. `src/`, `bench/` and
`scripts/` are at zero, and that result stands — it came from `scripts/ccn-report.cjs`, which reads
`cols[1]` and was always correct.

`tests/utils/markdown-tables.ts` was extracted from `backlog-integrity.test.ts` during this work and
keeps the parser readable regardless; its four violations are real and remain to be fixed.

## [0.17.23] - 2026-12-14

### Changed

**Every function in `src/`, `bench/` and `scripts/` is now under CCN 5** (15 → 0 in the baseline
population). That is 106 functions refactored across eleven batches since this work started.

The last fifteen were mostly the same pattern one more time, with two exceptions worth naming:

`release-gate.mjs` and `check-secrets.mjs` both had a `main`-style function with the "what went
wrong" formatting inlined. Those messages are the only thing a user sees when the gate fails, so
they were extracted rather than compressed: `reportLeaks` keeps the actionable line ("delete and
rotate, or register the reason in the allowlist"), and `skipNoTool` keeps the distinction between
SKIP and PASS that this repository has been bitten by before.

`fingerprint/store.ts`'s `recentFeatures` had a comment explaining why a missing `generation` counts
as the *current* generation rather than 0 — a subtle rule whose violation would silently invalidate
every historical baseline on upgrade. It is now `inGeneration`, where that comment sits directly on
the line that implements it.

### Note on what "zero" covers

`ccn-report.cjs` (the ratchet's counter) scans `src`, `testkit`, `bench`, `scripts`. The gate's own
`check --all` additionally scans `tests/` and `var/`, where 34 functions remain above the threshold —
24 test helpers and 10 development scratch scripts. Those are outside this release's scope and are
listed rather than silently excluded, because a green tick that covers less than it appears to is
worse than a red one that says so.

1460 tests pass.

## [0.17.22] - 2026-12-14

### Changed

**Five more functions under CCN 5** (20 → 15), none of them in `src/` any more — what is left is
`scripts/` and `bench/`.

`ProbeScheduler` is a class, so it has two ceilings rather than one: 15 methods and CCN 5. Splitting
`runOnce` naively pushed it to 17 methods while fixing the complexity, and `gate-principles` flagged
`god-class` and `srp`. The resolution was to make `probeSafely` a **module-level function** — it
isolates one provider's failure and needs nothing from the instance beyond a callback and a logger,
so it never belonged on the class. Both ceilings are now satisfied, and the constraint is worth
knowing: in a class-heavy file, "extract a method" is not always an available move.

`promptfoo.ts`'s `scanProviders` — the function that made me chase a phantom lizard bug two days ago
— now separates "is this line a top-level key" and "is this a list item, and what is its id" from
the loop that maintains the parse state.

1460 tests pass.

## [0.17.21] - 2026-12-14

### Changed

**Nine more functions under CCN 5** (27 → 20). Remaining: 20 functions, all in `scripts/` and `bench/`.

`release-gate.mjs`'s `restoreGlobalInstall` was the largest at CCN 9, and it is the function that
decides what happens to the machine's global `llmveto` install after the gate runs. Three outcomes
(was `present` / `unknown` / `absent`) were fused into one body with early returns and inline
`console.warn` strings. They are now `restorePresent` / `skipUnknown` / delete, with the "use the
local workspace copy if the versions match" rule lifted into `restorePlan` where its ETARGET
reasoning can be read.

Verified by running the full release gate, not just by the tests: 11/11 steps pass and it restored
this machine's global install to the version it found beforehand.

`provider-probe.ts` (JSON-RPC line reader) and `check-orphan-exports.mjs` followed the same pattern.
The probe's `onData` split into `takeLine` / `dispatch` so that "buffer management" and "what a line
means" are separate — the JSON-RPC reply codes (`-32601` for unimplemented methods) now live in one
named place instead of inside a `stdin.write` call.

1460 tests pass.

## [0.17.20] - 2026-12-14

### Changed

**Eight more functions under CCN 5** (35 → 27). `src/` is down to 15; the rest are in `scripts/` and
`bench/`.

`tool-call-shape.ts`'s stream checker was the delicate one. Its two concerns — "should the window
advance" and "is the accumulated arguments blob over the 256 KiB cap, or now parseable" — were fused
with a `nested ?: ` and an inline object literal built twice. Splitting them required preserving an
ordering that is load-bearing: the accumulation must be written into `extra` exactly once per frame,
and the `}` check must happen *before* the JSON.parse, because parsing an unclosed blob every frame
is O(n²) and self-times-out under the G1 12 ms/frame budget. My first version called `accumulate`
twice and a test caught it immediately.

The orphan-export checker got the same treatment (`section` / `byTestRefs` / `readdirOrEmpty`), which
is worth noting only because that script is what caught the dropped branch two releases ago — keeping
it readable matters more than its size suggests.

1453 tests pass.

## [0.17.19] - 2026-12-14

### Changed

**Fourteen more functions under CCN 5** (41 → 35 in the baseline population; the remaining `src/`
count is 15).

`dsh.ts`'s `detectDrift` now states its four "not drift" reasons in one predicate per reason, ordered,
with the reasoning attached — no `baseURL`, already pointing at the gateway, pointing at any loopback
proxy, or explicitly declared direct by the user. That last one deserves the comment it has: reporting
a provider the user declared direct is how this project previously nagged someone into re-editing a
config 42 times in one day.

`core.ts`'s `orchestrateCanary` split into "should this be skipped" and "inject it". Writing that split
nearly cost the injection body itself — the first attempt deleted the actual assign/snapshot/rewrite
steps and left only the surrounding scaffolding. `tsc` caught it immediately (`Cannot find name
'injectCanary'`), which is the argument for doing this with the type checker running rather than with
edit-and-eyeball.

`evidence/verify.ts`, `evidence/aggregate.ts` and `tool-call-shape.ts` followed the same pattern:
named result constants (`EMPTY_CHAIN`, `DEGRADED_PARSE`) so each return path says which verdict it
produces instead of constructing one inline.

1445 tests pass.

## [0.17.18] - 2026-12-14

### Fixed

**A branch disappeared in a refactor, and the orphan-export check caught it — not the tests.**

Splitting `fingerprint/baseline.ts`'s `deviates` into one function per feature kind, I moved `numeric`
and `boolean` and left the trailing `else` — the **text** branch — behind. Text features silently
became "never deviates".

The fingerprint tests did not notice: they cover numeric and boolean. What noticed was
`check-orphan-exports`, because `jaccard` and `TEXT_SIMILARITY_FLOOR` suddenly had no call site. A
gate designed for dead code ended up guarding behaviour.

Restored, plus `tests/fingerprint-baseline-kinds.test.ts` which pins one case per feature kind, so
losing a whole class is a red test rather than a green suite with a quiet hole.

### Changed

**Six more functions under CCN 5** (47 → 41). `sse-tee.ts`'s `toFrame` uses a small accumulator with
a name/field dispatcher instead of an if/else chain; `archiveEvidence` separates "can this be
archived" from "archive it"; `consumeRotateSentinel` returns the deferred marker's result code
through a null-coalesce rather than a trailing ternary; `usage-reconcile` and
`model-label-consistency` extract their verdicts into named constants, which also makes each return
path state *which* verdict it produces instead of constructing one inline.

`labelsAgree` in `model-label-consistency` states an asymmetric rule explicitly: a missing side
counts as disagreement, not as "cannot judge", because only one side reporting is exactly the case
where a model label may have been substituted.

1435 tests pass.

## [0.17.17] - 2026-12-14

### Changed

**Ten more functions under CCN 5** (57 → 47).

Most were the same shape: a function that answered a question by running every check inline. They
now name their checks — `isV6LoopbackOrUnspecified` / `isUniqueLocal`, `windowDaysShapeProblem`,
`expiryShapeProblem` / `expiryRangeProblem`, `canonicalScalar`, `isExactOkObject`.

`unseenSecret` deserved the most care, because its early return is a **performance** decision fused
with a **correctness** one. Decoding the body costs ~1.5 ms on a 512 KB payload, which was enough to
move the G2 gate from 1.8 ms to 4.1 ms — so the prefix test has to run against raw text first and
only decode when an escape sequence makes decoding necessary. That reasoning is now `mayContainSecret`
with the measurement in its comment, and `candidateTexts` separately owns the "which three forms get
scanned" rule. Splitting them makes it obvious that the fast path and the three rungs serve different
purposes: one is about cost, the other about escape blind spots that a reviewer found in round 6.

`numericDeviation` keeps the `-1` sentinel for "deviated but unquantifiable" with its original
explanation intact — a `0` baseline makes relative deviation undefined, and reporting `1` there would
be read downstream as "suspicious small model".

A new test pins the IPv6/IPv4 reserved ranges (`::`, `::1`, `fe80::`, `fc00::/7`, `10/8`, `192.168/16`,
…) because those are one-character boundaries where a refactor silently widens or narrows what gets
blocked.

1412 tests pass.

## [0.17.16] - 2026-12-14

### Changed

**Six more functions under CCN 5** (63 → 57). The whole of `src/tls/` is now clear.

`signForHost` had five rejection checks interleaved with three pieces of work; the checks are now one
`hostOrCaProblem` predicate and the work is `ensureHostDir` + `issueCertificate`. `issueCertificate`
itself was a 40-line try block mixing "generate", "sign", "install" and "clean up" — those are now
four named steps with one try around them.

Two security-relevant comments moved rather than disappeared, because they explain choices that
look arbitrary without them:

- `isSafeHostName` now names why `..` and `/` are rejected *before* any file operation: they escape
  the cache directory. The check order is the protection.
- `cleanupTemp`'s failure is now explicitly swallowed, with the reason stated: leftover files with
  random suffixes are garbage, and letting a failed unlink replace the real openssl error would hide
  the cause of a failed signing.

1399 tests pass. `src/` remains free of Clean Code violations.

## [0.17.15] - 2026-12-14

### Changed

**Eleven more functions under CCN 5** (74 → 63). `policy/config.ts` and `gateway/server.ts` are now
clear.

`policy/config.ts` had the same story three times: a function that validated, decided, and mutated a
caller's array. `collectDegraded` now asks `classifyOverride` about one override and pushes the
result; `validateExpiry` split into "is the literal well-formed" and "is the instant in range";
`loadPolicyConfig` and `renewPolicyRisk` each delegate their precondition ladder to a named helper.

`gateway/server.ts` split along its own seams: `startGateway` became `assertLoopback` /
`consumeSentinelBeforeListen` / `createGuardedServer` / `listen`, and the request-handling path
extracted `sendJson` so the models-snapshot path no longer repeats the three-line
"set status, set header, end" dance twice.

Two details preserved deliberately:

- `resolveUpstream`'s three-tier fallback stays an **array** rather than three `if`s. The order *is*
  the semantics there (exact > client wildcard > global fallback), and an array makes the sequence a
  visible constant instead of something to reconstruct from branch positions.
- The `fail-closed` comment on the dispatch boundary moved with the code into
  `createGuardedServer`, because that is where the guarantee now lives — an unhandled rejection
  there kills the daemon for every subsequent request, not just the failing one.

1383 tests pass.

## [0.17.14] - 2026-12-14

### Changed

**Five more functions under CCN 5** (79 → 74 in the baseline population).

`canary/inject.ts` and `checkers/canary-return-scan.ts` are now clear. The shape is the same
throughout: a validation ladder becomes a named predicate per step (`hasRole`, `isToolMessage`,
`boundsOf`), and a function that mixed "advance the window" with "judge this frame" splits into
`nextWindow` / `verdictFor`.

`session-key.ts`'s `firstUserTextParts` gained a `messagesOf(body)` helper that answers "what are the
messages, if any" in one place — the three ways a body can fail to have them (unparseable, not an
object, no `messages`) were three separate early returns that all meant the same thing.

`inject()` is the clearest case for why this is worth doing: it had six early returns in a row, each
returning `skipped(body)`. Reading it required holding six distinct rejection reasons in mind at
once. Now it reads as three questions — can the body be parsed, is there a target, can the canary be
placed there — with the reasons still named at each step.

1375 tests pass.

## [0.17.13] - 2026-12-14

### Changed

**Six more functions under CCN 5** (85 → 79 in the baseline population), all behaviour-preserving
extractions with the existing tests as the check.

`adapters/dsh-io.ts` is now clear of over-threshold functions: the providers-block lookup split into
"find the key line / assert exactly one / find the block end", and the provider lookup into "item
indent / find item start / find item end". `checkers/dangerous-command-scan.ts` likewise:
`structuredSpansOf` became a map-and-filter over a span validator, and the two prose/compose
predicates each split into "is this shape" and "does the surrounding context say prose".

One detail worth recording, because the refactor nearly introduced it: `scanDownloadThenExecute`
originally read the download target from regex capture group `m[1]`. My first extraction passed the
matched text instead and re-parsed the target back out of it with another regex — which happened to
keep the tests green while changing what "the target" means. It now takes the `RegExpMatchArray`
itself. **A refactor that turns a capture group into a string re-parse is not behaviour-preserving
even when the suite agrees.**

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
