# Sprint Close Report — 结构化 502 归因与单请求逃生通道 (sprint-20261224-19)

**Sprint ID**: sprint-20261224-19（worktree/lock 名 `sprint-2026-12-24-01`，id 不一致已记录于 `ARCHIVE-NOTE.md`）
**Specification**: `specification.yaml`（REQ-ESC-001..008 + REQ-VETO-012）
**Status**: CLOSED — UAT 验收通过
**Final release**: v0.21.1（npm `llmveto@0.21.1`）
**Final main**: `67c99e4`（交付提交 `5b2cff9` / `cce5969`）
**Date**: 2027-01-02（补记；交付 2026-12-29）

## 交付

- 结构化 502 归因：blocking cause、脱敏命中摘要、同 body 重试提示、remediation/escape 字段（独立于诊断开关）。
- `llmveto allow-once`：TTY + 非 CI + 精确 `yes`、默认 300s/上限 1800s、单次、burn-on-attempt；网关仅在配置 `escapeGrantDir` 时消费；evidence `escape` 块留痕（version 1、canonical hash 覆盖）。
- v0.21.1（`cce5969`）：egress secret-scan 误报修复 —— 顺序 placeholder 运行 ≥8 + 12 条历史合成夹具 SHA-256 精确白名单（REQ-VETO-012），并加 tracked-repo 卫生守卫。

## 验证

- 对齐：**PASS 93.1**（81/87 REQ，确定性 `@test` 行扫描；`check-alignment` 引擎只认文件级 JSDoc、174 文件识别 2 个 → 解析器/约定不匹配，限制已写入报告 `generated_by`/notes；`validateEvidence(4)` ok）。
- 全量：1791 passed / 60 skipped；4 个 socket 集成测试在并行负载下假红（bad port），**隔离复跑 43/43 绿** —— 非回归。
- release-gate **12/12**（v0.21.0 记录，`.sprint-state/release-gate.log`）；workflow `52750783148` success；npm `0.21.1` current；daemon pid 28576 smoke `/v1/models` 200。
- rework **5.6% ≤ 30%**。

## 过程缺口（如实记录，未伪造）

- 本补记 CLOSE **未运行**盲审 / Delphi 代码走查；`.sprint-state/review/` 下工件属于更早 sprint，未充当本次证据。设计门 R2 Delphi 3/3（round 4）覆盖 DESIGN。
- 活动 worktree 为过期草稿，**未合并**（合并会回退 0.21.1），已完整归档后删除。

## 归档

- `.sprint-history/sprint-20261224-19/`：最终 state + worktree 草稿 + `ARCHIVE-NOTE.md`。
- `.sprint-history/sprint-20261222-85-final/`：close 前被替换的 sprint-85 状态快照。
