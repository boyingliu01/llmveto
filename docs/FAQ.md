# Frequently Asked Questions (FAQ)

> For users of llmveto. Last updated: 2026-12-24

---

## Installation & Setup

### Q: Do I need to install Bun to use llmveto?

**A**: No. The npm distribution (`npm i -g llmveto`) runs with Node.js ≥ 18 and does not require Bun. Bun is only needed if you want to build from source or run `.ts` files directly in development mode.

### Q: Can I run llmveto on Windows/WSL/Linux?

**A**: Yes. llmveto is cross-platform:
- **Windows**: Use Node.js native or WSL2
- **Linux/macOS**: Native support
- **Recommended for production**: Linux/WSL2 (better file locking, lower latency)

### Q: What ports does llmveto use?

**A**: Default loopback address `127.0.0.1:8787`. The listen host is fixed to loopback by design; override the port with `LLMVETO_PORT` (set `0` for an ephemeral port — the actual address is written to `<state-dir>/gateway.url`). Ensure no other service occupies this port.

---

## Configuration

### Q: How do I configure which upstream LLM provider to use?

**A**: Set the `LLMVETO_UPSTREAM_BASE_URL` environment variable before starting the gateway:

```bash
export LLMVETO_UPSTREAM_BASE_URL=https://api.openai.com
llmveto start
```

For multiple providers, use `LLMVETO_UPSTREAMS` with a routing table (see [README](../README.md)). Every variable is listed in [CONFIGURATION.md](CONFIGURATION.md).

### Q: My AI client (OpenCode/Delphi/DSH) doesn't automatically connect to the gateway. What should I check?

**A**: Run the diagnostic command (add `LLMVETO_CONFIRM_MANAGED_WRITE=1` if you also want it to rewrite the configs):

```bash
llmveto doctor --write-managed-config
```

This will:
1. Check if your client's configuration points to the gateway
2. Auto-fix OpenCode's `baseURL`, Delphi's `.delphi-config.json` endpoint, and the DSH providers you name with `LLMVETO_DSH_MANAGED_PROVIDERS`
3. Report any drift between expected and actual configuration

If auto-fix fails, manually configure:
- **OpenCode**: Set `provider.baseURL` to `http://127.0.0.1:8787/opencode/mock` in `~/.config/opencode/opencode.json`
- **Delphi**: Set the endpoint in `.delphi-config.json` to `http://127.0.0.1:8787`
- **DSH**: set the provider `baseURL` to `http://127.0.0.1:8787/dsh/<provider>` (see README "Path-routing convention")

### Q: Can I use llmveto with Claude Code / Codex / promptfoo?

**A**: Yes. Claude Code, Codex, promptfoo and DSH (for the providers you list in `LLMVETO_DSH_MANAGED_PROVIDERS`) are onboarded through the same managed-config enumeration as OpenCode and Delphi, so `doctor` writes and drift-checks their endpoint and evidence records carry a proper `client`. Each speaks a different wire format (Anthropic Messages, OpenAI Responses, chat) and the gateway projects all three; before v2b-A the two non-chat formats were effectively unscanned. Canary injection stays chat-only — see `docs/protocol-capability-matrix.md` for exactly what that costs.

---

## Security Behavior

### Q: What does llmveto actually block vs. warn about?

**A**: Eight checkers are registered; four can block and four only warn or observe:

| Checker | Threat | Action on finding |
|---------|--------|-------------------|
| `egress-secret-scan` (rule `credential-file-read`) | T1b | block before forward |
| `invisible-unicode-scan` | T2c | block (non-stream) / terminate the stream |
| `tool-call-shape` | T2a | block |
| `canary-return-scan` | T1a | block |
| `dangerous-command-scan` | T2a | warn |
| `model-label-consistency` | T3a | warn |
| `usage-reconcile` | T4a | warn |
| `thinking-signature-presence` | observational | warn/observe (never blocks) |

The cross-request fingerprint patrol (`llmveto fingerprint`, off unless `LLMVETO_FINGERPRINT_PATROL=1`) adds warn-only model-drift evidence. The authoritative per-threat coverage table, including the documented boundary of every "partial" row, is in the [README](../README.md#coverage-by-threat-in-the-current-release).

**Important**: Streaming responses that have already forwarded bytes **cannot be recalled**. A streaming block = stream termination + error event injection. See [DESIGN §fail-closed](issues/2-design-v1.md).

### Q: Does llmveto protect against all LLM relay attacks?

**A**: No. Current coverage, by threat (the README table is authoritative):

| Threat | Coverage |
|---|---|
| T1b credential exfiltration | **block** — `egress-secret-scan` |
| T2c invisible-character tracking | **block** — `invisible-unicode-scan` |
| T1a data exfiltration | **partial** — canary return only; content that never carried a canary is not detected |
| T2a tool-call tampering | **partial** — unknown tool / missing args / invalid JSON block; dangerous commands warn; semantic intent is out of scope |
| T3a model substitution | **warn** — label consistency + fingerprint patrol |
| T4a usage misreporting | **warn** — local estimate vs upstream report; no price table |
| T2b response-borne prompt injection | **not covered** |
| Model authenticity proof | **not covered** — a fingerprint can be spoofed by an adversary who reads this source |

Also out of scope: URL-encoded / base64 / NFKC-homoglyph evasions, TLS-pinned clients, and authentication headers (excluded from scan units by design). See the [v1 residual-risk register](issues/1-req-threat-model.md#v1-residual-risk-register) and [KNOWN-ISSUES](KNOWN-ISSUES.md).

### Q: What happens if the gateway crashes or loses connection to upstream?

**A**: Fail-closed behavior:
- If response headers have not been sent yet, the client gets HTTP 502 with `{"error":{"code":"llmveto:upstream-error"}}`
- If SSE forwarding already started, the stream is terminated and no JSON is appended to it
- An evidence record is still appended: a `gateway` finding whose `rule_id` starts with `upstream-unreachable:` (threat T0, verdict `error`), with `action_taken` = `blocked_before_forward` (headers not sent) or `terminated_after_delivery` (already forwarding) and the real `delivered_chunks`
- The daemon process survives and continues accepting new requests
- No retry or failover occurs

---

## Evidence & Privacy

### Q: Where is the evidence chain stored? Is it secure?

**A**: Evidence is an append-only JSONL file in the state directory: `~/.llmveto/evidence.jsonl` (override the directory with `LLMVETO_STATE_DIR`). Each record includes:
- SHA-256 hash chaining (`prev_hash` → `record_hash`)
- Timestamp, request/response metadata, checker findings, `action_taken`
- `request_body_sha256` / `response_body_sha256` — hashes only; no request or response body text is stored in the record

**Trust boundary**: The chain defends against accidental corruption and cheap tampering. A same-privilege local adversary could rewrite the entire chain. Tail truncation (deleting last N records) leaves a self-consistent short chain — detecting this requires external anchoring (unscheduled). Use `llmveto verify` to validate chain integrity.

### Q: Does llmveto store my API keys or secrets it detects?

**A**: No. Evidence never stores request or response body text — only their SHA-256 hashes and a `body_capture` mode marker. When `egress-secret-scan` blocks a request, the evidence record contains:
- Checker findings with `checker`, `threat`, `verdict`, `rule_id` and byte `offsets` — never the matched text
- `action_taken` and request metadata (`client`, `provider_id`, model fields)

Secrets are never written to disk. The gateway scans for them but does not retain them.

### Q: Can I export evidence for audit purposes?

**A**: Yes. Evidence is a plain JSONL file. You can:
1. Copy `~/.llmveto/evidence.jsonl` (or `$LLMVETO_STATE_DIR/evidence.jsonl`)
2. Run `llmveto verify` to check the hash chain (prints `ok: N records verified`, or the first failing record)
3. Run `llmveto evidence archive` to compact the chain into an archive file; the original file is left unchanged and you restart the gateway to begin a new chain
4. Share the JSONL file with auditors — records hold metadata, hashes, rule ids and offsets, never body text

For the field-by-field schema, see the frozen table in [TEST §4](issues/4-test-validation.md) and [src/evidence/schema.ts](../src/evidence/schema.ts).

---

## Troubleshooting

### Q: `llmveto start` fails with "port already in use"

**A**: Another process is occupying port 8787. Fix:

```bash
# Find the process
lsof -i :8787        # macOS/Linux
netstat -ano | findstr :8787  # Windows

# Kill it (if safe)
kill <PID>           # macOS/Linux
taskkill /PID <PID>  # Windows

# Or change llmveto's port
export LLMVETO_PORT=9090
llmveto start
```

### Q: My AI client connects but requests are being blocked unexpectedly

**A**: Check which checker triggered in the evidence file (`~/.llmveto/evidence.jsonl` by default):

```bash
# View recent evidence
tail -n 20 ~/.llmveto/evidence.jsonl

# Look for records where an action was taken
grep -E '"action_taken":"(blocked_before_forward|blocked_before_deliver|terminated_after_delivery)"' ~/.llmveto/evidence.jsonl
```

Each record's `findings[]` carries the `checker`, `threat`, `verdict`, `rule_id` and byte `offsets` of the hit. On Windows, run these commands in Git Bash or point your tools at `%USERPROFILE%\.llmveto\evidence.jsonl`.

Common causes:
- **False positive secret scan**: Your code contains string literals resembling API keys (e.g., `sk-xxxx` in test fixtures). Refactor the test data, or — if you accept the risk — declare the rule in `~/.config/llmveto/policy.json` (`acknowledged_risks`: reason ≥ 10 characters, expiry ≤ 90 days). Only `credential-file-read` can be downgraded; `doctor` shows `DEGRADED` and every affected evidence record is marked. See the policy section in [KNOWN-ISSUES](KNOWN-ISSUES.md).
- **Invisible characters in model responses**: Some providers inject zero-width spaces for formatting. This is expected behavior — the gateway is protecting you.

If you believe it's a false positive, file a GitHub Issue with the evidence record (redact any sensitive paths).

### Q: `llmveto doctor` reports configuration drift after I manually edited my client config

**A**: `doctor` reports the drift, but since 2026-12-03 it will **not** overwrite anything unless you
set `LLMVETO_CONFIRM_MANAGED_WRITE=1` as well. Reporting and writing are separate: a bare `doctor` never writes, and a
`--write-managed-config` without the env var reports `doctor.write-managed-config` as SKIP.
If you deliberately point a provider straight at the upstream (the escape hatch for debugging
the gateway itself), leave the env var unset and the drift report is simply telling you that
this provider's traffic does not pass the gateway — which is exactly what you asked for.

The drift detection is intentional — it ensures all traffic passes through the gateway.

### Q: Performance seems slower than direct upstream connection

**A**: Measure the overhead:

```bash
# Baseline: direct to upstream
curl -w '%{time_total}' https://api.openai.com/v1/chat/completions ...

# Through gateway
curl -w '%{time_total}' http://127.0.0.1:8787/opencode/mock/v1/chat/completions ...
```

Expected overhead (v1 performance gates):
- **G1 (TTFT delta)**: p95 < 5ms, p99 < 12ms
- **G2 (request gate delta)**: ≤8KB body: 3ms, ≤64KB: 10ms, ≤512KB: 40ms

If overhead exceeds these thresholds, check:
- System load (CPU/memory pressure)
- Network latency to upstream
- Evidence store I/O (slow disk?)

Report sustained violations via GitHub Issues with benchmark output.

---

## Feedback & Support

### Q: How do I report bugs or request features?

**A**:
1. **GitHub Issues**: [https://github.com/boyingliu01/llmveto/issues](https://github.com/boyingliu01/llmveto/issues)
   - Include: llmveto version, OS, client type, the relevant evidence record, reproduction steps
2. **Direct contact**: Reach out to @boyingliu01 for urgent issues

### Q: Can I contribute code or documentation?

**A**: Yes! This is an open-source project. See:
- [CONTRIBUTING.md](../CONTRIBUTING.md)
- [README](../README.md) for development setup
- Fork → branch → PR workflow

For major changes, open an issue first to discuss design.

---

## Version Differences

### Q: What's the difference between v1 and v2a?

**A**:

| Feature | v1 | v2a |
|---------|----|-----|
| Credential scan (T1b) | ✅ block | ✅ block |
| Invisible unicode (T2c) | ✅ block/terminate | ✅ block/terminate |
| Model label consistency (T3a) | ✅ warn | ✅ warn |
| Thinking signature presence | ❌ | ✅ observational |
| Tool-call shape validation | ❌ | ✅ block |
| Usage reconciliation | ❌ | ✅ observational |
| Canary injection & return scan | ❌ | ✅ block |
| Evil-relay simulator | ❌ | ✅ CI integration |
| Fingerprint patrol | ❌ | ✅ v2b-C |
| Multi-client onboarding (Claude/Codex) | ❌ | ✅ v2b-A |
| Billing reconciliation CLI | ❌ | **Not planned** — see note below |

See [ROADMAP](issues/5-roadmap.md) for full timeline.

### Q: Should I install the current release or an older v0.3.0?

**A**: Install the current release (see [`VERSION`](../VERSION) or `npm view llmveto version`). It includes everything in the table above through v2b-A and v2b-C; v0.3.0 is kept only as a historical baseline. What is **not** planned is automated billing reconciliation: official prices are an
external fact that expires, and a stale price table would produce false over-billing warnings —
a new false-signal source in a security tool. `usage-reconcile` already compares the relay's
reported token counts against a local estimate, which is the part this gateway can judge.
