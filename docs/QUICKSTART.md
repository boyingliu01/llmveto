# llmveto 快速上手指南（内部试用版）

> **适用对象**：参与内部试用的同事<br>
> **版本**：v0.13.x（含 v2b 指纹巡检、v3 策略配置 / 审计可见性 / TLS 拦截）<br>
> **预计耗时**：5-10 分钟完成配置

---

## 1. 前置条件

- ✅ **Node.js ≥ 18**（推荐 Node 20+）
- ✅ **OpenCode v2** 或 **XP-Gate Delphi**（二选一即可）
- ✅ **example-provider API key**（用于访问 LLM 网关）

**检查环境**：
```bash
node --version    # 应 ≥ 18
opencode --version  # 如使用 OpenCode
```

---

## 2. 安装（三选一）

### 方式 A：从 npm 安装（推荐，最简单）

```bash
npm install -g llmveto@latest
```

### 方式 B：从源码构建（开发模式）

```bash
git clone https://github.com/boyingliu01/llmveto.git
cd llmveto
bun install
bun run build
npm link   # 全局链接
```

### 方式 C：直接运行（不安装，仅测试）

```bash
git clone https://github.com/boyingliu01/llmveto.git
cd llmveto
bun install
# 后续所有命令用 bun run src/cli/index.ts 代替 llmveto
```

---

## 3. 配置上游 LLM

设置你的上游 LLM endpoint（任何 OpenAI / Anthropic 兼容上游均可）：

```bash
# 方式 1：catch-all（推荐起步）——所有请求都转发到这一个上游
export LLMVETO_UPSTREAM_BASE_URL=https://api.openai.com

# 方式 2：路径路由表（多上游）——键为 "<client>/<provider>" 或 "<client>/*" 的 JSON 对象
export LLMVETO_UPSTREAMS='{"opencode/openai":"https://api.openai.com","opencode/anthropic":"https://api.anthropic.com"}'
```

**注意**：`LLMVETO_UPSTREAMS` 必须是 JSON **对象**；写成数组或非法 JSON 会在启动时
fail-fast 退出（不会静默降级）。

---

## 4. 启动网关

```bash
# 启动后台守护进程
llmveto start

# 查看状态
llmveto status
# 输出示例：
# Gateway running (pid=12345)
# URL: http://127.0.0.1:8787
# Evidence dir: C:\Users\<user>\.llmveto\evidence\
```

**默认监听地址**：`http://127.0.0.1:8787`（仅本机可访问，安全）

---

## 5. 接入你的 AI 客户端

### 5.1 OpenCode 用户

**自动配置**（推荐）：
```bash
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config
```

这会把 `~/.config/opencode/opencode.json` 中受管 provider 的 baseURL 指向网关。

写盘需要**两个**显式信号：`--write-managed-config` 参数 + `LLMVETO_CONFIRM_MANAGED_WRITE=1`。
只给参数时 `doctor` 什么都不写，并把 `doctor.write-managed-config` 报成 SKIP——网关不会
在你只是做检查的时候替你改端点。

**DSH profile 还有第三道限制：由你声明。** `~/.dsh/profiles/web/cordis.patch.yml` 里往往
有多个 provider，其中一些是**刻意直连**的（用于网关本身出问题时继续排障）。本工具
**不内置任何 provider 名**——provider 叫什么、哪个该过闸，是每个部署自己的事：

```bash
# 声明哪些 provider 允许被指向网关（不声明 = 一个都不改）
LLMVETO_DSH_MANAGED_PROVIDERS=my-relay,another-one \
  LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config

# 网关侧：给走独立路由的 provider 开注入（例如 DSH 按 provider 分的 /dsh/<id>）
LLMVETO_CANARY_ROUTES=dsh/my-relay
```

未列出的 provider **逐字节不动**。没声明白名单时 `doctor` 不会静默放过，而是在
`doctor.write-managed-config` 里明确写出 "nothing written" 与缺哪个变量。

**手动配置**（如需精细控制）：
编辑 `~/.config/opencode/opencode.json`，在 provider 配置中添加：
```json
{
  "provider": {
    "example-provider": {
      "options": {
        "baseURL": "http://127.0.0.1:8787/opencode/openai"
      }
    }
  }
}
```

### 5.2 XP-Gate Delphi 用户

**自动配置**：
```bash
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config
```

这会修改 `.delphi-config.json` 中的 endpoint 字段（同样需要上面那个环境变量）。

**手动配置**：
编辑项目根目录的 `.delphi-config.json`：
```json
{
  "profiles": {
    "default": {
      "providers": {
        "example-provider": {
          "base_url": "http://127.0.0.1:8787/gateway"
        }
      }
    }
  }
}
```

---

## 6. 验证配置

**第一次必须先写托管配置**，否则 `doctor` 会对每个受管配置报 drift 并返回非零——
那是检查在工作，不是装坏了。

```bash
# 第一步（只需做一次）：写入托管配置
LLMVETO_CONFIRM_MANAGED_WRITE=1 llmveto doctor --write-managed-config

# 第二步：确认全部覆盖
llmveto doctor
```

`doctor` 的输出里每一项都有明确含义：

| 前缀 | 含义 | 要做什么 |
|---|---|---|
| `[PASS]` | 检查过且没问题 | 不用管 |
| `[FAIL]` | 检查出问题 | 看冒号后的说明 |
| `[SKIP]` | **没检查**（未启用/无数据）——不是通过 | 想启用就看说明 |

装上网关 ≠ 已被保护：只有 `doctor` 里 PASS 的受管路径在保护范围内。

# 发送测试请求（通过网关）
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "g-deepseek-flash",
    "messages": [{"role": "user", "content": "Hello from llmveto!"}]
  }'
```

预期返回：正常的 LLM 响应 + evidence 文件中新增一条记录。

---

## 7. 查看证据链

```bash
# 查看最近的证据记录
ls ~/.llmveto/evidence/ | tail -5

# 验证证据链完整性
llmveto verify

# 输出示例：
# Chain OK: 15 records verified
# First seq: 1, Last seq: 15
# No tampering detected
```

---

## 8. 停止网关

```bash
llmveto stop
```

---

## 9. 故障排查

### 问题 1：网关启动失败

```bash
# 查看详细错误
llmveto start --verbose

# 常见原因：
# - 端口 8787 已被占用 → 改端口：export LLMVETO_PORT=8788
# - 上游 URL 未设置 → 执行步骤 3
```

### 问题 2：AI 客户端无法连接

```bash
# 检查配置是否生效
llmveto doctor

# 检查网关是否运行（读取运行时状态并确认进程存活）
llmveto status

# 验证连通性：网关没有 /health 路由（未匹配的路径会返回 404 或 llmveto:no-upstream-route）；
# 从已接入的 AI 客户端发一条请求，再查看 evidence 是否出现新记录。
```

### 问题 3：请求被阻断

先看 **502 响应体**（DSH 或客户端通常会原样显示），`error` 里已经给出处置所需信息：

- `reason` / `rule_id` / `checker`：真正触发阻断的规则（例如 `rule_hit:openai-sk` /
  `egress-secret-scan`）。先出现的 warn-only 规则不会再被误当成原因。
- `offsets` 与 `hit`：命中位置与脱敏摘要（`prefix`/`len`/`sha256`，**不含完整命中串**）。
  `coverage_gap`/`shape_partial_coverage` 还可能带 `json_path` 与 `projection_status`：
  命中在网关未投影的字段（如 `metadata.note`）。
- `retry.same_body`：为 `true` 时原样重试还会被拦；`message` 会明确提示。
- `remediation`：按类型给出的可执行修复建议（移除/改写命中内容、确认误报等）。
- `escape`：`available=true` 表示可在本机终端用一次性逃生通道；`note` 说明为什么现有
  grant 没生效（`expired` / `insufficient` / `claim_failed`）。

**处理步骤：**

1. 按 `remediation` 修复请求（移除示例 key/测试凭据、改写命令，或把命中移到
   已投影字段）。
2. 若确认是误报、且 `escape.available=true`，在本机**交互式终端**运行：

```bash
llmveto allow-once                 # 针对最近一条 blocked_before_forward
llmveto allow-once --seq 2415      # 精确指定；--ttl 60 覆盖默认 300 秒（范围 1..1800）
```

   核对打印的 `seq`、`ts`、`reason`、`request_body_sha256` 与 rules/reasons，按提示输入
   精确的 `yes`。grant 写入 `<state-dir>/escape-grants/`，**只对下一条匹配该规则的请求
   生效一次**，并在 evidence 的 `escape` 字段留痕。原样重试第二次仍会被拦。
3. 若 `escape.available=false`（逃生未启用、或 `shape_unrecognized`/`url_secret`/checker
   error/响应侧/流中阻断等不可逃生类型），只能按建议修复请求或上游；响应侧与流中阻断
   目前没有逃生通道。

`blocked_before_deliver` 与 `terminated_after_delivery` 仍是安全行为；逃生 grant 不豁免
响应侧扫描。边界与已知取舍见 [KNOWN-ISSUES.md](KNOWN-ISSUES.md)，完整字段表见
[plans/2026-12-24-502-contract.md](plans/2026-12-24-502-contract.md)。

---

## 10. 可选能力（按需启用）

五项可选能力：其中配置遗漏可见性与结构基线都是只读离线检查；指纹巡检、TLS 拦截、覆盖缺口诊断默认关闭，装完不影响使用，需要时再开。

### 配置遗漏可见性（推荐，零风险）

告诉网关你在这台机器上用了哪些 agent，它会报告哪个没有流量经过网关：
**这是用来发现"忘了接入"的，不是检测恶意绕过。**

```bash
mkdir -p ~/.config/llmveto
cat > ~/.config/llmveto/watched.json <<'EOF'
{"schema_version":1,"agents":["claude-code","codex","opencode"],"window_days":7}
EOF
llmveto audit          # 声明了但没流量的会标 missing
```

### 跨请求结构基线（只读离线回放，永不阻断）

从本机 DSH 会话（`~/.dsh/sessions`）导出脱敏的工具调用结构指纹，回放"稳定基线后结构突变"：

```bash
llmveto audit tool-shape --from-dsh --out /tmp/dsh-tool-shapes.json
# 或回放已有记录：llmveto audit tool-shape <records.json>
```

导出物只有 `{route, tool, fingerprint}`，不含参数明文、命令或路径；可安全分享。
**只观察，不拦截**：不产 finding、不改 verdict / action_taken，即使检出漂移也 exit 0。
统计基线有误报（可选字段变化就会触发），需结合外部证据复核，不要据此自动阻断。

### 指纹巡检（会向中转站发探针）

周期探测 provider 是否被偷换成低档模型。**默认关闭**，因为探针本身会暴露
"这台机器装了网关"。需要时：

```bash
export LLMVETO_FINGERPRINT_PATROL=1   # 在网关进程的环境里
llmveto fingerprint                    # 看各 provider 信任分
```

### TLS 拦截（实验性，需要信任本地 CA）

只对"把端点写死、无法改 baseURL"的客户端有用。已接入的 5 个客户端都不需要它。

**如果不需要，这一段整段跳过**——不设 `LLMVETO_TLS_INTERCEPT` 就不会启用，白名单也不用管。

```bash
llmveto tls init                       # 生成 CA（私钥 0600）
export LLMVETO_TLS_INTERCEPT=1
# 白名单 = 允许代理哪些域名。留空 = 全拒绝（等于没启用）
# 先用 `llmveto doctor` 看 evidence 里实际用了哪些端点，再填
export LLMVETO_TLS_ALLOWLIST=api.anthropic.com
export NODE_EXTRA_CA_CERTS=~/.llmveto/tls/ca.crt   # 设在客户端进程
llmveto doctor                         # 确认真的生效
```

`doctor` 报 `trust_unknown` 是 **FAIL 不是 PASS**——它意味着无法确认客户端是否
信任了我们的 CA，此时流量可能根本没被拦。详见 README 的 TLS 章节。

### 覆盖缺口诊断（默认关闭；写本地文件）

`shape_partial_coverage` 阻断时（502，`findings=[]`），默认不留下任何命中细节。需要排查时在启动网关前设：

```bash
export LLMVETO_COVERAGE_DIAGNOSTICS=1
llmveto start
```

开启后，每次覆盖缺口在 `gateway.stderr.log` 打印一行（含前缀、扫描形态与偏移），并追加一条脱敏
JSONL 记录到 `<state-dir>/gateway.diagnostics.<pid>.jsonl`（每进程一个文件；归档 `.1`–`.3`，单文件
5 MB 轮转）。记录含 `rule_id`、`hit_prefix`（最多 8 码点）、`hit_len`、`hit_sha256`、`scan_index`、
`offset`、`json_path`、`request_body_sha256` 等 15 个字段，**不含完整凭据**。

查看最近的记录（按修改时间倒序；跳过 `#pid=` 首行与可能撕裂的行）：

```bash
ls -t ~/.llmveto/gateway.diagnostics.*.jsonl | head -3
for f in $(ls -t ~/.llmveto/gateway.diagnostics.*.jsonl 2>/dev/null); do grep -v '^#' "$f"; done | tail -5
# 若装有 jq，右侧命令会跳过无法解析的撕裂行（只保留可解析记录）
for f in $(ls -t ~/.llmveto/gateway.diagnostics.*.jsonl 2>/dev/null); do grep -v '^#' "$f"; done | jq -Rc 'fromjson? // empty' 2>/dev/null | tail -5
```

诊断文件不自动清理；进程退出后残留的文件请手动删除
（`rm ~/.llmveto/gateway.diagnostics.*.jsonl`）。`hit_sha256` 是无盐哈希，仅用于判断是否同一命中串，
短串可被离线猜测；同步写入发生在 502 路径，磁盘争用可能拖慢拒绝响应。完整边界见
`docs/KNOWN-ISSUES.md`。


---

## 11. 反馈渠道

遇到问题或有改进建议？请：

1. **GitHub Issues**：https://github.com/boyingliu01/llmveto/issues
2. **内部反馈渠道**：按团队约定提交
3. **直接联系**：@boyingliu01（GitHub / 企业微信）

**反馈时请提供**：
- `llmveto doctor` 输出
- `llmveto status` 输出
- 最近 5 条 evidence 记录（脱敏后）
- 问题复现步骤

---

## 附录：核心能力速览

| 能力 | v1 | v2a（本次试用） |
|------|----|----------------|
| 凭据出境拦截 | ✅ | ✅ |
| 隐形字符检测 | ✅ | ✅（跨 chunk + 转义还原） |
| 模型字段一致性告警 | ✅ | ✅ |
| tool-call 结构判定 | ❌ | ✅ **新增** |
| thinking 签名检测 | ❌ | ✅ **新增** |
| usage 对账 | ❌ | ✅ **新增** |
| 金丝雀回流检测 | ❌ | ✅ **新增** |
| evil-relay 模拟检测 | ❌ | ⚠️ **新增**（13 种对手可起停 + 夹具声明校验；不是端到端检测，见 [KNOWN-ISSUES](KNOWN-ISSUES.md#the-evil-relay-matrix-is-fixture-validation-not-detection-2026-12-20)） |

**完整威胁模型**：见 [docs/issues/1-req-threat-model.md](issues/1-req-threat-model.md)
