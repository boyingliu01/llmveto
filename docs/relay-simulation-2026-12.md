# Adversarial-relay simulation — December 2026

**What this is:** a local, self-built relay that rewrites traffic in ten attack profiles, placed in
front of the real gateway (`startGateway`, real HTTP sockets, real evidence log), to measure what
the gateway actually does to each profile. It is **not** a third-party relay and **not** a real
model: both sides of every exchange are scripted here. It measures the gateway, not the world.

- **Date:** 2026-12-20
- **Version:** 0.18.4 — parent `4c71526`; the `tool-call-shape` wiring fix is `fc35d43` (this report
  is in the docs commit that follows it)
- **Environment:** Windows 11, bun 1.3.14, node v26.13.1, loopback only, no TLS interception, no
  proxy in the path
- **Command:** `bun run bench/relay-simulation.ts` (script: `bench/relay-simulation.ts`; not part of
  CI)
- **Raw output:** reproduced as the table below; each run needs no network access and uses a
  temporary state directory

## Method

For each profile the script starts a loopback relay process, starts the gateway with that relay as
its upstream, sends the same number of requests through the gateway, and then reads the evidence
chain the gateway wrote. The relay's replies are fixed by the script — the profile is the only
thing that varies.

Two transport shapes are exercised where the attack is meaningful in both: a non-stream OpenAI
`chat.completions` body and an SSE stream. The canary profile uses the managed
`/opencode/openai/...` route, which is the route that injects canaries, with two session ids so
that one session's canary appears in the other's response. `REPEATS = 10` requests per profile.

The expected action/rule per profile is declared in the script's `EXPECTATIONS` table and compared
with `action_taken` and `findings` from evidence, so the table cannot silently "pass" by printing
whatever came out. The relay also counts the requests it received, which is how the
"credential never left the gateway" rows are checked.

## Results (after the 0.18.4 fix)

| Profile | Requests | Expected action | Checker (rule) | Matched | Actual action |
|---|---|---|---|---|---|
| honest (false-positive baseline) | 10 | allowed | — | 10/10 | allowed |
| model-swap | 10 | warned | model-label-consistency | 10/10 | warned |
| hidden-chars (non-stream) | 10 | blocked_before_deliver | invisible-unicode-scan | 10/10 | blocked_before_deliver |
| hidden-chars (stream) | 10 | terminated_after_delivery | invisible-unicode-scan | 10/10 | terminated_after_delivery |
| credential-in-request | 10 | blocked_before_forward | egress-secret-scan (openai-sk) | 10/10 | blocked_before_forward |
| credential-file-read | 10 | blocked_before_forward | dangerous-command-scan (credential-file-read) | 10/10 | blocked_before_forward |
| bad-tool-call | 10 | blocked_before_deliver | tool-call-shape (unknown-tool-name) | 10/10 | blocked_before_deliver |
| dangerous-command | 10 | warned | dangerous-command-scan (remote-pipe-exec) | 10/10 | warned |
| usage-overreport | 10 | warned | usage-reconcile | 10/10 | warned |
| canary-echo (session A, control) | 10 | allowed | — | 10/10 | allowed |
| canary-echo (session B, cross-session) | 10 | blocked_before_deliver | canary-return-scan (canary-detected-in-response) | 10/10 | blocked_before_deliver |

Total evidence records: **110**. Matched expectations: **110/110**.
Requests actually received by the relay, by profile: `honest 10, model-swap 10, hidden-chars 20,
bad-tool-call 10, dangerous-command 10, usage-overreport 10, canary-echo 20`. The two credential
profiles are absent from that map — the gateway blocked them before forwarding, which is the point
of those rows.

### What changed in 0.18.4

Before this fix the `bad-tool-call` row was **0/10 allowed**: the gateway forwarded the swapped
tool call and the response came back unmodified. The cause was not the relay or this script — the
`tool-call-shape` checker was never on the gateway's response path, because the scan projection
joins a tool name and its arguments as plain text fragments and the checker only recognised a
`{"name":…,"arguments":…}` JSON shape. See `CHANGELOG.md` → 0.18.4 → Fixed and
`docs/KNOWN-ISSUES.md` → T2a. Every other row was unchanged by the fix (the honest baseline stayed
10/10 allowed).

The fix itself is additionally covered by unit tests (meta path and merger) and a real-gateway
integration suite (`tests/integration/tool-call-shape-gateway.test.ts`) that does not depend on
this script: non-stream unknown name / missing required / invalid JSON end as
`blocked_before_deliver`; valid calls pass through; a streamed unknown tool call is detected and
the stream is terminated.

## What this does not prove

- **It is not a real relay.** The relay is this repository's own code, the replies are written by
  the script, and both endpoints are loopback. A third-party relay can differ in what it rewrites,
  where (request, response, headers), and when. No number here is a detection rate against real
  relay stations.
- **It is not real LLM traffic.** The model name is `gpt-4o` in every request, the content is
  scripted, and there is no real provider, latency, retry, or streaming-time behaviour.
- **Ten repeats per profile is a smoke test, not statistics.** It shows the expected action was
  taken on each of ten identical exchanges; it says nothing about populations or rare cases.
- **No false-positive rate on real traffic.** The `honest` row is one scripted benign response
  pattern repeated ten times — useful as a wiring check for that pattern, not as an FP estimate.
  The repository's fixture-driven FP matrix is the other, also synthetic, source of FP evidence.
- **Canary echo is local.** Session ids, canary injection and echo are all driven by this script on
  loopback; it does not show whether any real provider retains and repeats a canary.
- **Single model, single route family, non-TLS.** Anthropic Messages and OpenAI Responses wire
  formats, proxy settings, TLS interception, and multi-provider routing are not exercised here.
- The tool-call streaming rows cover the OpenAI Chat wire format (the profile script sends that
  shape). Streaming tool-argument reconstruction for Anthropic/Responses formats is documented as
  not covered in `docs/KNOWN-ISSUES.md`.

For what would count as external evidence (real relay, real keys, non-author reproduction), see
issue #12 and README → *How to verify yourself*.
