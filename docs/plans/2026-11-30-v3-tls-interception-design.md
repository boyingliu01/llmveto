# v3 TLS 拦截：设计

- 日期：2026-11-30
- 需求：`.sprint-state/review/v3-tls-requirements.md`（delphi R3，100% 共识，AC1-AC19）
- 定位：**实验性，默认关闭，当前零受益者**

## D-00 先说清楚它为什么默认关闭

三个事实必须同时存在，缺一个这个功能就不该默认开：

1. **当前零受益者**：5 个已接入客户端（opencode / delphi / claude-code / codex / promptfoo）全部可覆写端点
2. **它引入本机 MITM 能力**：CA 私钥泄露即可冒充任意 HTTPS 站点
3. **它扩大攻击面**：新增 CONNECT 监听端口

所以：`LLMVETO_TLS_INTERCEPT=1` 才启用，README 必须写明这三条。

**首选永远是 baseURL 覆写**——它更简单、不引入 CA、不引入监听端口。

## D-01 唯一扫描路径（本设计最重要的约束）

需求 AC18 要求结构测试。落实到模块划分：

```
src/tls/
├── connect.ts        只做协议转换：TLS 解密 + HTTP 解析 → 规范化请求对象
├── ca.ts             CA 生成/加载/校验（调 openssl 子进程）
├── cert-cache.ts     按 host 签发并缓存证书
├── guard.ts          SSRF 与白名单校验（复用 dangerous-command-scan 的私网段表）
└── state.ts          doctor 状态机
```

**`connect.ts` 的唯一出口**：

```typescript
const outcome = await handleChatCompletions(core, normalizedRequest);
```

`normalizedRequest` 的形状与 `server.ts` 传给 `handleChatCompletions` 的**完全一致**。

### AC18 的强制机制（delphi 设计评审 R1 修订）

**原方案用正则扫源码，实测可被绕过**：

```
❌ 漏过  直接 import
❌ 漏过  命名空间绕过  import * as core; core["handleChatCompletions"]()
❌ 漏过  别名绕过      import { handleChatCompletions as h }
❌ 漏过  动态 import   await import("../gateway/core.ts")
✅ 抓到  checker 直接调用   checkDangerousCommandNonStream(...)
✅ 抓到  decide 直接调用    decide(inputs)
```

正则能抓"直接调用 checker"，但抓不到"绕过共享路径"——而后者才是要防的。

**改用已有的架构边界测试**（`tests/unit/architecture-boundaries.test.ts`）：
它解析 **import 路径**而不是匹配源码文本，无法被命名空间/别名/动态 import 绕过。

```typescript
"src/tls": ["../shared", "../gateway", "./"],
```

**这一行就是全部防线**：`src/tls/` 只能 import `../shared` 与 `../gateway`，
**物理上无法** import `../checkers/` 或 `../policy/`。

再加一条正向断言（AC18 的另一半）：
```typescript
// src/tls/connect.ts 必须 import handleChatCompletions
expect(connectSource).toMatch(/import\s*\{[^}]*handleChatCompletions[^}]*\}\s*from\s*"\.\.\/gateway\/core\.ts"/);
```

**两层合起来**：边界测试禁掉"绕开 core"，import 断言要求"必须用 core"。
正则那条作为第三层（抓直接调用 checker 的意图），保留但不再作为唯一防线。

## D-02 CA 与证书

### 目录与权限

```
~/.llmveto/tls/            0700
├── ca.key                 0600  ← 泄露即可冒充任意站点
├── ca.crt                 0644  （公开证书，可共享）
└── hosts/                 0700
    └── api.anthropic.com.crt  0644  （按 host 缓存）
```

创建时显式 `umask 0o077`，避免竞态窗口。

**拒绝符号链接**（AC14）：打开文件用 `O_NOFOLLOW`，目录用 `lstat` 检查。

### 签发流程

```
1. 检查 hosts/<host>.crt 缓存 → 命中则用
2. 未命中：调 openssl 生成
   openssl req -new -key <keyfile> -subj "/CN=<host>" -out csr.pem
   openssl x509 -req -in csr.pem -CA ca.crt -CAkey ca.key -CAcreateserial \
                -days 1 -extfile <SAN-file>
3. 写临时文件 → rename（原子，AC13）
```

**私钥绝不进 argv**（AC6）：`-key <file>` 而不是 `-keyout`，私钥由我们先用
Node `crypto.generateKeyPairSync` 生成并落盘。`ca.key` 同理用 `-CAkey <file>`。

**有效期 1 天**：每次启动可重新签。短有效期缩小私钥泄露的影响窗口。

### openssl 缺失（AC8）

启动时 `openssl version` 探测。缺失 → 功能不可用，`doctor` 报
`[SKIP] openssl 不可用（实验性 TLS 拦截需要 openssl）`。

## D-03 SSRF 与白名单（复用已验证的私网段表）

`src/checkers/dangerous-command-scan.ts` 已有 `PrivateRange` 表 + 区间查找，
经过 v1 验证。**不新写一份**——两份"什么算内网"必然漂移。

### 校验流程（对 **CONNECT 目标** 与 **上游 endpoint** 都执行）

```
1. 协议必须是 https（CONNECT 目标隐含 443）
2. 端口必须 443
3. host 必须在白名单（默认空 = 全拒绝）
4. dns.lookup(host) → IP
5. IP 不得落在私网/回环/链路本地（复用私网段表）
6. 连接用该 IP，但 TLS servername 保持原 host   ← 关键
7. 校验证书主机名针对原 host
8. 不跟随重定向
```

**第 6 条是最容易写错的**：把 URL 里的 host 换成 IP 会破坏证书验证，
等于防住 SSRF 却打开了中间人。

### D-03a 具体的 Node 实现（三席一致要求写清）

```typescript
import { checkServerIdentity } from "node:tls";

const socket = tls.connect({
  host: validatedIp,          // 连校验过的 IP，防 DNS 重绑定
  port: 443,
  servername: originalHost,   // SNI 必须是原主机名，否则上游按错误 vhost 响应
  rejectUnauthorized: true,
  ca: systemCa,               // 用系统 CA 校验上游，不是我们的 MITM CA
  checkServerIdentity: (_host, cert) => checkServerIdentity(originalHost, cert),
  // ↑ 关键：Node 默认用 `host`（即 IP）做主机名校验，会得到
  //   ERR_TLS_CERT_ALTNAME_INVALID。必须显式指定用 originalHost。
});
```

**四个必须处理的多地址/映射细节**（可行席要求）：
- 多地址回退：`dns.lookup(host, { all: true })` 返回多个 IP 时，**全部校验**，
  任一落在私网即拒绝（不能"第一个合法就用"）
- IPv4-mapped IPv6（`::ffff:10.0.0.1`）：校验前先归一化，否则能绕过私网检查
- 白名单 host 归一化：小写 + 去尾点（`api.openai.com.` → `api.openai.com`）
- IPv6 直连地址：CONNECT 目标若是字面 IP，直接校验该 IP，不做 DNS

## D-04 CA 信任状态（fail-closed）

要求 AC19 + R3 约束：

```typescript
type TrustState =
  | "not_enabled"      // 开关未开
  | "openssl_missing"  // 依赖缺失
  | "ca_missing"       // 未生成 CA
  | "ca_bad_perms"     // 权限不对（FAIL）
  | "not_trusted"      // 确认未信任（FAIL）
  | "trust_unknown"    // 无法判定（FAIL）
  | "active";          // 确认生效（PASS）
```

**判定规则**：
- 只有能验证"目标进程加载了 `NODE_EXTRA_CA_CERTS` 且路径指向本 CA"时才是 `active`
- 不能确认的 → `trust_unknown`
- **`trust_unknown` 是 FAIL 不是 PASS**

**为什么这么严**：开关注释开关却没生效，是最危险的"以为在保护"。

### fail-closed 启动（R3 约束）

信任状态是 `not_trusted` 或 `trust_unknown` 时，**拒绝监听 CONNECT 端口**。

理由：监听会让客户端连上来再被拒，用户看到的错误指向证书问题，
而不是"网关的 CA 没被信任"。不监听是更清晰的失败。

### D-04a 但"不监听"必须可诊断（三席一致要求）

fail-closed 的风险是**不可调试**：用户开了开关、什么也没发生、不知道为什么。

因此：
- 拒绝监听时，向 stderr 输出**具体诊断**：
  ```
  [tls] 拒绝启动 TLS 拦截：trust_unknown
      期望 NODE_EXTRA_CA_CERTS = /home/u/.llmveto/tls/ca.crt
      实际 NODE_EXTRA_CA_CERTS = (未设置)
      目标客户端进程需重新启动才能继承该变量
  ```
- `LLMVETO_TLS_DEBUG=1` 时额外打印完整探测过程（信任库位置、每个检查项结果）
- **禁止静默**：任何拒绝都必须有一行说明

这条与"D-04 不监听"不矛盾：不监听是安全选择，静默才是缺陷。

## D-05 doctor 状态机

| 状态 | 显示 | 影响退出码 |
|---|---|---|
| `not_enabled` | `[SKIP] 实验性 TLS 未启用` | 否 |
| `openssl_missing` | `[SKIP] openssl 不可用` | 否 |
| `ca_missing` | `[SKIP] CA 未生成（运行 llmveto tls init）` | 否 |
| `ca_bad_perms` | `[FAIL] CA 权限不安全：<路径> 应为 0600` | 是 |
| `not_trusted` | `[FAIL] CA 未被信任，客户端会拒绝证书` | 是 |
| `trust_unknown` | `[FAIL] 无法确认 CA 是否被信任` | 是 |
| `active` | `[PASS] TLS 拦截生效（白名单 N 个 host）` | 否 |

## D-06 与现有代码的接口

**新增**（`src/tls/`）：
- `connect.ts` — `createConnectHandler(core, opts)` 返回 `(req, socket, head) => void`
- `ca.ts` — `loadOrCreateCa()`, `signForHost(host)`
- `guard.ts` — `validateTarget(host, port, allowlist)` → ok | rejection
- `state.ts` — `probeTlsState()`

**改动**（`src/gateway/server.ts`）：
- `startGateway` 在开关开启时额外挂一个 `http.Server` 的 `connect` 事件监听
- 监听地址**只 `127.0.0.1`**（AC10）

**不改动**：`core.ts`、`checkers/`、`policy/` —— 这正是 D-01 要保证的。

## 不变量（各配断言）

1. TLS 路径不含 checker/policy 符号（AC18 结构测试）
2. `handleChatCompletions` 在 `src/tls/` 里恰好被调用一次
3. 私钥不进 argv（测试启动子进程后读 `/proc/<pid>/cmdline`）
4. CA 目录/私钥权限 0600/0700，且拒绝符号链接
5. 非白名单 CONNECT → 零上游连接（mock 断言）
6. 信任状态非 `active` → 不监听
7. evidence 两路径一致（固定摘除清单后 deepEqual）

## 风险

| 风险 | 缓解 |
|---|---|
| 用户以为开了就全覆盖 | 默认关闭 + README 明写零受益者 + doctor 状态可见 |
| CA 私钥泄露 | 0600、不自动信任、1 天证书、文档警告 |
| 实现时写成第二条扫描路径 | 结构测试（AC18） |
| SSRF 修了一个开另一个 | 复用已验证的私网段表 + 保留 SNI + 禁重定向 |
