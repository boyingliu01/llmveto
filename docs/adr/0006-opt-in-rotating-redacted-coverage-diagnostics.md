# ADR-0006 · opt-in 结构化脱敏诊断日志：每进程独立轮转 JSONL，同步写仅限 502 异常路径

- 状态：Accepted
- 日期：2026-12-22
- 相关：`src/gateway/coverage-diagnostics.ts`、`src/gateway/protocols/outcome.ts`、`src/gateway/diagnostic-log.ts`（新增）、`src/cli/index.ts`；设计 `.sprint-state/phase-outputs/design.md` §10/§11；需求 `.sprint-state/phase-outputs/requirements-statement.md` §4；`docs/KNOWN-ISSUES.md`

## 背景（Context）

`shape_partial_coverage`（用户可见 `coverage_gap`，HTTP 502）的现状是：evidence 只有 metadata，`findings: []`，覆盖诊断缺省只写一行 stderr 且需 opt-in。原始事件中拦截发生了，但**没有留下可定位的规则、JSON 路径或命中前缀**，导致事后无法判断是真实凭据还是误报。

需求是让下一次 `coverage_gap` 可以直接从日志定位根因，同时不把日志本身变成新的凭据泄漏面、不改变默认行为、不引入新运行时依赖。

## 决策（Decision）

1. **沿用既有 opt-in 开关** `LLMVETO_COVERAGE_DIAGNOSTICS=1|true`；关闭态零输出、零文件写入、不构造记录对象、不计算诊断 hash。
2. **每次 shape 判定一条 stderr 行 + 一条 JSONL 记录**，不去重；记录恰为 15 个字段，含 `rule_id`、`json_path`、`scan_index`、`offset`、`hit_prefix`（码点比例前缀）、`hit_sha256`（无盐）、`projection_status`、`request_body_sha256` 等；不写完整命中串。
3. **每进程独立文件** `<state-dir>/gateway.diagnostics.<pid>.jsonl`，归档 `.1/.2/.3`（KEEP=3），`MAX_BYTES = 5*1024*1024`，单条 ≤ 2048 字节，权限 `0600`（POSIX；Windows 不强制 token mode），懒创建，首行 pid-tag；写入全同步（稳态每次命中 1 次 stat + 1 次 append，首命中另读 ≤64 字节 tag，轮转另有 unlink/rename），I/O 失败降级为仅 stderr 并输出可见诊断行，连续 3 次失败熔断。
4. **json_path 只对 `scan_index = 0` 的 `JSON.parse(rawText)` 树做确定性遍历**（字符串值、键排序、数组升序、首个匹配终止）；超 size/node/depth/path 长度返回 `SKIPPED_*`；键段含命中串时整体替换 `["<redacted>"]`。
5. **不改变默认值、不削弱安全检查、不新增运行时依赖**；502 响应体保持不变（不含 `rule_id`）。

## 备选与被否理由（Options）

| 方案 | 否因 |
|---|---|
| 所有进程共享单一 JSONL + 跨进程锁/轮转协调 | 跨进程竞争与锁超时/死锁，Windows 兼容性差；每进程独立文件直接消除竞争，代价只是每 PID 最多 4 个文件 |
| 对同一 `request_body_sha256` 去重只写一条 | 丢失重发次数取证；用户明确要"滚动详细日志"；§10.1 定为不去重 |
| 写入完整命中串 | 日志自身成为凭据泄漏面；前缀 + 哈希足够定位与等值取证 |
| 异步队列 writer / 批量刷盘 | 502 路径上无法保证响应前可读，且引入队列生命周期与退出刷盘复杂度；诊断仅发生在罕见的 502 异常路径，同步写成本可控 |
| 复用 evidence 存储 | evidence 是 append-only 取证链且 `body_capture=metadata_only`；诊断数据量/轮转语义不同，混入会破坏链语义 |
| 只写 stderr 不落文件 | stderr 无轮转、无结构、与网关日志混杂，无法按请求检索 15 个字段；不满足"滚动详细日志" |

## 后果（Consequences）

- ➕ 诊断开启时，502 路径新增同步成本：一次 `JSON.parse`（≤2,000,000 字节预闸门）+ ≤10,000 节点遍历 + 1 次 stat + 1 次 append + 1 次 SHA-256；正常放行流量零诊断 I/O。
- ⚠️ `hit_sha256` 无盐、可离线猜测，仅用于等值取证；同 PID 并发（容器重启/PID 复用）可能 torn-write；陈旧文件不自动清理；同步 I/O 在磁盘争用/网络文件系统下存在延迟风险。以上均登记于 `docs/KNOWN-ISSUES.md`。
- ✅ 验收由 AC-DIAG-001..006 覆盖；FC-01 边界测试断言诊断写路径无 async 写 API；`check-readme-parity` 与 `check-orphan-exports` 参与门禁。
- 📌 本决策是 sprint-20261222-85 的实现依据；R2 设计评审未达 3/3 共识，按用户 2026-12-22 决策规则（剩余分歧为实现级）放行，记录见 `.sprint-state/decisions.md` DR-033。
