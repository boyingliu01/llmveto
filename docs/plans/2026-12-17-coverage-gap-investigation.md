# Coverage-gap refusal investigation (2026-12-17)

## Observed symptom

Six consecutive `dsh` / `whalecloud` / `best-free` requests on the managed route were refused
with `HTTP 502`, `error.type = "coverage_gap"`, `reason = shape_partial_coverage`, and no
findings. Evidence sequence 573–578 recorded `request_bytes = 3,037,493`, `transport = stream`,
`body_capture = metadata_only`, and `blocked_before_forward`. No request body was retained, so
the exact field or credential pattern cannot be reconstructed from the chain.

The new diagnostic response correctly identifies the existing guard as the cause; it does not
change the guard. A second, later switch to `ailb/best-code` follows a direct (non-gateway)
route and therefore intentionally produces no gateway evidence. The persisted DSH default was
still `ailb/best-code` when checked; the whalecloud provider maps to the gateway, while ailb
stays direct.

## Guard behavior and likely class

`shapeVerdict` checks known payload paths plus an `unseenSecret` pass: a credential found in
the raw JSON must also be found in the projected message text. A literal credential hidden in
an unprojected field is a real block, not a false positive. The guard also scans decoded and
newline variants; its only acceptance is that the complete token appears in projected text.

The prior fix (commit 023f589, v0.17.36) corrected escaped-vs-decoded comparison and the
running gateway was observed with that implementation. Six identical large requests late in a
long DSH session nevertheless crossed the guard, suggesting a structured metadata field (for
example a provider/request envelope or declaration) rather than a message that is already
projected. Evidence deliberately omits the body, so this is a hypothesis, not a diagnosis.

## What can be resolved without weakening the guard

1. Reproduce with a known-shape synthetic request containing a credential-shaped literal in a
   known metadata field (model, metadata, provider, request metadata). Capture only the stderr
   diagnostic coordinates and the matching field key, never the credential.
2. Add a categorized probe for every declared non-payload envelope field that the upstream
   accepts. If the field is intentionally outside the scan unit, document a narrow explicit
   exemption (key/path and reason); do not broadly ignore unknown fields or suppress the
   `unseenSecret` guard.
3. If the hit is in a payload field, verify the projection against the actual protocol and
   make the projection lossless (or fix the scanner token boundary), preserving a negative
   test for credentials in genuinely unprojected fields.
4. Add an opt-in, local-only diagnostic (stderr, bounded and redacted) naming the key and
   scanner rule; keep response text category-only and do not make evidence retain bodies by
   default.

## Safety boundary

Do not disable fail-closed coverage to make this request pass. A change requires a focused
regression test under `protocol-outcome` and a negative control proving that credentials in
uncovered fields still block. Only a subsequent patch may ship; the v0.18.0 release remains
independent.
