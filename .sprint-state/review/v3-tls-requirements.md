# v3 TLS 拦截：需求稿（R2 修订版，实验性）

- 日期：2026-11-30
- 状态：待 delphi 需求评审（R2）
- **定位变更**：v3 正式交付 → **实验性能力，默认关闭**

## R1 否决与修订

R1 三席 0% 一致否决。核心论点：

> TLS 拦截可行，但当前已接入客户端均可覆写 baseURL，**零现实受益者**，
> 却新增本机 MITM、CA 私钥及 CONNECT 暴露面。建议作为独立后续能力/实验性开关，
> **而非当前 v3 的默认交付**。— 可行席

**采纳修订**：降为实验性，默认关闭，文档明写零受益者。

另有两条技术性否决我核实后确认成立：

1. **技术席**：`handleChatCompletions` 不提供可复用的原始流接口
   —— 实测签名接收已解析的 `body: string`，不含 `IncomingMessage`。
   "自然复用"不成立，需要显式重构。
2. **三席**：Q3/Q5 未回答，安全边界悬空。

## 定位（写进 README 与能力矩阵）

| 项 | 声明 |
|---|---|
| 状态 | **实验性**，`LLMVETO_TLS_INTERCEPT=1` 显式启用 |
| 受益者 | **当前为零**——5 个已接入客户端全部支持端点覆写 |
| 用途 | 将来接入硬编码端点的客户端时可用 |
| 首选仍是 | baseURL 覆写（更简单、攻击面更小） |

**如果不写清这条，会重演指纹巡检那次的问题**：功能存在但没人用得上，文档却暗示防护扩大了。

## Q1 证书签发（可行席要求明确）

**选 A：调 `openssl` 子进程。**

理由：本项目运行时依赖只有 `smol-toml`。为一个低频操作（每个新 host 签一次，之后缓存）
引入依赖不划算。

**必须处理的失败模式**（可行席要求）：
- openssl 不存在 → `doctor` 报 `[SKIP] 实验性 TLS 未启用：openssl 不可用`
- 签名失败 → 明确错误，**不静默用过期/错误证书**
- 并发签同一 host → 原子输出（写临时文件 → rename）
- **私钥绝不进 argv**（会出现在 `ps` 里）——用 `-passout file:` 或 stdin

## Q2 唯一扫描路径（技术席要求 Critical）

**这是本功能最容易出错的地方。** R1 我假设"能复用"，实际不能。

**必须的重构**：
```
现有：handleChatCompletions(core, { body: string, headers, ... })
目标：新增 stream 输入适配，把 CONNECT 解密后的 HTTP 流规范化成同一形状
```

**约束**：
- CONNECT 处理器**只做协议转换**（TLS 解密 + HTTP 解析），拿到 body 后
  **调用同一个 `handleChatCompletions`**
- 禁止在 TLS 路径里复制任何 checker/policy 逻辑
- **必须有共享路径回归测试**：同一个请求走两条路径，产出**完全相同**的 evidence 记录
  （除 `transport` 等标识字段）

**边界行为要定义**（可行席要求）：
- HTTP/1.1、`Host`、`Content-Length` 与 chunked
- 流式响应（SSE）的逐帧转发
- 非 LLM 流量（非白名单 host）的行为

## Q3 CA 保护（可行席要求）

| 项 | 要求 |
|---|---|
| 目录 | `~/.llmveto/tls/`，权限 **0700** |
| CA 私钥 | 权限 **0600** |
| 创建 | 原子创建（umask 显式设置，防竞态） |
| 符号链接 | 拒绝（`O_NOFOLLOW`） |
| 系统级信任 | **绝不自动安装**；仅在用户显式执行时引导 |
| `doctor` 检查 | 存在性 + 权限 + 私钥可用性；权限不对报 **FAIL** 不是 SKIP |

**为什么不自动信任系统 CA**：CA 私钥泄露即可冒充任意 HTTPS 站点。
自动装进系统信任库会让影响面从"LLM 流量"扩到"全部 HTTPS"。

## Q4 doctor 状态机（三席要求区分）

| 状态 | 含义 |
|---|---|
| `not_enabled` | 开关未开 → `[SKIP]` |
| `openssl_missing` | 依赖缺失 → `[SKIP]` + 说明 |
| `ca_missing` | 未生成 CA → `[SKIP]` + 引导命令 |
| `ca_bad_perms` | 权限不对 → **`[FAIL]`**（安全风险，不是跳过） |
| `not_trusted` | CA 存在但客户端未信任 → **`[FAIL]`**（用户以为已覆盖，实际没有） |
| `active` | 全部就绪 → `[PASS]` |

**`not_trusted` 必须是 FAIL**：这是最危险的状态——用户开了开关，以为在保护，
实际客户端拒绝我们的证书、连接失败或降级。静默是这里最坏的选项。

## Q5 拦截范围（三席要求默认拒绝）

**显式白名单，默认空。**

```jsonc
// ~/.llmveto/tls/allowed-hosts.json
{ "hosts": ["api.anthropic.com", "api.openai.com"] }
```

- 非白名单 host 的 CONNECT → **立即拒绝**（407/403）
- 默认空白名单 = 全部拒绝（不是全部允许）
- **区分 CONNECT 目标与上游 endpoint**：CONNECT 目标是客户端以为的目的地；
  上游可能是网关配置的另一个地址。两者都要校验，防 SSRF / 开放代理
- 绑定 **loopback**（`127.0.0.1`），不监听外部接口

## 验收

| AC | 判据 |
|---|---|
| AC1 | 白名单 host 的 CONNECT → 隧道建立，请求进 evidence |
| AC2 | **同一请求走两条路径 → evidence 除 transport 外完全相同** |
| AC3 | 非白名单 host → 拒绝，不建立到上游的连接 |
| AC4 | 开关关闭 → 不监听 CONNECT 端口 |
| AC5 | CA 私钥 0600、目录 0700；权限不对时 `doctor` FAIL |
| AC6 | 私钥不出现在进程 argv（`ps` 检查）中 |
| AC7 | CA 未信任 → `doctor` 报 `not_trusted` **FAIL** |
| AC8 | openssl 缺失 → `doctor` SKIP 且说明原因 |
| AC9 | README 写明"当前零受益者"与实验性状态 |
| AC10 | 默认监听 loopback，不监听 `0.0.0.0` |

## 非目标

- 不做钉扎绕过（钉扎客户端拒绝我们的证书属预期）
- 不替代 baseURL 覆写（仍是首选）
- 不自动信任系统 CA

---

## R2 增补（回应可行席 R2 五条）

### Q2 可测试的架构约束（可行席 #1）

不只"禁止复制逻辑"，而是**加结构测试**：

```typescript
// tests/unit/architecture-boundaries.test.ts 追加断言
// TLS 路径文件里不得出现 checker 调用或 policy 决策
expect(tlsFiles.join()).not.toMatch(/checkDangerousCommand|decide\(|policyEngine/);
// TLS 路径必须 import 且仅 import 共享适配器
expect(tlsFiles.join()).toContain("handleChatCompletions");
```

这比"约定"可靠：违反时测试红，而不是靠人读。

### AC2 判定口径（可行席 #2）

**固定摘除清单**，不写"除 transport 外"这种模糊表述：

```typescript
const EVIDENCE_IGNORE = ["transport", "request_id", "session_id", "turn_id", "ts", "latency",
                          "request_body_sha256", "response_body_sha256", "prev_hash", "record_hash"];
// 比较前从两份 evidence 删除上述键，然后 deepEqual
```

**为什么这个清单是这些字段**：它们是"每次请求必然不同"的标识与时间字段，
不是判定结果。判定结果（`findings`、`action_taken`、`model_requested` 等）必须逐字相等。

覆盖 SSE 与非流式两种 transport。

### Q5 SSRF 防护（可行席 #3）

不只校验 URL 字符串，还要：

| 检查 | 规则 |
|---|---|
| 协议 | 仅 `https:`，拒绝 `http:`/`file:`/其它 |
| 端口 | 仅 443（或白名单显式声明） |
| 解析后 IP | `dns.lookup` 后拒绝私网/回环/链路本地（复用 `dangerous-command-scan.ts` 已有的私网段表） |
| DNS 重绑定 | 解析一次后用该 IP 直连（`lookup` 注入），不二次解析 |
| 重定向 | **不跟随**（跟随即绕过上述检查） |

**为什么用已有的私网段表**：那份表已经在 `dangerous-command-scan.ts` 里被验证过
（`PrivateRange` + 区间查找），复用它避免两份"什么算内网"的定义漂移。

### Q4 CA 信任判定的诚实边界（可行席 #4，关键）

**自动判定 CA 是否被客户端信任是不可靠的**：信任库位置随平台/客户端而异
（系统 NSS、Node 的 `NODE_EXTRA_CA_CERTS`、客户端自带的 bundle）。

因此：

| 情况 | doctor 状态 |
|---|---|
| 能确认已信任 | `active`（PASS） |
| 能确认未信任 | `not_trusted`（**FAIL**） |
| **无法判定** | `trust_unknown`（**FAIL**）—— 不是 PASS |

**`trust_unknown` 必须是 FAIL**：用户开了开关却不知道是否生效，那正是最危险的
"以为在保护"状态。宁可误报一次让用户确认，也不要给出"看起来正常"的绿灯。

**可判定的范围**：只判定本网关自己写出的 `NODE_EXTRA_CA_CERTS` 是否指向我们的 CA。
其余信任方式一律 `trust_unknown`。

### 验收增补（可行席 #5）

| AC | 判据 |
|---|---|
| AC11 | chunked 请求体与 Content-Length 都正确解析；两者不一致 → 拒绝并记 evidence |
| AC12 | SSE 帧边界完整（不丢帧、不合并帧） |
| AC13 | 并发为同一 host 签证书 → 只产生一份证书，无竞态 |
| AC14 | CA 目录存在符号链接 → 拒绝启动该功能 |
| AC15 | 非白名单 CONNECT → **零上游连接**（用 mock 断言未收到连接） |
| AC16 | 上游 endpoint 解析到私网 IP → 拒绝 |
| AC17 | 重定向响应 → 不跟随 |
| AC18 | 结构测试：TLS 路径不含 checker/policy 调用（静态断言） |
| AC19 | 无法判定 CA 信任 → `trust_unknown` FAIL（不是 PASS） |

---

## R3 批准的附带约束（三席 APPROVED 时的非阻塞意见，实现时必须遵守）

### AC12 SSE 帧边界（可行席）

事件终止条件：以**空行**分隔（`\n\n` 或 `\r\n\r\n`），**不得按单个 `data:` 行提前派发**。
测试向量必须包含：跨 TCP chunk 拆分的帧、`\r\n\r\n` 分隔、注释行（`:` 开头）忽略。

### AC2 字段顺序（可行席）

比较用**稳定序列化后深度相等**。若 `findings` 是数组，元素顺序也必须一致——
顺序不同说明扫描顺序不同，那本身就是差异，不该被忽略。

### SSRF 防重绑定必须保留 SNI（可行席，关键）

"解析一次后用该 IP 直连"**不能**简单地把 URL 里的主机名换成 IP：
那会破坏 TLS 证书验证。必须：
1. `dns.lookup` 得到 IP 并校验非私网
2. 连接用该 IP，但 TLS 的 `servername`（SNI）**保持原主机名**
3. 校验证书主机名针对原主机名

否则防住 SSRF 却打开了证书验证绕过。

### CONNECT 目标也要走 SSRF 流程（可行席，关键）

容易漏的一条：CONNECT 的 `host:port` 是**客户端给的**，同样不可信。
AC16/AC17 不能只覆盖"上游 endpoint"，必须**同样覆盖 CONNECT 目标**：
协议、端口、私网解析、固定 IP 拨号、禁重定向。

### CA 判定的严格条件（可行席）

`active` 的条件收紧为：
**能验证目标进程实际加载了 `NODE_EXTRA_CA_CERTS` 且该路径精确指向本 CA**。
仅"我们写了这个变量"不够——客户端可能不继承它。
其余一律 `trust_unknown`（FAIL）。

### 开关与监听的 fail-closed（可行席）

**当信任状态是 `not_trusted` 或 `trust_unknown` 时，拒绝启动 TLS 监听**，
而不是"doctor 报 FAIL 但仍监听"。

理由：监听会让客户端连上来然后被拒（或降级），用户看到的失败原因
会指向证书错误而不是"网关的 CA 没被信任"。**不监听是更清晰的失败。**
