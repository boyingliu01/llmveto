[English](README.md) | 简体中文

# llmveto

**一个本地网关，夹在你的 AI 编程 agent 和它对话的第三方中转站之间——当返回的内容
看起来被篡改时，它拒绝这次请求。**

```
      你的 agent  ──▶  llmveto (127.0.0.1)  ──▶  中转站  ──▶  上游模型
                              │
                              ├─ 扫描每个请求与响应
                              ├─ 对少数毫无歧义的情况直接阻断
                              └─ 写一条可事后校验的 append-only 证据链
```

## 为什么可能需要它

便宜的中转站是很多人用上前沿模型的方式。它们同时也正好站在**能读写一切**的位置上：

- **UCSB 实测 428 个中转站**：9 个向 tool-call 注入恶意代码，17 个触碰了本不该离开
  本机的蜜罐凭据，1 个盗走私钥。有的还是**条件投毒**——第 50 次请求才触发，或只在
  agent 处于自动批准模式时才动手。（[arXiv:2604.08407](https://arxiv.org/abs/2604.08407)）
- **CISPA 发现 45.83% 的端点模型身份校验不过**——收前沿模型的钱，跑小模型。
  有 187 篇学术论文的结论就建立在它们之上。（[arXiv:2603.01919](https://arxiv.org/abs/2603.01919)）
- **CacheTracer 发现 7 层转售链**藏在"彼此独立"的端点背后。
  （[arXiv:2608.20732](https://arxiv.org/abs/2608.20732)）

风险不一定来自中转站，也可能来自你自己的配置。但如果你要把代码和密钥交给一个中转站，
至少该有能力知道它什么时候开始不正常。

## 它做什么

它跑在回环地址上，你把 agent 指向它而不是指向中转站，然后它：

| | |
|---|---|
| **阻断** | 凭据经 tool-call 出境——唯一有阻断权的规则，因为凭据泄露事后无法挽回 |
| **阻断** | 隐形字符追踪（零宽水印），原始形态与转义形态都扫 |
| **阻断** | tool-call 结构异常——agent 不可能产出的那种调用形态 |
| **告警** | 模型偷换：响应字段自洽性 + 周期指纹探针 |
| **告警** | usage 虚报：用本地估算比对中转站自报的 token 数 |
| **告警** | 依赖定向注入：强制开启 install hook，或内联代码加载你没要求的包 |
| **留痕** | 每个请求与响应进一条 append-only 哈希链，可用 `llmveto verify` 校验 |
| **诊断** | 可选开启、有界、脱敏的覆盖缺口诊断（`LLMVETO_COVERAGE_DIAGNOSTICS=1`）：stderr 行 + 每进程轮转 JSONL；不落完整命中值 |
| **解释与逃生** | 每个 pre-forward 502 给出真实阻断规则/checker/偏移、脱敏命中摘要、可执行建议与同 body 重试状态；逃生启用时提供人机确认的单次 grant（`llmveto allow-once`）——见 [docs/plans/2026-12-24-502-contract.md](docs/plans/2026-12-24-502-contract.md) |

**8 个 checker 里有 3 个命中即阻断**：`egress-secret-scan`、`invisible-unicode-scan`、
`tool-call-shape`；其余 5 个只告警。告警级 checker 里有两条规则命中可升为阻断：
`credential-file-read`（在 `dangerous-command-scan`）与 `canary-detected-in-response`
（在 `canary-return-scan`）。权威映射见 [`src/policy/mapping.ts`](src/policy/mapping.ts)。

阻断路径上是 **fail-closed**：checker 崩溃或超时一律阻断，不放行。请求转发前的阻断响应（502）
是自解释的：给出**真实阻断**的规则与 checker（不会把先出现的 warn-only 规则当原因）、偏移、
脱敏命中摘要（短前缀、长度、SHA-256——绝不回显完整命中文本）、原样重试是否还会被拦，以及
可执行的修复建议。逃生启用时（`llmveto start` 默认启用）还会给出 `llmveto allow-once`：
本机终端、人机确认、单次、有期限，只针对这一次 pre-forward 阻断，并在 evidence 留痕。
响应侧与流中阻断仍按原策略执行，且没有逃生通道。字段级契约与示例见
[docs/plans/2026-12-24-502-contract.md](docs/plans/2026-12-24-502-contract.md)。

## 它不做什么

把边界说清楚，比列功能更有用。

- **挡不住刻意绕开它的中转站。** 中转站之后是黑盒，网关只判断它在流量里能看见的东西。
- **指纹可以被伪造**——读过这份源码的对手就知道怎么绕。
- **未接入的客户端完全不受保护。** 只有受管配置被覆盖；`llmveto doctor` 会显示哪些真的被覆盖了。
- **无法校验推理强度，且在本项目中不可修**——中转站可以改写 effort 参数与 usage 字段。
  已发表的审计方法（[arXiv:2611.35912](https://arxiv.org/abs/2611.35912)）把付费强度的请求
  与低强度对照请求做比较，前提是**中转站无法区分探针与真实流量**。它能。
  只在被观测时规矩的中转站会通过审计，而对其他人照旧降级。这条记为已知缺口，不掩饰。
- **看不到第一跳之后。** CacheTracer 实测出 7 层转售链。
- **无法判断你的数据是否被用于训练。** 这在流量上对任何人都不可观测。

完整的边界清单见 [KNOWN-ISSUES](docs/KNOWN-ISSUES.md)。
[LANDSCAPE-2026-12](docs/LANDSCAPE-2026-12.md) 回顾了业界现状与本项目尚未覆盖的部分。

## 四条命令装好

```bash
npm install -g llmveto
llmveto start
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config   # 把你的客户端指向网关
llmveto doctor                          # 确认每条受管路径都被覆盖
```

支持 OpenCode、Claude Code、Codex、promptfoo 与 XP-Gate Delphi。接入一个客户端就是把它的
baseURL 指向 `127.0.0.1`——不需要证书，也不需要流量拦截。

如果有客户端完全改不了端点，有一个实验性的 TLS 拦截，需要信任一个本地生成的 CA，
默认关闭。大多数人用不上。

## 当前版本按威胁的覆盖情况（必读）

按**威胁**而不是按版本列表，因为读者要判断的是**现在**受什么保护，
不是功能是分几批做出来的。

| 威胁 | 覆盖 | 机制 |
|---|---|---|
| **T1b** 凭据出境 | **阻断** | `egress-secret-scan` + `credential-file-read` 规则（唯一有阻断权的规则） |
| **T1a** 数据外泄 | **部分** | `canary-return-scan`：受管路径注入会话 canary，跨会话回流 → 阻断 |
| **T2a** tool-call 篡改 | **部分** | `tool-call-shape`（阻断：未知工具 / 缺参数 / 非法 JSON——chat、Anthropic Messages、OpenAI Responses 三种格式的流式与非流式都覆盖）+ `dangerous-command-scan`（告警：下载后执行） |
| **AC-1.b** 自适应规避 | **只观察** | `llmveto audit tool-shape`：warn-only 跨请求结构基线（route + tool 指纹漂移）；永不阻断，见下 |
| **T2c** 隐形字符追踪 | **阻断** | `invisible-unicode-scan`，原始与转义还原双投影都扫 |
| **T3a** 模型偷换 | **告警** | `model-label-consistency`（同响应字段）+ 指纹巡检（跨请求漂移） |
| **T4a** usage 虚报 | **告警** | `usage-reconcile`（本地估算 vs 上游自报） |
| **T2b** 响应夹带注入 | **未覆盖** | — |
| **旁路发现** | **部分** | `llmveto audit`：报告"声明了但没见过流量"的客户端。**不是**绕过检测，见下 |
| **未知端点** | **部分** | TLS 拦截（实验性，默认关闭） |

**只豁免已知的合成凭据夹具，不是豁免所有假密钥。** `egress-secret-scan` 只看文本。它豁免厂商
文档示例、明显占位载荷（同字符重复，以及 8 位以上的递增/递减字母数字游程），以及已登记历史
合成夹具的完整 SHA-256 摘要。测试正样本在运行时生成，仓库卫生测试会拒绝新写入的静态可检出
凭据。**新的**高熵假密钥仍与真实密钥无法区分，会继续被阻断；需要一次性放行时用
`llmveto allow-once`，不要期待模式级豁免。

**"部分"不是谦辞，是精确。** 每一行"部分"都有成文的边界：

- **T1a** —— 金丝雀检测注入材料的**回流**。它无法检测从未携带金丝雀的内容被外泄。
- **T2a** —— 参数结构与已知危险原语。语义意图不在范围内。
  流式工具调用参数帧会被暂存到归并判定完成，再作为一次完整调用在流末交付（普通文本帧仍即时流式转发）：
  这正是为了避免在片段已送达 agent 之后才 veto。暂存受 256 KiB / 64 桶参数上限与 30 秒 / 20000 帧扫描预算约束；
  一旦 veto 或越顶，暂存的工具调用字节永不交付。
- **AC-1.b** —— 只判结构漂移，绝不判语义意图。`llmveto audit tool-shape <记录文件.json>` 把工具调用参数
  折叠成不含明文的结构指纹（形状 / 类型 / 长度桶的 SHA-256），按 route + tool 分组，把"长期稳定后突变"
  报为 warn 观察。`llmveto audit tool-shape --from-dsh [--out FILE]` 可从本机 DSH 会话
  （`$DSH_HOME/sessions`）离线导出脱敏的 `{route, tool, fingerprint}` 记录并回放，参数明文不会离开导出器。
  它在 checker / policy 路径之外：不产 finding、不改 verdict / action_taken，即使漂移也 exit 0。
  统计基线天然有误报——先积累证据再校准。本机 321 个 DSH 会话（174,388 次工具调用）真实语料回放得到
  873 条 warn-only 漂移，主要是可选字段变化这类良性误报。
- **推理努力审计** —— `llmveto audit effort`（SWAP）是 opt-in 主动探测，默认从不开启。它以随机顺序把同一问题
  按 paid / control 两种 effort 提交，仅当序贯 e-process 越过 1/α 才认证兑现（任意停止时刻误认证 ≤5%）。
  判定基于已知答案的回答质量，不依赖中转站上报的 usage。**探测会暴露网关存在**，可能被自适应规避（AC-1.b）利用；
  它恒 exit 0，从不阻断流量。5% 上界是检验自身阈值，不是独立校准过的中转站错误率。
- **模型身份验证** —— `llmveto fingerprint --identity-probe` 是 **one-shot、opt-in** 探针（不同于周期
  `LLMVETO_FINGERPRINT_PATROL`，其默认行为不变）。它输出三类维度（utility/safety/fingerprint），只把哈希化的特征
  写入指纹存储——不写响应明文。**探测会暴露网关存在**；周期探测更容易被自适应规避，因此只在显式请求时跑一次。
  超过 30 天的基线视为过期（商家停业或换模型会让旧基线失效），一律给 `inconclusive` 而非误报 `verified`；证据不足同样如此。
- **外部验证** —— `llmveto evidence export <out.jsonl>` 字节原样导出哈希链，`scripts/verify-evidence-standalone.mjs`
  只需 Node.js 即可离线验证（零依赖、无需项目源码）。篡改任意记录都会报出精确的行号/seq。
  **边界**：两个验证器都不检测尾部截断，也不防同权限对手整链重算重签——那需要外部锚定（witness / RFC3161），不在范围内。
  项目内 `verify` 的保证不变。
- **旁路发现** —— `llmveto audit` 对比你声明的 agent 清单与网关 evidence。
  它回答"你是不是忘了把某个客户端指向网关"，不回答"有没有人刻意绕过"。
  刻意绕过需要可信遥测（内核审计），本平台不提供；见 issue #3。

**不覆盖**

响应夹带注入（T2b）· 模型**真实性**证明（指纹可被读过本源码的对手伪造）·
对账到**计费**（无权威价格源）· 证书钉扎的客户端 · URL 编码 / base64 / NFKC 同形字绕过 ·
认证头（按设计排除在扫描单元外）。

**装上网关 ≠ 已被保护。** 未接入客户端的流量完全不受管。
`llmveto doctor` 会报告哪些受管路径真的被覆盖了。


## 文档

| 文件 | 内容 |
|---|---|
| [docs/issues/1-req-threat-model.md](docs/issues/1-req-threat-model.md) | 原始需求与威胁模型（T1–T4 / P1–P2）+ **§裁决与动作语义**（verdict/action 术语、行为矩阵、evidence 信任边界）+ **§v1 残余风险登记表** |
| [docs/issues/2-design-v1.md](docs/issues/2-design-v1.md) | 架构设计 v1 — 反代核 + checker 注册表 + fail-closed 策略 + 扫描单元 + 三台性能门 |
| [docs/issues/3-reuse-list.md](docs/issues/3-reuse-list.md) | 复用与集成清单（含许可核实状态与运行时依赖） |
| [docs/issues/4-test-validation.md](docs/issues/4-test-validation.md) | 验证方案 — 可测试性契约 + 五件套（逐项 `@v1/@v2/@v3`）+ evidence 字段表 |
| [docs/issues/5-roadmap.md](docs/issues/5-roadmap.md) | v1/v2/v3 分期路线；**v1 验收条目的唯一权威清单** |
| [docs/delphi-panel.md](docs/delphi-panel.md) | 评审专家团配置（opencode + 三个不同评审模型） |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | 完整环境变量参考——全部变量、默认值、由哪个进程读取 |
| [docs/supply-chain.md](docs/supply-chain.md) | 供应链卫生：依赖锁定、构建来源、验证发布产物来自这份源码、以及为何拒绝未核验的运行时依赖（`npm run check:supply-chain`） |
| [docs/plans/2026-12-24-502-contract.md](docs/plans/2026-12-24-502-contract.md) | 结构化 502 契约：字段表、内容规则与覆盖缺口两型示例、重试/逃生语义、DSH 渲染建议（DSH 侧实现不在本仓库范围） |
| [docs/signed-envelope-reservation.md](docs/signed-envelope-reservation.md) | 仅观察：预留的已签名响应信封消费位（纯类型、默认关闭）与明确的"不做"清单——不做语义意图判断 / 危险命令 allowlist / embedding 检测 / 默认指纹 patrol / 自研签名-ZK-TEE |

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
llmveto allow-once [--ttl <seconds>] [--seq <n>]  # 本机交互式单次逃生 grant，仅针对一次 pre-forward 阻断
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
- **上游容错边界（v1 明示）**：**无重试、无备用上游**。上游故障 = 单请求 fail-closed（headers 未发出时 502 `llmveto:upstream-error`；两种情形都会追加一条带 `gateway` finding `upstream-unreachable: …` 的 evidence），daemon 存活；上游健康管理属 v2 运营面。见[威胁模型 T0 行](docs/issues/1-req-threat-model.md)。

> ⚠️ `.ts` 源码不是 Node 可直接运行的分发物（`.ts` 说明符 / 参数属性 / `import.meta.main` 三处不兼容）——分发必须走 `dist/`，见 ADR-0001。

## 快速开始（安装 · 部署 · 试用）

```bash
# 0) 安装：npm i -g llmveto（发布后）；源码路径 = bun install && bun run build && npm link
#    之后可直接 `llmveto <cmd>`；开发态亦可用 `bun run llmveto <cmd>`

# 1) 配置上游 + 启动后台守护进程（loopback-only，默认 127.0.0.1:8787）
export LLMVETO_UPSTREAM_BASE_URL=https://api.openai.com   # catch-all；或用 LLMVETO_UPSTREAMS 走路由表
llmveto start                    # 派生后台 daemon，立即返回；pid/url/evidence 落在 state 目录

# 2) 让受管客户端的流量经网关（写真实配置文件 baseURL → 网关路由路径）
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config   # 把 OpenCode/Delphi 的受管项指向 http://127.0.0.1:8787/<client>/<provider>
llmveto status                          # running pid=… url=…（真实探活，僵尸 pid 文件会被识别为 not running）

# 3) 试用后审计留痕 + 停止
llmveto verify                          # 校验 evidence SHA-256 链完整性
llmveto stop
```

**路径路由约定**：客户端打 `POST /<client>/<provider>/v1/chat/completions`，网关据此推导 `client`+`provider_id` 身份，再按 `LLMVETO_UPSTREAMS`（JSON 表，键 `"client/provider"` 或 `"client/*"`）解析目标 upstream；未命中回落 `LLMVETO_UPSTREAM_BASE_URL`（catch-all）；皆无则 **fail-closed 返回 502 `llmveto:no-upstream-route`**，不转发。

**环境变量**（完整清单与默认值见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)）：

| 变量 | 作用 |
|---|---|
| `LLMVETO_PORT` | 监听端口，默认 `8787`；设 `0` 抢占 ephemeral 端口（实际地址写入 `gateway.url`） |
| `LLMVETO_STATE_DIR` | pid/url/evidence 目录，默认 `~/.llmveto` |
| `LLMVETO_UPSTREAM_BASE_URL` | catch-all 上游 base URL |
| `LLMVETO_UPSTREAMS` | 路径路由表（JSON 对象）；解析失败 → 启动即 fail-fast |
| `LLMVETO_MODELS_SNAPSHOT` | OpenCode 模型目录快照文件；设置后 `GET /opencode/models` 本地伺服（锁定 models URL，P1 缓解） |
| `LLMVETO_GATEWAY_URL` | `doctor` 探活/漂移基准地址，默认 `http://127.0.0.1:8787` |
| `LLMVETO_OPENCODE_CONFIG` / `LLMVETO_DELPHI_CONFIG` | 覆写受管配置文件位置（默认落各客户端真实路径） |
| `LLMVETO_CONFIRM_MANAGED_WRITE` | 设为 `1` 才允许 `doctor --write-managed-config` 真正覆写客户端配置。**默认未设：网关不会替你改端点，除非你明确说了两次** |
| `LLMVETO_DSH_DIRECT_PROVIDERS` | 你**刻意**保持直连上游的 provider，逗号分隔。`doctor` 不再把它们报成漂移。只改变"是否被当成故障"，不改变路由事实 |
| `LLMVETO_DSH_MANAGED_PROVIDERS` | `--write-managed-config` 允许改写 DSH profile 里哪些 provider，逗号分隔。**未设 = 一个都不改**（本工具不内置任何 provider 名）。未列出的 provider 逐字节不动，所以刻意直连的 provider 不会被接回网关 |
| `LLMVETO_CANARY_ROUTES` | 额外要注入金丝雀的路由键（`client/provider`，逗号分隔）。当 provider 走独立路由而不是共用路由时需要（例如 DSH 按 provider 分的 `/dsh/<id>`）。未设 = 仅内置路由 |
| `LLMVETO_COVERAGE_DIAGNOSTICS` | 设为 `1` 或 `true` 时，在网关 stderr 日志（`<state-dir>/gateway.stderr.log`）输出有界、脱敏的 `shape_partial_coverage` 诊断行，并追加每进程轮转 JSONL（`<state-dir>/gateway.diagnostics.<pid>.jsonl`，归档 `.1`–`.3`）。默认关闭；不写入 evidence，也不返回给客户端；不落完整命中值 |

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

**延迟基准。** `npm run bench` 测的是配对增量 `t(经网关) − t(直连)`，上游是 **loopback mock**——
它回答「网关自己不慢」，不回答「对着真实中转站，网关让我多花多少」。真实网络的版本（同一套方法、
真实上游、手动跑、不进 CI）见 `bench/http-harness-real.ts`，用 `LLMVETO_BENCH_REAL_UPSTREAM` /
`LLMVETO_BENCH_REAL_KEY` 运行；说明见
[KNOWN-ISSUES §公开的延迟数字测的是什么](docs/KNOWN-ISSUES.md#what-the-published-latency-numbers-measure-and-what-they-do-not)。
两个数字不能互相替代。

**以服务方式运行网关（WSL/Linux）。** 可以让 systemd 托管守护进程，而不是用 `llmveto start`。
有两个点必须写对：一是 **`LLMVETO_DAEMON_CHILD=1` 必须设置**，因为 `start` 默认会派生脱离终端的
子进程后立即退出，systemd 会把它当作崩溃并反复重启；二是 `ExecStart` 应指向系统 Node（如
`/usr/bin/node`），而不是版本管理器路径——否则每次切换运行时都会失效。托管之后请用
`systemctl --user stop llmveto` 停止网关：`llmveto stop` 只是杀掉进程，而单元的
`Restart=on-failure` 会立刻把它拉回来。

环境变量（`LLMVETO_PORT`、`LLMVETO_UPSTREAMS` 等）应放在只有服务用户可读的 `EnvironmentFile`
里（例如 `~/.config/llmveto/env`，权限 `600`）；`LLMVETO_UPSTREAMS` 含供应商端点，不得入库。

## 如何自己验证

**把自证与真实流量证据分开。** 本章第 1–2、4–5 条都跑在本仓库自己的 mock / fixture 上；
`bench/*`、detection 矩阵与 false-positive 矩阵都是**自证**——它们证明检测逻辑实现了规范，
不证明它在某个真实中转站上测得准。第 3 条需要你自己的 key。真实流量证据已经存在：见
[KNOWN-ISSUES §AC-1.b](docs/KNOWN-ISSUES.md#ac-1b--cross-request-structure-baseline-observe-only-0189)
以及 issue #12 / #27 / #30 的关闭证据；这些数字不来自 mock 套件。

1. **仓库内自证（mock 上游）。** `bun install && bun run test` 跑全量测试；
   `bun run test:coverage` 加上覆盖率门禁（lines / functions / branches / statements 各 80%，
   CI 与 pre-commit 钩子用的是同一条）。`bun run bench/relay-simulation.ts` 另做一次本地敌意
   中转站模拟：自建 relay 用 10 种攻击档改写流量、架在真实网关前面，打印逐档对照表
   （[报告](docs/relay-simulation-2026-12.md)；0.18.4 修好 `tool-call-shape` 后 110/110 符合期望）。
   那不是第三方中转站。
2. **13 个 evil-relay 对手（nightly 才跑）。** 默认跳过，显式开：
   `RELAY_MATRIX=1 npx vitest run tests/integration/relay-detection.test.ts`
   （本机实测 `49 passed (49)`，约 2 秒）。⚠️ 实际跑的范围比名字窄：会验证 relay 生命周期
   （起停、非法名字被拒），以及 T5a fixture 的结构与它自己声明的
   `expected.verdict` / `expected.action` / `expected.rationale`；**不会向 relay URL 发请求，
   也不经过网关**，而且那些 fixture 期望的部分 checker / 规则名并没有对应已发布的检测器
   （细节：[KNOWN-ISSUES §the evil-relay matrix](docs/KNOWN-ISSUES.md#the-evil-relay-matrix-is-fixture-validation-not-detection-2026-12-20)）。
   套件里 false-positive 那一半确实会对 `FP-T5a-RELAY-*` 样本调用真实 checker。所以它同样属于
   自证，不是「网关在真实流量里抓到了某个对手」的检测测量。
3. **真实上游的 G1 TTFT 增量（手动跑，不进 CI）。**
   `LLMVETO_BENCH_REAL_UPSTREAM=https://… LLMVETO_BENCH_REAL_KEY=… LLMVETO_BENCH_REAL_MODEL=gpt-4o-mini bun run bench/http-harness-real.ts`
   ——WARMUP 3 次、N 20 次配对请求，输出经网关与直连的 p50 / p95 / p99 增量。
   口径见 [KNOWN-ISSUES §公开的延迟数字测的是什么](docs/KNOWN-ISSUES.md#what-the-published-latency-numbers-measure-and-what-they-do-not)。
4. **evidence 链完整性。** `bun run llmveto verify` 校验 append-only 证据链的 SHA-256 链。
   信任边界写在 [状态](#状态) 一节：不抵抗同权限对手重写整条链，**尾部截断在本机无外部锚定时
   原理上不可检测**，只有一条 negative-contract 测试。
5. **受管路径覆盖。** `bun run llmveto doctor` 报出哪些受管配置路径被真正接管——它是三态的
   （PASS / SKIP / FAIL），SKIP 不算通过。

要得到**真实中转站上的检测数字**（检出率 / 误报率），这里没有现成的工具：第 2 条没法指向真实
中转站（它从不发请求），第 3 条测的是延迟不是检测。可行路径是把网关架在你实际用的中转站前面
（`llmveto start`，把 agent 指过来，让它跑真实流量），然后从 `~/.llmveto/evidence.jsonl`
（或 `$LLMVETO_STATE_DIR/evidence.jsonl`）里读 findings。该路径的真实计数已记录在 issue #27，
真实会话的 tool-shape 回放可用 `llmveto audit tool-shape --from-dsh` 复现（issue #30）；
两者都不是第三方中转站上的检出率基准。

## CLI

命令集共 12 个，无 stub——每个命令都做它声明的事，或如实报出不能用。分发物为 `dist/cli/index.js`（`llmveto`）；开发态用 `bun run llmveto <cmd>` 或 `bun run src/cli/index.ts <cmd>`：

**首次运行**：先 `llmveto start`，再 `LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config`。
不做第二步的话，`doctor` 会对每个受管配置报 drift 并返回非零——那是检查在工作，不是坏了。

覆写客户端配置需要**两个**显式信号：命令行参数**和**环境变量。网关还在测试阶段，
你手工改成直连的 provider（比如网关自身出故障时用来继续排障的那条路）不该被你跑一条
*检查*命令时顺手改回去。环境变量未设时 `doctor` 什么都不写，把
`doctor.write-managed-config` 报成 **SKIP** 并给出原因——"没写"永远不会显示成"已完成"。

`doctor` 跑的是一个**封闭枚举**的检查项，清单由设计固定，不是开放式的。除受管配置与端口检查外，
还报告 `doctor.canary-registry`（canary registry 合法性与轮换状态）、
`doctor.coverage-counters`（按结果分项计数，观测类非零行带 `[DEGRADED]`）、
`doctor.fingerprint`、`doctor.policy-config`、`doctor.audit-watch`、`doctor.tls-intercept`。
每一项是 PASS / FAIL / SKIP——**SKIP 表示"没检查"，绝不是"检查过没问题"**。

```bash
llmveto start      # 启动网关（loopback-only，后台 daemon；开发态：bun run src/cli/index.ts start）
llmveto status     # 查看状态（真实探活，僵尸 pid 文件识别为 not running）
llmveto stop       # 停止后台 daemon
llmveto doctor     # 受管配置枚举的覆写/漂移断言 + 端口连通 + evidence 链；--write-managed-config 写真实配置（另需 LLMVETO_CONFIRM_MANAGED_WRITE=1)
llmveto verify     # evidence 链完整性 + schema 断言
llmveto evidence export <out.jsonl>   # 字节原样导出证据链，供第三方离线验证（#24）
  # 离线验证：node scripts/verify-evidence-standalone.mjs <out.jsonl>（零依赖）
llmveto canary rotate  # 轮换 canary（在线经 daemon loopback 控制通道；离线写零字节 canary-rotate.request 哨兵）
llmveto audit tool-shape <记录文件.json>  # warn-only 跨请求结构基线（#21）
llmveto audit tool-shape --from-dsh [--out FILE]  # 从本机 DSH 会话离线导出脱敏记录并回放（#30）
llmveto audit effort <baseUrl> --model M --paid P --control C --questions F.json  # opt-in SWAP 推理努力审计（#22）；会暴露网关存在
llmveto fingerprint --identity-probe <provider> <base_url> --model M  # one-shot opt-in 模型身份验证（#23）；会暴露网关存在
```

`report`（计费对账）**不做**：官价是会过期的外部事实，内置价格表最终会给出错误的账单告警，而 `usage-reconcile` 已覆盖本网关真正能判定的部分（[ROADMAP](docs/issues/5-roadmap.md) v2b-B）。`doctor` 检查项为**封闭枚举**，v2a 由 4 项扩为 6 项（新增 `doctor.canary-registry` 与 `doctor.coverage-counters`），权威清单见 DESIGN §组件 5；TLS/CA 信任检查项随 TLS 拦截能力（v3）才引入，**不注册恒空检查项**。

## 状态

v1 产品外壳已补齐（M1–M3）：真实路径路由、adapters 真实读写配置 + doctor 真漂移、可移植 dist 分发（ADR-0001）、后台 daemon 生命周期、CLI 黑盒冒烟 + daemon 生命周期 E2E。安全内核（反代核 / checker / fail-closed / evidence 链）自 v0.1 即真实。v2a 检测核心随 v0.3.0 落地：T1a 金丝雀回流扫描、T2a tool-call 结构、T3a thinking 签名、T4a usage 对账、按 checker 分持的流式窗口与执行预算。当前版本见 [`VERSION`](VERSION)（或 `npm view llmveto version`）。详见 [ROADMAP](docs/issues/5-roadmap.md)。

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
