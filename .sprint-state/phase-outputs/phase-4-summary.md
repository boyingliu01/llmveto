# Phase 4/6 VERIFY — Summary

## 代码走查（5 轮，3 席一致 REQUEST_CHANGES）
评审有效——抓到 3 个真实缺陷，均已修复：

| 问题 | 修复 |
|---|---|
| `scanDelivered` 返回 `true` 混用"安全拦截"与"预算耗尽" | 改为 `continue \| block \| budget_exhausted` 显式枚举 |
| 预算耗尽对只读 findings 的消费方完全不可见 | 信号落到三个面：evidence `reason`、`response_delivered.partial`、veto 事件 `error.reason` |
| 边界帧未扫描却未交付 | 保留该行为，并在代码与文档中说明理由 |

## 评审中的一处误判（已核查）
FC-03 称 `scannedMs` 只计外壳、漏掉 checker 内部开销。
**实际不成立**：`scanResponseStreamChunk` 经 `scanResponseStreamUnit` 跑完所有 checker，
测量覆盖完整判定。已核查而非接受。

## 契约变更
`encodeVetoEvent` 新增必填 `reason` 参数 → 逐字节契约测试同步更新（附理由，未放宽断言）。

## 测试
- 新增 `tests/stream-budget.test.ts`：6 个测试
- 全量 1304 通过 / 52 skipped
- 覆盖率 89.32%

## 门禁
Gate 0 / 3 / 4 / 6 / 8 全过；Gate 4 与 Gate 6 零违规。

## 途中发现的工具陷阱
worktree 中 `bun install` 会用 glibc 版覆盖已修补的 musl archlint，
Gate 6 报 "JSON output could not be parsed"——**GLIBC 错误穿着解析错误的外衣**。
按 AGENTS.md 既有做法从主仓库拷回二进制。已写进提交信息。

## 状态
status: completed
