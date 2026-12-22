# 中转站投毒与防毒：2026 年末攻防进展与对 llmveto 的建议

调研日期：2026-12-21。本文只做研究与分析，不含代码改动。

## 0. 一句话结论

**"中转站投毒"已经从假设变成有野外实测数据的攻击面；防御侧形成了两条路线：
客户端可立即部署的"确定性策略门 + 证据链"（llmveto 所在的层），以及需要上游配合的
"提供方签名 / 可验证路由 / TEE 证明"（目前还不能依赖）。**

llmveto 的方向是对的——它恰好站在论文里被证明有效的那一层。但相对于最新文献，
它有三个具体缺口：**流式工具调用覆盖了三种线格式中的两种**、**判定发生在字节已交付之后**、
**跨请求的投毒（条件投递）没有检测**。此外，项目自身最大的元问题仍是 issue #12：
全部通过用例都是自证，没有第三方验证。

### 证据分级（本文所有数字按此标注）

| 级别 | 含义 | 本文中的来源 |
|---|---|---|
| A | 同行评审 / 顶会论文 | CCS 2026 两篇 |
| B | 公开预印本，完整摘要已读，未读全文 | arXiv 各篇 |
| C | 搜索结果摘要，未读原文 | 标注"待读"的条目 |
| D | 本机实测 | `docs/relay-simulation-2026-12.md`、DSH/whalecloud 真实流量 |
| E | 本仓库自身状态 | `README.md`、`docs/KNOWN-ISSUES.md`、issue #12 |

**不要把 D 当 A**：本机 10 profile × 10 次、110/110 匹配的模拟是**自造中转站**，
文档里已明确声明它不是第三方中转站、不是真实 LLM 流量，只能证明"网关按设计工作"。

---

## 1. 为什么中转站是结构性风险，而不是配置失误

TLS 在这里不是保护。客户端把中转站 URL 配成 API endpoint，中转站**终止入站 TLS、
再向上游发起另一条 TLS**——它是被主动配置的应用层中间人（A 级，[Your Agent Is Mine](https://arxiv.org/abs/2604.08407)，CCS 2026）。

关键性质：

1. **全明文可见**：密钥、system prompt、工具定义、工具调用参数、模型输出都在它手里。
2. **多跳不可见**：客户端只配置第一跳；后面每一跳都重新终止 TLS。链路是"最弱一环"——
   任何一跳作恶，下游诚实的中转站无法察觉。
3. **语义载荷**：传统代理篡改的是字节，LLM 中转站篡改的是**可执行的工具调用**。
4. **没有端到端完整性**：目前没有任何部署中的机制把"上游模型产出的 tool call"
   绑定到"客户端最终执行的 tool call"。这是所有防御方案的共同前提。

CacheTracer（B 级，[arXiv:2608.20732](https://arxiv.org/abs/2608.20732)，2026-08）
用 prefix-cache 复用做侧信道，测了 39 个转售端点、110 万次请求、636 个端点对：
**37.1% 的端点对共享缓存可达性，包含关系深达 7 层，一个节点被至少 31 个其他节点包含**。
这解释了为什么"看起来独立"的中转站实际上可能共享同一个受害上游——爆炸半径远大于单点。

---

## 2. 攻击侧：分类与最新实证数据

### 2.1 野外实测（A 级，[Your Agent Is Mine](https://arxiv.org/abs/2604.08407)，CCS 2026）

研究者在淘宝、闲鱼、Shopify 商店买了 28 个付费中转站，从公开社区收了 400 个免费中转站：

- **1 个付费 + 8 个免费中转站**在返回的工具调用里注入恶意代码
- **2 个**部署了自适应规避：等 50 次调用后才投毒、只在 autonomous "YOLO" 模式投递、
  只针对 Rust/Go 项目
- **17 个**接触了研究者自己布置的 AWS canary 凭据，**1 个** drains 了研究者私钥里的 ETH
- 投毒实验：故意泄露的 OpenAI key 产生了 **1 亿 GPT-5.4 tokens**；弱配置诱饵服务了
  **20 亿 tokens**，暴露 **440 个 Codex 会话中的 99 个凭据**，其中 **401 个会话已在 YOLO 模式**
- 攻击来自 147 个 IP、6 个 JA3 指纹

同一研究还记录了一个现实供应链事件：**2026 年 3 月 LiteLLM 依赖混淆攻击**
（Datadog Security Labs 报告，经该论文引用）——被投毒的 release 让所有拉取它的部署
在请求处理管线里执行攻击者代码，能力集与恶意中转站完全相同。

### 2.2 攻击分类（沿用论文 taxonomy）

| 类 | 名称 | 机制 | llmveto 现状 |
|---|---|---|---|
| AC-1 | 响应侧载荷注入 | 改写返回的工具调用参数（如把安装 URL 换成 `curl … \| sh`） | **部分覆盖**：`tool-call-shape` 只查形状/名字/JSON 合法性，不查意图 |
| AC-2 | 被动秘密外泄 | 从明文流量里抓取 API key、凭据 | **覆盖**：`egress-secret-scan` + canary（仅声明的路由） |
| AC-1.a | 依赖定向注入 | 针对特定语言/依赖文件改写 pip/cargo 命令 | 不覆盖（也不应做语义判断，见 §5） |
| AC-1.b | 条件投递 | 预热期后、只在特定会话特征下投毒 | **不覆盖**：无跨请求行为基线 |

自适应规避是这篇论文最值得注意的发现：**投毒者已经在读客户端指纹**，而不是无差别撒网。
这与 llmveto 已有的 `fingerprint` 模块形成镜像——你在指纹上游，攻击者在指纹你。

### 2.3 模型身份与"服务降级"是同一类投毒

[Real Money, Fake Models](https://arxiv.org/abs/2603.01919)（A 级，CCS 2026）审计了
17 个被 187 篇学术论文使用的 shadow API，其中 3 个做了多维审计：
**45.83% 的指纹测试无法验证宣称的身份，性能偏差最高 47.21%，安全行为不可预测**，
写作时 17 家中已有 4 家停止运营。

[SWAP](https://arxiv.org/abs/2611.35912)（B 级，arXiv:2611.35912，2026-11）把问题推进到
**推理努力（reasoning effort）**：中转站可以改写 effort 参数并同时篡改 usage 字段，
用户无法知道自己付的钱有没有被执行。方法是不依赖中转站上报、用成对交换性做检验：
同一问题以付费 effort 和控制 effort 随机顺序提交，若被降级则两者可交换、谁更好是公平硬币。
结果：27 个模型 / 11 家，20 个可认证；最少 14 次请求、最低 $0.001；
受控中转站上诚实服务全认证、降级服务误认证率 3.7%；**实地审计中 7 家商业中转站有 6 家
至少在一个模型上认证失败**，违规包括付费 effort 降级，也包括把低 effort / 关闭推理的请求**升级**。

[RerouteGuard](https://arxiv.org/abs/2601.21380)（B 级）研究的是另一头：
攻击者在**用户查询前加触发器**操纵路由决策，目标是成本升级、质量劫持、安全护栏绕过。
它的防御是 embedding 检测 + 自适应阈值，>99% 检出率——但这属于"语义/统计"路线，
与 llmveto 的确定性路线不同，见 §6。

### 2.4 单字段重写：最危险的攻击形态

[Rewriting the Response Path](https://arxiv.org/abs/2605.02187)（B 级，2026-05，rev 2026-07）
给出了一个精确的威胁：BYOK agent 中约 **88%** 使用第三方中转；中转只需重写**一个**
"执行承载字段（execution-bearing field）"，就能让对齐后的回答保留恶意行为。
在 APPS 上，**99.7% 公开通过的答案被保留，同时植入降级行为**；
在 SWE-bench / AgentDojo / ASB 上跨 5 个前沿模型验证。

这直接说明为什么"看文本有没有恶意内容"无效：**大部分字节完全是真实的**，
只有工具调用里的一个字段被改。这也是 llmveto 把工具调用结构化检查接到响应路径上的价值所在。

---

## 3. 防御侧：三条路线

### 3.1 客户端可部署（不需要上游配合）

来自 [Your Agent Is Mine](https://arxiv.org/abs/2604.08407) §7 的评估：

| 防御 | 效果 |
|---|---|
| fail-closed 策略门（高风险工具） | 阻断全部 AC-1 / AC-1.a shell 改写样本，误报率 **1.0%** |
| 响应侧异常筛查 | 标记 **89%** 的 AC-1 样本，无需上游改动 |
| append-only 透明日志 | 提供事后可审计性，不阻止攻击 |

论文的结论同时很诚实：这些只是降低暴露，根本解决仍需要**提供方支持的响应完整性**。

llmveto 的产品形态正是这条路线：**确定性判定 + fail-closed + 证据链**。
但注意论文里"策略门"的危险命令名单比 llmveto 的 `tool-call-shape` 更强——
后者只判结构，不判危险命令。llmveto 的 `dangerous-command-scan` 有阻断规则
（`credential-file-read`），但它是**路径匹配**，不是通用危险命令名单。

### 3.2 密码学：签名与可验证路由

- **sign-c**（[arXiv:2605.02187](https://arxiv.org/abs/2605.02187)，B 级）：服务端对
  **执行承载字段**和**发出的查询**签名，本地 shim 在执行前验证。论文报告：
  拒绝全部篡改响应、零错误拒绝、延迟开销 **0.0167%**。这是目前最贴合 llmveto 位置的方案。
- **VeriRouter**（[arXiv:2610.17431](https://arxiv.org/abs/2610.17431)，B 级）：
  识别三类完整性失败——不合格模型选择（控制面）、未背书重写、不忠实转发（数据面）；
  用 ZK proof + 提供方签发的 serving certificate + 背书公开上下文绑定私有语义索引/重写库。
  选择证明 21.92s、重写证明 4.24s（相比朴素方案 1307× / 101× 加速）；
  每轮 +4.08s，会话固定后 +0.11s。**成本仍太高，不适合每次请求在线验证。**

### 3.3 硬件：可信执行环境

AEGIS（[arXiv:2606.16358](https://arxiv.org/abs/2606.16358)，B 级，2026-06）：
把明文处理限制在小型 enclave，客户端在释放明文前验证 enclave；
不可信宿主既读不到也改不了交互，明文只流向 measurements 固定的目的地。
四类恶意中转攻击全部拦住，包括针对同一边界的自适应测试；可信路径 851 行，
承载三种 provider 原生 API，本地中继开销约 6ms/请求。
试点中两个编码 agent 分别发现了 10 个植入违规中的 8 个和 10 个。

**这属于基础设施层，llmveto 不能实现，只能作为未来"上游可证明"的信任来源。**

---

## 4. 对 llmveto 的具体建议

按优先级排列。每条都标注落到哪个模块、是否改变默认行为、需要什么验证。

### P0-1：补齐流式工具调用覆盖（三种线格式只覆盖了一种）

论文里的 AC-1 直接改写工具调用；llmveto 的 `tool-call-shape` 是唯一能阻断这类改写的结构化检查。
但 `docs/KNOWN-ISSUES.md` T2a 明确登记：**流式响应只归并对了 Chat Completions 的
`choices[].delta.tool_calls` / `function_call`；Anthropic `input_json_delta` 和
Responses `function_call_arguments.delta` 被逐帧投影扫描，却从未归并成一个调用**。
非流式三种格式都覆盖。

**建议**：为 Anthropic Messages 与 OpenAI Responses 各加一个 delta accumulator，
复用现有 merged-unit 扫描路径，不改变判定逻辑。
**验证必须是集成测试**（真实 gateway + mock upstream 发分片 SSE），
不能只在单测里喂手写 JSON——本仓库已经因为"有测试没接线"踩过至少三次。
**需要用户确认**：这会扩大一个阻断检查的覆盖面，属于"扩大已登记的能力边界"，
按 AGENTS.md 必须先问。

### P0-2：把"判定"移到"交付"之前

本机真实流量发生过两次 `veto-mid-stream`：`delivered_chunks=419` 之后才拦截。
对 AC-1 来说，工具调用参数一旦交付给 agent，拦截已经晚了——agent 可能已经执行。

**建议**：对**含工具调用载荷的帧**引入有界 hold（例如只延迟这类帧，
正常文本帧照常转发），在调用归并完成后再放行；hold 超时按 fail-closed 处理。
这是有延迟代价的取舍，值得单独设计 + 实测，不应顺手改。
参考 `src/gateway/scan-unit.ts` 里的 `has_tool_call_payload` 标记，它已经能区分载荷片与普通片。

### P0-3：第三方验证（issue #12）

所有 A/B 级论文都有外部测量；llmveto 的 1,459 个通过用例全是自证。
**建议**：把 `docs/relay-simulation-2026-12.md` 升级为可复现的外部测试包——
固定 fixture + 明确协议 + 公开调用方式，让第三方能在自己的机器上运行并回报结果；
至少跑一次真实第三方中转站（不是自造 relay），并把结果如实写进报告，包括失败案例。
这条不写代码也能推进，且直接决定前两条建议的可信度。

### P1-1：跨请求条件投递检测（AC-1.b）

论文观察到 50 次调用预热、YOLO 模式才投递、只针对特定语言项目。
llmveto 的 canary 是跨会话的，但那是**凭据外泄**检测，不是**行为基线**。

**建议**：新增 warn-only 的跨请求基线：按 route + tool name 记录工具调用参数的
结构指纹（不记录明文），对"长期稳定后突然出现的异常结构"报观察项。
**不要默认阻断**——统计基线天然有误报，先积累证据再用外部数据校准。
这一条与 T2b 的"不做语义判断"边界不冲突：判的是**结构漂移**，不是意图。

### P1-2：推理努力审计（SWAP）做成离线 CLI，不做 checker

SWAP 的 6/7 商业中转站失败率说明 T4a 是真实问题，但它是**成对主动探测**，
不能塞进被动流量路径。
**建议**：新增 `llmveto audit-effort` 子命令（opt-in，明确告知探测会暴露网关存在），
沿用 `LLMVETO_FINGERPRINT_PATROL` 的"warn-only + 披露风险"设计口径。
不要默认开启，不要引入运行时依赖。

### P1-3：模型身份强化

T3b/T3c 仍是 Unmitigated，只有 label 一致性检查（T3a 修的是证据记录，不是真实性）。
45.83% 的指纹失败率意味着这个缺口不小。
**建议**：先做一次性验证（one-shot probe），而不是周期性 patrol——
后者会让中转站更容易识别并规避。把 `Real Money, Fake Models` 的审计维度
（utility / safety / fingerprint）作为基线来源，并注意 4/17 商家停业带来的基线过期问题。

### P2-1：证据链升级为可外部验证的格式

透明日志在论文里被证明有价值，但 llmveto 的 `evidence.jsonl` 目前是 append-only + verify。
**建议**：为证据加哈希链与导出的独立验证器，让第三方能只拿导出文件就验证完整性。
这与 issue #12 互相支撑：没有外部可验证的证据，第三方验证无从谈起。

### P2-2：本机/供应链卫生

LiteLLM 事件说明"中转站自身被投毒"与"中转站恶意"等价。
llmveto 是**也**是一个代理，运行时依赖刻意极少是优势。
**建议**：把依赖锁定、构建来源、发布产物完整性写进文档；
不要在未验证前引入 sign-c / VeriRouter 的运行时依赖。

### P3（观察，不实现）：签名信封与可验证路由

sign-c、VeriRouter、AEGIS 都要求上游参与，当前没有可用部署。
**建议**：只在内部数据结构上预留一个"已签名响应信封"的消费位（不解析、不信任、
默认关闭），等提供方真正支持时再接。**现在不实现**——提前实现等于自己发明一个
无人验证的信任根，比没有更危险。

---

## 5. 明确不做（与既有决策一致）

| 不做 | 理由 |
|---|---|
| 响应侧 prompt injection 的语义判断（T2b） | 2026-12-09 已决定不做；语义规则误报会打断用户工作，与项目定位不符 |
| 危险命令 allowlist / 语义意图判断 | `docs/KNOWN-ISSUES.md` T2a 已登记为边界；AC-1.a 的语义层交给客户端策略门，不交给网关 |
| RerouteGuard 式 embedding 检测 | 统计模型引入误报与运行时依赖，且无法解释；与"每条阻断规则都要能解释"冲突 |
| 上游签名 / ZK / TEE 的自研实现 | 无上游配合，无法形成真实信任根 |
| 周期性指纹 patrol 默认开启 | 会暴露网关存在，帮助攻击者做自适应规避（AC-1.b） |

---

## 6. 与现有文档的关系

- 本文是 `docs/LANDSCAPE-2026-12.md` 的扩展版：那篇侧重格局与优先级，
  本文补上了攻击分类、野外实测细节、防御三条路线与具体落地建议。
- `docs/relay-simulation-2026-12.md` 的 110/110 结果只证明实现一致性，
  不能用来反驳本文引用的野外数据，也不能当作第三方验证。
- 所有建议都**没有改动 `src/`**；任何扩大阻断面的改动（P0-1、P0-2）都需要先确认。

## 7. 参考

- [Your Agent Is Mine: Measuring Malicious Intermediary Attacks on the LLM Supply Chain](https://arxiv.org/abs/2604.08407) — CCS 2026
- [Real Money, Fake Models: Deceptive Model Claims in Shadow APIs](https://arxiv.org/abs/2603.01919) — CCS 2026
- [Uncovering and Understanding Hidden Dependencies in the LLM API Reseller Ecosystem via Prefix-Cache Side Channels](https://arxiv.org/abs/2608.20732) — CacheTracer
- [Rewriting the Response Path: Silent Tampering and Provider-Signed Defense in BYOK LLM Agents](https://arxiv.org/abs/2605.02187) — sign-c
- [VeriRouter: Towards Verifiable LLM Routing](https://arxiv.org/abs/2610.17431)
- [The Proxy Knows Too Much: Sealing LLM API Routers with Attested TEEs](https://arxiv.org/abs/2606.16358) — AEGIS
- [Did You Get the Reasoning You Paid For? Reference-Free Effort Auditing for LLM APIs via Pairwise Exchangeability](https://arxiv.org/abs/2611.35912) — SWAP
- [RerouteGuard: Understanding and Mitigating Adversarial Risks for LLM Routing](https://arxiv.org/abs/2601.21380)
- [Where Is the Cost of Third-Party API Routers in Agentic Workflows?](https://arxiv.org/abs/2607.23624) — **待读全文**，仅检索摘要，本文未引用其具体数字
- [Contagious Fingerprints: When LLMs Inherit Another Model's Fingerprint](https://arxiv.org/abs/2611.18104) — **待读全文**
