# Phase 1/6 PREP — Summary

## 任务
补充三项安全能力（按用户指定顺序）：
1. T2b 响应夹带注入检测
2. 流式字节不可撤回的缓解
3. 流式请求级扫描预算

## AUTO-ESTIMATE

| 项 | 分类 | 依据 |
|---|---|---|
| T2b 检测器 | **complex** | 新增检测面 + 需先回答"能否达到可接受的 FP 率"；REQ 记载 v1 明确拒绝过无 FP 门槛的文本规则 |
| 流式字节不可撤回 | **standard** | 属架构取舍（缓冲换覆盖），有明确的两个选项，无需新检测逻辑 |
| 请求级扫描预算 | **lightweight** | 已有 per-frame 分档（G3）可复用，缺的是请求级累计器 + 超限语义 |

**整体分类：complex**（由 T2b 决定）。

## 关键前置发现（写入 DESIGN 的输入）

1. **T2b 不是"漏做的功能"，而是被有理由地拒绝过的**：
   `docs/issues/1-req-threat-model.md:117` 记载 v1 拒绝引入它的理由是
   「无 FP 门槛的文本规则（大面积误报会摧毁"告警可信"）」。
   → DESIGN 必须先回答 **FP 门槛怎么定**，否则重蹈覆辙。
   → 若无法给出可证伪的 FP 判据，正确结论是"继续不做"，而非硬上。

2. **T2b 目前无任何检测面**：8 个 checker 中无响应内容语义检查。

3. **流式不可撤回与 T2b 相互放大**：即使 T2b 能检出，流式下已交付的帧收不回。
   两者合并考虑时，T2b 的流式覆盖必须与交付模型一起设计。

4. **请求级预算缺的是语义而非机制**：`budget.ts` 已有 G3 三档 + G1 每帧门，
   缺的是"累计耗费超限时怎么办"（中止 / 降级 / 拒绝）的决定。

## 隔离
- Worktree: `.agents/worktrees/security-gaps-t2b-stream`
- Branch: `security-gaps-t2b-stream`（基线 `87be85e`）
- 依赖已安装（bun install）

## 输出
- `.sprint-state/phase-outputs/phase-1-summary.md`（本文）
- `.sprint-state/sprint-state.json`（已初始化）

## 状态
status: completed
next_phase_context: DESIGN 必须先解决 T2b 的 FP 门槛问题；若不可证伪则建议缩减范围
