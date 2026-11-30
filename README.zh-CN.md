[English](README.md) | 简体中文

# llmveto

本地 LLM 流量安全网关 daemon — 让 agent 与 LLM API 之间**经由已支持接入路径重定向的**流量可验证、可阻断、可审计。

> 背景：第三方中转站对 coding agent 构成系统性威胁（UCSB 实测 428 个中转站中 9 个向 tool-call 注入恶意代码；CISPA 实测 45.83% 端点模型指纹不过关）。
> 现有工具两极分化：观测型代理不验证不阻断，agent 执行防火墙看不见 LLM 流量。
> **llmveto 填补的空白 = LLM 流量层的确定性验证 + fail-closed 阻断。**

## v1 提供什么、v2a 新增什么（必读）

| | v1 基线 |
|---|---|
| **提供** | 出站凭据拦截（T1b，`block`）· 隐形字符检测（T2c，非流式阻断 / 流式终止）· 模型**字段一致性**告警（T3a 子集）· 受管路径过闸 · 上游故障 fail-closed（502 + 留痕，daemon 存活）· 全量 evidence 留痕 + `llmveto verify` |
| **不提供** | 数据外泄检测（T1a，金丝雀属 v2a）· tool-call **结构**判定（T2a，v2a；注：tool-call **载荷**已进扫描面，见下）· 响应注入防护（T2b，v3）· 模型**真实性**证明（v2 指纹）· usage 对账（T4x，v2a 起为观测类）· 旁路发现（v3）· TLS 拦截（v3） |
| **TLS 拦截（v3）** | **实验性，默认关闭。** 本地 CA + `LLMVETO_TLS_INTERCEPT=1` 让把端点写死、只认 `HTTPS_PROXY` 的客户端也能过闸。需要信任一个本地生成的 CA。见下文「TLS 拦截」。 |
| **阻断粒度** | 流式响应已开始转发的字节**不可撤回**；流式阻断 = 终止流，不是吞掉字节 |

**v2a（0.3.0）新增** —— T1a 金丝雀引擎（受管路径向末条 user 文本注入 27 字符会话 canary；跨会话回流扫描命中 → `block`；`llmveto canary rotate` 轮换）· T2a tool-call-shape（`block`：未知工具名 / 缺必需参数 / arguments 非法 JSON）· T3a thinking 签名存在性（`warn`）· T4a usage 对账（`warn`）· 按 checker 分持的流式窗口（256 KiB 硬顶）· 按 checker 的执行预算（G1/G3）· evidence 可选顶层 `reason`（schema 仍为 **v1**）。canary registry 落盘于 `stateDir/canary-registry.json`，由 `llmveto start` 自动接线。

**v2a 后增补（2026-11-14）** —— `dangerous-command-scan`（响应侧，`warn`）：检出响应正文与 tool-call 参数里的「下载即执行」原语（`curl … | bash`、`wget … | sh`、`sh <(curl …)`、`eval $(curl …)`、`base64 -d | sh`、PowerShell `IEX`/`DownloadString`/`-enc`、反弹 shell、公网裸 IP 下载 URL）。设计为观测类：正常安装教程也会出现同样字符串，故命中只作证据信号（`rule_id` + `offsets`）不阻断；内网/回环 IP 排除。

**扫描面口径（2026-09-27 修复后）**：checker 能看到 `messages[*].content` / `system` / `tools` / 自定义 `extra_headers`，
以及**工具调用载荷** `tool_calls[*].function.arguments`（含 legacy `function_call`，请求侧与响应侧均含）。
每个扫描单元同时产出"原始文本"与"转义已还原文本"（`\uXXXX` / `\u{…}` / `\xXX`）两份投影，两份都扫——
故**用转义写法书写隐形字符不再能绕过检测**；多重反斜杠（`\\uXXXX` 等）在还原时最内层 `\uXXXX` 成对塌缩，
同样落入还原投影，不额外构成规避面。仍**不**覆盖：URL 编码（`%E2%80%8B`）、base64 等二次编码、
NFKC 归一化后同形变体、自定义 PUA 编码、认证类头（`Authorization` 等 6 项按设计排除出扫描单元，见 REQ §T1b 行）。
**tool-call 的"结构"判定**（参数形态 / 危险命令 / 越权工具名）曾是 v1 边界；**v2a 新增 T2a 结构检查**（未知工具名 / 缺必需参数 / arguments 非法 JSON）。危险命令 allowlist 与语义意图判定仍不在范围内。

完整口径见 [REQ §v1 残余风险登记表](docs/issues/1-req-threat-model.md)。**装上网关 ≠ 已被保护**：未接入客户端的流量在 v1 完全不受管。

## 文档

| 文件 | 内容 |
|---|---|
| [docs/issues/1-req-threat-model.md](docs/issues/1-req-threat-model.md) | 原始需求与威胁模型（T1–T4 / P1–P2）+ **§裁决与动作语义**（verdict/action 术语、行为矩阵、evidence 信任边界）+ **§v1 残余风险登记表** |
| [docs/issues/2-design-v1.md](docs/issues/2-design-v1.md) | 架构设计 v1 — 反代核 + checker 注册表 + fail-closed 策略 + 扫描单元 + 三台性能门 |
| [docs/issues/3-reuse-list.md](docs/issues/3-reuse-list.md) | 复用与集成清单（含许可核实状态与运行时依赖） |
| [docs/issues/4-test-validation.md](docs/issues/4-test-validation.md) | 验证方案 — 可测试性契约 + 五件套（逐项 `@v1/@v2/@v3`）+ evidence 字段表 |
| [docs/issues/5-roadmap.md](docs/issues/5-roadmap.md) | v1/v2/v3 分期路线；**v1 验收条目的唯一权威清单** |
| [docs/delphi-panel.md](docs/delphi-panel.md) | 评审专家团配置（opencode + 三个不同评审模型） |

## 架构（v1）

```
OpenCode / Delphi(XP-Gate)          ── v1 接入（baseURL / .delphi-config 覆写）
Claude Code / Codex / promptfoo     ── v2b-A 接入（Anthropic Messages / Responses / chat）
无法覆写 baseURL 的工具              ── v3 接入（HTTPS_PROXY + NODE_EXTRA_CA_CERTS TLS 拦截）
        │
        ▼  仅 v1/v2：loopback baseURL 反向代理（v1 不实现 TLS 拦截）
   [反代核] ──SSE tee 零缓冲──▶ 客户端
        │        ▲
        │        └── 流式命中违规 = 注入 error 事件 + 终止流（已转发字节不撤回）
        ▼
   [checker 注册表 verdict] → [策略引擎 action: allow/warn/block（redact 属 v3）] → upstream（TLS）
        │                                                                              │
        │                                        上游故障（ECONNRESET/超时/DNS）◀─────┘
        │                                        → 502 + 留痕，daemon 存活（fail-closed）
        ▼
   evidence store（append-only JSONL + SHA-256 链；链只防意外损坏与廉价篡改，
   不抵抗本机同权限对手整链重写；**尾部截断亦不在检测范围内**——删末 N 条后剩余
   前缀本身即自洽短链，判红需外部锚定，未排期）  ← llmveto verify 校验
```

## TLS 拦截（实验性）

有些客户端把端点写死在二进制里，只认 `HTTPS_PROXY`——网关平时依赖的 baseURL 覆写对它们无效。
TLS 拦截覆盖这类客户端：网关接受 `CONNECT`，出示由本地 CA 签发的证书，终止客户端的 TLS，
把解密后的请求交给**与其他请求完全相同**的扫描路径。

扫描路径是共享的，不是重写的——`src/tls` 无法 import `checkers/` 或 `policy/`，
所以就算误操作也写不出第二条检测路径。

**为什么默认关闭。** CA 私钥能签发任意域名的证书；它一旦泄露，攻击者就能对每台信任它的机器
冒充任何 HTTPS 站点。开启它是刻意的取舍，不是默认值。

```bash
llmveto tls init                     # 生成本地 CA（私钥 0600、目录 0700）
export LLMVETO_TLS_INTERCEPT=1       # 启用
export LLMVETO_TLS_ALLOWLIST=api.anthropic.com,api.openai.com
export NODE_EXTRA_CA_CERTS=~/.llmveto/tls/ca.crt   # 设在**客户端进程**里
llmveto doctor                       # 看它是否真的生效
```

**`llmveto doctor` 区分五种结果**，只有最后一种是通过：

| 状态 | 含义 |
|---|---|
| `not_enabled` | 开关未开（SKIP） |
| `ca_missing` | 需要运行 `llmveto tls init`（SKIP） |
| `not_trusted` | `NODE_EXTRA_CA_CERTS` 指向别处（FAIL） |
| `trust_unknown` | 无法确认信任状态——**FAIL，不是 PASS** |
| `active` | 确认生效 |

`trust_unknown` 判为失败是刻意的。某个客户端是否信任一个 CA 在一般情况下无法判定——
信任库位置随平台与客户端而异。网关若无法确认，保持沉默会让用户以为流量在保护下，
而实际可能没有。

**白名单默认为空，而空等于全拒绝。** 解析出的**每一个**地址都会被校验，不是只查第一个；
私网/保留地址一律拒绝，白名单也不能豁免。非 443 端口拒绝。

**部署取舍。** 每台机器各自生成 CA 是更安全的默认：一把私钥泄露只影响一台主机。
把一个 CA 分发到整个机群是可行的，但会集中风险——那把私钥一旦泄露，所有信任它的机器都暴露。

## 分发与 runtime 承诺（两个不同的承诺，勿混用）

- **npm/CLI 分发（v0.2.0 起发布）**：`bun run build` 用 `tsc` 产出纯 ESM 的 `dist/`，`package.json` `bin.llmveto` 指向 `dist/cli/index.js`；`npm i -g llmveto` 用**自带 Node ≥ 18** 即可运行（详见 [ADR-0001](docs/adr/0001-node-runtime-distribution.md)）。
  v0.2.0 起 `"private"` 已移除——ADR-0001 预留的转正路径兑现：发布流程 = release workflow 显式门链（`npm run release:gate`，含纯 Node 环境冒烟），口径见 [docs/release/publishing.md](docs/release/publishing.md)。
- **源码运行（开发态）**：`bun run src/cli/index.ts …` 直接跑 `.ts`（Bun 原生）。运行时代码**仅使用 Node 标准库 API**（`node:http` / `node:crypto` / Web Streams），**禁用 Bun-only API**；CI 在 vitest（Node）上执行正是为机器化保证这一约束。
- **单二进制分发（未交付，不在 v1 承诺内）**：`bun build --compile` 打包为免 runtime 的单文件分属 v2 路线候选，v1 不提供该产物、不承诺命令名。
- **上游容错边界（v1 明示）**：**无重试、无备用上游**。上游故障 = 单请求 fail-closed（502 + `llmveto:upstream-error` evidence 留痕），daemon 存活；上游健康管理属 v2 运营面。见[威胁模型 T0 行](docs/issues/1-req-threat-model.md)。

> ⚠️ `.ts` 源码不是 Node 可直接运行的分发物（`.ts` 说明符 / 参数属性 / `import.meta.main` 三处不兼容）——分发必须走 `dist/`，见 ADR-0001。

## 快速开始（安装 · 部署 · 试用）

```bash
# 0) 安装：npm i -g llmveto（发布后）；源码路径 = bun install && bun run build && npm link
#    之后可直接 `llmveto <cmd>`；开发态亦可用 `bun run llmveto <cmd>`

# 1) 配置上游 + 启动后台守护进程（loopback-only，默认 127.0.0.1:8787）
export LLMVETO_UPSTREAM_BASE_URL=https://api.openai.com   # catch-all；或用 LLMVETO_UPSTREAMS 走路由表
llmveto start                    # 派生后台 daemon，立即返回；pid/url/evidence 落在 state 目录

# 2) 让受管客户端的流量经网关（写真实配置文件 baseURL → 网关路由路径）
llmveto doctor --write-managed-config   # 把 OpenCode/Delphi 的受管项指向 http://127.0.0.1:8787/<client>/<provider>
llmveto status                          # running pid=… url=…（真实探活，僵尸 pid 文件会被识别为 not running）

# 3) 试用后审计留痕 + 停止
llmveto verify                          # 校验 evidence SHA-256 链完整性
llmveto stop
```

**路径路由约定**：客户端打 `POST /<client>/<provider>/v1/chat/completions`，网关据此推导 `client`+`provider_id` 身份，再按 `LLMVETO_UPSTREAMS`（JSON 表，键 `"client/provider"` 或 `"client/*"`）解析目标 upstream；未命中回落 `LLMVETO_UPSTREAM_BASE_URL`（catch-all）；皆无则 **fail-closed 返回 502 `llmveto:no-upstream-route`**，不转发。

**环境变量**：

| 变量 | 作用 |
|---|---|
| `LLMVETO_PORT` | 监听端口，默认 `8787`；设 `0` 抢占 ephemeral 端口（实际地址写入 `gateway.url`） |
| `LLMVETO_STATE_DIR` | pid/url/evidence 目录，默认 `~/.llmveto` |
| `LLMVETO_UPSTREAM_BASE_URL` | catch-all 上游 base URL |
| `LLMVETO_UPSTREAMS` | 路径路由表（JSON 对象）；解析失败 → 启动即 fail-fast |
| `LLMVETO_MODELS_SNAPSHOT` | OpenCode 模型目录快照文件；设置后 `GET /opencode/models` 本地伺服（锁定 models URL，P1 缓解） |
| `LLMVETO_GATEWAY_URL` | `doctor` 探活/漂移基准地址，默认 `http://127.0.0.1:8787` |
| `LLMVETO_OPENCODE_CONFIG` / `LLMVETO_DELPHI_CONFIG` | 覆写受管配置文件位置（默认落各客户端真实路径） |

## 开发环境

要求：**Bun ≥ 1.1**（包管理 + 测试/编译驱动）、**Node ≥ 18**（测试运行环境 + 分发物运行）。

| 命令 | 用途 |
|---|---|
| `bun install` | 安装依赖 |
| `bun run test` | 全量测试（vitest on Node） |
| `bun run test:coverage` | 测试 + 覆盖率门禁（阈值 80%，CI 与 pre-commit 钩子使用） |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run lint` | `biome check .`（仅 lint，格式化关闭） |

> **测试跑 vitest，不跑 `bun test`**：全局 xp-gate pre-commit 钩子对 TypeScript 项目固定执行
> `npx vitest run --coverage <changed tests>`，并要求 `coverage/coverage-summary.json`。
> 统一用 vitest 可避免本地绿、提交红的分裂，同时顺带验证运行时的 Node 兼容性。

**以服务方式运行网关（WSL/Linux）。** 可以让 systemd 托管守护进程，而不是用 `llmveto start`。
有两个点必须写对：一是 **`LLMVETO_DAEMON_CHILD=1` 必须设置**，因为 `start` 默认会派生脱离终端的
子进程后立即退出，systemd 会把它当作崩溃并反复重启；二是 `ExecStart` 应指向系统 Node（如
`/usr/bin/node`），而不是版本管理器路径——否则每次切换运行时都会失效。托管之后请用
`systemctl --user stop llmveto` 停止网关：`llmveto stop` 只是杀掉进程，而单元的
`Restart=on-failure` 会立刻把它拉回来。

环境变量（`LLMVETO_PORT`、`LLMVETO_UPSTREAMS` 等）应放在只有服务用户可读的 `EnvironmentFile`
里（例如 `~/.config/llmveto/env`，权限 `600`）；`LLMVETO_UPSTREAMS` 含供应商端点，不得入库。

## CLI

v2a 将命令集由 5 扩为 6（新增 `llmveto canary rotate`；未实现的命令仍不留 stub）。分发物为 `dist/cli/index.js`（`llmveto`）；开发态用 `bun run llmveto <cmd>` 或 `bun run src/cli/index.ts <cmd>`：

```bash
llmveto start      # 启动网关（loopback-only，后台 daemon；开发态：bun run src/cli/index.ts start）
llmveto status     # 查看状态（真实探活，僵尸 pid 文件识别为 not running）
llmveto stop       # 停止后台 daemon
llmveto doctor     # 受管配置枚举的覆写/漂移断言 + 端口连通 + evidence 链；--write-managed-config 写真实配置
llmveto verify     # evidence 链完整性 + schema 断言
llmveto canary rotate  # 轮换 canary（在线经 daemon loopback 控制通道；离线写零字节 canary-rotate.request 哨兵）
```

`report`（计费对账）仍属 v2b。`doctor` 检查项为**封闭枚举**，v2a 由 4 项扩为 6 项（新增 `doctor.canary-registry` 与 `doctor.coverage-counters`），权威清单见 DESIGN §组件 5；TLS/CA 信任检查项随 TLS 拦截能力（v3）才引入，**不注册恒空检查项**。

## 状态

v1 产品外壳已补齐（M1–M3）：真实路径路由、adapters 真实读写配置 + doctor 真漂移、可移植 dist 分发（ADR-0001）、后台 daemon 生命周期、CLI 黑盒冒烟 + daemon 生命周期 E2E。安全内核（反代核 / checker / fail-closed / evidence 链）自 v0.1 即真实。v2a 检测核心随 v0.3.0 落地：T1a 金丝雀回流扫描、T2a tool-call 结构、T3a thinking 签名、T4a usage 对账、按 checker 分持的流式窗口与执行预算。版本 `0.3.0`。详见 [ROADMAP](docs/issues/5-roadmap.md)。

**evidence 信任声明（原样引自 [REQ](docs/issues/1-req-threat-model.md)）**：evidence 链的对抗对象是"意外损坏与廉价篡改"，不是"能读写你磁盘的进程"。声称"防篡改"即为过度承诺。

### 2026-09-27 安全修复（DeepSeek harness 接管审计发现）

对安全内核做对抗性审计时确认并修复了 4 处缺陷，每处均附可复现的回归测试：

| # | 缺陷 | 影响 | 回归测试 |
|---|---|---|---|
| 1 | `dispatch` 未捕获异常 | 上游连接重置（ECONNRESET 等）抛出未处理拒绝 → **整个 daemon 进程被杀**：客户端无响应、该次交互零留痕、此后全部流量失去保护 | `tests/e2e/upstream-failure-resilience.test.ts` |
| 2 | `verify` 完整性边界过宽 | 链被**整体清空**时原实现报 `ok`；记录被重新编号不报错 | `tests/unit/evidence/verify.test.ts` |
| 3 | 扫描单元丢失 tool-call 载荷 | `tool_calls[*].function.arguments`（`content` 为 null 时）完全不进扫描单元 → 响应侧 checker 全部落空 | `tests/unit/gateway/scan-unit.test.ts` |
| 4 | 转义序列绕过检测 | 用 `\u200b` **转义写法**书写隐形字符即判 `clean`（JSON 是唯一传输编码，这是最省事的注入方式）；多重反斜杠变体经最内层塌缩同样被还原投影捕获 | `tests/unit/gateway/scan-unit.test.ts` |

**未修复并已登记的残余风险**（详见 REQ §证据信任边界）：evidence 链的**尾部截断**在本机无外部锚定的前提下原理上不可检测，
故不修复、只把它写成显式的 negative-contract 测试，防止日后被误读为已覆盖。
