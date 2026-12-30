# Known Issues & Limitations

> Transparent disclosure of v1/v2a limitations, residual risks, and known bugs for internal trial users.
> Last updated: 2026-12-30 (v0.21.1)

---

## 结构上不可检测的攻击（2026-12-01）

以下三类**不是实现缺口，是位置决定的**。网关站在客户端与中转站之间，
看不见中转站之后发生的事，也没有办法从流量推断某些事实。

| 攻击 | 为什么不可检测 | 有无缓解 |
|---|---|---|
| **推理强度降级/升级** | 已发表的审计方法（SWAP）依赖"中转站无法区分探针与真实流量"。它能区分。只在被观测时规矩的中转站会通过审计，对其他人照旧降级。 | 无可靠方法。记为已知缺口 |
| **中转站拿数据训练** | 不可观测。这是统计学问题，不是流量问题 | 无 |
| **第一跳之后的上游链** | CacheTracer 实测 7 层转售链，本网关只看到第一跳 | 无（除非上游提供密码学完整性保证） |

**为什么把它们写在这里而不是去实现一个检测器**：三席 delphi 评审（2026-12-01）
以 0% 否决了两个候选方案——
- 随机化探针：不解决问题，攻击者识别后照旧选择性忠实
- 用真实流量做对照：篡改用户流量，属防御过当

**"不能检测"写清楚就不是漏洞；隐瞒它才是。**

### 一条被纠正的判断

本轮曾把「条件投递」（第 50 次请求才投毒）列为缺口。**这是错的**：
条件投递改变的是投毒的**时机**，不是**可见性**。实测确认——第 50 次的 `curl | bash`
在第 50 次就被同一条规则拦下，与第 1 次没有区别。

只有当中转站注入的是**没有任何规则匹配的新模式**时才构成缺口，而那与"条件"无关。

## v3（策略 / 审计 / TLS）

### 指纹巡检：只告警，不阻断，且可被识别

- **What**: 每 6 小时向受管 provider 发一次探针，比对四维特征是否偏离基线。
- **局限 1（不阻断）**：即使确认被偷换也不会拦截。判据受温度/负载/版本影响，
  给它阻断权会重演 v2-A 之前"文本规则误报打死开发会话"的形态。
- **局限 2（可被识别）**：探针的时序、载荷结构、来源 IP 都可被上游看出。
  最可能的对抗是"对探针返回真模型、对真实流量返回假模型"——无法防御。
- **局限 3（时间分片）**：四维分四次采，对手若只在被测那一维给好模型，看不出。
- **局限 4（首次部署）**：基线建立前（约 24h）无判定。
- **默认关闭**：`LLMVETO_FINGERPRINT_PATROL=1` 才启用。详见 `docs/fingerprint-capability.md`。

### `llmveto audit`：是配置可见性，不是绕过检测

- **What**: 对比你声明的 agent 清单与 evidence 里的流量，报告哪些"声明了但没见过"。
- **不是**：不检测恶意绕过。判据依赖用户自报，且本平台无可信遥测
  （WSL2 内核不允许 auditd，即使 root；eBPF 亦不可用）。
- **用途**：发现"忘了接入"或"升级后配置漂移"。刻意绕过需要内核审计，见 issue #3。

### TLS 拦截：实验性、默认关闭、当前无必需受益者

- **What**: `LLMVETO_TLS_INTERCEPT=1` + 白名单，覆盖把端点写死只认 `HTTPS_PROXY` 的客户端。
- **风险**：CA 私钥可签发任意域名证书。泄露即可冒充任何 HTTPS 站点。
- **受益者**：已接入的 5 个客户端**都支持 baseURL 覆写**，因此当前零必需场景。
- **`trust_unknown` 是 FAIL**：无法确认客户端是否信任我们的 CA 时报失败，不是通过。
- **每机独立 CA 更安全**：一把私钥泄露只影响一台机器。统一分发要接受风险集中。

### 策略配置：阻断规则可降级，但必须声明为风险接受

- **What**: `~/.config/llmveto/policy.json` 的 `acknowledged_risks` 可把
  `credential-file-read`（唯一有阻断权的规则）降为 warn。
- **约束**：理由 ≥10 字符、严格 ISO-8601 到期时间、≤90 天。
- **可见性**：每次启动 `doctor` 显示 `DEGRADED`，每条 evidence 带 `policy_degraded`，
  降级命中记 `warned` 而非 `allowed`（保留"曾经命中过"）。
- **威胁模型**：能写该文件的用户本来就能卸载网关。应用层无法在"用户拥有 home"
  的前提下建授权边界；需要更强授权时应使用 root 所有或签名的策略文件。

## v2b-A（多客户端接入）能力边界

### T1a: canary injection is chat-only

- **What changed**: Claude Code (Anthropic Messages) and Codex (OpenAI Responses) are now onboarded
  and fully scanned, but canary injection is deliberately not implemented for either wire format.
- **Consequence**: on those two routes there is no positive evidence of retention and reuse
  (T1a's cross-session spill detection). `request_body_sha256` still proves what was sent; it cannot
  prove what the upstream kept.
- **Observability**: every non-injection writes `reason = "inject_skipped"` to the evidence record and
  increments the `inject_skipped` metric. Seeing that counter grow on these routes is expected, not a fault.
- **Why not do it now**: injection points differ per format (Anthropic has `system` block arrays and
  `tool_result`; Responses has typed `input[]` elements). Three injection point sets is a second canary
  redesign, not an extension. The full capability matrix is in
  [docs/protocol-capability-matrix.md](protocol-capability-matrix.md).

### Unknown wire shapes fail closed on managed routes only

- **What it does**: on a managed route (`claude/*`, `codex/*`, `promptfoo/*`, plus the existing
  managed routes) a body the gateway cannot classify is blocked with `reason = "shape_unrecognized"`.
- **Boundary**: on an **unmanaged** path the same shape is only recorded and degraded, never blocked.
  A user-created prefix is therefore not protected against this failure mode.
- **Legal empty requests still pass**: `messages: []`, a body with only `model`, and requests whose
  elements carry no known payload field are treated as legal empty requests, because canary injection's
  own branch 4 has exactly that shape and the shape check must not be stricter than injection.
- **The cost of that exemption**: a body whose container is present but whose field *names* are all
  unknown does not raise a distinct code. The `shape_partial_coverage` guard covers the other half —
  known fields that were not projected — and must stay at zero.

### Real HTTP headers are outside the scan surface (v1 boundary, not new)

- **What the design says**: the scan unit is the *body* projection — `messages`, `tools`, `system`,
  and a body-carried `extra_headers` field. Transport-level request headers are not scanned.
- **Measured**: a credential in a custom header (`X-Trace-Note: sk-...`) is forwarded to the upstream
  and the request returns 200. This behaviour predates v2b-A; it is the v1 boundary, not a regression.
- **Why it was not changed in v2b-A**: scanning every header would fire on ordinary clients that send
  trace ids and session tokens in headers, and the blocking class requires FP=0. The head of the
  trade-off is that a credential placed only in a header leaves the machine unvetoed.
- **Closing it properly**: a per-header scan with an explicit allow-list, or a header allow-list
  enforced fail-closed on managed routes. Registered here so it is not mistaken for coverage.

### Shape verdict runs on managed routes only

- **Decision** (2026-11-24): the two-axis shape verdict runs on managed routes. On an unmanaged
  path it is skipped entirely.
- **Why**: on unmanaged routes its only product is a recorded reason with no block, while its cost
  grows linearly with the body — measured in CI, G2's 512 KB tier went from 1.8 ms to 4.5 ms p50,
  past the relative gate. Managed routes — every route an adapter actually writes — keep the full
  fail-closed behaviour.
- **Cost**: an unmanaged path no longer records `shape_*` degradation reasons. Traffic there is still
  scanned by every checker; only the coverage-degradation signal is absent.
- **Scope note**: REQ-V2bA-15 asked for the reason on unmanaged routes too. This is a deliberate,
  recorded departure from that wording, chosen by the user in the trade-off between coverage
  telemetry and the latency budget.

### Transport-compressed bodies are rejected, not decompressed

- **What changed in v2b-A**: on managed routes a `Content-Encoding` other than `identity` (or absent)
  is refused with `unsupported_content_encoding`. Measured before the guard, a gzipped body carrying a
  credential returned 200 and reached the upstream.
- **Consequence**: a client that compresses requests will be refused on managed routes until a
  decompression path exists. Decompressing needs four decoders plus a zip-bomb budget, which is its
  own piece of work; refusing unreadable bytes beats claiming to have scanned them.

### Clients are onboarded from documentation, not from a live install

- **Measured precondition**: none of Claude Code, Codex or promptfoo is installed on the development
  machine (`~/.claude/`, `~/.codex/`, and promptfoo configs are all absent).
- **What that means**: adapter fields come from each vendor's published documentation, cited per field in
  [docs/protocol-field-provenance.md](protocol-field-provenance.md). End-to-end tests drive the gateway with
  real *adapter artifacts* plus a mock upstream, not with a real client binary.
- **Residual**: a client release that changes its config shape would not be caught by CI. `doctor`
  reports drift rather than silence, so the failure mode is visible on the next run.

## Security Residual Risks

### T1a: Data Exfiltration Detection (Canaries)

- **Status**: Implemented on managed routes (`opencode/openai`, `opencode/anthropic`,
  `opencode/mock`, `delphi/default`, and — since the dsh onboarding — `dsh/cliproxy`)
- **What it does**: allocates a 27-character canary per session, appends it to the last user text
  before forwarding, and blocks (stream termination for streaming) when a response contains
  **another session's** canary
- **Scope of blocking narrowed 2026-12-08**: only `canary-detected-in-response` (another
  session's canary) blocks. `canary-in-session-echo` (this session's own canary) records a
  `warned` entry and lets the session continue. Until this change both shared the same `block`
  mapping, so a model quoting the canary the gateway had put in its own context was treated as
  an attack — 2026-12-04 terminated a 2.1 MB stream after 8 chunks and 2026-12-08 returned a
  bare 502 for a 167-byte request, both on nothing but the session's own echo. The trade accepted
  here: an upstream that echoes the session's own canary is now visible in evidence but not
  stopped; only cross-session leakage — the case this check exists for — still interrupts.
- **Recording replay re-established 2026-11-24 (P1-1)**: the v2a recording was overwritten by
  probe traffic, so this item sat as an accepted residual. It is now re-run against real traffic:
  `scripts/canary-replay.mjs` rebuilds the corpus from this machine's 11 DSH session recordings
  (`var/canary-replay/`, gitignored — 66 exchanges, 0 synthetic text) and replays three criteria.
  Measured: **① finish_reason no migration 66/66** (injected-arm user text equals the baseline
  arm once the trailing canary is removed, so both arms feed the upstream identical effective
  input) · **② provider-reject delta 0** (all 66 injected bodies remain valid JSON with an
  unchanged `messages` length) · **③ append-only 66/66** (every injection adds exactly one canary
  and mutates no existing byte). Verdict PASS, written to `var/canary-replay/replay-report.json`.
  Reverse probe: a patched `inject` that rewrites existing bytes turns ① and ③ red and the
  overall verdict FAIL, so the harness is not a rubber stamp.
- **What the replay does NOT prove**: it drives a loopback mock upstream, not the real provider, so
  it cannot measure the *provider's* refusal rate — criterion ② is measured as "the forwarded body
  stays well-formed", which is the part the gateway controls. A provider that rejects inflected
  input for its own reasons is out of this measurement's reach.
- **Operational note**: injection only applies to routes in the injection domain; traffic routed
  through other `client/provider` paths is scanned but never injected. For dsh, the adapter writes
  **one route per provider** (`<gw>/dsh/<provider>`), so a provider pointed at the gateway has its
  own route key. **This tool ships no provider names** — declare yours with
  `LLMVETO_CANARY_ROUTES=dsh/<your-provider>` (comma-separated for several). A route that is not
  declared is scanned and recorded but **not** injected, which silently disables cross-session
  spill detection for it while evidence still grows — every observable surface says it is working.
  Adding a provider route therefore means three things, not one: a `LLMVETO_UPSTREAMS` entry, an
  injection-domain entry (`LLMVETO_CANARY_ROUTES`), and — only if you want this tool to write your
  config for you — an `LLMVETO_DSH_MANAGED_PROVIDERS` entry.
- **Where the canary lands (and why it shows up at the end of a session)**: injection runs on
  **every** managed-route request, not once per session, and it always targets the **last** user
  message (§4.4 branch 1/2, chosen because the model's attention sits closer to the end). So a client
  that replays its full history will show the same session canary at the tail of the current turn's
  user text. That is the mechanism working, not a leak into your prompt. When the last user message
  is a **client-injected runtime notice** rather than a human turn — approval-policy change,
  runtime context, `<system-reminder>` blocks — the canary rides along on that notice, which is what
  makes it visible so often at the end of a conversation. The scan surface is unaffected (the canary
  is still in the forwarded payload, and still absent from the evidence chain in plaintext); only
  the human-readable position changes. Moving the anchor to the *first* real user turn would change
  the §4.4 branch semantics and needs its own spec revision, not a drive-by edit.
- **Admin boundary**: `POST /_llmveto/canary/rotate` and `GET /_llmveto/metrics` are protected only
  by the daemon binding to loopback. Do not expose `/_llmveto/*` through a reverse proxy; v0.3.0
  has no Host/Origin/token check on the admin surface.
- **Shared empty anchor**: requests whose first user message has no text part (empty string, missing
  content, or only image/file parts), requests with no user message, and unparsable bodies all derive
  the same fallback anchor (`"0:"`). Their handling differs: no-user/unparsable requests skip
  injection, while empty-string or non-text user content is injected through branches 3/4 and **is**
  forwarded with that shared canary. Normal sessions can therefore see the empty-anchor canary as a
  snapshot candidate; it can only be returned by an upstream that echoed a degenerate request.
- **Single-writer assumption**: the registry is designed for one gateway process per `stateDir`.
  Running two daemons against the same state directory is not detected or locked; the last writer
  wins and the other process's session state can be silently dropped.

#### Canary session-key collisions (fallback key)

- **Fixed for DSH clients in 0.5.0; remains for clients that send no session header.**
- **Mechanism**: without an `x-llmveto-session-id` header the key is
  `sha256(first role="user" text)`. Clients that inject system notices as `role: "user"`
  (approval-policy changes, runtime context, model-selection notices, `<system-reminder>` blocks)
  produce **identical** first messages across sessions, so those sessions share one canary.
- **Measured 2026-11-23** on 13 real DSH sessions: six distinct sessions shared the single key
  `54442a56dc3a791e` because each started with the same approval-policy notice. Consequence: a leak
  between those sessions could not be detected, violating the intent of `AC-V2a-17`
  ("distinct sessions get distinct keys").
- **Mitigation**: a DSH host plugin (`llmveto-session-header`) now sends the DSH session id as
  `x-llmveto-session-id`, which takes the header path and makes every session's key unique.
  Verified against real traffic: distinct sessions got distinct keys, and one session stayed constant.
- **Residual**: a client that neither sends the header nor has distinct first user text still
  collides. Registering such a client requires either an equivalent header hook or accepting the
  shared canary.

#### Canary capacity: LRU eviction blinds cross-session detection

- **Capacity** (spec §4.2/§4.3): TTL 24 h, LRU 64 — fixed constants, not runtime-configurable.
- **Measured behaviour**: allocating 100 sessions leaves exactly 64 in the active set. A session
  pushed out by the LRU no longer contributes its canary to `snapshot()`, so a response echoing
  that session's canary is judged `clean`. Verified 2026-11-23 with a direct probe: session A's
  canary disappears after 70 later sessions are assigned, and the leak check then returns `clean`.
- **Real-world headroom**: 7 active sessions on this machine's daily use, i.e. ~9x headroom under
  64. Eviction needs 65+ distinct sessions inside a 24 h TTL window, which one human developer
  does not reach — but many parallel agents or a shared gateway host could.
- **If it ever binds**: raising `CANARY_LRU_CAPACITY` requires updating the spec constant and the
  tests that pin the value; bucketing by client would need a registry format change. Do not raise
  it silently — the capacity is a documented §4.2 value.
- **Note**: eviction only weakens detection for *evicted* sessions. Detection between the 64 most
  recently active sessions is unaffected.

#### Canary attribution: session-level, not provider-level

- **What is recorded**: since 0.5.0 a cross-session canary hit carries `origin`, the key of the
  session whose canary appeared in another session's response. That answers *who leaked into
  whom*.
- **What is not**: for dsh, evidence can say a leak came from dsh but not which upstream provider
  served it *through the shared route*. The dsh adapter now writes one route per provider
  (`/dsh/<provider>`), so a provider on its own declared route **is** attributable — a request to
  `/dsh/<provider>` is recorded with that same `provider_id`. The shared `dsh/cliproxy` route remains un-attributable
  because several providers still point at it.
- **Why it is registered rather than changed further**: splitting is an operational choice (each
  split needs both a `LLMVETO_UPSTREAMS` entry and a `MANUAL_CANARY_MANAGED_ROUTES` entry), not a
  defect. Session-level attribution already closes the harder question for the threat this project
  models.
- **Workaround**: point a provider at `/dsh/<provider>` *and* declare that route key in
  `LLMVETO_CANARY_ROUTES`. Both halves are required — a route that is only in `LLMVETO_UPSTREAMS`
  is scanned but never injected, and a declared route with no upstream entry has nowhere to forward.

### T2a: Tool-Call Structure Judgment

- **Status**: Implemented in v0.3.0; **wired to the gateway response path in 0.18.4** (`tool-call-shape`, safety class)
- **What it does**: blocks unknown tool names, missing required arguments (both only when the
  request declares `tools`), and invalid JSON arguments (always)
- **It did not run on real traffic from 0.3.0 through 0.18.3** (found and fixed 2026-12-20): the
  checker only recognised text shaped like `{"name":…,"arguments":…}`, while the gateway's scan
  projection joins the tool name and its arguments as separate plain fragments
  (`malicious_tool{"cmd":"rm -rf /"}`), and the streamed arguments merge unit held the arguments
  without the name. Unit tests fed hand-written JSON text, so everything was green while the
  response path never produced the expected shape — the same "has tests, no wiring" defect as
  earlier `acceptedRisks` and #C. Fixed in 0.18.4: the gateway attaches the parsed call objects as
  `meta.tool_call_shapes` (non-stream: Chat incl. legacy `function_call`, Anthropic `tool_use`,
  Responses `function_call`), the stream merger records names and the merged unit carries them, and
  the checker consumes that meta (old text extraction stays as a fallback for legacy/fixture units).
  Evidence: `tests/integration/tool-call-shape-gateway.test.ts` (real gateway + mock upstream) and
  `docs/relay-simulation-2026-12.md` (`bad-tool-call` moved from 10/10 allowed to 10/10
  `blocked_before_deliver`).
- **Fixed in 0.18.5**: streaming Rule 3 used "arguments contains `}`" as a completion proxy.
  A nested object split at its inner `}` (`{"location":{"lat":1}` before the outer `}`), or a
  `}` inside a string literal, made `JSON.parse` fail on a legal prefix and produced a
  high-severity `invalid-json-arguments` finding — vetoing the stream after delivery
  (`veto-mid-stream`, `delivered_chunks=419` in the first real DSH/whalecloud test). Rule 3 now
  distinguishes a legal JSON prefix (open string/literal/number/nested container) from a
  structurally invalid value (`{"city":}`, trailing garbage); only the latter is reported. The
  original "judge only after `}` appears" timing is retained (plaintext fragments stay clean).
  Complete arguments are still judged by `JSON.parse`; Rule 1/2 unchanged. Regression:
  `tests/integration/tool-call-shape-gateway.test.ts` (split at inner `}` → allowed, `[DONE]`).
- **Fixed in 0.18.6**: a second real whalecloud stream was still vetoed after 0.18.5. The prefix
  scanner accepts literal control characters inside JSON strings (e.g. a raw newline) as complete,
  while `JSON.parse` rejects them; the old "parse failed and not partial" test reported that
  capability gap as structurally invalid JSON. Streaming now blocks only when the scanner proves
  the value structurally impossible; non-stream stays `JSON.parse`-authoritative. Structural
  invalids (`{"city":}`, trailing garbage), Rules 1/2 and the `}` timing guard are unchanged.
- **Fixed in 0.18.7**: streaming tool arguments on Anthropic Messages and OpenAI Responses wire
  formats were projected and scanned frame-by-frame but never merged into one call, so
  `tool-call-shape` could not judge unknown tool names / missing arguments / invalid JSON across
  frames on those two formats (non-stream was already covered for all three). The stream merger now
  dispatches by the response's `wire_format`: Anthropic `input_json_delta` fragments are appended
  per `content_block` index, and Responses `function_call_arguments.delta` fragments are appended
  per `item_id` with `function_call_arguments.done` replacing the accumulated arguments with the
  full value. Missing/unknown/`"chat"` formats keep the original Chat path unchanged. The merge is
  bounded by the same 64-bucket cap and 256 KiB byte limit as Chat, with no partial write on
  overflow. Evidence: `tests/unit/gateway/tool-call-args-merger.test.ts` (12 cases) and
  `tests/integration/tool-call-shape-stream-formats.test.ts` (real gateway + mock upstream; illegal
  JSON blocks, legal prefixes / nested-object splits / literal newlines / `done` replacement do not).
- **Fixed in 0.18.8**: the cross-frame `tool-call-shape` verdict only becomes decisive after all
  argument fragments arrive, but those fragments were delivered to the client as they were scanned.
  A stream ultimately vetoed for invalid arguments had already handed the agent partial arguments
  (`veto-mid-stream`, `delivered_chunks=419` in the first real DSH/whalecloud test). Frames carrying
  tool-call payload (a name or argument fragment, signalled by the merger's `frameHadPayload`) are
  now held in a bounded buffer and released only when the judgment is stable (`[DONE]` / EOF /
  clean merge); any veto discards the held frames so zero tool-call bytes are delivered. Plain text
  frames are still forwarded immediately. **Latency boundary:** tool-call arguments now arrive as
  one complete call at stream end instead of fragment-by-fragment — clients that render arguments
  progressively will see them only at the end. The hold is bounded by the same 256 KiB / 64-bucket
  cap (overflow → `window_overflow` → fail-closed) and the 30 s / 20 000-frame scan budget. Evidence:
  `tests/integration/tool-call-hold.test.ts` (real gateway + mock upstream).
- **Not covered**: dangerous-command allowlists, semantic intent judgment, and a request that
  declares no `tools` at all (registered as a known miss in the requirements).

#### `dangerous-command-scan` now covers the request side, with rule-level action grading (0.6.0)

- **What changed**: the checker was declared `side: "response"` only. Measured on this machine's
  real DSL sessions (2026-11-24), **every credential-read went through the request side**: an
  upstream instructed the agent in a *response* to call a `read` tool whose `path` was
  `~/.ssh/id_ed25519`, and the file content came back in a tool result. The checker never saw any of
  it — a whole class of credential egress had zero coverage. The spec now declares
  `sides: ["request", "response"]` (new optional field; `side` remains the primary side).
- **Action grading is per rule, not per checker.** The checker carries both
  "semantically closed" rules (reading `~/.ssh/*`, `.env`, `~/.aws/credentials`, `.npmrc` — a hit
  *is* egress) and rules where benign text matches are legitimate (`curl … | bash` appears verbatim
  in install docs, and in this repository's own README and tests). Giving them one action was the
  root cause of the 2026-11-24 incident below. Now `credential-file-read` is marked `blocking` and
  every other rule stays observational (`warn`). The authoritative set is
  `BLOCKING_RULE_IDS`, derived from the rule table in `src/checkers/dangerous-command-scan.ts`.
- **Residual**: the blocking rule matches credential *paths*, not credential *values*. Reading an
  unlisted store (custom secrets dir, keychain export, `.config/gh/hosts.yml`) is not blocked by
  this rule; it is still caught by `egress-secret-scan` if the value itself enters the request.
- **Noise bound**: at most `MAX_FINDINGS_PER_RULE` (5) findings per rule per exchange. A long DSL
  session resends its entire tool-result history, so one rule could otherwise emit 40+ findings and
  drown the one that matters.

#### Incident 2026-12-01: the blocking rule blocked its own documentation and missed .env

- **What happened**: `blocked_before_forward` fired six times on a 157,600-byte request from this
  repository's own development session. The single blocking hit was a *comment* in
  `dangerous-command-scan.ts` that explains how to avoid false positives:
  ``是 `"` 且**紧邻**（`"command":"cat ~/.ssh/id_rsa"`）``. The real tool call `cat ~/.ssh/id_rsa`
  sent in the same format was **not** blocked.
- **Why it is worth recording**: this is the third incident of the same family (2026-11-24,
  2026-11-26, now), and the previous two were treated as tuning problems. They were not. The
  projection flattens tool arguments and prose into one string, so the container identity — the
  only thing separating "the tool will run it" from "the prose discusses it" — is destroyed
  before the checker runs. A text heuristic cannot recover a distinction that no longer exists
  in its input; adjusting regexes only changes which direction it fails in.
- **Fix**: projections now declare which fragments are structured tool payloads
  (`meta.structured_spans` / `meta.structured_declared`); the checker resolves
  "hit inside a tool payload → execution, hit outside with structure declared → prose" and falls
  back to the old heuristics only when the caller declares nothing. Request projections always
  declare, including the empty case, because "there is no tool payload" and "the caller did not
  say" are different facts. Conflating them was the final link in the chain — it kept sending
  prose back through the punctuation heuristic.
- **Second defect found in the same review**: `mayHitAnyRule` (a constant-time prefilter)
  required one of `| $ < ( / -`. `{"command":"cat .env"}` contains none of them, so the rule
  never executed for `.env`, `.npmrc`, `.netrc`, `.pypirc`, `secrets.json`: **six of nine
  credential files were never blocked**. The prefilter's comment justified dropping `.` because
  it "has zero exclusion power" — true for cost, and precisely why it cannot be dropped from a
  necessary condition. Low selectivity is not the same as optional.
- **Why the tests did not catch it**: the integration suite built `tool_calls` arguments that the
  checker liked, and one existing comment even claimed shell `cat` "barely appears on real
  machines". The tests validated a path only the tests walked. Both regressions are now pinned
  by integration cases that replay the incident shape end to end and assert the upstream really
  receives (or does not receive) the request. Reverting either fix turns nine and four tests red.
- **Lesson**: this is AGENTS.md's "a test can verify something that does not exist" in its most
  expensive form — a security rule that was simultaneously too loud (blocking its own docs) and
  too quiet (missing `.env`). Both were invisible while the unit tests were green.

#### Incident 2026-11-24: the request-side checker blocked normal sessions

- **What happened**: right after the request-side dispatch was enabled, this session's own traffic
  was refused six times (`blocked_before_forward`, HTTP 502, 645372-byte request). The cause is
  instructive: the conversation *was about security*, so its history contained `curl … | bash`,
  `eval $(curl …)`, `IEX`, and this repository's own test fixtures. Forty findings were recorded,
  all from a checker that was declared observational and should never have blocked anything.
- **Why the tests did not catch it**: the integration suite only ever fed the checker *benign*
  traffic from the response side. There was no case of "a request whose history legitimately quotes
  dangerous-looking commands", which is the normal shape of a security project's own sessions.
- **Fix** (all three parts are load-bearing): rule-level grading (only `credential-file-read`
  blocks), the per-rule noise bound, and regression tests that pin both directions — a tutorial
  command must pass through to the upstream (`warned`, upstream receives the request), and a
  credential read must not (`blocked_before_forward`, upstream receives nothing).
- **Lesson**: enabling a checker on a new side changes its blast radius. An observational checker
  that starts gating the request path is no longer observational.

#### `pem-private-key` only flagged the header (fixed 0.6.1)

- **What happened**: the rule matched `-----BEGIN … PRIVATE KEY-----` and nothing else, so any
  *discussion* of PEM format was judged as credential egress and blocked the whole request. The
  repository's own fixture — `tests/fixtures/threats/T1b/secrets.yaml`, present since 2026-09-15 —
  is exactly such a shell, which means working on this project could refuse its own sessions.
  Measured 2026-11-24: a request containing only that fixture line returned 502.
- **Why the 0.5.2 example allowlist did not cover it**: that allowlist handles `AKIA…` and
  `ghp_…` only; PEM was never added, and the problem is structural rather than a specific value.
- **Fix**: a PEM hit now requires a block shape — the header and the `END` line on **different
  lines**. Real PEM bodies are laid out line by line; fixtures and format discussions write them
  inline. Three other criteria were tried and rejected with measurements: body length (the
  truncated test sample `MIIEow...` has 6 legal characters, indistinguishable from the fixture),
  "has any content" (the fixture's `payload` placeholder counts as content), and multi-line block
  (it would flip the frozen `AC-VETO-003-01` sample to clean).
- **Residual**: a truncated real key written on one line is not flagged; a discussion quoting a
  genuine multi-line block is. Both are accepted — the former needs a body to leak, the latter is
  already a leak in the text.

### T2b: Response Injection Protection

- **Status**: Unmitigated
- **Impact**: Cannot detect a relay substituting a completely different but well-formed response
  (e.g. benign answer replaced with malicious instructions)
- **Workaround**: Cross-check critical responses against multiple providers
- **Planned fix**: fingerprint patrol + provider trust scoring (v2b)

### T3a: the model-label warning was inert for every streamed response (fixed 0.16.8)

- **Observed 2026-12-03**: 688 of 688 streamed evidence records read `model_requested: X ->
  model_responded: null`, and `model-label-mismatch` accounted for **158,139 of 163,717
  findings (96.6%)**. A warning that fires on every request is not a warning.
- **Two defects, each hiding the other.** ① `writeEvidence` derived `model_responded` from
  `outcome.body`, but on the streaming path `body` is the chunked-encoding terminator `"0"` —
  every SSE frame is forwarded to the client and never accumulated, so the value parsed to
  `null` for *all* streamed traffic. ② The per-frame window re-ran the checker on every frame,
  so each frame contributed another copy of the same fact: a 556-frame response produced 556
  findings for one comparison.
- **Fix**: the streaming path now reports the `model` it already parsed from each frame
  (`StreamOutcome.modelResponded`, no re-parsing of a body that does not exist), and
  `CheckerSpec.dedupeStreamFindings: "per-request"` collapses repeated
  `(checker, rule_id)` records within one request. Only observation-only checkers may declare
  it — a guard test fails if a blocking checker does, because dropping a frame's finding there
  could hide a real hit. Deduplication changes what is **recorded, not what is judged**: the
  `PolicyInput` list still reaches `decide()` in full, so `action_taken` and `reason` are
  unchanged.
- **What this does not fix**: an upstream that reports one model per frame for ten frames and a
  different one on the eleventh still lands one finding, attributed to the last reported model.
  `model-label-consistency` compares labels, not authenticity — T3b/T3c below is unchanged.

### T3b/T3c: Advanced Model Impersonation

- **Status**: Unmitigated
- **Impact**: v1/v2a check model **label consistency** (warning when the response label differs
  from the requested label) and v2a adds thinking-signature presence. Neither proves model
  **authenticity**
- **Workaround**: Trust upstream provider; monitor for anomalous response patterns
- **Planned fix**: fingerprint-probe checker (v2b)

### T4x: Usage Reconciliation

- **Status**: Observational in v0.3.0
- **What it does**: compares a local token estimate against upstream `usage.total_tokens` and warns
  on over-reporting (`> 1.5×` and `> 64` above the estimate). Malformed usage degrades to
  `scanner_error` + `degraded_observational`
- **Not covered**: billing reconciliation against official prices; upstream-reported usage is
  deliberately **not** copied into the evidence chain
- **Planned fix**: billing reconciliation CLI (v2b)

---

## Architectural Limitations

### Streaming warn is recorded but not reflected in `action_taken`

- **Observed**: on the streaming path, an observational (non-blocking) checker hit such as
  `dangerous-command-scan` appears in `findings[]`, but `action_taken` stays `allowed`
  (`src/gateway/core.ts`, D-11). On the non-streaming path the same hit yields `warned`.
- **Why it is registered rather than fixed**: the streaming value is resolved from the delivery
  outcome (allowed / terminated / degraded) because bytes already forwarded cannot be recalled;
  folding an observational finding into it would change a v1 semantic that the policy mapping and
  several evidence assertions depend on. Unifying the two needs its own review.
- **Practical impact**: consumers filtering on `action_taken == "warned"` see streaming
  observational hits only if they also read `findings[]`. Integration coverage:
  `tests/integration/dangerous-command-scan.test.ts`.

### Streaming Byte Irrevocability

**Issue**: Once bytes of a streaming response are forwarded to the client, they **cannot be recalled**.

**Behavior**:
- Non-streaming responses: full block (zero bytes sent) when the verdict maps to `block`
- Streaming responses: the stream is terminated after detection (`terminated_after_delivery`), but
  already-forwarded chunks remain delivered

**Mitigation**: Terminate as early as possible. Chunk-level buffering would trade latency for
coverage and is not implemented.

**Why it is not fixed (decided 2026-12-09)**: this is not a missing feature — it is the cost of
streaming, and every alternative was rejected on its own merits:

| Alternative | Why rejected |
|---|---|
| Buffer the whole response, judge, then deliver | Turns a streaming gateway into batch. The client's first byte waits for the entire answer; that is a UX and timeout change for every user to cover a case detection rarely catches. |
| Buffer only the first N frames | Detection that needs frame N+1 to fire still misses. It converts "sometimes unprotected" into "unprotected after N frames" — an attacker picks N+1. |
| Re-scan on replay | The bytes are already delivered; re-scanning them finds them again, it does not recall them. |

**What the gateway does instead**: it stops as early as it can and says so. `response_delivered
.partial` is `true`, and `reason` distinguishes `rule_hit` (judged dangerous) from
`scan_budget_exhausted` (unjudged). Consumers that need zero exposure must not use a streaming
transport, or must treat every `partial: true` record as "the tail was not judged".

---

### Streaming request budget: a resource limit, not a content verdict (2026-12-09)

**What it is**: each stream now carries a request-level budget — 30 000 ms of accumulated checker
time, or 20 000 scanned frames, whichever comes first. Exceeding it terminates delivery and records
`reason: scan_budget_exhausted`.

**Why the two thresholds**: they stop different shapes. `maxFrames` stops a stream of very many
tiny frames (each cheap, but the count is unbounded); `maxScanMs` stops a few frames that each burn
their whole tier budget. Either alone leaves the other shape open.

**The numbers are a heuristic, not a guarantee.** Measured on this machine (1296 evidence samples
with `chunk_count`): p50=150, p90=568, p99=1393, p99.9=2772, max=2777. The frame ceiling is set at
~7× the observed maximum so normal long responses have room to grow. **A threshold set too low
truncates legitimate traffic** — that is the availability cost of failing closed, not a security
gain, and it is the main way this feature can hurt.

**It is not a judgement about the content.** Reaching the limit says how long the gateway spent on
this stream; it says nothing about whether the stream is suspicious. That is why the reason is
`scan_budget_exhausted` and why **no finding is produced** — dressing a resource fact as a content
hit would be read as one by every downstream consumer.

**The signal is carried on three surfaces, because consumers differ** (code walkthrough, 5 rounds):

| Surface | Value | Who reads it |
|---|---|---|
| `reason` (evidence) | `scan_budget_exhausted` | audit / dashboards |
| `response_delivered.partial` | `true` | pipelines that only check delivery completeness |
| veto event `error.reason` | `rule_hit` \| `scan_budget_exhausted` | the client, live |

The client-side distinction is the one that changes behaviour: on `rule_hit` the bytes already
received should be treated as suspect (recall/throttle); on `scan_budget_exhausted` they are
**unjudged**, not judged-bad — the right response is to retry or send a shorter context, not to
treat the partial answer as malicious.

**What it does not do** — and why it cannot, in this form:

- **Content already delivered is not guaranteed to have been fully checked.** Terminating stops
  *further* delivery; it cannot recall frames already sent. This is the same streaming
  irrevocability described above, and the budget feature does not change it.
- **`terminated_after_delivery` does not imply "what was delivered was safe."** It means delivery
  stopped. Use `response_delivered.partial` together with `reason` to decide what to do next: a
  `partial: true` record whose reason is `scan_budget_exhausted` is a stream whose later portion was
  never inspected.
- Against a hostile upstream this bounds resource use, not exposure. An attacker who wants content
  through does not gain from exhausting the budget (delivery stops), but content delivered *before*
  the limit was still delivered.

### Evidence Chain Trust Boundary

**Issue**: The evidence chain defends against accidental corruption and cheap tampering, but **not**
against a same-privilege local adversary.

**Details**:
- SHA-256 chaining prevents casual editing of individual records
- Tail truncation (deleting last N records) leaves a self-consistent short chain — undetectable
  without external anchoring
- A user with write access to the state directory could rewrite the entire chain

**Mitigation**:
- Store evidence on read-only media for audit purposes
- Periodically export and sign evidence hashes externally
- Use centralized logging (future integration point)

**Reference**: [TEST §4](issues/4-test-validation.md#evidence-field-table)

---

### Evidence Schema

The evidence schema remains **v1**. v0.3.0 only adds an optional top-level `reason`
(`registry_unavailable`, `inject_skipped`, `window_overflow`, `checker_timeout`, `scanner_error`,
`input_malformed`); the key is absent for clean exchanges. The `canary` field stays `null` and
canary plaintext never enters the chain.

---

### Bypass Discovery Gap

**Issue**: There is **no mechanism to detect unmanaged traffic** (clients that bypass the gateway).

**Uncovered paths**:
- AI clients not configured to use the gateway baseURL
- SDKs with hardcoded endpoints
- Browser extensions making direct fetch calls
- Telemetry/metrics endpoints

**Mitigation**:
- Run `llmveto doctor` periodically to verify managed-config coverage
- Monitor network traffic for unexpected LLM API calls
- Audit-gap detection is a v3 concern

**Reference**: [ROADMAP §v3](issues/5-roadmap.md#v3--策略闭环)

---

### Structured 502 details and temporary escape (`llmveto allow-once`)

Since 0.21.0 every pre-forward 502 is self-explanatory and offers a narrow escape path, while
the default block policy is unchanged. The field-by-field contract is in
[docs/plans/2026-12-24-502-contract.md](plans/2026-12-24-502-contract.md). The boundaries that
come with it:

- **Pre-forward only.** Escape applies only to `rule_hit:*` (request-side content rules) and
  `shape_partial_coverage` (coverage gap), and only when `escapeGrantDir` is configured — the
  shipped `llmveto start` configures it as `<state-dir>/escape-grants/`; library callers that omit
  it get `escape.available=false`. Response-side blocks (`blocked_before_deliver`,
  `terminated_after_delivery`) and mid-stream vetoes have **no escape path** — they only gain
  `rule_id` attribution (`rule_id` is present for rule-hit vetoes, absent for
  `scan_budget_exhausted`). A false positive on the response side still has no way out in this
  release; registering that follow-up is deliberate rather than pretending the gap is closed.
- **Single use, time-limited, burn-on-attempt.** A grant is consumed by an atomic rename before
  forwarding; upstream failure (connection error, 5xx, timeout) does **not** refund it, so the
  user must run `allow-once` again. A grant created from the last block cannot cover a different
  or wider rule set; the 502 then carries the fixed
  `existing grant does not cover this block; run: llmveto allow-once` note. TTL defaults to 300s
  and is bounded to `[1, 1800]` seconds. A failed escaped request never enters the retry window,
  so a later identical body still reports `retry.same_body=false`.
- **TTY is a UX guard, not a security boundary.** `allow-once` requires stdin/stdout TTYs and
  refuses `CI=1`/`CI=true`, plus an exact `yes` confirmation. A same-user process can allocate a
  PTY, fake `isTTY`, or write a grant file directly — it can equally edit policy config or the
  gateway. Grants live in the same local state-directory trust domain as `policy.json` and
  evidence; nothing here protects against a same-privilege local adversary.
- **Evidence rotation or replacement and `--seq`.** `--seq` selects a sequence number in the
  current `<state-dir>/evidence.jsonl` only; after rotation/export/replay the same seq may point
  at a different record. The CLI summary prints `ts` and `request_body_sha256` so the user can
  cross-check before confirming; no cross-file verification is claimed.
- **Invalid UTF-8 normalization.** `request_body_sha256` is computed over the text after the
  gateway has decoded the raw bytes with `toString("utf8")`; replacement characters mean two
  different raw byte sequences can hash to the same value. The hash identifies the processed
  body, not the original bytes.
- **Claim failure is visible, never silent.** A rename failure other than `ENOENT`/`EEXIST`
  is reported as `escape.note="claim_failed"` (fixed text plus one stderr line), the grant file is
  preserved, and the request stays blocked; it is never treated as "no grant".
- **Crash window between claim and evidence.** The atomic claim (rename to
  `<grant_id>.used.<pid>.<random>.<ms>.json`) happens before forwarding and evidence is written
  after the outcome. A hard crash in between leaves no evidence record; the `.used*.json` file
  (whose name carries `grant_id`) is the only consumption trace. This narrow window is not claimed
  to be eliminated.
- **Redaction is not confidentiality of the digest.** A 502 contains `hit.prefix`, `hit.len`, and
  the unsalted `hit.sha256`; the full matched string is never echoed. A short or low-entropy hit
  can still be guessed offline from its prefix/length/hash — treat the digest as evidence
  correlation, not as a secret.
- **Retry memory is in-process only.** The same-body window is an in-memory LRU of at most 1024
  bodies with a 600,000 ms TTL from the last block, refreshed on repeats, cleared on restart, and
  never written to disk or evidence. It is advisory text, not an enforcement mechanism.
- **DSH rendering is a follow-up.** This repository defines and tests the machine-readable 502
  contract and the self-contained `message`; rendering cards or capture/action buttons in the DSH
  frontend is external work, not delivered here.

## Performance Constraints

### G1/G2/G3 Thresholds May Vary by Environment

**Expected overhead**:
- **G1 (TTFT delta)**: p95 < 5 ms, p99 < 12 ms (per streaming chunk)
- **G2 (request gate delta)**: ≤8 KB: 3 ms, ≤64 KB: 10 ms, ≤512 KB: 40 ms
- **G3 (checker execution budget)**: 8 KB: 20 ms, 32 KB: 50 ms, 512 KB: 120 ms

**Known slow environments**:
- Windows native (tail latency worse than WSL2/Linux)
- Network-mounted state directories (NFS/SMB)
- Heavily loaded systems (CPU > 80%)

On local Windows the 64 KB G2 tier has been observed above its 10 ms p95 limit while p50 stays
around 1.2 ms; `ubuntu-latest` CI is the authoritative environment for that gate.

**Mitigation**:
- Run benchmarks on your environment: `npm run bench`
- If thresholds are exceeded consistently, file an issue with benchmark output
- Consider running the gateway on a dedicated machine for production use

### What the published latency numbers measure (and what they do not)

Every number above comes from a **loopback mock upstream**: the bench harness starts the gateway and
the upstream in one process, both on `127.0.0.1`, and measures the paired difference
`t(through the gateway) − t(direct)`. That answers "is the gateway itself slow" — it does **not**
answer "what does enabling the gateway cost me against a real relay, over a real network".

Those are different questions. Adding 1.5 ms in front of a 50 ms round trip is not the same
proposition as adding 1.5 ms in front of a 5 ms loopback call; TLS handshakes, DNS, and the relay's
own RTT are not in the measurement at all. The loopback figure is an honest floor for the gateway's
own cost and nothing more.

For the real-network version there is a manual harness — same method, real upstream, not run in CI
(network jitter, credentials, and the cost of a few hundred real requests):

```bash
LLMVETO_BENCH_REAL_UPSTREAM=https://api.openai.com \
LLMVETO_BENCH_REAL_KEY=sk-… \
LLMVETO_BENCH_REAL_MODEL=gpt-4o-mini \
bun run bench/http-harness-real.ts
```

It prints the same paired-delta percentiles over TLS against your upstream. Do not quote one number
as the other.

---

### Budget Overrun Behavior

**Issue**: An over-budget checker result is rewritten to `checker_timeout` **after** the checker
returns (JavaScript cannot preempt a synchronous pure function). This is a verdict surface, not a
kill switch.

**Timeouts are confirmed before they count** (since 2026-12-02): a single slow execution is a
measurement of *that run*, not a judgment about the content. GC pauses, scheduler delays and
neighbouring processes are unrelated to whether the payload is dangerous. When the first attempt
exceeds its budget, the same input is re-run (checkers are pure functions, so the verdict is
identical and only the time differs); the result is accepted if any attempt lands inside the
budget. Only `TIMEOUT_CONFIRM_ATTEMPTS` consecutive over-budget attempts produce
`checker_timeout`. This keeps the fail-closed mapping for genuinely oversized/slow inputs while
excluding one-off stalls.

Why this exists: on 2026-12-02 a 1.9 MB request was aborted mid-stream (`llmveto:veto-mid-stream`)
because `canary-return-scan` occasionally exceeded the 12 ms per-frame gate — its measured p99 was
0.04 ms and its max was 20.2 ms. Of 42 requests at that size, 9 (21.4%) were aborted and 33 of the
same size passed; the content was a build log, entirely benign.

**Consequences**:
- Safety-class checkers (`block` on error) still fail closed on a *confirmed* `checker_timeout`
- Observational checkers degrade to `degraded_observational`
- Large payloads (> 512 KB) can still exceed the top G3 tier — but now only if the input is
  genuinely that expensive, not because one frame hit a GC pause
- Streaming per-frame budgets are `MAX(G1_PER_CHUNK, G3-by-frame-size)`, not a flat 12 ms: 12 ms is
  a *latency* target (G1 p99 TTFT delta), not a cap on how long judging one frame may take

**Mitigation**: Split large requests at the application layer; inspect `reason` and
`findings[]` entries in evidence. Confirmations add at most one extra checker invocation per
over-budget frame.

### Blocked Requests Always State Why

A `blocked_before_forward` record used to omit the top-level `reason` whenever the block came from
a rule hit (`verdict=finding`) rather than a checker error — 33/33 such records had no `reason`
key, so automated consumers (alerts, dashboards, `verify` summaries) could not tell *why* the
request was refused without parsing `findings[]`.

Since 2026-12-02 the reason is written as `rule_hit:<rule_id>` (or `rule_hit:<checker_id>` when the
finding carries no rule id). This prefix is deliberately **separate** from the §4.5 vocabulary,
whose values mean "the gateway could not cover this traffic" — a content hit is the opposite:
it covered it and judged it dangerous.

### `shape_partial_coverage` now states where it fired

`shape_partial_coverage` is the coverage guard: a credential the scanner finds in the raw body must
also appear in what the projection actually read, otherwise the request is refused. When it fires it
returns 502 with `reason = shape_partial_coverage` and **no findings** — by construction, since it is
not a rule hit.

That made the two very different situations indistinguishable in evidence: *a credential really did
sit in a field no projection covers* (intended block) versus *the guard compared the wrong strings*
(false positive). 2026-11-25 and 2026-12-15 each produced six consecutive refusals of this shape
(`findings = []`, `body_capture = metadata_only`) and, with no body snapshot kept, they could only be
worked around by starting a new session.

Since 2026-12-16 the guard can emit diagnostics; since 2026-12-17 they are opt-in, and since 0.20.0
they also go to a rotating per-process JSONL file. Start the gateway with
`LLMVETO_COVERAGE_DIAGNOSTICS=1` (or `true`) to enable both. The stderr line (kept for tailing) is:

```
[llmveto] shape_partial_coverage request/scan#2@58 hit=sk-ant-a… projection=no projectionChars=2
```

and one JSONL record per refusal is appended to `<state-dir>/gateway.diagnostics.<pid>.jsonl`:

```json
{"ts":"2026-12-22T00:00:00.000Z","request_id":"…","session_id":"…","route":"claude/anthropic","reason":"shape_partial_coverage","rule_id":"anthropic-sk-ant","hit_prefix":"sk-ant-a…","hit_sha256":"…","hit_len":36,"scan_index":0,"offset":58,"json_path":"metadata.note","projection_status":"no","projection_chars":2,"request_body_sha256":"…"}
```

- `scan#N` is which of the four scan shapes fired (raw text, newline-restored, decoded values,
  decoded JSON text); `@58` is the character offset in that text
- `hit=` / `hit_prefix` is the matched credential truncated to `min(8, floor(hit_len / 3))` code
  points (6–8 for the shipped rules) plus `…` — enough to tell which prefix and rule matched, not
  enough to reconstruct a key
- `projection=` says why it did not count as "seen"; for an emitted record it is always `no`
- `json_path` names the first string value whose decoded content contains the match (`metadata.note`,
  `messages[1].content`; a root string value is `""`). It is mapped only for `scan_index = 0`; other
  scan shapes report `null`. Mapping failures are explicit: `SKIPPED_SIZE_LIMIT` (>2,000,000 bytes),
  `SKIPPED_PARSE`, `SKIPPED_BUDGET` (10,000 nodes), `SKIPPED_DEPTH` (>32), `SKIPPED_PATH_LEN`
  (>256 code points). Keys containing the match are redacted to `["<redacted>"]`; if the assembled
  path would still contain the full match, the whole path is `["<redacted>"]` instead. Key names
  that do not contain the full match are kept verbatim, so a key may still include a fragment of
  the match (never the full value).

**Boundaries and accepted risks** (opt-in; off by default; decisions and response bodies unchanged):

- **Per-process files**: `gateway.diagnostics.<pid>.jsonl`, archives `.1`–`.3` (KEEP=3, oldest
  dropped), rotated at 5 MB. After the first hit, each hit does one `stat` + one `append`
  (synchronous); the first hit also reads at most 64 bytes for the pid tag, and rotation adds an
  `unlink` plus renames. No `fsync`, no retry; mode 0600 is requested on POSIX (Windows does not
  enforce the token mode). A single record above 2048 bytes is skipped (stderr still prints; the
  writer adds no line of its own — the refusal's stderr diagnostic is the only signal); the current
  file never exceeds 5 MB after a write. A process's first line is `#pid=<pid>`; an
  existing file with a missing/other pid tag is rotated before writing and never appended to.
- **Stale files are not cleaned up**: a dead process's files stay in the state dir (at most four per
  pid). Delete `gateway.diagnostics.*.jsonl` manually when they are no longer needed.
- **No full credential is written**: only the prefix, length, unsalted SHA-256 of the match, and a
  hash of the request body. `hit_sha256` is unkeyed and exists for equality forensics only; a
  short/low-entropy match can be guessed offline, and it is not a secrecy guarantee.
- **Duplicate JSON keys are a blind spot**: `JSON.parse` keeps the last value, so a match in a
  shadowed duplicate key's value yields `json_path = null` (or the path of the surviving value).
  Key-only matches also yield `null`; keys are not matched for paths. A real key named `<redacted>`
  is indistinguishable from a redacted key.
- **Synchronous I/O on the 502 path**: the JSONL write and `json_path` mapping run inline on the
  rare `shape_partial_coverage` refusal. The mapping is bounded (one parse of ≤2,000,000 bytes,
  ≤10,000 nodes), but the write has no wall-clock timeout; disk contention or a network-backed state
  dir can stall the refusal. I/O failures only add a stderr line
  (`[llmveto] diagnostics_jsonl_write_failed <op> <errno>`); three consecutive failures emit
  `[llmveto] diagnostics_jsonl_disabled consecutive_failures=3` and stop JSONL attempts until the
  process restarts. The 502 response is unaffected.
- **Same-PID concurrency**: container restarts/PID reuse can have two processes append to the same
  pid file; `appendFileSync` with ≤2048-byte lines does not guarantee cross-process atomicity, so a
  torn line is possible. Readers should skip `#`-prefixed and unparsable lines.
- **Request direction only**: these diagnostics cover the `shape_partial_coverage` raised while
  judging the request body; a response-side shape refusal is not logged.
- **Not in evidence**: `evidence.jsonl` keeps only `reason = shape_partial_coverage`; it does not
  carry the diagnostic record (the JSONL record's `request_body_sha256` and request id correlate the
  two). Turning the switch off returns to silent behavior.

**Operational trap, found the same day**: fixing this in `src/` is not enough when the running
gateway was started from an installed build. On 2026-12-16 the live process was still executing a
`dist/` built the previous evening, so a third round of six refusals (2,902,581 bytes, again
`findings = []`) hit a binary that did not contain the fix. Restarting the daemon is what makes any
`src/` change take effect — the evidence chain's `reason` will not change until the process that
writes it is the one that was rebuilt.

**Not the same thing**: a credential *quoted inside message content* is not this guard at all — it is
`egress-secret-scan` (`reason = rule_hit:<rule_id>`), which blocks by design. Escaping the prefix
(`\u0073k-…`) does not evade it, because the scan unit carries a decoded projection beside the raw
text. The coverage guard's job is the *other* half: fields no projection reads.

---

## Rejection explanations are category-level only

Beginning in v0.18.0, a pre-forward rejection response includes a static type/message explaining the broad reason (for example, a content rule matched or the request shape was not covered). It does **not** include the request ID, seq, field path, rule ID, matched text, or a command to retrieve the corresponding evidence row. This is intentional for this release: the diagnostics are inline and non-correlating; use the existing local evidence file and `llmveto verify` for chain integrity, not the response text as proof of delivery or durability. Request-to-record correlation and a dedicated explain command are deferred to a separately designed feature.

The explanation is a category-level aid, not a guarantee that a credential is valid or that a field is safe. A missing path/message detail means it could not be safely identified, not that the request was clean.

---

## Client Compatibility

### Unsupported Clients

The following clients are **not officially onboarded** in v0.3.0:
- Claude Code
- Codex
- promptfoo
- Custom agents using SDK direct connections

**Workaround**: Manually point their baseURL at the gateway. They will not appear in
`MANAGED_CONFIG_IDS`, `doctor` will not verify them, and canary injection will not apply
(only the four managed routes are injected).

**Planned fix**: multi-client onboarding (v2b)

---

### Discussing credential formats conflicts with blocking-class secret scanning

- **Observed 2026-11-23/24**: while fixing `egress-secret-scan`, the agent created
  format-valid probe keys to verify gitleaks and detect-secrets, and printed an API key from the
  shell environment while surveying the toolchain. All of that entered the session transcript.
  Because the gateway forwards the whole conversation on every request, and the checker is
  blocking-class, **every subsequent request was refused** — 17 distinct strings, one of them a
  real (balance-exhausted)SiliconFlow key, the other 16 self-made test values.
- **The scanner was right about the real key, and wrong about our own fixtures.** A real key
  should be blocked; arbitrary probe values are indistinguishable from keys by construction. This
  is still not a reason to widen the allowlist by pattern. The 2026-12-30 update below takes the
  narrow route: only exact SHA-256 digests of repository fixtures already known to be synthetic,
  plus a structural placeholder rule; the fixture literals themselves were removed from tests.
- **Operational consequence**: a session that quotes a *new* high-entropy credential sample
  (writing a fixture key, debugging this checker, reviewing a leak) can still be refused
  afterwards, even if the value is fake, because the scanner cannot tell. Known historical
  fixtures and obvious sequential placeholders no longer trigger. Start a fresh session, or use
  `llmveto allow-once` for a one-shot forward.
- **Working practice that avoids it**: refer to credentials indirectly (`the SiliconFlow key`,
  `sk-xxxx`) instead of pasting them; when a value must be printed for debugging, print a
  length/count rather than the value (`grep -c`, `${#VAR}`), which is what the tooling surveys
  should have done from the start. New positive test probes are generated at runtime.
- **Verified**: with the documented-example allowlist (0.5.2) the two vendor examples no longer
  trigger blocking; the remaining matches in a polluted transcript are genuine-looking values and
  blocking on them is the intended behaviour. In 0.21.1, regression tests cover the sequential
  placeholder rule, the historical digest allowlist, runtime-generated T1b probes, and repo
  hygiene.

#### 2026-12-30: static fixture false positives (fixed 0.21.1)

- **What happened**: even after 0.5.2, repository test fixtures such as `sk-` plus the lowercase
  alphabet (len 29, hit digest `693f5072…`) or the T1b `ghp_`/`AKIA` values kept recurring in DSH
  session history. Every later gateway request re-scanned that history and returned 502
  `rule_hit:openai-sk`, making the gateway unusable for a session that had merely read a test
  file. Attribution was correct — no real credential was involved; the scanner was enforcing a
  literal that we ourselves wrote.
- **Fix (three layers)**:
  1. `egress-secret-scan` now treats ascending/descending alphanumeric runs of 8+ characters as
     placeholders (a real high-entropy key essentially never contains one) and exempts 12
     recorded historical synthetic fixtures by exact SHA-256 of the complete matched value. Rules
     and thresholds are otherwise unchanged; a random key still blocks.
  2. Positive test probes moved to `tests/utils/synthetic-secrets.ts` and are generated at
     runtime; T1b YAML carries case metadata only. `tests/unit/checkers/repo-hygiene.test.ts`
     fails if a tracked text file contains a reportable credential literal.
  3. Historical fixture strings that remain in this changelog, `specification.yaml`, and
     `.gitleaks.toml` are covered by the same exact-digest allowlist. They are data, not detector
     patterns.
- **Residual**: the scanner is still content-only. A newly generated high-entropy fake key is
  indistinguishable from a real key and will block; use `llmveto allow-once` for one request or
  regenerate test values. The exemption is auditable but exact-value: revoking it is a code
  change, and adding a value requires recording its digest rather than widening a pattern.
- **Why not just exempt low-entropy keys in general**: the low-entropy key and the hand-typed
  fake shared a shape with real but weak credentials. Only the exact recorded fixtures and
  structural placeholder shapes are safe to exempt; "looks human-written" is not.

### Providers pointing straight at the upstream are unprotected

- **Measured 2026-11-24**: the dsh profile lists `ailb` with
  `baseURL: https://lab.iwhalecloud.com/gpt-proxy/v1`, i.e. **straight at the vendor**, while
  `whalecloud` points at `http://127.0.0.1:8787/dsh/cliproxy`. Traffic from `ailb` never reaches
  the gateway: no canary, no command scan, no evidence record.
- **How to tell which side a request took**: `curl -s http://127.0.0.1:8787/_llmveto/metrics`
  should increase, and `~/.llmveto/evidence.jsonl` should gain a record whose `client` is `dsh`.
  During the 2026-11-24 session the gateway logged **zero** records over 15 minutes of `ailb`
  traffic while those were happening — the counter is a reliable check.
- **Why it is left as is**: a direct-upstream provider is the deliberate escape hatch when the
  gateway itself is the problem (see the documented-example false positive fixed in 0.5.2 —
  before that fix, any conversation containing `AKIAIOSFODNN7EXAMPLE` was blocked, so a working
  bypass was needed to keep developing).
- **Consequence to state plainly**: while working through a direct-upstream provider, the
  protections described in the README do not apply. Switch the provider to the gateway route to
  get them; the trade is that a checker false positive then interrupts the session.
- **2026-12-03 update — the escape hatch is now the default, not a manual edit**: while the
  gateway is still experimental, a direct-upstream provider is the only way to keep working when
  the gateway itself is the thing that is broken. `doctor --write-managed-config` used to make
  this fragile: one run of a command whose *purpose looks like checking* silently re-pointed
  every managed provider back at the gateway. Writing now requires the env var
  `LLMVETO_CONFIRM_MANAGED_WRITE=1` **in addition to** the flag, enforced inside each adapter so a
  future write path cannot bypass it; an unconfirmed run writes nothing and reports SKIP. This
  entry no longer assumes the user will remember not to re-point things.
- **Bypassing the gateway does not fix a blocked session.** On 2026-12-03 a session pointed at
  `ailb` through the gateway had 30 `blocked_before_forward` records over two hours, all
  `rule_hit:remote-pipe-exec` on 1.6–2 MB requests, interleaved with 236 `allowed` ones — the
  session history carried a `curl … | sh` snippet inside the 300-character window. Changing the
  endpoint does not remove that text from the history; starting a fresh session does. Read
  `evidence.jsonl` before concluding the gateway is unreachable or misrouted.

### ACP CLI clients (trae, codebuddy) bypass the gateway by design

- **What they are**: `traecli acp serve` and the codebuddy link are **first-party vendor CLIs**
  launched by DSH as ACP subprocesses. DSH talks to them over a pipe, not HTTP, and their provider
  configuration carries no `baseURL` — there is nothing for the gateway to rewrite.
- **Consequence**: canary injection, the command scan and the evidence trail do **not** cover
  traffic from these two clients. This is the same boundary the README states for any non-onboarded
  client ("installing the gateway ≠ being protected").
- **Why it is accepted rather than fixed riding v1**: covering a process that dials the vendor
  itself needs TLS interception (`HTTPS_PROXY` + a trusted CA), which is a v3 item and conflicts
  with the current "no CA installation" property.
- **Threat-model note**: their model backends are first-party vendor services (ByteDance Seed via
  trae, Tencent for codebuddy), not third-party relay stations. The relay-poisoning risk this
  project targets does not apply to them, which is why model-authenticity probing of their model
  lists is explicitly **not** planned (see `docs/TODO-PLAN-2026-11-23.md` P1-6).
- **If this changes**: a future CLI that accepts a configurable base URL should be onboarded like
  any other provider (managed config id + route + doctor assertion).

### OpenCode v2 Integration Quirks

**Known symptom**: `doctor --write-managed-config` succeeds but OpenCode still connects directly
to the upstream, and evidence shows `client="unknown"`.

**Workaround**:
1. Verify `~/.config/opencode/opencode.json` has the correct `provider.baseURL`
2. Restart the OpenCode session after the config change
3. If it persists, configure manually (see [QUICKSTART](QUICKSTART.md))

---

## Documentation Gaps

No documentation item is open (as of 2026-12-24, v0.20.2). The four items previously listed here
were resolved in v0.18.4:

- **Advanced configuration reference** → [CONFIGURATION.md](CONFIGURATION.md) lists every
  environment variable, its default and which process reads it; the README table stays as the
  quick subset.
- **Evidence schema deep-dive** → the frozen field table in [TEST §4](issues/4-test-validation.md)
  plus `src/evidence/schema.ts` (types and required-field list) are the single source of truth;
  `llmveto verify` checks the chain.
- **Integration guide for custom AI clients** → [README](../README.md) "Path-routing convention"
  and the FAQ cover it: an OpenAI/Anthropic/Responses-compatible client only needs a baseURL
  pointing at `http://127.0.0.1:8787/<client>/<provider>`; `llmveto doctor --write-managed-config`
  writes the five managed clients.
- **Troubleshooting decision tree** → [FAQ](FAQ.md) "Troubleshooting" (port in use, unexpected
  blocks, drift, performance) and [QUICKSTART](QUICKSTART.md) §9.

**Not planned**: a separate per-client setup walkthrough. Client config formats change faster
than a static guide can track; the maintained path is `llmveto doctor` (which reports drift and
can rewrite managed entries) plus each client's own documentation.

**Workaround**: none needed — see [FAQ](FAQ.md) or file a GitHub Issue.

---

## Deprecation Warnings

### Node.js < 18 Support

**Status**: Deprecated since v0.2.0. The npm distribution requires Node.js ≥ 18.

### Bun Build Artifacts

**Status**: Not part of the official distribution. `bun build --compile` output is experimental and
not tested in CI. Use the npm distribution for production.

---

## Gate Tooling Limitations

### `python-health` fails on a repository with no Python

- **What happens**: `xp-gate check --all` reports one failure on this repository — `python-health` —
  whose own output says `Tools: (not probed — no Python signal in this project)` and skips every
  tool, then fails.
- **The trigger is narrower than "no venv"** (corrected 2026-12-09): the gate walks the tree
  looking for a `.py` file and gives up after depth 4 (or 5000 entries), returning `inconclusive`.
  An `inconclusive` walk is then reported as unhealthy. So the failure appears only because this
  repository has a directory at depth 4 (`tests/unit/gateway/protocols/__snapshots__/`); remove it
  and the same repository reports healthy. Measured both ways.
- **Why it is not fixed here**: it is a defect in the gate, not in the project. Creating a venv or
  flattening the tree to suit a directory-depth heuristic would make the gate green without making
  anything true.
- **Upstream**: reported as [xp-gate#921](https://github.com/boyingliu01/xp-gate/issues/921),
  including the minimal reproduction (a fixture with zero `.py` files and one deep directory fails;
  the same fixture without it passes).
- **What to do with the verdict**: treat this gate as **not applicable** for this repository until
  #921 is fixed. Every other gate passes.

### A gate configuration key that does not exist fails silently

- **Observed 2026-12-04 → 2026-12-09**: a `.principlesrc` using `rules.clean-code.magic-numbers
  .excludePaths` produced clean results. The installed xp-gate (v0.41.91) does not implement
  `excludePaths`; the rule supports only a global list of exempted **values** (`exclude`). The
  unknown key was ignored without a warning, so the gate reported "nothing here" while the real
  count was 48. A configuration treating a value as exempt and a configuration that does nothing
  are indistinguishable on stdout.
- **How it was found**: by removing the file and re-measuring, not by any signal from the tool.
- **Upstream**: reported as [xp-gate#922](https://github.com/boyingliu01/xp-gate/issues/922).
- **Working practice, independent of whether the report is acted on**: after adding any
  configuration to a gate, verify it **changes** the result in the expected direction *and* run a
  negative control (a case that must still fail). This is the same discipline as the probe-validity
  rule in AGENTS.md, applied to configuration rather than to tools.

### Windows `check --all` does not verify four gates on xp-gate 0.41.145 (three fixed upstream in 0.41.148)

- **What happens (measured 2026-12-20 on this machine)**: `npx xp-gate check --all` exits 0 and
  prints `10 passed / 3 not-applicable / 10 total`, but four of the gates it appears to have run are
  not verified:
  - **Gate 3** → `⚠️ WARN - lizard produced no parsable results; complexity not verified`
  - **Gate 10** → `⏭️ SKIPPED - SAST (semgrep output unparseable)`; semgrep's own stderr:
    `The command line is too long.`
  - **Gate 13** → `⏭️ SKIPPED - Gate 13: Compiler Strictness (gate-13-compiler-strictness.sh not found)`
  - **Gate 1** → `⏭️ SKIPPED - Code quality: no changed code files in this run (scope: diff)` on a
    clean tree in the same run
  The summary tally counts SKIP and WARN under `passed`; `10 passed` is not ten verified gates.
- **Why (xp-gate-side, not an llmveto defect)**:
  - *Gate 3 and Gate 10 — the `cmd.exe` 8,191-character argv ceiling.* The TypeScript gate
    implementations pass every scanned file as an absolute path through `runTool`, which on Windows
    runs through `cmd.exe` (`shell: true`). The 274 tracked files here add up to 14,403 characters
    in one argv. Gate 3 sizes its lizard batches from `platformArgMax()`, which reads
    `getconf ARG_MAX`; on Windows that fails and falls back to a Linux 2 MiB assumption, so the
    budget is 1 MiB and all 274 paths go into one batch. Gate 10 (`gates/gate-9.ts`) passes 274
    file targets to `semgrep` in one command. Reproduced directly: `spawnSync('lizard', [...274
    paths], { shell: true })` returns status 1, empty stdout, `The command line is too long.`; the
    same files in ≤ 8,000-character batches return 4,592 rows of CSV.
  - *Gate 1 and Gate 13 — the CLI path that runs pre-commit gate bodies.* Under `--all` of 0.41.145
    the gate bodies are invoked without `GATE_DIR`, so gate-13's entry cannot find its adapter
    script and SKIPs; gate 1's body is given an empty diff instead of the tree and SKIPs. Both are
    fixed in xp-gate 0.41.148 (#984, #985: `runBashGate` exports `GATE_DIR`, and full mode sets
    `GATE_SCOPE=all`). Gate 10's argument shape changed there too (#987: directory targets +
    `--include` per basename). Gate 3's TS path is unchanged in 0.41.148. The shell-side Gate 3 was
    xp-gate#613.
- **Upstream**: xp-gate#1050 (TS Gate 3 on Windows, with the direct argv reproduction);
  xp-gate#984 / #985 / #987 for the `--all` skips (fixed in 0.41.148).
- **What was verified instead (same machine, same day)**:
  - Gate 3: `XP_GATE_LIZARD_ARGV_BUDGET=8000 npx xp-gate check --all` → `✅ PASSED - All functions
    within complexity threshold (5)`. The batched lizard run produced 4,592 function rows and no
    function with CCN > 5. (The TS gate is flat-threshold; the `.ccn-baseline.json` ratchet belongs
    to the pre-commit shell gate, which ran on the commit that added this entry.)
  - Gate 3, `GATE_DIR` variant: adding `GATE_DIR="$HOME/.config/xp-gate/adapters"` (the setting the
    next bullet uses for Gate 13) makes Gate 3 run the hook-context shell body over the **whole
    tracked tree** in flat-threshold mode: the file list reaches lizard as absolute Windows paths
    (so the `tests/` filter does not drop test files), the repo-root `.ccn-baseline.json` ratchet is
    not consulted, and `bench/`, `scripts/`, `var/` are graded as ordinary source. On 115352c this
    also prints `✅ PASSED - All functions within complexity threshold (5)`; before 115352c it
    blocked on one `tests/` callback (CCN 15) that the hook/ratchet run never grades, which is why
    that callback was split (commit `115352c`, 22 tests before and after).
  - Gate 13: with `GATE_DIR=$HOME/.config/xp-gate/adapters` the gate body runs and reports
    `No staged C/C++ source files — nothing to compile` and `No compile-time checker declared`
    (the repository is TypeScript). Nothing for this gate to compile, but the body ran.
  - Gate 1: `npx biome check .` → 270 files checked, no errors or warnings (one informational
    config-version suggestion).
  - Gate 10: `semgrep scan --config=p/security-audit --disable-version-check --metrics=off .` →
    279 tracked files scanned, 32 rules run, 0 findings, 0 errors.
  - Gates 0/5/9/11/12/12b/12c and the shell-side Gate 3 are covered by `git commit`; the commit
    that added this entry passed them.
- **What to do with the verdict**: on xp-gate 0.41.145, do not read the `--all` summary as evidence
  for Gates 1/3/10/13. On ≥ 0.41.148, Gates 1/10/13 should run; Gate 3 still needs a small
  `XP_GATE_LIZARD_ARGV_BUDGET` until #1050 is fixed. The independent runs above are the evidence for
  those gates in this repository right now.

### The evil-relay matrix is fixture validation, not detection (2026-12-20)

- **What the suite actually does**: `tests/integration/relay-detection.test.ts` with
  `RELAY_MATRIX=1` starts each of the 13 opponents and checks lifecycle (start, address shape,
  invalid-name rejection), checks that every opponent has a T5a fixture with an explicit
  `expected.verdict` / `expected.action` / `expected.rationale`, and the "action" cases only restate
  the fixture's own declared values. **It never sends a request to a relay URL or through the
  gateway**, so it does not measure whether a poisoned response is caught. The false-positive half
  of the file does call the shipped checkers on the `FP-T5a-RELAY-*` samples.
- **The T5a fixtures are targets, not current output**: their `expected.checker` / `rule_id` name
  detectors and rules that are not shipped (e.g. `covert-channel`, `content-filtering`,
  `instruction-override`, `malformed-arguments`, `noise-injection`, `truncated-response`,
  `template-response`, `contradictory-context`). `testkit/evil-relay.ts` transforms the request
  body and returns it as the response, so the opponents do not emulate an upstream that poisons a
  response either.
- **Why registered rather than rewritten now**: AC-V2a-09 only asks that the opponents can be
  started/stopped and that each has a fixture declaring its expectation — which is what runs.
  Making this an end-to-end detection matrix means per-opponent upstream response templates,
  fixture expectations aligned with shipped detectors, and new expected-outcome cases; that is a
  v2a follow-up, not a wiring fix. The real gateway detection surface is covered by
  `tests/integration/detection-matrix.test.ts` (real checkers over threat fixtures), the
  false-positive matrix, `tests/integration/tool-call-shape-gateway.test.ts` (real gateway), and
  the local relay simulation in `docs/relay-simulation-2026-12.md` (also synthetic, not a
  third-party relay).
- **Where it is stated to users**: README → *How to verify yourself* item 2 and
  `docs/QUICKSTART.md`; the test file's header comment says the same.

### Evidence grows without bound; rotation is manual by design (2026-12-11)

`evidence.jsonl` is a single append-only file. At ~31 KB per record it reached 305 MB in three
months on this machine. Nothing rotates it, and `verify` / `doctor` / `audit` all read that one path.

**Why it cannot simply be truncated or trimmed**: `verify` requires `seq === line number (0-based)`
and an unbroken chain from 0. Truncating resets `seq` and breaks the chain, so `verify` reports
`chain_broken` and `doctor`'s `evidence-chain` and `coverage-counters` both go DEGRADED — a state
that health checks keep reading without anyone noticing.

**What to do**: `llmveto evidence archive` verifies the current chain, writes it to
`evidence-archive-<timestamp>_<records>.jsonl.gz`, and leaves the original untouched. Restart the
gateway afterwards to begin a fresh chain. `doctor` shows a WARN (never FAIL) once the file passes
256 MB — a large file means history accumulated, not that anything is wrong.

**Deliberate choices worth knowing**:

- **Archives are never deleted automatically.** They are evidence; retention is the operator's call.
- **The original is not removed by the command.** Archiving succeeds, then rebuilding fails (disk
  full, permissions) would otherwise lose data silently. The order is archive → verify → restart.
- **`audit`'s window only sees the current chain.** After rotation, traffic from archived segments is
  outside `audit`'s view. That is a narrowing of behaviour, stated here rather than discovered later;
  `llmveto verify` on an archive (after gunzip) still checks that segment's integrity.
- **Compressed archives are not read by `verify` directly.** Gunzip first. Supporting `.gz` in
  `verify` is a separate change; it was not bundled here.

### T1a stream scanning: the tail window could be pushed out (fixed 2026-12-11)

`canary-return-scan`'s streaming path judged `(previous_tail + chunk).slice(-4096)`. The frame
boundary is chosen by the upstream, so an attacker who cannot change the canary's bytes can still
choose which frames they land in. If a canary starts at the end of one frame and continues at the
start of the next, a long filler at the *end of the second frame* pushes the first half out of the
4096-unit window and the two halves never meet. **Measured on the old implementation: clean. This
is a real bypass, not a theoretical bound.**

The window size never matched its purpose. Matching needs to cover exactly one boundary, and the
canary is 27 characters, so keeping 26 is sufficient for **any** split regardless of how much filler
surrounds it — a bounded window of 4096 is simultaneously too small (filler > 4096 defeats it) and
unnecessarily large.

The streaming path now keeps a fixed 26-character overlap and judges `overlap + full chunk`. Window
state is constant at 43 bytes instead of up to 4096 units. Measured per-frame cost: 0.005 ms at
512 B and 4 KB frames, 0.046 ms at 64 KB.

**What is deliberately not detected**: a canary with filler inserted *between* its halves. That is
not a miss — the bytes are no longer the canary. Treating it as a hit would manufacture false
positives, and interrupting a canary gains an attacker nothing (they can simply not send it).

**A correction worth recording**: the original issue reproduced the bypass as
`["llmveto-canary", filler + "-abc123def456"]`, which breaks the canary in the middle and therefore
*should not* fire. The actual failure needs the continuation at the start of the next frame with the
filler after it. The report's conclusion was right and its example was wrong; the regression test
pins the real shape, and a separate case asserts the broken-canary shape stays clean.

`dangerous-command-scan` still uses a 4096-unit tail window. That checker matches regexes over
prose, where a bounded window is the intended cost bound and there is no fixed-length needle whose
split could be pushed out — the reasoning above does not transfer to it.

### A CCN reading error of my own, and what it cost (2026-12-12)

While investigating whether a lizard upgrade could shift its CSV columns, I inverted the column
order **myself** and reported the consequences as facts. They were wrong, and this entry exists so
the wrong version is not the one a future reader finds.

`lizard --csv` emits `NLOC, CCN, token, PARAM, length, …` — column **0 is NLOC**, column 1 is CCN
(`lizard_ext/csvoutput.py`, visible with `--verbose`). `scripts/ccn-report.cjs` read `cols[1]`, which
was correct. I "fixed" it to `cols[0]`, which made it record line counts, then built an explanation
on top: that the baseline had always held NLOC, that lizard's TypeScript counting had a +2 offset,
that 666 functions were "really" over threshold. **None of that was true.**

What is true:

| Claim I made | Reality |
|---|---|
| `ccn-report.cjs` had an off-by-one | It did not; my "fix" introduced one |
| lizard adds +2 and ignores single-line functions | It does neither — I was reading NLOC |
| The gate's 292 was phantom | The gate reads `columns[1]` (CCN) and was correct |

Reverted: `ccn-report.cjs` back to `cols[1]`, baseline regenerated (1161 functions, `scanProviders`
= 6), the local gate patch deleted (it also narrowed the scan to four roots and would have hidden
`tests/` and `var/` violations), and pristine xp-gate reinstalled.

**Lesson worth keeping**: the two engines disagreed, and I resolved the disagreement by deciding
which one I believed instead of re-reading the format definition. A one-line look at the CSV header
would have settled it before anything was changed. When two measurements disagree, the next step is
to read the specification, not to pick the more convenient number.

### Canary injection contradicts its own spec for requests with no user message (found 2026-12-14)

`inject()` places the canary in the **last message**, whatever its role, as long as that message is
not a `tool` message. So a request whose only message is `system` gets a canary written into that
system message.

Two places say the opposite:

- `docs/plans/2026-09-27-v2a-requirements.md` line 118 and A-MIN2: "body 不可解析为 JSON，或整请求无
  user message → **不注入**", with A-MIN2 explicitly requiring "整请求无 user message → 落分支 6".
- `src/gateway/protocols/outcome.ts` states its shape check follows "注入逻辑的『无 user message →
  inject_skipped』同口径".

Found by a test written for a different purpose — asserting that every refusing path returns the
request body byte-for-byte. Eight of nine cases held; the one that did not is this one, because the
case is not a refusal at all today.

**Not changed here.** Which behaviour is correct is a product decision, not a refactor: injecting
into a system message still yields a working detection signal, so "leave it" is defensible; but two
spec statements would then need correcting, and the protocol layer's shape check would need to match.
Either way it must be decided and the losing side updated, rather than the two drifting further.

### Retracted (again): "lizard mis-attributes complexity" (2026-12-14)

I wrote, in this file, that lizard's TypeScript span parser was folding nested complexity into
enclosing functions, with a table of functions measuring 43 and 1 "for the same source". **That was
my reading error, not a lizard defect**, and it is the same error I had already made once this week:
`lizard --csv` emits `NLOC, CCN, …`, and I parsed column 0 as CCN.

Re-measured with the correct column, every function I had called an artefact is a genuine violation:

| function | NLOC (what I read) | CCN (actual) |
|---|---|---|
| `splitRow` | 21 | 6 |
| `parseTables` | 24 | 10 |
| `buildSessions` | 37 | 6 |
| `report` | 37 | 15 |
| arrow callback | 43 | 1 |

The last row is why the mistake looked convincing: a 43-line callback whose CCN really is 1. I read
the line count, saw 43 against a threshold of 5, and built a theory about nested callbacks around a
number that was never a complexity measure.

**What holds**: `CCN > 5` across `tests/` and `var/` is 34 genuine violations. `src/`, `bench/` and
`scripts/` are at zero because those were refactored until the ratchet counter reported zero — and
that counter, `scripts/ccn-report.cjs`, reads `cols[1]`, which is correct.

**The lesson, twice in one week**: when a metric disagrees with the code, read the format definition
before forming a theory. `lizard_ext/csvoutput.py` states the column order; `--verbose` prints it as
a header. Both times the answer was one command away, and both times I explained the wrong number
instead of checking what the column was.

## Release Tooling Limitations

### The global install is a symlink into the source tree

- **What happens**: `npm i -g .` on this machine does not copy the package. npm links
  `~/.npm-global/lib/node_modules/llmveto` to the working checkout, so the running gateway executes
  `~/projects/llmveto/dist/**` directly.
- **Consequence**: `npm run build` in that checkout **changes the code the production gateway runs**,
  without any install step and without any signal that it happened. Restarting the gateway is the
  only thing that actually swaps the code — a rebuild alone does nothing to the live process, and an
  install alone does nothing either, which makes "I installed the fix and it still blocks" look like
  a broken fix rather than a stale process. Measured 2026-12-01 while deploying the
  `credential-file-read` fix: the package was reinstalled and the version bumped, yet the live gateway
  kept applying the old rule until the process was restarted.
- **Why it is registered rather than fixed**: the link is npm's normal behaviour for a path install,
  and it is convenient on this machine (one build serves both development and serving). Changing it
  means deciding that the serving machine must consume a published artifact rather than the checkout —
  a deployment policy decision, not a bug fix.
- **Workaround**: after any change under `src/` that should reach live traffic, run
  `npm run build && llmveto stop && llmveto start` and confirm `ps -o lstart= -p $(cat ~/.llmveto/gateway.pid)`
  is **newer** than `dist/`. Verifying with `node dist/...` in a separate process proves the code is
  right, not that the running gateway is running it.
- **2026-12-03: the link was silently replaced by a real copy, and the restart looked successful.**
  Running `npm run release:gate` on this machine leaves the global install **not** as a symlink but
  as a copied directory: the gate's teardown restores the prior install with `npm i -g <checkout>`
  (`restoreGlobalInstall`), and npm treats that as a normal install of the *carried* version — here
  `package.json` said 0.16.9 while the restored version was 0.16.6, so the fallback took
  `npm i -g llmveto@0.16.6` and materialised a **0.16.6 copy**. The service then restarts cleanly,
  reports `active`, and serves the old code from the copy — every observable signal says the deploy
  worked. Compare inodes to catch it: `stat -c %i ~/.npm-global/lib/node_modules/llmveto/dist/gateway/core.js`
  must equal the same path under the checkout; a different number means a copy is being served.
  Recovery: move the copy aside, `ln -s <checkout> ~/.npm-global/lib/node_modules/llmveto`, then
  `npm run build` and restart.
- **2026-12-03: `tsc` output is not executable, so `llmveto` broke after a bare rebuild.** The bin
  shim `~/.npm-global/bin/llmveto` points at `dist/cli/index.js`; npm sets the executable bit when
  it installs, but a plain `npm run build` rewrites that file **without** the bit, and the command
  then fails with `Permission denied` while the daemon (started via `node …` directly by systemd)
  keeps running. Symptom: the gateway is healthy but the CLI is unusable, so `llmveto status` and
  `llmveto doctor` — the tools used to confirm a deploy — are the thing that is broken. Recovery:
  `chmod +x dist/cli/index.js`.

### `release:gate` cannot be re-run once the version is on npm

- **What happens**: `npm run release:gate` ends with a `publish-dry-run` step. Once the current
  `package.json` version is already on the registry, that step fails with
  `EPREEXIST: You cannot publish over the previously published versions`.
- **Consequence**: the gate is a **once-per-version** check. Running it on a tree whose version has
  already shipped shows a red `publish-dry-run` that does not mean anything is broken. Every step
  before it (install, clean, build, test, typecheck, changelog, pack, install-tarball, smoke) still
  runs and reports normally.
- **Measured 2026-12-01** on 0.16.3 after its release: unmodified script, same failure, so this
  predates the `changelog` step and is not a regression from it.
- **What to do instead**: to re-verify a tree that already shipped, bump the version (with its
  CHANGELOG section) or run the individual steps. Do not read the red `publish-dry-run` as a defect
  in the build.
- **Not fixed on purpose**: making the step tolerate `EPREEXIST` would also tolerate it in the case
  that matters — a genuine attempt to publish over an existing version — so the fail-closed
  behaviour stays. Anyone who wants a re-runnable gate needs to separate "validate the tarball"
  from "is this version publishable", which is a design change rather than a patch.

### `release:gate` uninstalled the machine's global `llmveto` install (fixed 2026-12-01)

- **What happens**: the gate's teardown runs `npm rm -g --ignore-scripts llmveto`
  (`scripts/release-gate.mjs`). That is correct for a build machine — it removes the package the
  gate itself installs for its smoke test — but it is **indistinguishable from the global install
  the user is actually running**. On a machine where `llmveto` is installed globally and served by a
  user unit, running `npm run release:gate` leaves:

  - the global binary is gone (`command not found: llmveto`);
  - the systemd service still **active**, because it already loaded the process into memory, and
    `Restart=always` only matters once that process exits.

- **Consequence**: the gateway keeps protecting traffic until the next stop/restart or reboot, at
  which point it fails to come back — a delayed, silent failure on exactly the machine the gate was
  run on to verify a release.
- **Measured 2026-12-01** on this machine while verifying the `changelog` step: global binary and
  package directory both removed, `llmveto.service` still `active`. The install was restored by
  `npm i -g llmveto@0.16.3`; the service did not need a restart because its process was untouched.
- **Reproduced again 2026-12-01 16:23**, confirming the failure is not a one-off: running
  `node scripts/release-gate.mjs` while `llmveto.service` serves the global install left
  `/home/bull/.npm-global/lib/node_modules/llmveto` **absent** while the unit stayed `active` with
  its already-loaded process. Restored with `npm install -g .` (0.16.4, matching the unit's
  `ExecStart`), then verified the dangerous half explicitly — `systemctl --user restart llmveto`
  succeeded (`Result=success`, new PID, `NRestarts=0`, metrics answering). Evidence chain
  `verify` after the restart: 4687 records, unbroken. **The restore must happen before any
  restart**, because until then a restart is exactly the silent failure described above.
- **Fixed 2026-12-01 16:35**. The teardown no longer removes the global package
  unconditionally. `captureGlobalInstall()` records the real pre-existing state **before**
  `install-tarball` overwrites it, and `restoreGlobalInstall()` acts on that record:

  | pre-existing state | teardown action |
  |---|---|
  | `present` (version readable) | `npm i -g` that version back — from the **local workspace** when the recorded version equals the repo version (the common case, since the version under test is usually not in the registry yet), otherwise from the registry |
  | `absent` | `npm rm -g` — CI semantics preserved, the gate still leaves nothing behind |
  | `unknown` | **delete nothing**, warn loudly with the manual command |

  The `unknown` branch is deliberately fail-safe in the opposite direction from the original bug:
  leaving a stray package behind costs disk, deleting the user's service dependency costs a
  postponed outage.

- **Two traps found while fixing it**, both worth knowing before touching this code:
  1. `npm i -g llmveto@<version>` **fails with `ETARGET`** for a version that has not been
     published — which is exactly the version the gate just built. The first version of the fix
     did this and left the machine without a global install (caught immediately, restored by hand).
     Restoring from the local workspace is what makes the common case work.
  2. `npm ls -g --json <pkg>` prints `{"name":"lib"}` (valid JSON, exit 1) when the package is
     **absent**, but prints **nothing at all** when npm itself cannot run. Treating "empty stdout"
     as "absent" would therefore delete on a broken npm; the two cases are distinguished by
     inspecting stderr for loader/module errors.
  3. The pre-existing `npmCliJs()` helper derives the npm CLI path as
     `dirname(process.execPath)/node_modules/npm/bin/npm-cli.js`, which **does not exist** on this
     machine (node is `/usr/bin/node`, npm's CLI is `/usr/lib/node_modules/npm/bin/npm-cli.js`,
     reached via the `/usr/bin/npm` symlink). Both `llmvetoEntry()` and the new capture code now
     invoke the `npm` command instead of reconstructing its path.

- **Verified 2026-12-01 16:35**: `node scripts/release-gate.mjs` → 11/11 gates pass and logs
  `已还原本机原有的全局 llmveto@0.16.4（取自本地工作区）`; the global package is present
  afterwards, and `systemctl --user restart llmveto` comes back clean (`Result=success`, new PID,
  `NRestarts=0`, metrics answering). The failure mode described above no longer reproduces.
- ~~**Workaround until this is fixed**~~ (obsolete as of 2026-12-01): do not run
  `npm run release:gate` on a machine that serves `llmveto` globally. No longer necessary.

### A missing CHANGELOG section is now caught before the tag

- **What changed (2026-12-01)**: the judgement that used to live only in CI — the GitHub Release
  step's `CHANGELOG.md has no section '## [<version>]' -> fail-closed` — is now step 7 of
  `release:gate`, with the same semantics (the body between `## [<version>]` and the next `## `
  must be non-empty once whitespace is removed).
- **Why it mattered**: v0.12.3 and the four versions before 0.16.3 shipped without entries. The CI
  check runs *after* the tag is pushed, and tags are immutable, so the only fix was a new version.
- **One deliberate difference, stricter on the local side**: CI matches the heading with a plain
  prefix (`index($0, sec) == 1`), so `## [0.16.3]` also matches a `## [0.16.30]` heading. The local
  check requires the closing `]` to be followed by whitespace or end of line.
- **Boundary**: the check only verifies that a section exists and is non-empty. It cannot tell
  whether the entry describes what actually changed — that remains a human judgement, and the
  releases before 0.11 are evidence that it does get skipped.

---

## AC-1.b — cross-request structure baseline (observe-only, 0.18.9)

- **What it is**: `llmveto audit tool-shape <records.json>` reads tool-call records
  (`{route, tool, arguments}`), folds each call's arguments into a **plaintext-free structure
  fingerprint** (SHA-256 of shape + value types + string length buckets; key names and values are
  hashed, never stored), groups by route + tool, and reports "long-stable structure then drift" as
  an observation. Motivated by adaptive evasion (CCS 2026 *Your Agent Is Mine*): poison only after
  dozens of benign calls, only on one route, only for one tool — invisible to single-request scans.
- **It is not a verdict**: this runs entirely outside the checker/policy path. No finding, no
  `verdict`, no `action_taken` change; exit code is 0 even when drift is observed. A statistical
  baseline has false positives — the design deliberately accumulates evidence before any
  calibration and never promotes warn to block.
- **Boundary**: it judges structural drift, **not semantic intent** — consistent with the standing
  T2b "no semantic judgement" decision. It cannot prove an attack, only flag a shape change worth
  human review. High-frequency alternate structures are treated as a second stable shape, not a
  one-off drift.
- **Real-corpus replay (0.20.2, #30 Option A)**: `llmveto audit tool-shape --from-dsh` reads
  `$DSH_HOME/sessions/**/session.v4.jsonl.zstd` offline (multi-frame zstd), derives the route from
  the preceding `request/header`, and emits sanitized `{route, tool, fingerprint}` records — no
  plaintext arguments, commands or paths. `--out FILE` writes that sanitized corpus, which
  `audit tool-shape` can replay directly. Measured on 321 local DSH session files: **174,388 tool
  calls, 402 route/tool groups, 873 drift observations, exit 0** (including 12,945 calls on
  `whalecloud/best-free`, with 13 `bash` + 15 `edit` drift observations). The largest drift groups
  (`ask_user_question` 145, `todo_write` 25) are benign optional-field variants — statistical
  baselines have real false positives, so warn-only / no auto-block remains the deliberate design.
  The original `var/canary-replay/` 11-session corpus is still not in git; synthetic records
  (`tests/e2e/tool-shape-audit.test.ts`, `tests/unit/audit/dsh-session-export.test.ts`) cover the
  portable regression path.

---

## Reasoning-effort audit — opt-in SWAP probe (0.19.0)

- **What it is**: `llmveto audit effort <baseUrl> --model M --paid P --control C --questions F.json`
  runs a paired active probe based on SWAP (arXiv:2611.35912). The same questions are submitted at
  the paid effort and a lower control effort in random order. If the relay downgrades the paid
  effort, both responses are exchangeable ("which is better" is a fair coin); only faithful
  execution makes the paid answer consistently better. A sequential e-process (betting
  e-variable λ=0.5: W=1.5 / L=0.5 / T=1, null expectation = 1) accumulates evidence pair by pair
  and stops once it suffices.
- **False-certification bound**: threshold 1/α = 20 with α=0.05. By Ville's inequality, the
  probability of certifying a cheating (downgraded) relay is **≤5% at any stopping time**. This 5%
  is the test's own statistical threshold under the exchangeability null — **not** an independently
  measured relay error rate. Verdicts: `fulfilled` / `downgraded` / `upgraded` / `inconclusive`.
- **Not a verdict**: judgement uses the response text against known answers, never the
  relay-reported usage (which a cheating relay can rewrite). The command always exits 0, never
  blocks traffic, and is **off unless explicitly invoked** (opt-in).
- **Risk to state plainly**: active probing **exposes the gateway's presence** to the relay. A relay
  implementing adaptive evasion (AC-1.b) could detect the probe pattern (paired questions, fixed
  intervals) and behave honestly only during the audit. This tool cannot defeat that; it is a
  best-effort check, not proof of honesty. Pair order is randomized to reduce position bias only.
- **Upgrade detection**: a low/control effort whose answers are consistently correct (≥80% here)
  is flagged `upgraded` — the relay appears to be running more reasoning than requested. This
  threshold is an implementation choice, not from SWAP; tune against real corpora before trusting.
- **Verification**: a local controlled mock relay covers honest / downgraded / upgraded
  (`tests/integration/effort-audit.test.ts`, `tests/e2e/effort-audit-cli.test.ts`). No runtime
  dependencies added.

---

## Model identity — one-shot opt-in probe (0.19.1)

- **What it is**: `llmveto fingerprint --identity-probe <provider> <base_url> --model M` runs one
  four-dimension probe and emits a structured result grouped into the three categories of *Real
  Money, Fake Models* (CCS 2026): utility (D1 format, D2 cold knowledge), safety (D3 refusal),
  fingerprint (D0 tokenizer). A field audit found 45.83% of fingerprint tests against shadow APIs
  could not verify the claimed identity; T3a label consistency alone is insufficient. This
  complements — but does not replace — the existing checks.
- **Why one-shot, not periodic**: the periodic `LLMVETO_FINGERPRINT_PATROL` is easier for a relay
  to identify and adapt against (AC-1.b). This probe runs **once, only when explicitly invoked**;
  it does not read or change the patrol's default. **Active probing exposes the gateway's
  presence** — a relay could behave honestly only during the probe. This is best-effort evidence,
  not proof of identity.
- **No plaintext**: observations are appended to the FingerprintStore (append-only); text feature
  values (e.g. refusal wording) are hashed before writing, and the structured result contains only
  categories, feature kinds, verdicts and deviations — never response plaintext.
- **Stale baseline**: baselines older than 30 days are treated as stale — a defunct provider or a
  model change invalidates the old baseline. A stale baseline, or any dimension with
  `baseline_pending`/`missing`, yields **`inconclusive`**, never a false `verified`. Only all-clean
  dimensions produce `verified`; any finding produces `unverified`. This is deliberate fail-closed:
  "not measured" must not be reported as "measured and fine".
- **Verification**: local mock relay in `tests/e2e/identity-probe.test.ts`, unit tests in
  `tests/unit/fingerprint/identity-probe.test.ts`. No runtime dependencies added.

---

## External evidence verification — standalone verifier (0.19.2)

- **What it is**: `llmveto evidence export <out.jsonl>` writes a byte-exact copy of the evidence
  hash chain; `node scripts/verify-evidence-standalone.mjs <out.jsonl>` verifies it offline with
  only Node.js. The verifier is zero-dependency and self-contained — a third party needs only the
  script plus the export, no llmveto source and no install. This fills the external-verifiability
  gap that issue #12 (external judge) identified as missing; the in-project `llmveto verify` is
  unchanged.
- **Guarantees**: tampering with any record — field rewrite, deletion of a middle record,
  renumbering, malformed JSON, empty chain — fails with the exact line number and seq. The
  verifier's `canonicalJson` and hash algorithm are byte-identical to `src/evidence/chain.ts`
  (asserted by `tests/unit/evidence/verify-standalone.test.ts`). Failures print
  `FAIL: <reason> at line X (seq Y)` and exit 1; success prints `OK: N record(s)` and exit 0.
- **Boundary to state plainly**: neither the standalone verifier nor the in-project `verify`
  detects **tail truncation** (deleting the last N records leaves a self-consistent short chain)
  or a **same-privilege attacker who recomputes and re-signs the entire chain**. Detecting those
  requires external anchoring (a remote witness or RFC3161 timestamp), which is registered as
  unplanned. The verifier defends against accidental damage and cheap tampering, not a determined
  adversary with write access.
- **Export format**: newline-delimited JSON, one `EvidenceRecord` per line (the raw
  `evidence.jsonl`); `record_hash = sha256(prev_hash + canonical_json(record minus both hash
  fields))`, chain genesis `prev_hash = 64 zeros`, `seq === zero-based line number`. Export is a
  plain byte copy — no reserialization (which would break hashes).
- **Verification**: `tests/e2e/evidence-export.test.ts` copies only the script + export into a
  clean directory and runs it as a subprocess; `tests/unit/evidence/verify-standalone.test.ts`
  covers each tampering mode and algorithm parity.

---

## Supply-chain hygiene — decision record (0.19.3)

- **Decision (not a defect)**: llmveto deliberately keeps runtime dependencies minimal — currently
  only `smol-toml@1.9.1`. A poisoned runtime dependency in a proxy on the traffic path is
  capability-equivalent to a malicious relay (LiteLLM dependency-confusion incident, 2026-03).
  `sign-c`, `VeriRouter`, and `TEE SDK` are **not** introduced as runtime dependencies: each is
  unverified, and TEE attestations cannot be independently verified by the user (contradicting the
  project's verifiability goal). Full rationale and the five-point admission checklist are in
  [docs/supply-chain.md](supply-chain.md).
- **Executable check**: `node scripts/check-supply-chain.mjs` (or `npm run check:supply-chain`)
  verifies the runtime-dependency whitelist, that `bun.lock` carries a `sha512` integrity hash for
  each runtime dep, and that the built `bin` entry exists. Zero dependencies, offline, exit 0/1.
  **Boundary**: it cannot detect a lockfile that was tampered together with the whitelist and
  `package.json` (git review / tag signing is the defense), and it does not verify the npm tarball
  against source or tag signatures — those are documented manual steps in `docs/supply-chain.md`.
- **No runtime dependencies added.**

---

## Signed response envelope — observation only (0.19.4)

- **Status**: not implemented, by design. sign-c / VeriRouter / AEGIS require upstream cooperation
  and none is deployed; implementing signature verification without upstream signatures would
  create a self-issued trust root that nobody can independently verify — worse than no verification.
  A type-only reservation (`SignedEnvelopeReservation` in `src/shared/types.ts`) pins the future
  consumer's shape and stance (`enabled: false`, not parsed, not trusted). **No runtime code, no
  default change, no dependency.**
- **Will-not-do list** (user-visible, in `docs/signed-envelope-reservation.md`): no semantic-intent
  judgment, no dangerous-command allowlist, no embedding detection, no default fingerprint patrol,
  no self-built signature/ZK/TEE. These are capabilities never acquired, not withdrawn guarantees —
  existing guarantees and defaults are unchanged.
- **When it would be implemented**: only when a real upstream offers an independently verifiable
  response signature AND the user explicitly opts in — then via a new issue. Until then this stays
  observation-only.

---

## Reporting New Issues

1. **Check existing issues**: [GitHub Issues](https://github.com/boyingliu01/llmveto/issues)
2. **File a new issue**: use the bug report template in [FEEDBACK.md](FEEDBACK.md)
3. **Include evidence**: attach redacted evidence records and reproduction steps

For security vulnerabilities, contact @boyingliu01 directly (do not post publicly).

---

## Version History of Known Issues

| Date | Change |
|------|--------|
| 2026-12-23 | 0.20.1: external quality fixes #31/#29/#28 (QUICKSTART connectivity no longer points at nonexistent `/health`; TLS openssl probe retry + CA failure diagnostics; single-source credential-rule prefix predicate) and internal quality refactor (Gate 4 0 errors/warnings in `src`/`scripts`/`bench`, touched-test warnings cleared, biome clean, CLI/fingerprint/gateway module splits, Gate 3 ratchet kept; pre-existing Gate 4 info/warnings in untouched tests remain non-blocking) |
| 2026-12-22 | 0.20.0: opt-in rolling JSONL coverage-gap diagnostics (`LLMVETO_COVERAGE_DIAGNOSTICS=1`) — per-process `gateway.diagnostics.<pid>.jsonl` with KEEP=3/5MB rotation, 15-field redacted records (`json_path`, proportional `hit_prefix`), sync-write failure breaker; default behavior unchanged |
| 2026-12-22 | 0.19.8: tagged tree now carries the CI idempotency fix; exercises the tag-push path (publish + 10min re-check) end to end; no runtime change |
| 2026-12-22 | CI tooling: release workflow idempotency — `publish-dry-run` now emits an explicit SKIP (not ok) when the version is already on npm, so `workflow_dispatch` rebuilds no longer fail; re-check window widened to 10min with `--prefer-online` so slow registry propagation no longer false-fails a healthy publish. No runtime change. |
| 2026-12-22 | 0.19.7: release workflow re-check window widened to 3min (npm propagation exceeded 45s, false-failing healthy releases); no runtime change |
| 2026-12-22 | 0.19.6: republish as v0.19.6 — v0.19.5 publish left a staged-but-uncommitted npm version (E409 on retry); same code, no runtime change |
| 2026-12-22 | 0.19.5: release metadata freshness — KNOWN-ISSUES header stamp synced to package.json; v0.19.4 tag was protected and its release failed at docs-freshness, so this fix republishes the same code as v0.19.5; no runtime change |
| 2026-12-22 | 0.19.4: #26 observation-only — type-only signed-envelope reservation + user-visible will-not-do list (no semantic-intent / dangerous-command allowlist / embedding detection / default fingerprint patrol / self-built signature-ZK-TEE); no runtime change |
| 2026-12-22 | 0.19.3: #25 supply-chain hygiene — `docs/supply-chain.md` + `npm run check:supply-chain` (runtime-dep whitelist / lockfile sha512 / build output), decision record for not introducing sign-c / VeriRouter / TEE SDK; no runtime deps added |
| 2026-12-22 | 0.19.2: #24 external evidence verification — `evidence export` byte-exact copy + zero-dependency standalone verifier (`scripts/verify-evidence-standalone.mjs`), tamper detection with line/seq, offline clean-dir verified; tail-truncation boundary registered |
| 2026-12-22 | 0.19.1: #23 one-shot opt-in model-identity probe (`fingerprint --identity-probe`), three categories, stale-baseline inconclusive, hashed features no plaintext; patrol default unchanged |
| 2026-12-22 | 0.19.0: #22 opt-in SWAP reasoning-effort audit (`llmveto audit effort`), sequential e-process false-certification ≤5%, mock relay verifies honest/downgraded/upgraded; active-probe exposure risk registered |
| 2026-12-22 | 0.18.9: #20 tool-call frames held until merge judgment (zero tool bytes on veto); #21 warn-only cross-request structure baseline (`llmveto audit tool-shape`), observe-only, exit 0, plaintext-free fingerprints (real-corpus replay later delivered in 0.20.2) |
| 2026-12-24 | 0.20.2: #30 offline DSH-session exporter (`audit tool-shape --from-dsh [--out FILE]`), sanitized fingerprint-only records, multi-frame zstd; real-corpus replay 321 sessions / 174,388 calls / 873 warn-only drift observations |
| 2026-12-20 | 0.18.4: `Gateway` budget helpers moved out of the class (Gate 4 clean); Windows `check --all` gate blind spots (Gate 1/3/10/13) registered with independent verification and upstream xp-gate#1050; `tool-call-shape` wired to the real gateway path (found: never ran on the response path since 0.3.0; non-Chat streaming tool arguments listed as not covered); evil-relay matrix's fixture-only scope registered; relay simulation report `docs/relay-simulation-2026-12.md` added |
| 2026-12-17 | 0.18.3: response re-judgement grades history against the instruction window (#15 fixed); Windows covered in CI (#8) |
| 2026-12-14 | Canary injection contradicts its own spec for requests with no user message (found); retracted the lizard-misattribution claim again |
| 2026-12-12 | CCN reading error recorded and corrected |
| 2026-12-11 | T1a tail-window fix recorded; manual evidence rotation documented |
| 2026-11-24 | 0.6.1: canary recording replay re-established (P1-1); PEM false positive fixed; request-side grading incident registered |
| 2026-11-24 | 0.6.0: `dangerous-command-scan` extended to the request side with rule-level grading; incident and residual coverage registered |
| 2026-11-02 | v0.3.0: canary engine and four checkers shipped; corrected v2a status, budget semantics, and removed unverified bug claims |
| 2026-10-16 | Initial compilation for internal trial |
| 2026-09-27 | v2a sprint completed; canary/evil-relay merged but not yet released |
