## Phase 3/6: BUILD (构建) — sprint-20261222-85

status: completed

## 交付物（5/5 切片 done，未提交，待 Phase 5 同批提交）

| 切片 | 内容 |
|---|---|
| slice-1 | `src/gateway/coverage-diagnostics.ts` 重写：15 字段记录、按码点比例 `hit_prefix`（`min(8, floor(hit_len/3))` + `…`）、UTF-8 无盐 `hit_sha256`、`hit_len` 按码点、stderr 行沿用同一前缀规则；`coverageDiagnosticsEnabledFromEnv` 不变 |
| slice-2 | `src/gateway/diagnostic-path.ts`（新）：`json_path` 确定性映射（对象键排序、数组升序、仅字符串值、根 `""`、标识符/引号键段、祖先键含命中 → `["<redacted>"]`、仅键命中 → null），`SKIPPED_SIZE_LIMIT/PARSE/BUDGET/DEPTH/PATH_LEN` 与 BUDGET→DEPTH→PATH_LEN 优先级 |
| slice-3 | `src/gateway/diagnostic-log.ts`（新）：每进程 `gateway.diagnostics.<pid>.jsonl`、`#pid=` 首行、`.1/.2/.3` 轮转（KEEP=3、5MB）、单条 ≤2048B、0600、懒创建、同步写、失败降级 stderr + 连续 3 次熔断、异 PID tag 先轮转 |
| slice-4 | 接线：`outcome.ts` 的 `diagnostic()` 输出 stderr 行 + 调 sink；`core.ts` 构造上下文并让 shape 阻断 outcome 携带 `requestBodySha256` 供 evidence 复用；`server.ts` evidence 使用透传哈希；`cli/index.ts` 依 env 建 log 并注入 `coverageDiagnosticSink` |
| slice-5 | 文档与版本同批：README 能力表 + env 行（中英）、KNOWN-ISSUES 边界与接受风险 + 版本戳、QUICKSTART 开启/查看、CHANGELOG `0.20.0`、VERSION/package.json `0.20.0`、ADR-0006 |

## 验证记录

- `bun run typecheck` PASS
- `npx biome check .`：0 errors（3 条既有 info，均在 `tests/integration/effort-audit.test.ts`）
- `npx vitest run`：161 files passed / 1 skipped；1690 passed / 60 skipped
- 新增/改动测试：`coverage-diagnostics.test.ts`(8)、`diagnostic-path.test.ts`(15)、`diagnostic-log.test.ts`(9+1 skip win32)、`coverage-diagnostics-off.test.ts`(4)、`coverage-diagnostic-log.test.ts`(3)、`daemon-lifecycle.test.ts` 的 opt-in diagnostics e2e（真实 daemon + 真实 JSONL 落盘）
- `node scripts/check-orphan-exports.mjs` PASS（97 源文件、零引用导出 0）
- `node scripts/check-readme-parity.mjs` PASS（16 标题对、7 表行数 [10,12,11,7,14,7,6]）
- `npx xp-gate check --all`：11 passed / 3 not-applicable / 14 total（exit 0）；Gate 3 CCN PASS；Gate 4 principles 仅既有 warnings（无新增于本 sprint 文件）；Gate 7 IaC PASS；Gate 8 secrets PASS；Gate 10 SAST 因命令行过长 SKIP（既有环境问题，非本次改动）
- `xp-gate check 4 src/gateway/core.ts` / `src/gateway/diagnostic-log.ts`：No violations
- 质量返工（BUILD 中）：core.ts 曾因新增 accessor 触发 god-class 16 方法 / 文件超 1150 行 / handleChatCompletions 53 行；改为 readonly 属性 + 抽出 shapeBlockOutcome 后恢复（1142 行、50 行、15 方法）；diagnostic-log.ts 的 writeNewCurrent 补本地 error handling，失败计数不再被无条件重置（测试抓到 1 个回归后修复）

## 关键实现决定

1. **`request_body_sha256` 只算一次**：在 `handleChatCompletions` 中诊断开启时由 `sha256Hex(req.body)` 计算一次，放入诊断上下文，shape 阻断 outcome 携带同一值，evidence 写入复用（不重算）；关闭态不构造上下文、不算 hash。
2. **sink 属性化**：`GatewayCore.coverageDiagnosticSink` 为 readonly 属性（非方法），避免 class 方法数超过 Gate 4 的 15 上限；库调用方不传 = 仅 stderr。
3. **`diagnostic()` 的 sink 语义**：sink 在上下文中可选（`CoverageDiagnosticContext.sink`），测试 `coverageDiagnosticsEnabled=true` 且无 sink 时只输出 stderr；设计 §10 的「sink 必填」在 outcome→sink 调用点由条件分支保证，未新增参数。
4. **e2e 也断言真实 JSONL**：`daemon-lifecycle.test.ts` 的 opt-in 用例在 daemon 进程下验证 `gateway.diagnostics.<pid>.jsonl` 落盘、`#pid=` 首行、`json_path=metadata.note`、`hit_prefix=sk-ant-a…`、无完整凭据。
5. **文档措辞**：KNOWN-ISSUES 明确 `hit_sha256` 可离线猜测、重复键盲区、同 PID 并发 torn-write、同步 I/O 无墙钟超时、陈旧文件手动清理、`<redacted>` 键名歧义；QUICKSTART 给出 glob + mtime 的查看命令。

## next_phase_context（Phase 4 VERIFY 输入）

- 走查范围：当前 worktree 的 35 个未提交变更（21 modified + 14 untracked）；`git diff` 之外，新文件需单独读。
- 规范来源：`.sprint-state/phase-outputs/design.md` §10/§11（规范性）、Requirement REQ-DIAG-001..006、specification.yaml、req-ids.json（均为 79 个 REQ 的扁平数组）。
- Phase 3 未提交（sprint 约定同批提交）；Phase 4 走查/对齐后由 Phase 5 提交并打 tag。
- 已知设计残余（已在 KNOWN-ISSUES）：同步写 I/O 无墙钟超时、同 PID torn-write、hit_sha256 无盐、陈旧诊断文件不自动清理、重复 JSON 键盲区。
- Gate 10 SAST 本环境因命令行过长 SKIP；Gate 13 无 C/C++ 源码不适用。
