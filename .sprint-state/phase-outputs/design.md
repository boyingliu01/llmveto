# v0.18.0 Rejection Explanation — R56 approved candidate

## Scope
Only improve explanation fields for existing complete pre-forward blocked responses. Preserve checker decisions/actions, HTTP status, existing `error.code`, dispatch/evidence ordering, response hash, evidence schema/version, writer lifecycle and streaming behavior. No request correlation, seq/header, field path, CLI, schema, writer or durability changes in this slice.

## Response contract
`error` gains only `type` and `message`, selected as one immutable pair from `src/gateway/rejection-diagnostics.ts`:

- `content_rule_hit`: `A content rule matched. Review the request before retrying; matched text is not shown.`
- `coverage_gap`: `Some request content could not be inspected. Review the request format before retrying.`
- `shape_unrecognized`: `The gateway could not identify this request format.`
- `shape_known_empty`: `The request contained no inspectable payload.`
- `checker_error`: `A safety check could not complete; the request was blocked.`
- `encoding`: `The request encoding is unsupported and could not be inspected.`
- `route_or_config`: `The gateway could not route this request. Check provider configuration.`
- `unknown`: `The gateway blocked this request but could not classify the reason. Review gateway diagnostics.`

No matched text, request content, exception text, rule ID, reason, request ID, field or findings are emitted. `rule_hit:<id>` is validated with the existing shared validator but maps only to the generic `content_rule_hit` pair. `url_secret` maps to `content_rule_hit`; route/config reasons map to `route_or_config`; unknown/missing/blank values map to `unknown`.

The complete serialized JSON response (including envelope, code, type, message, punctuation and UTF-8 encoding) is asserted ≤512 bytes for every table entry. No runtime fallback/truncation branch; template growth fails the unit test/build.

## Integration points
Only `src/gateway/core.ts` `blockedOutcome` and `src/gateway/server.ts` `blockedBeforeForwardUrl` call the shared renderer. Existing 502 and `llmveto:rejected` behavior remains. `respondNoUpstreamRoute`, admin responses, upstream errors, SSE mid-stream veto, and allowed responses are unchanged.

Existing dispatch remains `deliverOutcome` first, then `recordOutcomeEvidence`; `response_body_sha256` continues hashing the actual changed response body. Existing evidence schema, writer, and failure handling remain unchanged.

## TDD and delivery
Tests cover all mappings, valid/invalid rule-hit syntax, null/blank/unknown reasons, full serialized body size, content-rule and coverage-gap real gateway paths, URL/encoding paths, unchanged status/code, unchanged evidence hash semantics, no secret reflection, no upstream forwarding, and untouched non-veto paths. Run full suite, typecheck, Biome, architecture and XP-Gate; update CHANGELOG/VERSION/package, bilingual README and KNOWN-ISSUES; perform code walkthrough, rebuild dist, verify runtime dist, controlled restart and HTTP smoke test.

## Explicit deferrals
Request correlation, `llmveto explain`, response seq/header, field paths, evidence schema changes, writer ordering/atomicity changes, fsync, locking, rate limiting and new runtime dependencies are separate future designs.
