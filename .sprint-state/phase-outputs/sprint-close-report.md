# Sprint Close Report — coverage_gap 滚动诊断日志 (sprint-20261222-85)

**Sprint ID**: sprint-20261222-85
**Specification**: `specification.yaml`（REQ-DIAG-001..006，44 AC）
**Status**: CLOSED
**Final release**: v0.20.0（npm `llmveto@0.20.0`）
**Final main**: `8066700ee7a6e829a58932cb2068f640937f43a9`
**Date**: 2026-12-22

## Phase Summary

| Phase | Status | Key Outputs |
|---|---|---|
| 1/6 PREP | ✅ | 需求确认、范围界定（opt-in、只做请求侧覆盖缺口诊断） |
| 2/6 DESIGN | ✅ | ADR-0006、设计文档（用户 override DR-033/DR-034） |
| 3/6 BUILD | ✅ | 3 个新源文件 + 5 个既有文件接线 + 8 个测试文件（27 文件，+1790/−57） |
| 4/6 VERIFY | ✅ | 1704 passed / 60 skipped；覆盖率 91.64%；`check --all` 11 passed / 3 n/a；Delphi 3/3 APPROVED（100%，2 轮）；alignment PASS（44 AC） |
| 5/6 SHIP | ✅ | 分支 → ff main → tag `v0.20.0`；npm + GitHub Release；release-gate 12/12；release workflow `51069124413` success |
| 6/6 CLOSE | ✅ | 用户以安装部署作为验收；全局安装 0.20.0；网关 pid 7524 运行安装包；实测覆盖缺口诊断；状态归档 |

## Deliverables

- Opt-in 滚动诊断：`LLMVETO_COVERAGE_DIAGNOSTICS=1|true` 时，每个覆盖缺口（`shape_partial_coverage`）
  在 stderr 输出一行，并向 `<state-dir>/gateway.diagnostics.<pid>.jsonl` 追加一条脱敏 JSONL
  （每进程文件、归档 `.1`–`.3`、单文件 5 MB、单条上限 2048 B、0600、连续 3 次写失败后禁用）。
- 记录字段（15 个）：`ts`、`request_id`、`session_id`、`route`、`reason`、`rule_id`、`hit_prefix`
  （最多 8 码点）、`hit_len`、`hit_sha256`、`scan_index`、`offset`、`json_path`、`projection_status`、
  `projection_chars`、`request_body_sha256`。
- 脱敏：命中前缀截断；`json_path` 含完整命中时整段替换为 `["<redacted>"]`；不记录完整凭据。
- 文档：ADR-0006、`docs/KNOWN-ISSUES.md`、`docs/QUICKSTART.md`、README/README.zh-CN、CHANGELOG、VERSION 0.20.0。
- 默认行为、fail-closed 语义、安全边界未改；无新增运行时依赖。

## Verification

| Evidence | Result |
|---|---|
| Tests | 1704 passed / 60 skipped（163 passed / 1 skipped files） |
| Coverage | 91.64%（Gate T；下限 80%） |
| Alignment | PASS；`head_commit` 8066700e；44 AC（43 test-covered，AC-DIAG-004k docs-only） |
| Gate MW | 3/3 APPROVED，100%，2 轮；证据 `.code-walkthrough-result.json` |
| `xp-gate check --all` | 11 passed / 3 not-applicable / 14 |
| Release gate | 12/12 PASS（tarball + 8 行 smoke） |
| CI | release workflow `51069124413` success；npm `llmveto@0.20.0` 已发布 |
| Deployment | 全局安装 `llmveto@0.20.0`；网关 pid 7524 @ `127.0.0.1:8787`（node 运行安装包）；实测覆盖缺口写出 `gateway.diagnostics.7524.jsonl` |

## Residuals

- 已知限制见 `docs/KNOWN-ISSUES.md` / ADR-0006（未加盐 `hit_sha256`、重复 JSON 键盲区、同 PID 撕裂写、
  同步 I/O 无超时、仅请求侧、`["<redacted>"]` 歧义、Windows 0600 不强制等）。
- 既有文档偏差：QUICKSTART 的 `curl /health` 没有对应路由（部署验证时发现，非本 Sprint 引入；已登记为 issue #31）。
- 本机高负载下 TLS 测试偶发超时/失败（`ca`/`state`/`cert-cache`）；单独运行与最终 release gate 均通过。

## Metrics

| Metric | Value |
|---|---|
| Sprint commits | 1（`8066700e`）；状态/归档未提交 |
| Slices | 6 REQ / 44 AC |
| Reopen/emergent issues | 0（本 Sprint 范围） |
| Worktree | 主工作树；无独立 worktree 需移除 |
| Backup | `.sprint-history/sprint-20261222-85/` |
| UAT | 2026-12-22，通过（安装部署验证） |

**Closed by**: sprint-flow Phase 6 CLOSE
**UAT**: 用户授权安装部署 v0.20.0 作为验收；已实测诊断记录与网关状态。
