# 交接：WSL → Windows + DSH 开发环境（2026-12-17）

> 目的：把**开发**从 WSL + DSH 迁到 Windows + DSH，降低 WSL 侧压力。
> 本文记录交接时的真实状态、开放工作、Windows 一次性设置与启动命令。
> 数字会过期——拿不准时用命令查，不要信本文的快照。

## 1. 交接时状态（快照，2026-12-17）

| 项 | 值 | 怎么查 |
|---|---|---|
| 源码版本 | `0.18.2` | `cat VERSION` |
| npm latest | `0.18.2`（2026-12-17 已发布） | `npm view llmveto version` |
| WSL 全局安装 | 0.18.2（registry 安装） | `npm ls -g llmveto` |
| WSL 网关 | systemd `llmveto.service`，从全局 dist 启动 | `systemctl --user status llmveto` |
| 证据链 | `/home/bull/.llmveto/evidence.jsonl`（append-only，勿拼接） | `llmveto verify` |

0.18.1（诊断开关）与 0.18.2（daemon stderr 落盘）已于 2026-12-17 发布：tag `v0.18.2` + GitHub Release + npm latest，网关已升级重启并验证。发布流程见 `docs/release/publishing.md`。

## 2. 已完成

- **0.18.0**（已发布）：前置拒绝的静态类别说明；三位评审 APPROVED 的范围**仅此**静态说明。
- **0.18.1**（本地）：`LLMVETO_COVERAGE_DIAGNOSTICS=1|true` 开启 `shape_partial_coverage` 的有界脱敏 stderr 诊断（截断 12 字符、不写 evidence、不改决策）。
- **0.18.2**（本次提交）：daemon 派生时把 fd 2 追加重定向到 `<state-dir>/gateway.stderr.log`——否则 detached 子进程 `stdio:"ignore"` 会把上一条的输出全部丢弃，开关形同虚设。

## 3. 开放工作（新环境的第一批任务）

### 3.1 `veto-mid-stream` 响应重判丢区间 → 历史命中升 block（issue #15）

已定位到代码级根因并开 issue（含三向测试方案）。**修复时的陷阱**：不能把请求区间直接加进合并 `decide`——响应命中的 offset 在响应坐标系，会把响应侧真实阻断降成 warn；必须分组判定。详见 issue。

### 3.2 `shape_partial_coverage` 根因仍未定位

守卫行为未知误报面，**不得**为放行而放宽守卫（见 `docs/plans/2026-12-17-coverage-gap-investigation.md` 的安全边界）。下一步是拿坐标：

```bash
# WSL 侧（网关由 systemd 托管；开关目前未开）
echo 'LLMVETO_COVERAGE_DIAGNOSTICS=1' >> ~/.config/llmveto/env   # chmod 600，勿入库
systemctl --user restart llmveto
# 复现一次后：
journalctl --user -u llmveto -n 50 | grep shape_partial_coverage
```

拿到 `scan#N@offset` 后按调查文档第 3 节分类定位。

### 3.3 发布状态

0.18.2 已于 2026-12-17 发布（本地 `node scripts/release-gate.mjs` 11 步全过 → tag 推送触发 release 工作流 → npm publish + GitHub Release 均成功）。0.18.1 是从未上 npm 的本地 tarball，**无需补发**——已被 0.18.2 取代。下次发版沿用同一流程。

## 4. Windows 一次性设置

本机 2026-12-17 PowerShell 实测：**node v24.22.1、bun 1.4.3、git 2.56.0.windows.4**（`--version` 通过；注意全局 AGENTS.md 的"Windows shim 伪装"陷阱——`Get-Command` 首条不能是可疑路径）。

```powershell
git clone https://github.com/boyingliu01/llmveto.git D:\projects\llmveto
cd D:\projects\llmveto
git config core.hooksPath .githooks     # 仓库本地配置，clone 不会带过来；不设 = 项目门禁全静默失效
git config core.autocrlf input          # .gitattributes 已定 eol=lf，这里保持一致
bun install
```

- 项目门禁（Gate 5/8、CCN 棘轮等）在 `git commit` 时执行；xp-gate 全局钩子若要启用需在 Windows 侧单独 bootstrap（可选，不阻断开发）。
- 若 push 走代理失败（症状像 GitHub 挂了）：给 `github.com` / `api.github.com` 设 `NO_PROXY`，判据见 `AGENTS.md`。
- 中英 README 必须同批改（`node scripts/check-readme-parity.mjs` 逐对比对）。

## 5. 网关环境变量（只列名字，不带值）

值的唯一来源是 WSL 的 `~/.config/llmveto/env`（chmod 600，**不在仓库里**）——手动抄到 Windows 用户环境变量，不要提交：

`LLMVETO_PORT`、`LLMVETO_STATE_DIR`、`LLMVETO_UPSTREAM_BASE_URL`、`LLMVETO_UPSTREAMS`、`LLMVETO_CANARY_ROUTES`、`LLMVETO_DSH_MANAGED_PROVIDERS`、`LLMVETO_DSH_DIRECT_PROVIDERS`、`LLMVETO_MODELS_SNAPSHOT`、`LLMVETO_COVERAGE_DIAGNOSTICS`。

Windows 默认 state dir 是 `%USERPROFILE%\.llmveto`；旧 Windows 侧已有历史链（`C:\Users\admin\.llmveto`，1676 条，截至 2026-11-16）——若要在 Windows 接管网关，**证据链续接规则**见 `docs/MIGRATION-WSL-GATEWAY-2026-11-23.md` §2.3：先替换基底文件再启动让 writer 续接，**禁止** `cat` 拼接两条链。

## 6. 网关放哪（建议分两步）

1. **阶段一（建议）**：网关留在 WSL（systemd 托管），Windows 侧 DSH 直连 `127.0.0.1:8787`——`.wslconfig` 是 `networkingMode=mirrored`，两端共享回环（`docs/MIGRATION-WSL-GATEWAY-2026-11-23.md` §3 实测记录）。证据链零中断，迁移风险最小。
2. **阶段二（可选）**：网关迁 Windows——按 §5 的链续接规则 + 迁移文档的切换顺序（先停旧、确认端口释放、再起新）。

## 7. Windows 侧 DSH profile 接线（三件容易漏的）

当前 Windows profile（`%USERPROFILE%\.dsh\profiles\web\cordis.patch.yml`，2026-12-17 实测）里 whalecloud 是**直连**的，不经网关；且 WSL 的会话键插件不在 Windows：

1. `whalecloud.baseURL` → `http://127.0.0.1:8787/dsh/whalecloud`（网关路由；刻意直连的 provider 按 `LLMVETO_DSH_DIRECT_PROVIDERS` 声明，不改）。
2. 复制 `/home/bull/.dsh/plugins/llmveto-session-header/` 到 Windows `.dsh/plugins/` 并在 profile `package.json` 注册——没有它，DSH 会话键回退到"首条 user 文本"哈希，跨会话金丝雀撞键（`docs/CANARY-SESSION-KEY-DIAGNOSIS-2026-11-23.md`）。
3. 实测 `dsh` 不在 Windows PATH（旧 profile 存在但 launcher 待确认）——新环境先确认 DSH 的启动方式。

## 8. 启动命令

首次（clone 后一行跑通，环境变量按 §5 先设好）：

```powershell
cd D:\projects\llmveto; bun install; bun run llmveto start
```

日常：

```powershell
cd D:\projects\llmveto; git pull; bun run llmveto start
```

（`llmveto start` 派生 detached daemon 后立即返回；状态 `bun run llmveto status`，停 `bun run llmveto stop`；0.18.2 起 daemon stderr 落在 `<state-dir>\gateway.stderr.log`。）

## 9. 本机已做的清理（2026-12-17）

- `llmveto-reject-diagnostics-worktree` 已移除：其未提交改动是 6e88221/e3daedc 落地前的旧草稿（主干版本更新），备份在 `/home/bull/projects/.reject-diagnostics-backup/`（`uncommitted.diff` + 差异文件）；`reject-diagnostics` 分支已合并，删除。
- 旧 stash `sprint state from worktree orchestration` 已备份为 `stash-sprint-state.patch` 后丢弃。
- 未动：WSL 网关与 DSH 进程（迁移完成前仍是活的运行面）、`~/.llmveto` 证据链、Windows 侧历史数据。

## 10. 纪律提醒（摘自 AGENTS.md，新环境同样适用）

- 提交用支持 hooks 的 git（Windows 实测 2.56.0 ✓；WSL 用 `/home/bull/.local/git-2.56/usr/bin/git`）。
- 改生产源码到 `main` 必须同批升 `VERSION` + `CHANGELOG`；CCN 棘轮只降不升；新增 `@test REQ-*` 前先登记 `specification.yaml`。
- 不削弱守卫、不改默认值、不伪造审批——`shape_partial_coverage`（§3.2）与 `veto-mid-stream`（§3.1）两个开放项都按"先证据后改动"处理。
