# Phase 2/6 DESIGN — Summary

## 评审结果
| 轮次 | 主题 | 结果 |
|---|---|---|
| R1 | T2b 范围拆分 | **3/3 REQUEST_CHANGES**（3 轮无共识） |
| R2 | 请求级预算设计 | 2/3 → 1/3 → 0/3（阈值依据与流式语义） |
| R2 修正 | 预算最小可用版 | 按用户决策 DR-001 执行 |

## 关键结论（R1）
三席一致否决 T2b 原始方案，核心：
- A 类"复用请求侧危险命令规则"不成立——响应里的命令可能是引用/解释/代码
- B 类靠 `system:` 字面匹配会误伤普通文本
- 响应侧危险命令默认阻断正是两次事故的场景
- **T2b 无法在"确定性验证"定位内被缓解**，与 `LANDSCAPE-2026-12.md:102` 既有判断一致

## 关键结论（R2）
- AR-05(critical)：混淆"内容不安全"与"检查没做完" → 用 `reason` 区分（沿用 `checker_timeout` 先例）
- FC-02：不用墙钟，用 `performance.now()` 单调时钟累计 checker 实际耗时
- B（降级）被排除：耗尽后继续转发 = 确定性未扫描区间

## 未解决的评审关切（记录而非隐藏）
三席反复要求"保证已交付内容安全"，这与流式不可撤回**直接矛盾**，不是预算项能解决的。
按 DR-001 交付最小可用版，并把该边界写进 KNOWN-ISSUES。

## 产出
- `src/gateway/budget-tiers.ts` — `STREAM_BUDGET` 常量（带实测依据）
- `src/gateway/stream-delivery.ts` — 累计器 + 终止 + `reason: scan_budget_exhausted`
- `tests/stream-budget.test.ts` — 4 个测试（含"不产生 finding"与"阈值有依据"）
- `docs/KNOWN-ISSUES.md` — 边界声明
- VERSION 0.17.0 + CHANGELOG

## 状态
status: completed
next_phase_context: BUILD 已完成（TDD 先行，1301 测试全绿）；VERIFY 需跑 code-walkthrough
