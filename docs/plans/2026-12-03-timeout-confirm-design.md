# [DESIGN] 超时误阻断修复（v0.16.6）

> Sprint：`sprint-20261203-55`
> 触发事件：whale-sql-audit 会话 LLM 请求被 `llmveto:veto-mid-stream` 中止（2026-12-02 07:52Z）

## 1. 问题陈述

### 1.1 观测事实

一次 1.9 MB 请求被网关中途中止。evidence 记录：

```
action_taken : terminated_after_delivery
reason       : checker_timeout
checker      : canary-return-scan   (T1a, safetyClass: true)
delivered_chunks: 307 / partial: true
```

被中止请求的内容是构建日志，**完全无害**。

### 1.2 为什么这不是"内容太危险"

同一尺寸（1.90–1.99 MB）的请求分布：

| 结果 | 条数 |
|---|---|
| 正常放行 | 33 |
| 超时中止 | 9（21.4%） |

内容不变、尺寸不变，结果却随**机器负载**翻转。同期该 checker 的实测耗时：

| 指标 | 数值 |
|---|---|
| p50 | 0.0034 ms |
| p99 | 0.0421 ms |
| **max** | **20.2 ms** |

p99 与 max 相差约 500 倍。这与输入规模无关，是 GC 停顿 / 调度延迟 / 邻进程
（当时 `mvn test` 的 JVM 占 187% CPU）。

### 1.3 根因：范畴错误

`G1_PER_CHUNK`（12 ms）在设计中是 **G1 延迟目标**——"这一帧不该让首字节明显变晚"
（`p95 < 5ms 且 p99 < 12ms`）。它被当成了 fail-closed 的触发器，于是：

> 「我测量了这次执行」被当成了「这段内容是危险的」。

设计文档其实早已写下纠正标准（`2-design-v1.md` G3 行）：

> 每档 ≥ 对应 G2 p95 的 3 倍余量，**防慢机正常大请求即触发超时阻断**

但响应侧流式路径从未采纳分档，一直用 12 ms。这是**实现未跟上已登记的设计意图**，
而不是设计本身要改。

## 2. 设计

### D-01 超时复核（核心）

**决策**：首次超预算后，用**同一输入**复跑；任一轮落在预算内即采用该轮结果；
连续 `TIMEOUT_CONFIRM_ATTEMPTS`（=2）轮都超预算才判 `checker_timeout`。

**初版假设已被证伪（Delphi R1 三席一致否决）**：初版写成"checker 是纯函数，
复核结果原样采用"。这是错的，且不是理论风险——`dangerous-command-scan` 携带跨单元
去重状态（`createDangerousCommandDedup`），实测同一输入、同一 dedup 实例：

```
第 1 次: finding [credential-file-read]
第 2 次: clean []
```

去重把同一命中判为"已报过"。若首轮超时被丢弃、复核返回 clean，**一次真实的凭据读取
就被静默放行**。用假阻断换假放行，方向反了。

**修正后（D-01'）**：复核结果与首轮**取最严者**——但"最严"不是线性 severity
（R2 AR-01 指出 `finding > error > clean` 有误）：`error` 的语义是"这次检查没跑完"，
把它排在 `clean` 之上，会在"首轮 error + 复核 clean"时返回 error，让下游误以为
"已充分检查且判定异常"。正确语义是 **`finding` 是唯一的证据**，`error` 与 `clean`
都是"没有证据"：

- 任一轮 `finding` → `finding`（证据优先，复核不能推翻）
- 否则任一轮 `error` → `error`（仍未完成，保持 fail-closed 降级/阻断语义，但不伪装成证据）
- 否则 → `clean`

| 情形 | 首轮 | 复核 | 结果 |
|---|---|---|---|
| 纯抖动，无命中 | clean(超时) | clean(预算内) | clean ✅ |
| 纯抖动，有命中 | finding(超时) | finding(预算内) | finding ✅ |
| **有状态，首轮命中** | finding(超时) | **clean** | **finding ✅**（初版会放行） |
| 复核才命中 | clean(超时) | finding(预算内) | finding ✅ |

**不变量**：
- `error → block` 映射不变——真超限仍 fail-closed
- 复核轮数有上界，不会把慢 checker 变成无限重试
- **复核不能推翻首轮 finding**——这是本设计的安全性来源，不是优化

**流式路径同口径**：`runStreamWithBudget` 与 `runWithBudget` 共用 `confirmTimeout`，
避免"请求侧认为抖动、响应侧认为危险"的双标准。复核沿用首轮回传的窗口，不重复推进。

### D-02 流式单帧预算分档

**决策**：`budget = MAX(G1_PER_CHUNK, g3BudgetForBodyBytes(帧字节))`。注入的
`checkerBudgetMs` 仍优先（D-09 ③）。

**为什么取 MAX 而不是直接换成 G3**：G1 是延迟承诺，小帧不该因为"G3 首档是 20ms"
就放宽到 20ms 而失去延迟意义；同时大帧不该被 12ms 卡住。取大者同时保住两件事。

**回应 AR-02/FC-03/TC-02（"大帧换更大预算"的绕过面）**：
- **硬上限天然存在**：`g3BudgetForBodyBytes` 对超表尾输入归顶档，`MAX` 结果不超过
  `G3_TIER_512KB`(120ms)。不存在"发一个 100MB 帧就换到无限预算"。
- **预算取值域只有 {20, 50, 120}ms**：最低 20ms，不存在"小帧拿到更少预算"的对比基线，
  故"用大帧绕过"在数值上没有收益（大帧本来就在最高档）。
- **主要 checker 的单帧成本与帧大小无关**：`canary-return-scan` 与
  `dangerous-command-scan` 都做 4096 字符尾部裁剪，扫描成本恒定。真正的累积型是
  `tool-call-shape`，它另有 256KiB 硬顶（`STREAM_WINDOW_OVERFLOW_LIMIT`）。
- **大小由上游决定，不由请求方控制**：帧大小是上游 SSE 的分块策略，攻击者不能通过
  "发大帧"来操纵网关预算。

**回应 TC-02（120ms 的推导依据）**：120ms **不是** bench 实测值的倍数，而是设计文档
G3 行早已冻结的分档值，且**三档全部满足该行写明的"≥ 3 倍 G2 p95"原则**：

| 档位 | G2 p95（设计冻结） | G3（设计冻结） | 比值 |
|---|---|---|---|
| ≤8KB | 3ms | 20ms | 6.7× |
| ≤64KB | 10ms | 50ms | 5.0× |
| ≤512KB | 40ms | 120ms | 3.0×（下限） |

本次改动**没有引入新阈值**，只是让响应侧流式路径改用这张既有的表。bench 实测的
13.86ms 是"当前实现离阈值还有多远"，不是阈值的来源——两者不可混为一谈。

**回应 FC-02/AR-02/TC-02（请求级总预算）**：这是**既有的架构缺口**，不是本次引入。
实测 3000 帧累计检查 66ms（0.022ms/帧），因为主要 checker 都做 4096 字符尾部裁剪；
但理论上没有请求级上界。**本次不修**——加请求级预算是新子系统，需要先定
"超限后终止/降级/拒绝"的语义与计数器归属（连接级还是会话级），超出 bugfix 边界。
已登记到 `docs/KNOWN-ISSUES.md` 的 Architectural Limitations，作为独立设计项。

### D-03 阻断必须说出原因

**问题**：33/33 条 `blocked_before_forward` 记录没有顶层 `reason`。成因是
`reasonOf()` 只重放 `verdict=error` 的条目，而规则命中是 `verdict=finding`。

**决策**：阻断路径三级取值 `overrideReason ?? reasonOf() ?? ruleHitFindingReason()`，
末级产出 `rule_hit:<rule_id>`。

**为什么加前缀而不是直接写 rule_id**：§4.5 顶层词表语义是"网关/checker 没能覆盖
这段流量"。内容命中恰好相反——覆盖了，并判为危险。混进同一词表会让
"为什么没扫"与"为什么拒"失去区分。

**为什么只在阻断路径用**：观测类 finding（如 `model-label-mismatch`）只是 warn、
请求照常放行；给放行写 reason 会把"这是一次拒绝"与"我看见一个告警"混成同一形状。

**回应 AR-03/FC-04（消费方兼容）**：`reason` 本就是**可选位**（无异常时整键缺席），
任何严格消费方必须已处理"键缺席"。`rule_hit:` 归入同一分支即正确——两者的正确反应
都是"去看 findings[]"。本次是**纯增量**：不改变任何既有值的含义，`evidence_version`
保持 1（与 schema.ts:42 对 canary 字段的同类判断一致）。契约已写入 `schema.ts` 注释。

### D-04 G3 bench 假门禁

**问题**：`bench/g3-checker-timeout.ts` 给所有 checker 喂 `direction:"request"`
纯文本单元。`canary-return-scan` 在 canary meta 缺席时首行返回 clean，
`tool-call-shape` 无 `meta.has_tool_call_payload` 时不累积——两者实测 `p50=0.00`，
即**什么都没扫**，所以 G3 永远 PASS。

**决策**：按 checker 真实消费形态构造单元。修正后 512KB 档实测：
`tool-call-shape` 13.86 ms（此前报 0.01 ms）、`canary-return-scan` 0.63 ms。

## 3. 测试策略

**超时复核的测试必须与机器负载解耦。**

首版用 `spin()` 忙等模拟超预算，在 load 14.7 时失败——"快"的那一轮也超时了。
这正是本仓库反复踩的坑：间歇变红的门禁最后一定被改成空断言。

**决策**：`runWithBudget` / `runStreamWithBudget` 接受可注入 `Clock`（默认
`performance.now`）。测试用 `clockFor([耗时...])` 精确控制每轮耗时，
确定性验证四种情形：首超复核过、两轮都超、首轮不超不复核、复核返回 finding。

同类修正：`tests/integration/budget-gate.test.ts` 中依赖"13ms vs 12ms"贴边
断言的用例，改为用显式预算注入制造确定性结果。

## 4. 被否决的方案

| 方案 | 否决理由 |
|---|---|
| 把 `error → block` 降为 `warn` | fail-open：告警无法召回已交付字节 |
| 单纯上调预算（12→120ms） | 更大的数字仍是机器能跨过的阈值，下次尖峰更大就行 |
| 复核含场景判定（按负载决定是否复核） | 引入新的不稳定输入，且无法解释 |
| 响应侧完全去掉超时 | 真超限（如恶意超大输入）会失去 fail-closed 保护 |

## 5. 影响面与兼容性

- **裁决语义**：不变。`error → block` 对安全类 checker 仍成立。
- **evidence 形状**：新增 `reason = "rule_hit:<id>"` 形态；schema 已接受，旧记录不受影响。
- **性能**：常态零开销（未超时不复核）；超时路径最多多一次调用。
- **能力边界**：未收窄。真超限仍阻断。

## 6. 待评审问题

R1 提出的问题均已处置，结论如下：

1. **AR-01/TC-01/FC-01/FC-02（checker 非纯函数）→ 已修**。改为取最严结果，
   复核不能推翻首轮 finding。有实测证据（dedup 导致第 2 次返回 clean）。
2. **AR-02/FC-03/TC-02（预算绕过）→ 部分接受**。加硬上限说明与环境约束：
   取值域 {20,50,120}、主要 checker 成本恒定、帧大小由上游决定。不做进一步收紧，
   因为没有可测量的攻击面；若后续引入累积型响应 checker，需重新评估。
3. **AR-03/FC-04（reason 兼容）→ 已补契约**。写入 schema 注释，纯增量不升版本。
4. **FC-05（"两次超时只降随机概率"）→ 不采纳**。取最严后，危险内容若真的每次都慢，
   首轮 finding 会被保留（不会被超时丢弃）；若真的每次都 clean，那它本来就没有命中。
5. **FC-06（两轮总耗时是否计入预算）→ 已知并接受**。超预算帧最坏延时翻倍，
   但超预算帧是少数；这是换"不误阻断"的代价，已登记。

### R3 补充（FC-01：复核没有时长上界）

R3 指出：首轮超时后，复核可能再完整阻塞一个 `budgetMs`，负载下把"误阻断"换成
"长尾延迟"——只是把问题从正确性挪到延迟。

**修正**：复核从**首轮结束时刻**起算，额度 = 1×`budgetMs`；额度耗尽则不再复核。

**这个上界的准确含义（R5 FC-01 澄清）**：它是**事后判定**的上界，不是硬实时打断。
同步 JS 无法抢占纯函数（见 `budget.ts` 文件头），所以一旦复核开始，它必然跑完；
`budgetExceeded` 只在返回后比较耗时。因此：

- **可保证**：复核**新增的判定次数** ≤ 1，且只有当"距离首轮结束仍未超过 1×budget"时才会启动
- **不可保证**：墙钟时间硬上界。若复核自身发生长停顿，实际耗时可以超过额度——这会被
  判为超时（结果正确），但延迟确实发生了

这与首轮的超时语义**完全一致**：两者都是"事后判定"，本次改动没有引入新的延迟保证，
也没有削弱既有的那一条。声称"墙钟有硬上界"是错的，故不做此承诺。

不把上界定成"首轮起点 + 1.5×budget"的理由：那会让"首轮严重超时"时复核完全不执行，
而这恰是最需要确认的情形。首轮耗时是既有行为、不受本次改动约束；本次能承诺的只是
"我自己新增的那份成本有界"。

### R3 补充（FC-03：幂等契约未定义）

`dangerous-command-scan` 带跨单元去重状态，这不是新发现——取最严的**设计前提**就是
"checker 可能非幂等"。本设计不要求 checker 幂等，而是**假设它们可能不幂等并按此设防**：
复核不能推翻首轮 finding，所以非幂等导致的第二次 clean 不会放行危险内容。

其他 checker（`canary-return-scan` / `invisible-unicode-scan` / `egress-secret-scan` /
`tool-call-shape`）在同一输入下无跨调用状态，复核等价于重跑。

### R4 补充（AR-03/FC-03：rule_hit 契约不完整；FC-04：合并优先级未显式固定）

#### reason 字段的完整 schema

| 项 | 契约 |
|---|---|
| **必填性** | **可选**。`reason` 缺席是合法状态（无异常时整键不写，§14.4-4）。阻断路径下若 finding 无法构造合法 rule_id，允许缺席——**绝不因构造 reason 而抛错**。 |
| **合法取值** | §4.5 六值之一，或 `rule_hit:<rule_id>`。两者之外一律 schema 校验失败。 |
| **`rule_id` 字符集** | `^[a-z0-9][a-z0-9-]*$`，长度 ≤ 64。越界视为非法（`isValidRuleId`）。 |
| **`rule_id` 稳定性** | **稳定的注册表键**，不是人类可读标签。规则语义变更 = 新 id；文案润色不改 id。 |
| **空 / 未知 id** | `rule_hit:`（空）**不合法**。未知但格式合法的 id 合法（消费方应按未知规则处理，不要假设自己认识全部）。 |
| **回退顺序** | 合法 rule_id → checker id（若合法）→ 缺席。 |

这些都钉在代码里（`shared/vocab.ts` 的 `isValidRuleId` / `isRuleHitReason` / `ruleHitReason`），
不是只写在文档里：越界的 rule_id 在**写入前**就失败，不会流到下游做错误分组。

#### `error` 的语义（R5 AR-01 追问）

R5 问：既然只有 `finding` 是证据，为何 `error` 还会被当作失败？

答：**两者是不同的问题，不矛盾**。
- "证据"决定的是 **`verdict` 怎么合并** —— `error` 不是证据，不能被当作"已检查且危险"。
- `error` 映射到哪个 **`action`** 由 policy 层决定（安全类 block、观测类 degraded），
  这是既有的 fail-closed 契约，本次不改。

即：合并规则保证"`error` 不会被伪装成证据写入 findings 语义"，policy 保证"`error`
仍然按既有安全语义处理"。前者是 verdict 合并，后者是 action 映射，两层不冲突。

#### 某轮 error + 另一轮超时的归类（R5 FC-02）

合并只发生在**同一层**：两轮都是 checker 的真实返回。
- 轮次产生 `error`（如 `scanner_error` / 预算耗尽改写）→ 它是该轮的结果
- 合并：任一轮 finding → finding；否则任一轮 error → error；否则 clean

因此"一轮 error + 另一轮超时"→ 两者都是 error 语义 → 结果 error，`reason` 取该轮
自带的 reason。若两轮都是超时改写，则 reason 恒为 `checker_timeout`。
（"两轮都超才判 checker_timeout"说的是**改写条件**，不是合并规则，两者不冲突。）

#### 复核结果的合并优先级（显式固定）

```
1. 任一轮 verdict === "finding"   → finding（保留 evidence；复核不能推翻）
2. 否则 任一轮 verdict === "error" → error
3. 否则                            → clean
```

**超时归类**：两轮都超、或复核额度耗尽 → 一律返回 `CHECKER_TIMEOUT_RESULT`
（`verdict: "error"`, `reason: "checker_timeout"`），但**若任一轮已有 finding，finding 优先**——
超时只说明"没在预算内跑完"，不说明"没发现东西"。

三种边界各有确定性测试锁定：两轮都超→timeout；额度耗尽→timeout；任一轮 finding→finding。

### 残留待观察项

`TIMEOUT_CONFIRM_ATTEMPTS=2` 对"连续两次恰好都抖动"仍会误判。概率极低（单次抖动
p99 已 <0.05ms），但若线上再观测到，应上调次数或改预算档位。
