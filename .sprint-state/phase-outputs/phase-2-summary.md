# Phase 2/6 DESIGN — Summary

- Sprint：`sprint-20261224-19`（worktree `sprint-2026-12-24-01`）
- 需求：`.sprint-state/phase-outputs/requirements-statement.md`（REQ-ESC-001..008）
- 设计：`docs/plans/2026-12-24-block-explainability-escape-design.md`
- ADR：`docs/adr/0007-single-use-escape-grants.md`（已记录，`phase-2-adr.json`）

## 评审结果

| 轮次 | 席位结果 | 处置 |
|---|---|---|
| R1 需求评审（2 轮） | 第 1 轮 3/3 REQUEST_CHANGES；第 2 轮 3/3 APPROVED | 所有阻塞项并入需求稿；`requirements-reviewed.json` 记录 |
| R2 设计评审（4 轮） | 第 1 轮 arch/feasibility REQUEST_CHANGES、technical APPROVED；第 2 轮 arch REQUEST_CHANGES、technical ERROR(aborted)；第 3 轮 arch REQUEST_CHANGES、technical/feasibility APPROVED；第 4 轮 3/3 APPROVED | 阻塞项（rename 竞态、reasons 对齐、逃生 findings、escape.note 语义、claim_failed 错误分类、CCN 抽出）已并入设计；`delphi-reviewed.json` 记录 |

三席模型：`s-deepseek-v4.1-flash`、`s-glm-5.3-flash`、`s-qwen3.8-flash`（whalecloud，经 DSH `delphi-review` 插件）。

## 设计要点（已批准）

- 归因：`isBlockingFinding` + `blockingCauseOf`（policy 输入顺序 + finding 顺序），warn-only 规则不归因；SSE veto 加 `rule_id`。
- 502：`reason`/`request_body_sha256`/`rule_id`/`checker`/`offsets`/`hit` 摘要/`blocking_rules`/coverage 详情/`retry`/`remediation`/`escape`；独立于诊断开关。
- 重试窗口：进程内 LRU 1024 / TTL 600000ms。
- 逃生：`llmveto allow-once`（TTY+非 CI+精确 `yes`，默认 300s、上限 1800s，单次、burn-on-attempt）；网关仅 `escapeGrantDir` 配置时消费；唯一目标 `rename` 裁决；`escape.note` 封闭集合（insufficient/expired/claim_failed，优先级 claim_failed>insufficient>expired）。
- 留痕：evidence 可选 `escape`（含 grant_id），version 保持 1，canonical hash 覆盖；响应侧不豁免。
- 不改默认策略、placeholder 判定、不引新依赖；D1 待用户单独签核。

## 用户审批（HARD-GATE）

用户在会话中批准了头脑风暴结论与计划（"好的，我同意你的分析结论和计划，现在启动一个sprint-flow，完成这些功能开发"）。设计实现该计划；评审新增项均为边界/错误分类细化，未改变默认阻断策略或安全边界。记录见 `.sprint-state/decisions.md` DR-035。

## 产出

- `.sprint-state/phase-outputs/requirements-statement.md`
- `.sprint-state/phase-outputs/requirements-reviewed.json`
- `docs/plans/2026-12-24-block-explainability-escape-design.md`
- `docs/adr/0007-single-use-escape-grants.md`
- `.sprint-state/delphi-reviewed.json`
- `specification.yaml`（新增 REQ-ESC-001..008；AC-DIAG-005c 更新）
- `.sprint-state/phase-outputs/req-ids.json`（扁平，+8）
- `.sprint-state/phase-outputs/slices-manifest.json`（7 slices：SL-01..SL-07）
- `.sprint-state/phase-outputs/phase-2-adr.json`
