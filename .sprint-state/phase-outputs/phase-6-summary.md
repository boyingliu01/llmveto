# Phase 6/6 CLOSE — sprint-20261222-85

- 日期：2026-12-22
- 状态：**CLOSED（用户以安装部署作为验收）**

## 部署（UAT）

| 项 | 结果 |
|---|---|
| 版本 | `llmveto` 0.20.0（npm 全局安装，`npm ls -g` 确认） |
| 网关 | `127.0.0.1:8787`，pid 7524，node 运行安装包的 `dist/cli/index.js` |
| 上游 | `dsh/whalecloud` → `https://lab.iwhalecloud.com/gpt-proxy/v1` |
| 金丝雀 | `LLMVETO_CANARY_ROUTES=dsh/whalecloud` |
| 诊断 | `LLMVETO_COVERAGE_DIAGNOSTICS=1`；实测 502 `coverage_gap` 写出 `gateway.diagnostics.7524.jsonl`，stderr 行正确 |
| DSH 接入 | `~/.dsh/profiles/web/cordis.patch.yml` 的 whalecloud baseURL 已指向该网关，无需改动 |

## 收尾

- 用户验收：通过（授权安装部署作为验收）；本 Sprint 范围无 emergent issues
- 备份：`.sprint-history/sprint-20261222-85/`（`.sprint-state` + `.xp-gate`）
- 分支：`sprint/2026-12-22-85-coverage-diagnostics` 已合并 main（`8066700e`）并删除（本地/远程）
- 观察项：QUICKSTART 的 `/health` 连通性命令与实现不符（既有问题，已登记为 issue #31）

## status

```
status: completed
release: v0.20.0
deployment: llmveto@0.20.0 installed globally; gateway pid 7524 on 127.0.0.1:8787
```
