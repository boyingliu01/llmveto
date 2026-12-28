# ADR-0007 · 单次、短 TTL、burn-on-attempt 的逃生授权与 502 结构化归因

- 状态：Accepted
- 日期：2026-12-24
- 相关：`src/shared/hit-digest.ts`（新增）、`src/gateway/blocking-cause.ts`（新增）、`src/gateway/block-history.ts`（新增）、`src/gateway/escape-grants.ts`（新增）、`src/gateway/escape-gate.ts`（新增）、`src/gateway/rejection-diagnostics.ts`、`src/gateway/rejection-guidance.ts`（新增）、`src/evidence/schema.ts`、`src/cli/allow-once.ts`（新增）；设计 `docs/plans/2026-12-24-block-explainability-escape-design.md`；需求 `.sprint-state/phase-outputs/requirements-statement.md`；`docs/KNOWN-ISSUES.md`

## 背景（Context）

两次误报（llm-wiki 的 `shape_partial_coverage` 与本会话的 `egress-secret-scan/openai-sk`）显示：502 只有笼统 `type` 与死胡同文案，没有规则/命中摘要；归因还会取到 warn-only 的 `remote-pipe-exec`；同 body 重试必定再次失败；当所有 provider 都经网关时，误报直接切断工作。需要在**不削弱默认阻断策略、不改 placeholder 判定、不加运行时依赖**的前提下，让用户能判断并有一条经人授权、可审计的临时通道。

## 决策（Decision）

1. **真实归因**：新增 `isBlockingFinding`/`blockingCauseOf`，以与 `decide()` 相同的阻断映射（`BLOCKING_RULES_BY_CHECKER` + `V1_MAPPING`）和 policy 输入顺序 + finding 顺序确定主阻断规则/checker/offsets/blocking_rules；warn-only 规则不进入归因。SSE veto 只在 `reason=rule_hit` 时追加 `rule_id`。
2. **结构化 502**：`error` 增加 `reason`、`request_body_sha256`（与 evidence 同源同法）、`rule_id`/`checker`/`offsets`、脱敏命中摘要 `hit{prefix,len,sha256}`、`blocking_rules`、覆盖缺口的 `json_path`/`projection_status`、`retry{same_body}`、`remediation`、`escape{available,command?,requires_tty?,note?}`；命中摘要按 `min(8, floor(len/3))` 码点前缀 + `…`（len≤2 为空串）+ 无盐 sha256；完整命中串不进 502/日志/evidence findings。
3. **同 body 重试窗口**：网关进程内 LRU（≤1024 条、TTL 10 分钟、重启清空、不落盘）；仅真正的 pre-forward 502 阻断记录；逃生/放行请求既不查询也不记录。
4. **人机确认的单请求逃生**：`llmveto allow-once [--ttl 300] [--seq n]` 在当前 evidence 中选最近 `blocked_before_forward`（或精确 seq）→ 校验可逃生 reason → **要求真实 TTY 且 `CI` 不为 `1`/`true`，精确输入 `yes`** → 在 `<state-dir>/escape-grants/` 原子写入 10 字段 grant（`esc-<uuid>`，0600/0700；Windows 上 mode 不生效，依赖用户目录 ACL）。grant 覆盖 `rule_hit:*` 的全部阻断规则或 `shape_partial_coverage` 的 reasons；默认 TTL 300s、上限 1800s；无 HTTP/header/env/配置路径可创建 grant。
5. **网关消费**：仅当 `escapeGrantDir` 配置且 reason 可逃生时查询目录；**原子 `rename` 为唯一裁决**（每次尝试唯一目标 `<grant_id>.used.<pid>.<random-hex>.<ms>.json`，无存在性预检；`ENOENT`/`EEXIST` 视为未匹配，其它错误为 `claim_failed` 并写 502 note + stderr 一行）；**burn-on-attempt**（转发前消耗，上游失败不返还）；grant 不覆盖→保留并写 `insufficient` note；过期→`expired` note；`escape.available` 与 grant 存在性无关。逃生仅覆盖 pre-forward 阻断；响应侧扫描不豁免。成功逃生时 evidence 带 `escape` 且保留全部 findings（含被豁免项），不写顶层 reason；上游失败沿用既有 action/reason 语义。
6. **evidence 扩展**：可选 `escape{grant_id,original_reason,waived_rules,waived_reasons,created_at,expires_at,source}`；缺席即无键；参与 canonical hash；`evidence_version` 保持 1；校验器新增 `escape` 校验。
7. **不改变默认策略**：`egress-secret-scan` placeholder 判定不放宽（D1 待用户单独签核）；不新增模块层依赖方向（`shared` 的 hit-digest、`policy` 的导出、`gateway`/`cli` 的调用符合现有边界）；不新增运行时依赖。

## 备选与被否理由（Options）

| 方案 | 否因 |
|---|---|
| 放宽 placeholder / 关闭网关 | 削弱真实凭据防护；D1 未获用户签核；不能作为默认能力 |
| 请求头 / 环境变量触发逃生 | 模型与 agent 可写请求头/环境，人机确认形同虚设 |
| 本地 HTTP/网页逃生 API | 新增认证面；agent 可直接 curl，绕过 TTY 确认；留待独立设计的人机 UI |
| 长期/多次 grant 或按会话放行 | 误报积压会成为长期缺口；单次 + 短 TTL + burn 是最小授权 |
| 按请求体 hash 精确匹配 grant | 多轮对话每轮 body 都变，放行一次无法"继续"；按规则集合覆盖是有用粒度 |
| 响应侧/流中逃生 | 已交付字节不可收回；mid-stream 只补 `rule_id` 归因 |
| 把命中摘要写入 evidence findings | 扩大证据面、改变既有字段集；摘要仅内存 + 502，`escape` 单独可选 |
| 逃生前做存在性预检再 rename（`.used.<n>`） | 存在 TOCTOU/覆盖竞态；改为每次唯一目标 + rename 唯一裁决 |
| EPERM/EACCES 与 ENOENT 一样静默当"未匹配" | 真实授权会无诊断地降级为阻断；区分 `claim_failed` 给出可行动提示与 stderr 告警 |
| 把 grant 放在 policy 配置里长期存在 | 逃生是一次性授权而非策略变更；policy 文件改动面太大、难以短 TTL 与审计 |

## 后果（Consequences）

- ➕ 用户收到 502 后可看到规则/checker/脱敏命中/是否同 body 重试/可逃生的命令；在终端确认后单次放行并留痕（evidence `escape` + `.used*.json`）。
- ➕ 默认策略、禁止路径、响应侧扫描、placeholder 规则均不变；库形态 `startGateway` 默认不启用逃生（`escape.available=false`）。
- ⚠️ 逃生只覆盖 pre-forward 的 `rule_hit`/coverage；mid-stream/响应侧误报仍无路可走（KNOWN-ISSUES 登记为后续）；TTY 只阻止非交互自动调用，同用户进程可经 PTY/伪造 env/直接写文件绕过（非安全边界）；burn-on-attempt 后上游失败需重新 allow-once；仅在 claim 与 evidence 写入之间硬崩溃时无 evidence，`.used*.json` 是痕迹；`hit_sha256` 无盐可离线猜测；重试窗口进程内；evidence 轮转后 `--seq` 不跨文件校验；非法 UTF-8 按 `toString("utf8")` 归一化；Windows 上 0600/0700 不生效。以上均登记于 `docs/KNOWN-ISSUES.md`。
- ✅ 验收由 REQ-ESC-001..008 的 AC 覆盖（单元/集成/e2e/文档门禁）；R1/R2 评审记录见 `.sprint-state/phase-outputs/requirements-reviewed.json` 与 `.sprint-state/delphi-reviewed.json`。
