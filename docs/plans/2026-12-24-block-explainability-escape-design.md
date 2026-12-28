# 拦截可判断与临时逃生通道 — 设计

- 日期：2026-12-24
- Sprint：`sprint-20261224-19`
- 需求：`.sprint-state/phase-outputs/requirements-statement.md`（REQ-ESC-001..008）
- 状态：DESIGN（R1 已通过，见 `requirements-reviewed.json`）

## 1. 背景与目标

2026-12-24 两次 502 误报（llm-wiki 的 `shape_partial_coverage` 与本会话的 `egress-secret-scan/openai-sk`）暴露了可用性缺口：502 只给出笼统 type，归因还会取错（`reason=rule_hit:remote-pipe-exec` 来自 warn-only 规则），没有命中摘要、没有下一步、没有用户授权的临时通道。本设计在不改变默认阻断策略的前提下交付：

1. **真实归因**：502（与 mid-stream veto）的 rule_id 来自真正触发 block 的 finding。
2. **结构化 502**：脱敏命中摘要 + 请求体哈希 + 重试提示 + remediation + escape 可用性。
3. **临时逃生**：`llmveto allow-once` 在终端人机确认后创建单次、短 TTL 的 grant；网关消费并留痕。
4. **可审计**：evidence 新可选字段 `escape`；旧记录/校验链保持兼容。

## 2. 非目标

- 不改 DSH 源码、不做 DSH 卡片渲染；只交付 502 契约与文档。
- 不提供响应侧/流中逃生（已交付字节不可撤回）；mid-stream veto 只补 `rule_id`。
- 不放宽 `egress-secret-scan` 的 placeholder 判定（D1 待用户单独签核）。
- 不改变阻断映射、默认值、`credential-file-read` 唯一阻断规则的地位。
- 不新增运行时依赖。

## 3. 总体数据流

```
请求 → handleChatCompletions
  ├─ judgeShape ──► shapeVerdict 返回 {format, reason, block, coverageHit?}
  │                       coverageHit = {rule_id, offset, hit, json_path, projection_status}
  ├─ judgeRequest ──► decide()（唯一阻断映射）
  │                       └─ blockingCauseOf(inputs, decision)
  │                          = {ruleIds[], primary?: {checker, rule_id, offsets, hit}}
  ├─ 阻断决策点：escape 查询（仅 rule_hit / shape_partial_coverage）
  │     ├─ 匹配 grant → 消费（rename .used*）→ 继续转发，outcome.escape=... 
  │     └─ 无匹配 → buildBlockDetail → renderRejectionBody(reason, detail)
  └─ evidence 写入：request_body_sha256 复用、escape 可选字段
```

关键原则：

- **阻断点单一**：502 只在 `blockedBeforeForward`/`blockedOutcome` 构造；`retry`、`escape`、`detail` 都在同一处计算，避免多处漂移。
- **诊断开关只控制日志**：`coverageHit` 无论 `LLMVETO_COVERAGE_DIAGNOSTICS` 是否开启都会算出来并进入 502；开关仅决定是否写 JSONL/stderr（REQ-DIAG-001 关闭态判据不变）。
- **命中摘要单一实现**：`src/shared/hit-digest.ts` 提供 `hitDigestOf`（prefix/len/sha256）；覆盖诊断、checker、502 全部复用它。

## 4. 详细设计

### 4.1 命中摘要与 Finding 扩展

新增 `src/shared/hit-digest.ts`：

```ts
export interface HitDigest { readonly prefix: string; readonly len: number; readonly sha256: string; }
export function hitPrefixOf(hit: string): string;   // min(8, floor(len/3)) 码点 + …；prefixLen=0 → ""
export function hitDigestOf(hit: string): HitDigest; // sha256 为 hit UTF-8 hex64
```

`src/shared/vocab.ts`：`Finding` 增加可选 `hit?: HitDigest`（仅内存；**不进入** `EvidenceFinding`/`toEvidenceFinding`）。

checker 改动（仅内容型阻断规则；结构型 `tool-call-shape` 保持无 hit）：

- `src/checkers/egress-secret-scan.ts`：`scanOneProjection` 返回 `{offset,text}[]`；`RuleScan` 增加 `hit?: string`（首个报告命中的原文）；`findingFor` 加 `hit: hitDigestOf(scan.hit)`。
- `src/checkers/dangerous-command-scan.ts`：`toFindings` 中 `rule.blocking === true` 的 finding 加 `hit: hitDigestOf(hit.text)`。
- `src/checkers/invisible-unicode-scan.ts`：`scanText` 返回首个匹配文本；finding 加 `hit`（转义投影命中用还原文本的匹配串；offsets 缺失语义不变）。

`src/gateway/coverage-diagnostics.ts`：`hitPrefix`/`sha256` 改用 shared 函数；记录字段与既有测试断言（`sk-ant-a…`）不变。
- 502/日志/evidence 边界：覆盖缺口的 `UnseenFinding.hit` 是原始命中串，只在 `shapeVerdict` 边界立即转成 `HitDigest`；`coverageHit.hit`、`BlockDetail.hit` 一律是 `HitDigest`，原始串不离开判定函数（测试断言 502 JSON、stderr 诊断行、evidence findings 均不含完整命中串）。`len ≤ 2` 时 `prefix` 为空串；guidance 生成时若 `prefix === ""` 则省略 `hit …` 片段，改写成 `hit length <len>`。

### 4.2 策略层单一阻断映射

`src/policy/engine.ts` 导出：

```ts
export function blockingRuleIdsOf(checkerId: string): ReadonlySet<string> | undefined; // BLOCKING_RULES_BY_CHECKER.get
export function isBlockingFinding(f: { checker: string; rule_id?: string }): boolean {
  const set = blockingRuleIdsOf(f.checker);
  if (set !== undefined) return f.rule_id !== undefined && set.has(f.rule_id);
  return mapVerdictToAction(f.checker, "finding") === "block"; // 未知 checker → block（fail-closed）
}
```

注意：`acceptedRules` 风险接受会把 block 降为 warn；`blockingCauseOf` 只统计 `decision.reasons[i].action === "block"` 的 input，因此已接受风险的规则不会被列为阻断原因。

对齐不变量：`decide()` 对每个 input 恰好 push 一条 `reasons`（同序）；`decideRequestAndResponse` 的 `reasons` 是 request+response 拼接——`blockingCauseOf` **只接受由 `decide(inputs)` 直接产生的 decision**，要求 `decision.reasons.length === inputs.length`；不等时**不抛异常**（避免 500）：返回空 cause，由 `blockReasonOf` 的既有 `ruleHitFindingReason` 回退（仍然阻断，fail-closed）；单测钉死 `reasons[i].checker === inputs[i].checkerId` 且覆盖畸形 decision 的不抛错回退。SSE 路径因此对 response inputs 单独调用 `decide`（不传合并 decision）来取归因。`isBlockingFinding` 对未登记 checker 回退到 `mapVerdictToAction(checker, "finding")`（与 `decide` 的 fail-closed 一致），不是宽松判断；单测断言它对每个真实 checker/rule 与 `blockingRuleIdsOf`/`mapVerdictToAction` 一致。

### 4.3 请求侧归因 `blockingCauseOf`

新增 `src/gateway/blocking-cause.ts`（request-verdict 与 SSE 共用）：

```ts
export interface HitDetail extends HitDigest { readonly checker: string; readonly rule_id: string; readonly offsets?: readonly number[]; }
export interface BlockingCause { readonly ruleIds: readonly string[]; readonly primary?: HitDetail; }

export function blockingCauseOf(inputs: readonly PolicyInput[], decision: PolicyDecision): BlockingCause;
```

算法：按 `inputs` 顺序遍历；`decision.reasons[i]?.action !== "block"` 跳过；对该 input `result.evidence` 按 finding 顺序、用 `isBlockingFinding` 过滤；收集去重 `ruleIds`；第一个带 `rule_id` 的阻断 finding 作为 primary（checker/rule_id/offsets/hit）。若 input 是 checker error（无 finding），不产生 ruleIds——`reasonOf` 的 error 路径优先于 `rule_hit:`，与 `blockReasonOf` 既有三级顺序一致。

`src/gateway/request-verdict.ts`：`JudgeDeps.blockWith` 增加第四参 `cause: BlockingCause`，返回 `BlockResult<T> = {kind:"blocked", outcome:T} | {kind:"escaped", escape:EscapeApplication}`（在既有三参之后追加；现有测试 mock 同步更新，单测断言第四参传入）。`judgeRequest` 把 `blockingCauseOf(inputs, decision)` 传入；`RequestVerdict` 增加可选 `escape?: EscapeApplication`：blocked 时 `outcome` 非空、`escape` 缺席；escaped 时 `outcome === null`、`escape` 在场（调用方据此继续转发并把 escape 带入 evidence）。`ruleHitFindingReason`（`core.ts`）改为优先用 `cause` 的主规则；`blockReasonOf` 保留三级顺序（overrideReason → reasonOf → ruleHit）。warn-only finding 永不出现在 `reason`/`rule_id`/`blocking_rules`。

SSE veto：`stream-delivery.ts` 在 `decideRequestAndResponse` 得到 block 后，对 response inputs 单独 `decide(inputs, {acceptedRules, ...spansProp})`，用 `blockingCauseOf(inputs, responseDecision).primary?.rule_id` 记入 `st.vetoRuleId`（request inputs 的阻断在流进入前已发生，不参与 veto 归因）；`encodeVetoEvent(deliveredChunks, reason, ruleId?)` 在 `reason==="rule_hit"` 且 ruleId 存在时加 `rule_id` 字段；`scan_budget_exhausted` 不加。既有字段值不变。

### 4.4 阻断详情与 502 响应

新增/扩展类型（建议放在 `src/gateway/rejection-diagnostics.ts`，纯数据 + 渲染，便于单测）：

```ts
export interface BlockDetail {
  readonly reason: string;
  readonly requestBodySha256: string;
  readonly ruleId?: string;
  readonly checker?: string;
  readonly offsets?: readonly number[];
  readonly hit?: HitDigest;
  readonly jsonPath?: string | null;
  readonly projectionStatus?: "no";
  readonly blockingRules: readonly string[];
  readonly retrySameBody: boolean;
  readonly escapeAvailable: boolean;
  readonly escapeNote?: string;
  readonly type: DiagnosisType;
}
export function renderRejectionBody(reason: string | undefined, detail?: BlockDetail): string;
```

`renderRejectionBody(reason)` 无 detail 时保持旧行为（兼容库调用与旧测试；`url_secret` 等路径直接用 detail）。

`error` 字段（顺序固定，保证快照稳定）：

```
code, type, message, reason, request_body_sha256,
[rule_id], [checker], [offsets], [hit],
blocking_rules, [json_path], [projection_status],
retry, remediation, escape
```

- `hit` 存在条件见 REQ-ESC-002（内容型阻断或 coverage）。`prefix`/`len`/`sha256` 从 `HitDigest` 直接序列化。
- `escape = {available, [command], [requires_tty], [note]}`；`available` 由 `core.escapeEnabled()`（即 `escapeGrantDir !== undefined`）与 reason 可逃生共同决定，**与是否存在 grant 无关**：grant 过期或覆盖不足不影响 `available`/`command`。`note` 是封闭集合（仅当逃生启用且 reason 可逃生时可能出现），按**顺序短路**判定：`claim_failed`（未过期且覆盖的 grant 在 rename 消费时以非 ENOENT/EEXIST 错误失败，含 EPERM/EACCES/ENOSPC/EIO；同时写一行固定 stderr 告警，含错误码、不含路径/密钥）> `insufficient`（存在未过期但不覆盖的 grant）> `expired`（目录中无未过期 grant、存在已过期 grant；此判定为 best-effort/advisory——扫描与 claim 之间 grant 恰好过期时可能给出 expired，不影响安全），至多出现一个；其余情形缺席；`available=false` 时 `note` 恒缺席（测试覆盖）。stderr 告警每条 claim 失败一行，不做限流（claim_failed 在正常情况下应罕见；本地单用户网关）。
- `message`/`remediation` 由纯函数 `buildGuidance(b)` 生成（见 4.5），`b` 含 type/checker/rule/retrySameBody/escape。
- `request_body_sha256`：`sha256Hex(body)` 每次阻断计算一次，存入 `ChatOutcome.requestBodySha256`，evidence 写入复用（`evidenceRequestBodySha256` 已支持 `p.requestBodySha256`）。

`src/gateway/core.ts`：

- `blockedBeforeForward(reqFindings, degraded, body, opts?: {overrideReason?, cause?, core?, shapeDetail?, retrySameBody?, escape?})` 改为接收一个 `BlockContext`（避免参数表膨胀）。内部调用纯函数 `makeBlockDetail(...)`：
  - `overrideReason === "shape_partial_coverage"`：从 `shapeDetail` 取 rule_id/offset/hit/json_path/projection_status；`blocking_rules=[]`。
  - 否则从 `cause` 取 rule_id/checker/offsets/hit/blocking_rules。
  - `requestBodySha256 = sha256Hex(body)`。
  - `retrySameBody = core.blockHistory.seen(sha)`（非逃生请求；逃生不进入阻断）。
  - `escapeAvailable = core.escapeEnabled() && (可逃生 reason)`。
- 逃生查询：抽到新模块 `src/gateway/escape-gate.ts`（`gateShapeBlock(core, req, judge, coverageHit)` 与 `blockOrEscape(core, req, findings, degraded, body, cause)`），**`handleChatCompletions` 不新增分支**（CCN 棘轮）：`shapeGate` 返回 `{outcome?: ChatOutcome, escape?: EscapeApplication}`，handle 仅保留原有 `if (shapeGate.outcome !== undefined) return shapeGate.outcome;` 一个分支；规则路径由 `blockWith` 回调（模块级函数）决定 blocked/escaped，handle 的 `if (reqVerdict.outcome !== null)` 分支保持不变。逃生结果 `EscapeApplication = {grant, original_reason, waived_rules, waived_reasons}` 经 `firstEscape(...)` 合并（shape 与 rule 路径互斥）后传入 `deliverUpstream`，再透传到 upstream 失败/非流式/流式各 outcome 的 `ChatOutcome.escape`（各构造点只加字段、不加分支）；server 的 `recordOutcomeEvidence` 用 `optionalEscape(outcome.escape)` 写键。
  - shape 路径：gate 查 `shape_partial_coverage`；命中则消费 grant，返回 `{escape}`，请求继续原有扫描/转发（shape 判定结果与 `coverageHit` 仍用于 scanRequest）。
  - 规则路径：blockWith 查 `rule_hit:*`；命中则消费 grant，`blockOrEscape` 用 `reqVerdict.reqFindings`（= `flattenFindings(inputs)`，包含被豁免 finding 与所有其它 findings；blocked outcome 的 findings 与之同源，无额外信息丢失）与 `reqVerdict.degraded` 继续，`judgeRequest` 返回 `{outcome:null, escape}`。**不**从被丢弃的 `blocked outcome` 合并任何字段；shape 阻断路径本就没有 findings（`coverageHit` 仅用于 detail），逃生时由 `escape.waived_reasons` 记录覆盖缺口。
  - 无匹配/过期/不覆盖：构造 502；`escapeNote` 进入 detail。未配置 `escapeGrantDir` 时直接走 502（不读目录）。
- `shapeBlockOutcome` 保留 requestBodySha256 复用（现在所有阻断都计算）。

### 4.5 文案生成（纯函数）

`src/gateway/rejection-guidance.ts`（或同文件内导出，避免 CCN/行数超限）：

```ts
export function buildGuidance(p: {
  type: DiagnosisType; reason: string | undefined; ruleId?: string; checker?: string;
  retrySameBody: boolean; escapeAvailable: boolean;
}): { message: string; remediation: string[] };
```

固定短语（测试钉死）：

- 可逃生（escapeAvailable）：`To allow this exact rule once, run in a local terminal: llmveto allow-once`
- 不可逃生/未启用：不出现 `llmveto allow-once`。
- retrySameBody：`Retrying the identical request body will be blocked again.`（对所有 pre-forward 502 生效——REQ-ESC-003 明确计入所有 reason；coverage_gap 同 body 重发确实会再次被拦，文案按 type 说明并保持 truthful）。
- 前缀：`Blocked by <checker>/<rule> (hit <prefix> at offset <n>). The request was not forwarded upstream.` 或 coverage 变体；`hit.prefix === ""`（len ≤ 2）时省略 `<prefix>` 改为 `hit length <len>`（不出现空的 `hit ` 片段）。

列表（实现时钉死文案）：
- egress-secret-scan：移除/替换凭据形示例串（不要用真实凭据形状的占位符）；或 allow-once。
- dangerous-command-scan：复核 offsets 处命令、改写或 allow-once。
- shape_partial_coverage：说明命中位于网关未投影字段，按 rule_id/json_path/hit 定位并移出；或 allow-once。
- 其它：查 evidence / `llmveto doctor`，修复后重试；不含 allow-once。

消息上限 1024 字符（生成函数内截断保护 + 测试）。

### 4.6 同 body 重试窗口

新增 `src/gateway/block-history.ts`：

```ts
export class BlockHistory {
  constructor(opts?: { max?: number; ttlMs?: number; now?: () => number });
  seen(sha: string): boolean; // 判定并刷新/记录（LRU）
  reset(): void;
}
```

`Map` 迭代顺序即插入顺序；`seen` 若命中且未过期 → 删除后重新 set（LRU），返回 true；否则 set 并淘汰最旧，直到 size ≤ max。TTL 用 `now()` 判断；`seen` 返回前清理过期项。默认 `max=1024`，`ttlMs=600_000`。`GatewayCore` 持有 `readonly blockHistory = new BlockHistory()`（可经构造参数注入时钟/配置以便测试，不暴露到公共 API 之外）。

### 4.7 Escape grant 存储与 CLI

新增 `src/gateway/escape-grants.ts`（gateway 与 CLI 共用；不含 HTTP）：

```ts
export interface EscapeGrant {
  readonly grant_id: string; readonly created_at: string; readonly expires_at: string;
  readonly rules: readonly string[]; readonly reasons: readonly string[];
  readonly original_reason: string; readonly evidence_seq: number;
  readonly request_body_sha256: string; readonly source: "cli-allow-once"; readonly confirmed: true;
}
export const GRANT_DIR_NAME = "escape-grants";
export function createGrant(dir: string, p: {...}): EscapeGrant; // tmp <grant_id>.json.tmp → rename, 0600, dir 0700
export function scanGrants(dir: string, nowMs: number): { matching(...):..., covering(...): ... };
export function consumeGrant(dir: string, grant: EscapeGrant, nowMs: number): boolean; // rename to unique .used*
export function grantCovers(grant, cause): boolean;
```

- 文件名：`<grant_id>.json`；扫描只读 `*.json`（忽略 `*.used*.json` 与 `*.tmp`）。
- 消费：`fs.renameSync(src, usedTarget)` 在一个 `try/catch` 内；`ENOENT`/`EEXIST` → 未匹配（无 note）；其它错误（EPERM/EACCES/ENOSPC/EROFS/EIO/EXDEV 等）→ `claim_failed`（grant 保留、502 note、stderr 一行）。`usedTarget` 为每次尝试生成的唯一名 `<grant_id>.used.<pid>.<random-hex>.<ms>.json`（无存在性预检，天然无目标碰撞；详见 4.7）。
- 选 grant：未过期 → 覆盖检查；匹配者取 `expires_at` 最小，再按文件名字典序；无覆盖者记录 `insufficient`；无未过期 grant 但存在已过期 grant 时记录 `expired`（用于 `escape.note`，advisory）。覆盖匹配的 grant 若消费时 rename 以非 ENOENT/EEXIST 错误失败，返回 `claim_failed` 并写 stderr 告警。note 判定严格按 claim_failed → insufficient → expired 顺序短路。
- 竞争安全的消费：`usedTarget` 必须**每次尝试唯一**且不做存在性预检——固定为 `<grant_id>.used.<pid>.<random-hex>.<ms>.json`（`randomBytes(6).toString("hex")`）；`renameSync(src, usedTarget)` 是唯一裁决，源文件只有一个 rename 能成功；`ENOENT`/`EEXIST` 捕获为未匹配，其它错误捕获为 claim_failed（fail-closed）。扫描器忽略任何文件名含 `.used.` 的项。不再使用 `.used.<n>` 递增方案（存在性检查有 TOCTOU）。
- 时区：`Date.parse`；无效日期不匹配（防御）。

CLI `src/cli/allow-once.ts`（或 index 内新增 handler，注意 index.ts 行数上限；优先新模块）：

- 解析 `--ttl`/`--seq`（同一函数校验）；evidence 流式读取（`readline` 或按块切行；仅保留命中记录）；`--seq` 必须为十进制整数。
- 选择记录 → 推导 `rules`/`reasons`（`isBlockingFinding` 从 policy/engine 导出；findings 为证据字段，无 verdict 时按 checker/rule_id 判定）→ 摘要 → 交互确认 → `createGrant`。
- 交互：`ctx.interactive?.isTTY ?? process.stdin.isTTY` 且 `ctx.env?.CI ?? process.env.CI` 不为 `"1"`/`"true"`（大小写不敏感 trim）；`ctx.interactive?.confirm` 或 `readline/promises` 提问；输入 trim 后必须精确 `yes`。
- `CliCtx` 增加 `interactive?: { readonly isTTY?: boolean; readonly confirm?: (prompt: string) => Promise<boolean> | boolean }`（仅测试注入；可选字段不破坏现有调用）。
- 注册命令：`CliCommand` 加 `"allow-once"`；`src/cli/index.ts` HANDLERS 加 `"allow-once": cmdAllowOnce`；usage/help/README 同步。

### 4.8 evidence 扩展

`src/evidence/schema.ts`：

- 新增 `EvidenceEscape` 接口（`grant_id`, `original_reason`, `waived_rules`, `waived_reasons`, `created_at`, `expires_at`, `source`——含 `grant_id` 以支持 evidence→grant 的反向审计）与 `EvidenceRecord.escape?: EvidenceEscape`；缺席时键整体不出现（不是 `null`/空对象），canonical 序列化按现有“缺失键”语义处理，旧记录/旧夹具哈希不变。
- `FIELD_VALIDATORS` 追加 `checkEscape`（对象、字符串、ISO 日期、字符串数组；错误消息前缀 `escape:`）。
- 写入端：`server.ts` 的 `recordOutcomeEvidence` 把 `outcome.escape` 透传为 `escape`（`optionalEscape` 辅助函数，缺席不写键）。
- canonical/hash：复用现有 writer/verify 的通用序列化；测试覆盖篡改失败。
- `EVIDENCE_VERSION` 保持 1。

### 4.9 DSH 契约与文档

- `docs/plans/2026-12-24-502-contract.md`（或设计文档附节）：字段表、两型示例（coverage_gap / content_rule_hit + retry true + escape）、不可逃生示例、DSH 渲染建议（显示 rule_id/checker/hit/offsets/next actions；按钮可直接复制 `llmveto allow-once` 命令，但点击仍需用户在终端确认）。
- README / README.zh-CN：能力表、命令表（12 个）、502 字段、逃生流程与边界；`check-readme-parity` 通过。
- QUICKSTART、KNOWN-ISSUES、CHANGELOG、VERSION（预计 0.20.3，最终以 SHIP 阶段为准）、ADR `docs/adr/0007-single-use-escape-grants.md`。

## 5. 安全与不变量

1. 默认策略不变；`egress-secret-scan` placeholder 判定不变。
2. 逃生只由 `escapeGrantDir` 启用（CLI start 总是传，库默认关闭）；502 的 `escape.available` 严格反映配置。
3. 逃生只覆盖 pre-forward 的 `rule_hit:*` 与 `shape_partial_coverage`；其它 reason 即使有 grant 也阻断。
4. grant 单次、TTL（默认 300s / 最大 1800s）、burn-on-attempt、原子消费（rename 竞态失败即 fail-closed）。
5. 逃生记录保留 findings（含被豁免 finding），不写 `reason`（成功时），加 `escape` 字段；verify 链不变。
6. 不把完整命中串/请求体正文放进 502、日志或 evidence findings；`coverageHit.hit`/`BlockDetail.hit` 只能是 `HitDigest`，`UnseenFinding.hit` 原始串不出判定函数。
7. TTY + CI 检查只防非交互自动调用；同用户进程可绕过（文档声明，不作为安全边界）。
8. 逃生不放宽响应侧扫描（响应仍可被阻断/终止）。

## 6. 失败模式与边界

| 场景 | 行为 |
|---|---|
| 无 grant / 过期 / 不覆盖 | 502 照旧；`retry.same_body` 照常记录；不消费 grant；未覆盖时 `escape.note` |
| rename 失败/竞态 | 视为未匹配，继续阻断；不抛错 |
| 上游失败（逃生后） | grant 已消耗；evidence 带 escape + 既有上游失败结果；`retry.same_body` 仅对真正 502 策略阻断记录 |
| 网关进程在 claim 与 evidence 写入间崩溃 | 无 evidence 记录；`.used*.json` 文件名留痕（KNOWN-ISSUES） |
| 无 `escapeGrantDir` | 不读不消费目录；`escape.available=false`；文案不含 allow-once |
| 诊断关闭 | 502 字段完整；无诊断文件/stderr |
| 非内容型阻断（url_secret/checker error/shape_unrecognized/tool-call-shape） | 无 `hit`；`escape.available=false`（除 tool-call-shape 若 reason 为 rule_hit 则按可逃生规则处理——见实现注记） |

实现注记：`tool-call-shape` 请求侧命中会产生 `rule_hit:<id>`，按 REQ 定义它属于可逃生 reason（`rule_hit:*`），但无 `hit` 摘要。实现按 reason 判定 `escape.available`（而非 hit 是否存在）；文案能显示 rule_id/checker，redirect 用户到 allow-once。若评审认为结构型阻断不应可逃生，可将其加入不可逃生清单（本设计选择遵循 REQ 的 `rule_hit:*` 口径）。

## 7. 测试计划

- 单元：
  - `hit-digest`（prefix/len/sha、非 BMP、len≤2）。
  - egress/dangerous/invisible checker 的 `Finding.hit` 夹具与守卫（内容型阻断规则清单）。
  - `isBlockingFinding`/`blockingCauseOf`（warn 不进归因、多阻断顺序、acceptedRules 降级后不算 block）。
  - `rejection-diagnostics`（两型字段、缺席规则、message/remediation 文案、长度上限、无完整命中串）。
  - `block-history`（LRU/TTL/容量/重启）。
  - `escape-grants`（创建权限/原子性、扫描、覆盖、消费、.used 命名、失败路径、过期）。
  - `schema`（escape 校验、旧记录兼容、hash 篡改）。
  - CLI `allow-once`（TTY/非 TTY/CI/ttl/seq/不可逃生/摘要/文件内容/权限）。
- 集成（真实 socket + mock upstream）：
  - 两型 502 复现（含 `request_body_sha256` 与 evidence 一致、escape 字段、diagnostics 开关等价）。
  - 归因修复夹具（warn 先于 block）。
  - 逃生放行 + evidence + `.used`；过期/不覆盖/不消费；上游失败 burn；响应侧继续阻断。
  - 重试提示（同 body 第二次 true）。
  - SSE veto rule_id。
- e2e CLI：真实 `runCli` 或子进程调用 `allow-once`；`startGateway` 配置 escapeDir 的路径；README/版本一致性由脚本。
- 门禁：`bun run typecheck`、`npx biome check .`、`npx vitest run`、`npx vitest run --coverage`、`node scripts/check-orphan-exports.mjs`、`node scripts/check-readme-parity.mjs`、`npx xp-gate check --all`。

## 8. 备选方案与否决理由

- **放宽 placeholder/关闭网关**：D1 未获用户签核，也会削弱真实凭据防护；否决。
- **请求头/环境变量触发逃生**：模型可写请求头/环境；否决（人机层必须是终端 TTY）。
- **grant 长期有效/多次使用**：误报可能积压；否决（单次 + 短 TTL + burn）。
- **把 grant 做成网关 HTTP API 或本地网页**：需要新认证面、可能被 agent 通过 curl 自动确认；超出范围；否决（后续可做人机 UI，但需独立设计）。
- **按 body 精确匹配 grant**：多轮对话 body 每轮都变，逃生对"继续"无效；否决（按规则集合）。
- **逃生对响应侧也生效**：已交付字节不可收回；否决。
- **把命中摘要写入 evidence findings**：扩大证据面且改变既有字段集；否决（仅内存 + 502；`escape` 单独可选字段）。

## 9. 交付物

- 生产代码：shared hit-digest、3 个 checker、policy helper、blocking-cause、rejection-diagnostics/guidance、block-history、escape-grants、core、request-verdict、sse-tee/stream-delivery、server、evidence schema、CLI allow-once、CliCtx types。
- 测试：上述单元/集成/e2e。
- 文档：README 中英、QUICKSTART、KNOWN-ISSUES、CHANGELOG、VERSION、ADR、502 契约、设计/需求/评审产物。


## 10. R2 设计评审处置（2026-12-24）

R2 结果：technical APPROVED；architecture / feasibility REQUEST_CHANGES。全部问题已并入正文：

| 编号 | 处置 |
|---|---|
| A1 / C-F1 竞争消费 TOCTOU | 改为每次尝试唯一目标名 + rename 唯一裁决，取消存在性预检/`.used.<n>` 方案；扫描忽略含 `.used.` 的文件名；失败 fail-closed（§4.7） |
| A2 reasons/inputs 对齐 | 明确 `blockingCauseOf` 只接受 `decide(inputs)` 的 decision 并断言长度；SSE 单独对 response inputs 调 `decide`；单测钉死 checker 对齐（§4.2/4.3） |
| A3 逃生丢弃 outcome | 规定规则路径只使用 `reqVerdict.reqFindings`/`degraded`（与被丢弃 outcome 的 findings 同源），shape 路径无 findings 并以 `escape.waived_reasons` 记账；测试断言 findings 保留（§4.4） |
| A4 escape.available / note 语义 | `available` 与 grant 存在性无关；`note` 为封闭集合（insufficient/expired/claim_failed 三个固定串，按优先级至多一个）；`available=false` 时 note 恒缺席（§4.4） |
| A5 短命中前缀为空 | guidance 省略 `hit <prefix>` 片段，改用 `hit length <n>`（§4.5） |
| A6 retry 窗口含 coverage | 遵循 R1 批准的 REQ-ESC-003（所有 pre-forward 502 计入）；coverage 同 body 重发确会再拦，文案按 type 说明，保持 truthful（§4.5） |
| F1 / C-F2 CCN 棘轮 | 新分支全部抽到 `escape-gate.ts` 等模块级 helper；`handleChatCompletions` 分支数不增；每个 step 后跑 `xp-gate check --all`（§4.4） |
| F2 Evidence escape 缺 grant_id | `EvidenceEscape` 显式含 `grant_id`（§4.8） |
| F3 coverage hit 原始串 | `coverageHit.hit` 为 `HitDigest`；原始命中串不出判定函数；回归断言 502/stderr/evidence 无完整串（§4.1/§4.4） |
| F4 未登记 checker 回退 | 保留 fail-closed 语义（与 decide 一致），不是宽松判断；单测与 `mapVerdictToAction` 对齐（§4.2） |
| F5 blockWith 第四参 | 必填第四参 + `BlockResult`；mock 同批更新；单测断言传入（§4.3） |
| F6 Windows 权限 | KNOWN-ISSUES 记录 mode 在 Windows 不生效、依赖 ACL（§4.9/失败表） |
| F7 offset/offsets 命名 | 统一为 `offsets: number[]`（coverage 为 `[unseen.offset]`）；`HitDetail`/`BlockDetail`/502 同名（§4.4） |
| C-F3 证据哈希 undefined/null | escape 缺席即无键（不写 null），canonical 哈希按既有缺失键语义；旧夹具哈希不变；测试覆盖（§4.8） |
