# Configuration reference

Every environment variable llmveto reads. The [README](../README.md) table covers the most
common ones; this file is the complete list.

Variables are read at **process start**. Gateway variables belong in the environment of the
`llmveto start` daemon; client-management and diagnostic variables are read by the `llmveto
doctor` / `llmveto verify` / `llmveto audit` process itself, so set them for that invocation
too (e.g. `LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config`).

## Gateway (daemon)

| Variable | Default | Purpose |
|---|---|---|
| `LLMVETO_PORT` | `8787` | Listen port. Set `0` to grab an ephemeral port; the actual address is written to `<state-dir>/gateway.url`. The listen host is always loopback (`127.0.0.1`) — no variable binds another interface. |
| `LLMVETO_STATE_DIR` | `~/.llmveto` | Directory for `gateway.pid`, `gateway.url`, `gateway.stderr.log`, `evidence.jsonl` and `escape-grants/` (single-use escape grants created by `llmveto allow-once`; the gateway derives `escapeGrantDir` from this directory, there is no separate env var). |
| `LLMVETO_UPSTREAM_BASE_URL` | — | Catch-all upstream base URL, used when no routing-table entry matches. |
| `LLMVETO_UPSTREAMS` | — | Path routing table as a JSON object keyed by `"client/provider"` or `"client/*"` (values are upstream base URLs). Parse failure → fail-fast at startup. |
| `LLMVETO_MODELS_SNAPSHOT` | — | OpenCode model-catalog snapshot file; when set, `GET /opencode/models` is served locally and the models URL is locked (P1 mitigation). |
| `LLMVETO_CANARY_ROUTES` | built-in routes only | Extra route keys (`client/provider`, comma-separated) that get canary injection — needed when a provider has its own route instead of a shared one (e.g. DSH per-provider `/dsh/<id>`). |
| `LLMVETO_COVERAGE_DIAGNOSTICS` | off | Set to `1` or `true` to emit bounded, redacted `shape_partial_coverage` diagnostics to `<state-dir>/gateway.stderr.log` and a rotating per-process JSONL (`<state-dir>/gateway.diagnostics.<pid>.jsonl`, archives `.1`–`.3`, 5 MB cap). The 15-field record includes `rule_id`, `hit_prefix`, `hit_sha256`, `offset`, `json_path`, `request_body_sha256`; never written to evidence or returned to clients, and never contains the full matched value. |
| `LLMVETO_DAEMON_CHILD` | — | Internal marker set to `1` by `llmveto start` on the child process it spawns, making that child hold the server in the foreground. Do not set it by hand. |

## Managed clients (`doctor` / `--write-managed-config`)

| Variable | Default | Purpose |
|---|---|---|
| `LLMVETO_GATEWAY_URL` | `http://127.0.0.1:8787` | Base URL `doctor` uses for liveness and drift checks. |
| `LLMVETO_OPENCODE_CONFIG` | `~/.config/opencode/opencode.json` | Managed OpenCode config path. |
| `LLMVETO_DELPHI_CONFIG` | `~/.delphi-config.json` | Managed XP-Gate Delphi config path. |
| `LLMVETO_CODEX_CONFIG` | `~/.codex/config.toml` | Managed Codex config path. |
| `LLMVETO_CLAUDE_SETTINGS` | `~/.claude/settings.json` | Managed Claude Code settings path. |
| `LLMVETO_DSH_PROFILE` | `$DSH_HOME/profiles/web/cordis.patch.yml` (`DSH_HOME` defaults to `~/.dsh`) | Managed DSH profile file. |
| `LLMVETO_PROMPTFOO_CONFIG` | `promptfooconfig.yaml` (or `.yml`) in the current directory | Managed promptfoo config path. |
| `LLMVETO_DSH_DIRECT_PROVIDERS` | — | Providers deliberately left pointing straight at the upstream (comma-separated). `doctor` stops reporting them as drift. A declaration changes only whether it counts as a fault — not where the traffic goes. |
| `LLMVETO_DSH_MANAGED_PROVIDERS` | — (rewrite none) | Which DSH profile providers `--write-managed-config` may rewrite (comma-separated). Unlisted providers are left byte-for-byte untouched. |
| `LLMVETO_CONFIRM_MANAGED_WRITE` | — | Set to `1` to let `doctor --write-managed-config` actually overwrite client configs. Without it nothing is written and `doctor.write-managed-config` is reported as SKIP. |
| `LLMVETO_INCLUDE_PROJECT_CONFIG` | — | Set to `1` to let `--write-managed-config` write a project-level promptfoo config. By default project configs are only reported, never modified. |

## Policy, audit and diagnostics

| Variable | Default | Purpose |
|---|---|---|
| `LLMVETO_POLICY_JSON` | `~/.config/llmveto/policy.json` | Policy file: `acknowledged_risks` (risk acceptance for `credential-file-read`, reason ≥ 10 characters, expiry ≤ 90 days) and rule overrides. See the policy section in [KNOWN-ISSUES](KNOWN-ISSUES.md). |
| `LLMVETO_WATCHED_JSON` | `~/.config/llmveto/watched.json` | Declared agent list for `llmveto audit` (`{"schema_version":1,"agents":["claude-code","codex","opencode"],"window_days":7}`; `window_days` ≤ 90). |
| `LLMVETO_FINGERPRINT_PATROL` | off | Set to `1` or `true` to enable periodic provider fingerprint probes (warn-only; the probes do reveal to the relay that the gateway is installed). See [fingerprint-capability.md](fingerprint-capability.md). |

## Experimental TLS interception (off by default)

| Variable | Default | Purpose |
|---|---|---|
| `LLMVETO_TLS_INTERCEPT` | off | Set to `1` or `true` to enable experimental TLS interception (CONNECT + local CA). Needs `llmveto tls init` and the client trusting the CA (`NODE_EXTRA_CA_CERTS`). See [README](../README.md#tls-interception-experimental). |
| `LLMVETO_TLS_ALLOWLIST` | — | Comma-separated hostnames interception may terminate. Empty = the feature is not configured and no CONNECT listener is mounted. |

## Benchmark harness only

Not the gateway:

| Variable | Default | Purpose |
|---|---|---|
| `LLMVETO_BENCH_REAL_UPSTREAM` | — | Real upstream base URL to measure (`bench/http-harness-real.ts`). |
| `LLMVETO_BENCH_REAL_KEY` | — | API key for that upstream; read by the harness only. |
| `LLMVETO_BENCH_REAL_MODEL` | — | Model name the harness requests. |
| `LLMVETO_BENCH_BASELINE` | `bench/baseline.json` | Baseline file `bench/check-regression.ts` compares against; point it at a local recording (`bun run bench:record bench/baseline.local.json`). See [ADR-0002](adr/0002-bench-http-e2e-methodology.md). |

## Notes

- Restart `llmveto start` after changing a gateway variable; a running daemon keeps the
  environment it was started with.
- Keep `LLMVETO_UPSTREAMS` (provider endpoints) and any keys out of version control. Use a
  `0600` environment file for the daemon's service definition.
- `LLMVETO_CONFIRM_MANAGED_WRITE` is deliberately separate from `--write-managed-config`:
  the flag asks, the variable confirms. Reporting never writes.
- Escape grants live under `LLMVETO_STATE_DIR/escape-grants/` and are created only by the
  interactive `llmveto allow-once` command; there is no HTTP, header, env or config-file path
  that creates or activates a grant. See [KNOWN-ISSUES](KNOWN-ISSUES.md) for the trust boundary.
