# Phase 1/6 PREP — Summary

- sprint_id: sprint-20261222-85
- task: 滚动详细诊断日志（coverage_gap 拦截的结构化脱敏可轮转日志）
- branch: sprint/2026-12-21-19-stream-toolcall（非保护分支）
- isolation: 沿用当前分支（sprint-init 未新建 worktree）；工作树仅有 1 个未跟踪文件 docs/REPORT-relay-poisoning-2026-12.md，不属于本 sprint。
- prior sprint: sprint-20261216-15（已完成）已备份至 .sprint-history/sprint-state-sprint-20261216-15-2026-12-22T05-46-41.json

## AUTO-ESTIMATE

| 项 | 分类 | 依据 |
|---|---|---|
| 结构化诊断记录 | standard | 需在 coverage-diagnostics.ts 增加字段化渲染与 hashing；不碰判定逻辑 |
| json_path 映射 | standard | 需从 scan#0 偏移映射回 body JSON 路径，轻量 tokenizer，其余 scan 降级 |
| 轮转 JSONL writer | standard | 新增有界轮转写入，沿用 node:fs，无新依赖 |
| 接线（cli/outcome/config） | standard | 参数透传，需逐处 grep 确认；AGENTS.md 反复踩的"桥接半途而废" |
| 文档同批 | standard | README/KNOWN-ISSUES/QUICKSTART 中英同批 + VERSION/CHANGELOG |

**整体分类：standard**

## 边界确认（不触发"停下问"清单）
- 不削弱任何安全保证：只新增诊断输出，判定逻辑不动
- 不改默认值：保持 opt-in（LLMVETO_COVERAGE_DIAGNOSTICS=1）
- 不引新运行时依赖：node:node:fs + node:crypto 已在用
- 不收窄/扩大能力边界：仅扩充可诊断性，边界文档同批更新

## 输出
- sprint state: .sprint-state/sprint-state.json
- this summary: .sprint-state/phase-outputs/phase-1-summary.md

status: completed
next_phase_context: 进入 DESIGN；CONTEXT.md 预检 → 需求评审 → 设计文档 + delphi R1/R2 → to-issues → specification.yaml。
