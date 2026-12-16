# Phase 1 PREP — v0.18.0 拒绝可诊断

## 规模分类：standard（不是 lightweight，也不是 complex）

判据：
- 触及**对外协议**（HTTP 502 响应体结构）与**证据格式**（新增可选字段）→ 越过 lightweight
- 不新增运行时依赖、不新增模块层级、不改判定逻辑 → 未到 complex
- 预计改动 6 个源文件 + 4 个文档

## 影响面

| 文件 | 改动 | 风险 |
|---|---|---|
| `src/evidence/schema.ts` | 新增可选字段 `block_diagnosis` + 校验 | 中：证据格式 |
| `src/evidence/writer.ts` | `AppendInput` 与 seal 透传 | 低 |
| `src/gateway/core.ts` | `blockedOutcome` 构造诊断、返回 `seq` | 中：核心路径 |
| `src/gateway/server.ts` | 3 处拒绝响应体 | 中：对外协议 |
| `src/cli/explain.ts` | 新模块 | 低 |
| `src/cli/index.ts` | 分发表新增一条 | 低 |

文档同批：`README.md` / `README.zh-CN.md`（README 对等门禁要求同批）、
`docs/KNOWN-ISSUES.md`、`CHANGELOG.md`、`VERSION`、`package.json`。

## 硬约束（来自 AGENTS.md 与实测）

1. **复杂度棘轮不接受任何增长。** 实测全仓最高 CCN = 5，恰好等于阈值上限——
   新增分支必须抽成独立函数，不能加进现有函数。这是一条会立刻挡住实现方式的约束。
2. **`seq` 在 evidence 落盘前不可知**（`EvidenceWriter` 内部自增，`append()` 才返回）。
   当前 `blockedBeforeForward` 先构造 outcome、后写 evidence。要带 `seq` 必须先写后响应，
   或用"预留 seq"机制。这是本 sprint 最关键的设计决策。
3. **中英 README 必须同批改**，新增标题要登记进 `scripts/check-readme-parity.mjs` 的 `HEADING_PAIRS`。
4. **新增 `@test REQ-xxx` 必须先登记 `specification.yaml`** 并刷新 `.sprint-state/phase-outputs/req-ids.json`（扁平数组）。
5. **不改判定**：本 sprint 只改"拒绝说了什么"，不改"是否拒绝"。

## 待 DESIGN 解决的开放问题

- Q1: `seq` 如何在响应前取得？三个候选：
  (a) 预留 seq 后写 → 顺序反转，需确认失败时的链一致性
  (b) 写后读回最后一条记录的 seq → 简单但多一次读
  (c) 响应体不带 seq，只给 request_id → 前述价值打折
- Q2: 现有调用方是否会因响应体结构变化而失败？（需检索测试与文档中的断言）
- Q3: `explain <seq>` 的定位口径：按 seq 还是 request_id？重复 seq 不存在，优先 seq。
