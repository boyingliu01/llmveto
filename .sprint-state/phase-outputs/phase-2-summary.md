# Phase 2/6 DESIGN 摘要 — sprint-20261222-85

## 需求
REQ-DIAG-001..006（见 `requirements-statement.md` §4，已同步到 `specification.yaml` 与 `req-ids.json`）：
1. 诊断开关与默认安全（off 四条可证伪判据）
2. 15 字段结构化脱敏记录（按码点比例前缀 + 无盐 hit_sha256）
3. json_path 确定性映射与键段脱敏（SKIPPED_* 哨兵）
4. 每进程轮转 JSONL writer（KEEP=3 / 5MB / 2048B / 0600 / 熔断）
5. 接线（CLI 配置 → core → outcome → diagnostic，sink 必填，rule_id 仅内部）
6. 文档与 VERSION/CHANGELOG 同批

## 设计
`design.md`（§10/§11 为规范性终稿；§9 为历史决议）。

## 决策记录
- ADR：`docs/adr/0006-opt-in-rotating-redacted-coverage-diagnostics.md`（`phase-2-adr.json` = recorded）
- DR-033：R2 设计评审未达 90% 共识，按用户 2026-12-22 的「实现级分歧可放行」规则覆盖进入 BUILD。
- DR-034：R1 需求评审 10 次尝试仍无 3/3 共识；精度项已修，FC-01（同步 I/O 无墙钟超时）为设计已声明取舍，经审计的 `--skip-evidence` 进入 BUILD；`requirements-reviewed.json` 如实记录 GAPS_FOUND。

## 门禁状态
- ADR 门：recorded（文件存在）
- R1：GAPS_FOUND（10 轮，未伪造 APPROVED；已用审计跳过）
- R2：用户覆盖（DR-033），`delphi-reviewed.json` 记录 APPROVED + override 元数据
- R1 残余风险：同步 I/O 延迟、同 PID torn-write、hit_sha256 可离线猜测、陈旧文件手动清理 —— 均进入 KNOWN-ISSUES

## 切片
`slices-manifest.json`：slice-1（记录/前缀）→ slice-2（json_path）+ slice-3（writer）→ slice-4（接线）→ slice-5（文档）；execution_order 同。

## 下一步
Phase 3/6 BUILD：按 slice-1..5 以 TDD 实现，先写测试与 @test REQ-DIAG-xxx 注解（REQ 已在 specification.yaml 登记）。
