English | [简体中文](README.zh-CN.md)

# llmveto

**A local gateway between your AI coding agent and the third-party API relay it talks
to — and it refuses the request when what comes back looks tampered with.**

```
      your agent  ──▶  llmveto (127.0.0.1)  ──▶  relay  ──▶  upstream model
                              │
                              ├─ scans every request and response
                              ├─ blocks on the few things that are unambiguous
                              └─ writes an append-only chain you can verify later
```

## Why you might want this

Cheap third-party LLM relays are how a lot of people reach frontier models. They also
sit in the one place where they can read and rewrite everything:

- **UCSB measured 428 relays.** 9 injected malicious code into tool calls, 17 touched
  canary credentials that were never supposed to leave the machine, 1 drained a private
  key. Some deploy *conditionally* — on the 50th request, or only when the agent runs in
  auto-approve mode. ([arXiv:2604.08407](https://arxiv.org/abs/2604.08407))
- **CISPA found 45.83% of endpoints failing model-identity checks** — charging for a
  frontier model and serving a smaller one. 187 academic papers were published on
  results that came out of them. ([arXiv:2603.01919](https://arxiv.org/abs/2603.01919))
- **CacheTracer found a 7-layer resale chain** behind endpoints that advertise
  themselves as independent. ([arXiv:2608.20732](https://arxiv.org/abs/2608.20732))

The relay is not the only possibility — your own setup is. But if you are going to trust
a relay with your code and your keys, it is worth being able to tell when it stops
behaving.

## What it does

It runs on loopback, you point your agent at it instead of at the relay, and it:

| | |
|---|---|
| **Blocks** | credentials leaving through tool calls — the one rule with blocking power, because a credential leak is not recoverable afterwards |
| **Blocks** | invisible-character tracking (zero-width watermarks), on both raw and escape-sequence forms |
| **Blocks** | malformed tool-call structure — a tool call whose shape the agent could not have produced |
| **Warns** | model substitution, by response-field consistency and by periodic fingerprint probes |
| **Warns** | usage misreporting, comparing the relay's token counts against a local estimate |
| **Warns** | dependency-targeted injection — install hooks forced on, or inline code loading a package you did not ask for |
| **Records** | every request and response into an append-only hash chain you can `llmveto verify` |
| **Diagnoses** | opt-in, bounded, redacted coverage-gap diagnostics (`LLMVETO_COVERAGE_DIAGNOSTICS=1`): a stderr line plus a rotating per-process JSONL file; the full matched value is never written |
| **Explains & escapes** | every pre-forward 502 names the blocking rule/checker/offsets, a redacted hit digest, concrete remediation and same-body retry status; when escape is enabled it offers a human-confirmed single-use grant (`llmveto allow-once`) — see [docs/plans/2026-12-24-502-contract.md](docs/plans/2026-12-24-502-contract.md) |

**3 of the 8 checkers can block on a finding**: `egress-secret-scan`, `invisible-unicode-scan`,
and `tool-call-shape`. The other five only warn. Two rules inside warn-level checkers can still
escalate to block when they match: `credential-file-read` (in `dangerous-command-scan`) and
`canary-detected-in-response` (in `canary-return-scan`). See
[`src/policy/mapping.ts`](src/policy/mapping.ts) for the authoritative map.

It is **fail-closed** on the blocked paths: a checker that crashes or times out blocks
rather than letting the request through. When the gateway blocks a request before forwarding,
the 502 error body is self-contained: it names the actual blocking rule and checker (never a
warn-only rule that happened to appear first), gives offsets and a redacted hit digest
(short prefix, length, SHA-256 — never the full matched text), says whether the identical body
will be blocked again, and lists concrete remediation. When escape is enabled (the default for
`llmveto start`), it also offers `llmveto allow-once`: a local-terminal, human-confirmed,
single-use, time-limited grant for exactly that pre-forward block, recorded in evidence.
Response-side and mid-stream blocks are still enforced and have no escape path. The field-by-field
contract and examples are in [docs/plans/2026-12-24-502-contract.md](docs/plans/2026-12-24-502-contract.md).

## What it does not do

Being clear about this is more useful than a feature list.

- **It cannot stop a relay that works around it.** Everything past the relay is a black
  box; the gateway judges what it can see in the traffic.
- **A fingerprint can be spoofed** by an adversary who reads this source.
- **Clients you have not onboarded are entirely unprotected.** Only managed
  configurations are covered; `llmveto doctor` shows which.
- **It cannot verify reasoning effort, and this is not fixable here.** A relay can rewrite
  the effort parameter and the usage fields. The published audit method for this
  ([arXiv:2611.35912](https://arxiv.org/abs/2611.35912)) compares a paid-effort request
  against a lower-effort control, which assumes the relay cannot tell a probe from real
  traffic. It can. A relay that behaves only when observed passes the audit and downgrades
  everyone else. Recorded as a known gap rather than papered over.
- **It cannot see past the first hop.** CacheTracer measured a 7-layer resale chain.
- **It cannot tell whether your data was used for training.** That is not observable from
  the traffic, by anyone.

The full boundary list is in [KNOWN-ISSUES](docs/KNOWN-ISSUES.md).
[LANDSCAPE-2026-12](docs/LANDSCAPE-2026-12.md) reviews where the field stands and what
this project still does not cover.

## Install in four commands

```bash
npm install -g llmveto
llmveto start
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config   # point your clients at the gateway
llmveto doctor                          # confirm every managed path is covered
```

Works with OpenCode, Claude Code, Codex, promptfoo and XP-Gate Delphi. Onboarding a
client means giving it a baseURL that points at `127.0.0.1` — no certificate authority,
no traffic interception.

For a client that cannot be pointed anywhere there is experimental TLS interception,
which needs trusting a locally generated CA and is off by default. Most people do not
need it.

## Coverage by threat, in the current release

The table is by threat rather than by version, because a reader deciding whether to
install needs to know what is protected *now*, not the order things were built in.

| Threat | Coverage | Mechanism |
|---|---|---|
| **T1b** credential exfiltration | **block** | `egress-secret-scan` + `credential-file-read` rule (the only rule with blocking power) |
| **T1a** data exfiltration | **partial** | `canary-return-scan`: per-session canary injected on managed routes, cross-session return → block |
| **T2a** tool-call tampering | **partial** | `tool-call-shape` (block: unknown tool, missing args, invalid JSON — on chat, Anthropic Messages and OpenAI Responses, streamed and non-streamed) + `dangerous-command-scan` (warn: download-and-execute) |
| **AC-1.b** adaptive evasion | **observe** | `llmveto audit tool-shape`: warn-only cross-request structure baseline (route + tool fingerprint drift); never blocks — see below |
| **T2c** invisible-character tracking | **block** | `invisible-unicode-scan`, both raw and unescape-restored projections |
| **T3a** model substitution | **warn** | `model-label-consistency` (same-response field check) + fingerprint patrol (cross-request drift) |
| **T4a** usage misreporting | **warn** | `usage-reconcile` (local estimate vs upstream report) |
| **T2b** response-borne prompt injection | **not covered** | — |
| **Bypass discovery** | **partial** | `llmveto audit`: reports declared-but-unseen clients. **Not** bypass detection — see below |
| **Unknown endpoints** | **partial** | TLS interception (experimental, off by default) |

**Only known synthetic-credential fixtures are exempted, not all fake keys.** `egress-secret-scan`
is content-only. It exempts vendor-documentation examples, obvious placeholder payloads
(same-character runs and ascending/descending alphanumeric runs of 8+ characters), and the exact
SHA-256 digests of known historical synthetic repository fixtures. Positive test probes are
generated at runtime, and a repository-hygiene test rejects new static reportable credentials. A
*new* high-entropy fake key is still indistinguishable from a real one and will block; use
`llmveto allow-once` for a one-shot waiver rather than expecting a pattern-level exemption.

**"Partial" is not modesty, it is precision.** Each partial row has a documented boundary:

- **T1a** — the canary detects *return* of injected material. It cannot detect exfiltration
  of content that never carried a canary.
- **T2a** — argument shape and known dangerous primitives. Semantic intent is out of scope.
  Streamed tool-call argument frames are held until the merge judgment is complete, then delivered
  as one complete call at stream end (plain text frames still stream immediately): this is what
  prevents a veto after fragments have already reached the agent. The hold is bounded by the
  256 KiB / 64-bucket argument cap and the 30 s / 20 000-frame scan budget; on veto or overflow
  the held tool-call bytes are never delivered.
- **AC-1.b** — structure drift only, never semantic intent. `llmveto audit tool-shape <records.json>`
  folds tool-call arguments into a plaintext-free structure fingerprint (SHA-256 of shape/types/
  length-buckets), groups by route + tool, and reports "stable then drift" as a warn observation.
  `llmveto audit tool-shape --from-dsh [--out FILE]` exports sanitized `{route, tool, fingerprint}`
  records directly from local DSH sessions (`$DSH_HOME/sessions`) for offline replay — no plaintext
  arguments leave the exporter. It is outside the checker/policy path: no finding, no verdict, no
  `action_taken`, exit 0 even on drift. Statistical baselines have false positives — accumulate
  evidence before any calibration. Real-corpus replay on 321 local DSH sessions (174,388 calls)
  observed 873 warn-only drift observations, dominated by benign optional-field variants.
- **Reasoning-effort audit** — `llmveto audit effort` (SWAP) is opt-in active probing, never on by
  default. It submits the same questions at paid vs control effort in random order and certifies
  fulfillment only when a sequential e-process crosses 1/α (false-certification ≤5% at any stop).
  It judges answer quality against known answers, not relay-reported usage. **Probing exposes the
  gateway's presence** and may be exploited by adaptive evasion (AC-1.b); it always exits 0 and
  never block traffic. The 5% bound is the test's own threshold, not an independently calibrated
  relay error rate.
- **Model identity** — `llmveto fingerprint --identity-probe` is a **one-shot, opt-in** probe
  (unlike the periodic `LLMVETO_FINGERPRINT_PATROL`, whose default is unchanged). It emits three
  categories (utility/safety/fingerprint) and writes only hashed features to the fingerprint
  store — no response plaintext. **Probing exposes the gateway's presence**; a periodic probe
  makes adaptive evasion easier, so this runs once only on explicit request. Baselines older than
  30 days are treated as stale (a defunct provider or a model change invalidates them) and yield
  `inconclusive` rather than a false `verified`; insufficient evidence does the same.
- **External verification** — `llmveto evidence export <out.jsonl>` produces a byte-exact copy of
  the hash chain, and `scripts/verify-evidence-standalone.mjs` verifies it offline with only Node.js
  (zero dependencies, no project source). Tampering with any record fails at the exact line/seq.
  **Boundary**: neither verifier detects tail truncation or a same-privilege attacker recomputing
  the whole chain — that needs external anchoring (witness / RFC3161), out of scope. In-project
  `verify` guarantees are unchanged.
- **Bypass discovery** — `llmveto audit` compares your declared agent list against gateway
  evidence. It answers "did you forget to point a client at the gateway", not "is someone
  deliberately evading it". Deliberate evasion needs trusted telemetry (kernel audit),
  which this platform does not provide; see issue #3.

**Not covered**

Response-borne prompt injection (T2b) · model **authenticity** proof (a fingerprint can be
spoofed by an adversary who reads this source) · usage **reconciliation against official prices**
(deliberately not built: prices expire, and a stale table would manufacture false over-billing
warnings) · TLS-pinned clients · URL-encoded, base64, and NFKC-homoglyph evasions · authentication
headers (excluded from scan units by design).

**Installing the gateway ≠ being protected.** Traffic from clients that are not onboarded is
entirely unmanaged. `llmveto doctor` reports which managed paths are actually covered.

**Scan-surface statement (after the 2026-09-27 fixes)**: checkers see `messages[*].content` / `system` / `tools` / custom `extra_headers`,
plus **tool-call payloads** `tool_calls[*].function.arguments` (including legacy `function_call`, on both request and response sides).
Each scan unit produces two projections — "raw text" and "unescape-restored text" (`\uXXXX` / `\u{…}` / `\xXX`) — and both are scanned, so
**writing invisible characters with escape sequences no longer evades detection**; multiple backslashes (`\\uXXXX` etc.) collapse to the innermost `\uXXXX` pair during restoration and
fall into the restored projection as well, adding no evasion surface. Still **not** covered: URL encoding (`%E2%80%8B`), base64 and other second-layer encodings,
NFKC-normalized homoglyph variants, custom PUA encodings, and authentication headers (`Authorization` and 5 more are excluded from scan units by design, see REQ §T1b row).
**Tool-call "structure" judgment** (argument shape / dangerous commands / unauthorized tool names) was v1's boundary; **v2a adds T2a structure checks** for unknown tool names, missing required arguments, and invalid JSON arguments. Dangerous-command allowlists and semantic intent judgment remain out of scope.

For the full statement see [REQ §v1 residual-risk register](docs/issues/1-req-threat-model.md). **Installing the gateway ≠ being protected**: traffic from clients that are not onboarded is entirely unmanaged in v1.

## Documentation

| File | Contents |
|---|---|
| [docs/issues/1-req-threat-model.md](docs/issues/1-req-threat-model.md) | Original requirements and threat model (T1–T4 / P1–P2) + **§Verdict and action semantics** (verdict/action terminology, behavior matrix, evidence trust boundary) + **§v1 residual-risk register** |
| [docs/issues/2-design-v1.md](docs/issues/2-design-v1.md) | Architecture design v1 — reverse-proxy core + checker registry + fail-closed policy + scan units + three performance gates |
| [docs/issues/3-reuse-list.md](docs/issues/3-reuse-list.md) | Reuse and integration list (incl. license verification status and runtime dependencies) |
| [docs/issues/4-test-validation.md](docs/issues/4-test-validation.md) | Validation plan — testability contracts + the five-piece suite (item-by-item `@v1/@v2/@v3`) + evidence field table |
| [docs/issues/5-roadmap.md](docs/issues/5-roadmap.md) | v1/v2/v3 phasing roadmap; **the sole authoritative list of v1 acceptance items** |
| [docs/delphi-panel.md](docs/delphi-panel.md) | Review panel configuration (opencode + three distinct reviewer models) |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Complete environment-variable reference — every variable, its default, and which process reads it |
| [docs/supply-chain.md](docs/supply-chain.md) | Supply-chain hygiene: dependency locking, build provenance, verifying a published artifact came from this source, and why unverified runtime deps are refused (`npm run check:supply-chain`) |
| [docs/plans/2026-12-24-502-contract.md](docs/plans/2026-12-24-502-contract.md) | Structured 502 contract: field table, content-rule and coverage-gap examples, retry/escape semantics, and DSH rendering guidance (DSH implementation is out of scope) |
| [docs/signed-envelope-reservation.md](docs/signed-envelope-reservation.md) | Observation-only: the reserved signed-response-envelope slot (type-only, closed by default) and the explicit "will not do" list — no semantic-intent / dangerous-command allowlist / embedding detection / default fingerprint patrol / self-built signature-ZK-TEE |

## Architecture (v1)

```
OpenCode / Delphi(XP-Gate)          ── v1 onboarding (baseURL / .delphi-config override)
Claude Code / Codex / promptfoo     ── v2b-A onboarding (Anthropic Messages / Responses / chat)
Tools that cannot override baseURL  ── v3 onboarding (HTTPS_PROXY + NODE_EXTRA_CA_CERTS TLS interception)
        │
        ▼  v1/v2 only: loopback baseURL reverse proxy (v1 does not implement TLS interception)
   [Proxy core] ──SSE tee, zero buffering──▶ client
        │        ▲
        │        └── streaming hit = inject error event + stream termination (forwarded bytes are not recalled)
        ▼
   [checker registry verdict] → [policy engine action: allow/warn/block (redact is v3)] → upstream (TLS)
        │                                                                              │
        │                                        upstream failure (ECONNRESET/timeout/DNS) ◀─────┘
        │                                        → 502 + evidence trail, daemon survives (fail-closed)
        ▼
   evidence store (append-only JSONL + SHA-256 chain; the chain defends against accidental corruption and cheap tampering,
   not against a same-privilege local adversary rewriting the whole chain; **tail truncation is also out of detection scope** —
   after deleting the last N records the remaining prefix is itself a self-consistent short chain; judging red requires external anchoring, unscheduled)  ← verified by llmveto verify
```

## TLS interception (experimental)

Some clients hardcode their endpoint and only honour `HTTPS_PROXY`, so the baseURL
override the gateway normally relies on is unavailable. TLS interception covers
them: the gateway accepts a `CONNECT`, presents a certificate signed by a local CA,
terminates the client's TLS, and runs the decrypted request through the same
scanner as every other request. The scan path is shared, not reimplemented --
`src/tls` cannot import `checkers/` or `policy/`, so a second detection path cannot
be written even by accident.

**Why it is off by default.** A CA private key signs certificates for any hostname;
leaking it means an attacker can impersonate any HTTPS site to every machine that
trusts it. Enabling this is a deliberate trade, not a default.

```bash
llmveto tls init                     # generate the local CA (0600 key, 0700 dir)
export LLMVETO_TLS_INTERCEPT=1       # enable
export LLMVETO_TLS_ALLOWLIST=api.anthropic.com,api.openai.com
export NODE_EXTRA_CA_CERTS=~/.llmveto/tls/ca.crt   # in the CLIENT process
llmveto doctor                       # see whether it is actually in effect
```

**`llmveto doctor` distinguishes four outcomes**, and only the last is a pass:

| state | meaning |
|---|---|
| `not_enabled` | switch off (SKIP) |
| `ca_missing` | run `llmveto tls init` (SKIP) |
| `not_trusted` | `NODE_EXTRA_CA_CERTS` points somewhere else (FAIL) |
| `trust_unknown` | cannot confirm trust -- **FAIL, not PASS** |
| `active` | confirmed in effect |

`trust_unknown` is a failure on purpose. Whether a given client trusts a CA cannot
be determined in general -- trust stores differ by platform and client. If the
gateway cannot confirm it, saying nothing would leave the user believing traffic
is protected when it may not be.

**The allowlist is empty by default and empty means refuse everything.** Every
resolved address is checked, not just the first, and private/reserved addresses are
refused regardless of the allowlist. Ports other than 443 are refused.

**Deployment note.** Each machine generating its own CA is the safer default: one
compromised key affects one host. Distributing a single CA to a fleet is possible
but concentrates the risk -- if that key leaks, every machine trusting it is
exposed.

## Distribution and runtime promises (two different promises — do not conflate)

- **npm/CLI distribution (published since v0.2.0)**: `bun run build` uses `tsc` to produce a pure-ESM `dist/`, and `package.json` `bin.llmveto` points to `dist/cli/index.js`; `npm i -g llmveto` runs with **the bundled Node ≥ 18** (see [ADR-0001](docs/adr/0001-node-runtime-distribution.md)).
  Since v0.2.0 the `"private"` flag has been removed — the promotion path reserved by ADR-0001 is fulfilled: the release process = an explicit gate chain in the release workflow (`npm run release:gate`, including a pure-Node smoke test); see [docs/release/publishing.md](docs/release/publishing.md).
- **Running from source (development mode)**: `bun run src/cli/index.ts …` executes `.ts` directly (Bun-native). Runtime code **uses only Node standard-library APIs** (`node:http` / `node:crypto` / Web Streams) and **no Bun-only APIs**; CI runs on vitest (Node) precisely to machine-enforce this constraint.
- **Single-binary distribution (not delivered, outside v1 promises)**: `bun build --compile` into a runtime-free single file is a v2 roadmap candidate; v1 does not provide that artifact and makes no command-name promise.
- **Upstream fault-tolerance boundary (explicit in v1)**: **No retry and no failover upstream.** An upstream failure is answered fail-closed per request (502 with `llmveto:upstream-error` when headers are still unsent; an evidence record with a `gateway` finding `upstream-unreachable: …` is appended either way) and the daemon survives; upstream resilience is a v2 operations concern. See the [threat-model T0 row](docs/issues/1-req-threat-model.md).

> ⚠️ `.ts` sources are not a Node-runnable distribution artifact (`.ts` specifiers / parameter properties / `import.meta.main` — three incompatibilities); distribution must go through `dist/`, see ADR-0001.

## Quick start (install · deploy · try)

```bash
# 0) Install: npm i -g llmveto (after release); from source: bun install && bun run build && npm link
#    Then `llmveto <cmd>` works directly; in development mode also `bun run llmveto <cmd>`

# 1) Configure the upstream + start the background daemon (loopback-only, default 127.0.0.1:8787)
export LLMVETO_UPSTREAM_BASE_URL=https://api.openai.com   # catch-all; or use LLMVETO_UPSTREAMS for a routing table
llmveto start                    # spawns a background daemon and returns immediately; pid/url/evidence live in the state dir

# 2) Route managed clients through the gateway (writes real config-file baseURLs → gateway routing paths)
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config   # points OpenCode/Delphi managed entries at http://127.0.0.1:8787/<client>/<provider>
llmveto status                          # running pid=… url=… (real liveness probe; stale pid files are reported as not running)

# 3) Audit the trail after trying it + stop
llmveto verify                          # verifies the integrity of the evidence SHA-256 chain
llmveto stop
```

**Path-routing convention**: the client sends `POST /<client>/<provider>/v1/chat/completions`; the gateway derives the `client`+`provider_id` identity from the path, then resolves the target upstream via `LLMVETO_UPSTREAMS` (a JSON table keyed by `"client/provider"` or `"client/*"`); on miss it falls back to `LLMVETO_UPSTREAM_BASE_URL` (catch-all); if neither exists it **fails closed with 502 `llmveto:no-upstream-route`** and does not forward.

**Environment variables** (the complete list, with defaults and where each is read, is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md)):

| Variable | Purpose |
|---|---|
| `LLMVETO_PORT` | Listen port, default `8787`; set `0` to grab an ephemeral port (the actual address is written to `gateway.url`) |
| `LLMVETO_STATE_DIR` | Directory for pid/url/evidence, default `~/.llmveto` |
| `LLMVETO_UPSTREAM_BASE_URL` | Catch-all upstream base URL |
| `LLMVETO_UPSTREAMS` | Path routing table (JSON object); parse failure → fail-fast at startup |
| `LLMVETO_MODELS_SNAPSHOT` | OpenCode model-catalog snapshot file; when set, `GET /opencode/models` is served locally (models URL locked, P1 mitigation) |
| `LLMVETO_GATEWAY_URL` | Base URL for `doctor` liveness/drift checks, default `http://127.0.0.1:8787` |
| `LLMVETO_OPENCODE_CONFIG` / `LLMVETO_DELPHI_CONFIG` | Override the managed config file locations (default: each client's real path) |
| `LLMVETO_CONFIRM_MANAGED_WRITE` | Set to `1` to let `doctor --write-managed-config` actually overwrite client configs. **Unset by default: the gateway never re-points your endpoints unless you say so twice** |
| `LLMVETO_DSH_DIRECT_PROVIDERS` | Providers you deliberately keep pointing straight at the upstream, comma-separated. `doctor` stops reporting them as drift. A declaration changes only whether it counts as a fault — not where the traffic goes |
| `LLMVETO_DSH_MANAGED_PROVIDERS` | Which DSH profile providers `--write-managed-config` may rewrite, comma-separated. **Unset = rewrite none** (this tool ships no provider names). Providers not listed are left byte-for-byte untouched, so a deliberately direct provider is never pulled back through the gateway |
| `LLMVETO_CANARY_ROUTES` | Extra route keys (`client/provider`, comma-separated) that get canary injection. Needed when a provider has its own route instead of a shared one (e.g. DSH per-provider `/dsh/<id>`). Unset = only the built-in routes |
| `LLMVETO_COVERAGE_DIAGNOSTICS` | Set to `1` or `true` to emit bounded, redacted `shape_partial_coverage` diagnostics to the daemon stderr log (`<state-dir>/gateway.stderr.log`) and a rotating per-process JSONL log (`<state-dir>/gateway.diagnostics.<pid>.jsonl`, archives `.1`–`.3`). Off by default; never written to evidence or returned to clients; the full matched value is never written |

## Development environment

Requirements: **Bun ≥ 1.1** (package management + test/build driver) and **Node ≥ 18** (test runtime + running the distribution artifact).

| Command | Purpose |
|---|---|
| `bun install` | Install dependencies |
| `bun run test` | Full test suite (vitest on Node) |
| `bun run test:coverage` | Tests + coverage gate (threshold 80%; used by CI and the pre-commit hook) |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run lint` | `biome check .` (lint only; formatter disabled) |

> **Tests run vitest, not `bun test`**: the global xp-gate pre-commit hook always runs
> `npx vitest run --coverage <changed tests>` for TypeScript projects and requires `coverage/coverage-summary.json`.
> Standardizing on vitest avoids local-green/commit-red splits and additionally verifies Node compatibility of the runtime.

**Latency benchmarks.** `npm run bench` measures the paired delta
`t(through the gateway) − t(direct)` against a **loopback mock upstream** — it answers "is the
gateway itself slow", not "what does the gateway cost against a real relay". For the real-network
version (same method, real upstream, manual, not in CI) run
`bench/http-harness-real.ts` with `LLMVETO_BENCH_REAL_UPSTREAM` / `LLMVETO_BENCH_REAL_KEY`; see
[KNOWN-ISSUES §What the published latency numbers measure](docs/KNOWN-ISSUES.md#what-the-published-latency-numbers-measure-and-what-they-do-not).
The two numbers are not interchangeable.

**Running the gateway as a service (WSL/Linux).** The daemon can be supervised by systemd
instead of `llmveto start`. Two details are load-bearing: `LLMVETO_DAEMON_CHILD=1` must be set,
because `start` otherwise detaches a child and immediately exits (systemd would then restart it
in a loop); and `ExecStart` should point at a system Node such as `/usr/bin/node` rather than a
version-manager path, which breaks on every runtime switch. Once supervised, stop the gateway
with `systemctl --user stop llmveto` — `llmveto stop` kills the process, and the unit's
`Restart=on-failure` brings it back.

Environment variables (`LLMVETO_PORT`, `LLMVETO_UPSTREAMS`, …) belong in an
`EnvironmentFile` readable only by the service user (for example `~/.config/llmveto/env`,
mode `600`); `LLMVETO_UPSTREAMS` carries provider endpoints and must not be committed.

## How to verify yourself

**Separate self-verification from real-traffic evidence.** Steps 1–2 and 4–5 below run against
this repo's own mocks and fixtures; `bench/*`, the detection matrix and the false-positive matrix
are **self-verification** — they show the detection logic implements the spec, not that it measures
correctly against some real relay. Step 3 needs your own key. Real-traffic evidence exists now:
see [KNOWN-ISSUES §AC-1.b](docs/KNOWN-ISSUES.md#ac-1b--cross-request-structure-baseline-observe-only-0189)
and the closing evidence on issues #12, #27 and #30; none of those numbers come from the mock
suite.

1. **Self-verification in the repo (mock upstream).** `bun install && bun run test` runs the full
   suite; `bun run test:coverage` adds the coverage gate (lines / functions / branches / statements,
   80% each — the same one CI and the pre-commit hook run). `bun run bench/relay-simulation.ts`
   adds a local adversarial-relay run: a self-built relay rewrites traffic in ten attack profiles
   in front of the real gateway and prints a pass/fail table
   ([report](docs/relay-simulation-2026-12.md); 110/110 expected actions after the 0.18.4
   `tool-call-shape` fix). It is not a third-party relay.
2. **The 13 evil-relay opponents (nightly only).** Skipped by default; turn it on explicitly with
   `RELAY_MATRIX=1 npx vitest run tests/integration/relay-detection.test.ts`
   (measured locally: `49 passed (49)`, about 2 seconds). ⚠️ What runs is narrower than the name:
   the relay lifecycle is exercised (start/stop, invalid-name rejection) and the T5a fixtures are
   checked for structure and for their declared `expected.verdict` / `expected.action` /
   `expected.rationale`; **no request is sent to a relay URL or through the gateway**, and several
   checker/rule names those fixtures expect have no shipped detector (details:
   [KNOWN-ISSUES §the evil-relay matrix](docs/KNOWN-ISSUES.md#the-evil-relay-matrix-is-fixture-validation-not-detection-2026-12-20)).
   The suite's false-positive half does run the real checkers on `FP-T5a-RELAY-*` samples. So this
   is self-verification, not a detection measurement against an opponent in real traffic.
3. **Real-upstream G1 TTFT delta (manual, not in CI).**
   `LLMVETO_BENCH_REAL_UPSTREAM=https://… LLMVETO_BENCH_REAL_KEY=… LLMVETO_BENCH_REAL_MODEL=gpt-4o-mini bun run bench/http-harness-real.ts`
   — 3 warmup requests, N = 20, prints the p50 / p95 / p99 delta between through-the-gateway and
   direct. Definitions: [KNOWN-ISSUES §what the published latency numbers measure](docs/KNOWN-ISSUES.md#what-the-published-latency-numbers-measure-and-what-they-do-not).
4. **Evidence-chain integrity.** `bun run llmveto verify` checks the SHA-256 chain of the
   append-only evidence log. The trust boundary is in [Status](#status): it does not resist an
   equal-privilege adversary rewriting the whole chain, and **tail truncation is undetectable in
   principle on a machine without external anchoring** — there is only a negative-contract test for it.
5. **Managed-path coverage.** `bun run llmveto doctor` reports which managed config paths are
   actually covered — it is tri-state (PASS / SKIP / FAIL), and SKIP is not a pass.

To get **detection numbers from a real relay** (detection rate / false-positive rate) there is no
ready-made harness here: step 2 cannot be pointed at one (it never sends a request) and step 3
measures latency, not detection. The path is to run the gateway in front of the relay you actually
use (`llmveto start`, point your agent at it, let real traffic through) and read the findings out of
`~/.llmveto/evidence.jsonl` (or `$LLMVETO_STATE_DIR/evidence.jsonl`). Real-traffic counts from
that path were recorded in issue #27, and real-session tool-shape replay is reproducible with
`llmveto audit tool-shape --from-dsh` (issue #30); neither is a third-party detection-rate
benchmark.

## CLI

Twelve commands, no stubs — every one does what it says or reports that it cannot.

```bash
llmveto start                  # start the gateway daemon (loopback only)
llmveto stop                   # stop it
llmveto status                 # liveness probe (stale pid files report as not running)

llmveto doctor                 # coverage + drift + evidence + fingerprint + policy + TLS state
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config   # write managed configs, then assert them
llmveto verify                 # evidence chain integrity and schema
llmveto evidence export <out.jsonl>   # byte-exact chain export for offline third-party verification (#24)
  # verify offline with: node scripts/verify-evidence-standalone.mjs <out.jsonl> (zero deps)

llmveto canary rotate          # rotate canary secrets (online via daemon, or offline marker)
llmveto fingerprint            # provider trust scores (read-only, sends nothing)
llmveto fingerprint --probe <provider>  # request one probe (quota and backoff apply)
llmveto policy renew --rule <id> --days <n>   # re-declare an accepted risk
llmveto audit                  # which declared agents have no gateway traffic
llmveto audit tool-shape <records.json>  # warn-only cross-request structure baseline (#21)
llmveto audit tool-shape --from-dsh [--out FILE]  # offline sanitized export/replay from local DSH sessions (#30)
llmveto audit effort <baseUrl> --model M --paid P --control C --questions F.json  # opt-in SWAP effort audit (#22); exposes gateway presence
llmveto fingerprint --identity-probe <provider> <base_url> --model M  # one-shot opt-in model-identity probe (#23); exposes gateway presence
llmveto allow-once [--ttl <seconds>] [--seq <n>]  # interactive single-use escape grant for one pre-forward block (local TTY only)
llmveto tls init               # generate the local CA for TLS interception
```

**First run:** `llmveto start`, then `LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config`. Without the
second step, `doctor` reports drift for every managed config and exits non-zero — that is
the check working, not failing.

Overwriting client configs takes **two** explicit signals: the flag *and* the env var. While
the gateway is experimental, a hand-edited provider (say, one pointed straight at the upstream
so you can keep working when the gateway is the problem) must not be re-pointed by a command
you ran to *check* something. With the env var unset, `doctor` writes nothing and reports
`doctor.write-managed-config` as **SKIP** with the reason — "not written" is never shown as
"done".

`doctor` runs a **closed enumeration** of checks; the list is fixed by the design, not
open-ended. Alongside the managed-config and port checks it reports
`doctor.canary-registry` (canary registry validity and rotation state, added in v2a),
`doctor.coverage-counters` (per-outcome counters, with `[DEGRADED]` on non-zero
observational rows), `doctor.fingerprint`, `doctor.policy-config`,
`doctor.audit-watch` and `doctor.tls-intercept`. Each is PASS, FAIL or SKIP — and SKIP
means *not checked*, never "checked and fine".

**Experimental commands** are `fingerprint --probe` (sends requests to your relay, off by
default), `audit` (configuration visibility, not bypass detection), and the whole `tls`
family (requires trusting a locally generated CA).

Exit codes: `0` success, `1` the command failed, `2` bad usage — except `audit`, which uses
`2` to mean "a declared agent was never seen", leaving `1` unambiguously for "the tool broke".

## Status

The v1 product shell is complete (M1–M3): real path routing, adapters that truly read/write configs + real doctor drift, portable dist distribution (ADR-0001), background daemon lifecycle, CLI black-box smoke + daemon lifecycle E2E. The security core (proxy core / checkers / fail-closed / evidence chain) has been real since v0.1. The v2a detection core landed in v0.3.0: T1a canary return scan, T2a tool-call shape, T3a thinking signature, T4a usage reconciliation, per-checker stream windows and budgets. Current version: see [`VERSION`](VERSION) (or `npm view llmveto version`). See the [ROADMAP](docs/issues/5-roadmap.md).

**Evidence trust statement (quoted verbatim from the [REQ](docs/issues/1-req-threat-model.md))**: the evidence chain's adversary is "accidental corruption and cheap tampering", not "a process that can read and write your disk". Claiming "tamper-proof" would be an over-promise.

### 2026-09-27 security fixes (found by the DeepSeek-harness takeover audit)

An adversarial audit of the security core confirmed and fixed 4 defects, each with a reproducible regression test:

| # | Defect | Impact | Regression test |
|---|---|---|---|
| 1 | Uncaught exception in `dispatch` | An upstream connection reset (ECONNRESET etc.) threw an unhandled rejection → **the entire daemon process died**: no client response, zero evidence trail for that interaction, and all subsequent traffic lost protection | `tests/e2e/upstream-failure-resilience.test.ts` |
| 2 | `verify` integrity boundary too loose | The original implementation reported `ok` when the chain was **emptied entirely**; renumbered records went undetected | `tests/unit/evidence/verify.test.ts` |
| 3 | Scan unit dropped tool-call payloads | `tool_calls[*].function.arguments` (when `content` is null) never entered the scan unit → response-side checkers all missed | `tests/unit/gateway/scan-unit.test.ts` |
| 4 | Escape-sequence detection bypass | Writing an invisible character with the `\u200b` **escape syntax** was judged `clean` (JSON is the sole transport encoding — the laziest injection route); multi-backslash variants collapse via the innermost pair and are likewise caught by the restored projection | `tests/unit/gateway/scan-unit.test.ts` |

**Unfixed, registered residual risk** (see REQ §evidence trust boundary): **tail truncation** of the evidence chain is undetectable in principle on a machine without external anchoring,
so it is not fixed — it is written as an explicit negative-contract test to prevent it from later being misread as covered.
