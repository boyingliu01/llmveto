# 拦截可判断与临时逃生通道 — 需求与验收标准

> 议题来源：2026-12-24 两次 502 误报复盘。
> 范围：`llmveto` 仓库（网关 + CLI + evidence + 文档）。DSH 侧的卡片渲染是后续外部工作，本需求只交付可机读、可自解释的 502 契约。

## 1. 问题陈述

2026-12-24 的两次 502 都是误报（请求上下文里有合成 `sk-abcde…` 测试串），但用户拿到的 502 只有：

```json
{"error":{"code":"llmveto:rejected","type":"content_rule_hit","message":"A content rule matched. Review the request before retrying; matched text is not shown."}}
```

具体缺陷：

1. **说不出具体原因**：没有 `rule_id`、`checker`、命中偏移、命中摘要；`message` 明说 "matched text is not shown"，等于告诉用户"别问"。
2. **归因会错**：本次 502 的根因是 `egress-secret-scan/openai-sk`，实际顶层 `reason` 却是 `rule_hit:remote-pipe-exec`——后者是 warn-only 规则，根本不阻断。取的是 findings 数组的第一条，不是触发 block 的那一条。
3. **不说下一步**：没有处置建议、没有逃生途径；用户原样重试必然再次被拦。
4. **覆盖缺口不可自查**：`shape_partial_coverage` 的命中细节只在 opt-in 诊断 JSONL 里有，默认关闭时用户只看到 "coverage" 四个字。
5. **吞吐边界含混**：用户所有 provider 都过网关时，一条误报就能让当前工作完全停摆；网关没有"用户明确确认后、有期限、有留痕"的临时通行证。

## 2. 目标

- 每个 pre-forward 502 的 `error` 对象都自解释：**真实阻断原因 + 脱敏命中摘要 + 可执行建议 + 可选的临时逃生指引**。
- 不得为了可判断性泄露完整命中串或请求体；脱敏字段与既有诊断的 `hit_prefix`/`hit_len`/`hit_sha256` 同规则。
- 用户可以选择"临时放行**这一条规则/这一覆盖缺口**一次"，而不是关闭网关或放宽默认策略。
- 逃生必须人机确认、有期限、单次、可审计（evidence 留痕），且不能被模型/脚本自动触发。
- 所有默认策略（阻断映射、placeholder 白名单）保持不变。

## 3. 非目标与边界

- **不改 DSH 源码**：只定义并文档化 502 契约；`message` 自包含，DSH 即使只原样显示 JSON，用户也能判断与处置。DSH 侧渲染登记为后续工作。
- **不为响应侧/流中阻断提供逃生**：已交付的字节收不回；`terminated_after_delivery` / mid-stream veto 不消费 grant。mid-stream veto 事件只补 `rule_id`（见 REQ-ESC-001）。
- **不放宽 `egress-secret-scan` 的 placeholder 判定**（D1：连续字母串仍视为凭据）。`openai-sk` 规则、`isNonSecretText` 均不改。
- **不改变阻断映射**：`credential-file-read` 仍是 `dangerous-command-scan` 唯一阻断规则；`remote-pipe-exec` 仍为 warn。
- **逃生只覆盖 pre-forward 两类阻断**：`rule_hit:<id>`（请求侧内容规则阻断）与 `shape_partial_coverage`。其它 reason（`shape_unrecognized`、`url_secret`、checker error/`window_overflow`、`malformed_*`、`upstream_*` 等）不可逃生。
- **本地信任边界声明**：grant 是本地状态目录里的文件，凡能写该目录的同用户进程都能伪造它；这与 policy 配置、evidence 同信任域。TTY 要求只阻止"agent 的非交互 shell 自动调用 CLI"，不构成对同用户进程的隔离：同用户进程可分配 PTY、设置/伪造 `isTTY` 或直接写 grant 文件（同样可改 policy 配置/网关代码），因此不作为安全边界宣称。写入 KNOWN-ISSUES。
- **不新增运行时依赖**（只用 Node stdlib）。

## 4. 需求与验收标准

### REQ-ESC-001 阻断归因必须来自实际阻断的 finding

- 描述：502 的 `reason` / `rule_id` / `checker` / `blocking_rules`（以及 mid-stream veto 事件的 `rule_id`）取自策略层判定为 `block` 的 input 中、按与 `decide()` **同一份** blocking 映射判定为阻断的 finding。
  - 禁止：取 findings 数组第一条带 `rule_id` 的条目。
  - 多个阻断 finding 时：`rule_id` 按 policy inputs 顺序 + 该 input evidence 顺序取第一个阻断 finding 的 rule id；`blocking_rules` 为全部阻断规则 id 去重保序数组；`blocking_rules[0] === rule_id`。
  - 无阻断规则 id（如 checker error）沿用既有 `reasonOf` 路径，不强行造 `rule_hit:`。
- 共用单一映射源：policy 层导出 `isBlockingFinding`（按 `BLOCKING_RULES_BY_CHECKER`，未登记的 checker 按 V1 映射；未知 checker 保守视为阻断），gateway 归因、CLI grant 推导、SSE veto 全部复用它。
- 顺序定义（确定性的唯一口径）：按传给 `decide()` 的 **policy inputs 数组顺序**，再按该 input 的 `evidence`（finding）数组顺序；不按 severity 排序，不依赖并发完成时序（`scanRequest` 的 inputs 顺序由 checker 注册表顺序确定性决定，`flattenFindings` 保持同一顺序）。同一请求在同一构建上重复运行必须得到相同 `rule_id`/`blocking_rules` 顺序。
- 验收标准：
  - AC-ESC-001a：夹具含 `dangerous-command-scan/remote-pipe-exec`（warn）与 `egress-secret-scan/openai-sk`（block），且 warn finding 在前。502 `error.reason === "rule_hit:openai-sk"`、`error.rule_id === "openai-sk"`、`error.checker === "egress-secret-scan"`；`remote-pipe-exec` 不出现在 `reason`/`rule_id`/`checker`/`blocking_rules` 中。
  - AC-ESC-001b：AC-001a 经真实 `startGateway` + mock upstream 的 socket 集成测试成立（不是只测纯函数）。
  - AC-ESC-001f：同一多阻断夹具在同一构建上重复 3 次，`rule_id` 与 `blocking_rules` 顺序完全一致；若注册表顺序固定、finding 顺序固定，顺序即 policy input 顺序 + finding 顺序（不按规则 id 字典序）。
  - AC-ESC-001g：`blockingCauseOf` 遇到 reasons 与 inputs 长度不匹配（编程错误）时不抛异常、不导致 500：返回空 cause，由 `blockReasonOf` 的既有 `ruleHitFindingReason` 回退给出 reason（仍然阻断，fail-closed）；单测用畸形 decision 覆盖。
  - AC-ESC-001c：`dangerous-command-scan` 只阻断 `credential-file-read`；仅 `remote-pipe-exec` 等 warn 规则命中时请求放行（既有行为），且不产出 `rule_hit:` reason。
  - AC-ESC-001d：mid-stream veto 事件 `{"error":{"code":"llmveto:veto-mid-stream","delivered_chunks":n,"reason":"rule_hit","rule_id":"<id>"}}`；`reason="scan_budget_exhausted"` 时不含 `rule_id`；原有 `code`/`delivered_chunks`/`reason` 值不变。`rule_id` 来自触发 block 的阻断 finding。
  - AC-ESC-001e：只有一条 egress 阻断 finding 的既有场景，`reason` 与改动前一致（`rule_hit:openai-sk`），无回归。

### REQ-ESC-002 502 结构化诊断详情（脱敏命中摘要）

- 描述：所有 pre-forward 502 的 `error` 对象在既有 `code`/`type`/`message` 之上包含下列结构。字段名、类型、缺席规则即唯一定义：

  | 字段 | 类型 | 出现条件 | 语义 |
  |---|---|---|---|
  | `code` | `"llmveto:rejected"` | 恒在 | 既有 |
  | `type` | `"coverage_gap" \| "content_rule_hit" \| "url_secret" \| "shape_unrecognized" \| "checker_error"` | 恒在 | 沿用 `diagnosisType` 既有映射 |
  | `message` | string | 恒在 | 自包含可操作文本，见 REQ-ESC-004 |
  | `reason` | string | 恒在（本需求覆盖的阻断总有 reason） | 与 evidence 顶层 `reason` 同值 |
  | `request_body_sha256` | hex64 | 恒在 | 客户端入站 body 的 UTF-8 字符串形态的 SHA-256，与同请求 evidence 的 `request_body_sha256` **同一函数、同一入参**（网关当前把入站字节 `Buffer.concat(...).toString("utf8")` 后处理与转发；即对解码后的文本按 UTF-8 再编码取 SHA-256，不是对非法 UTF-8 原始字节取哈希；不做额外重编码/归一化）。不含该路径变更。 |
  | `rule_id` | string | 存在阻断/覆盖命中规则时 | 主因规则 id（= `blocking_rules[0]` 或 coverage 命中的 rule_id） |
  | `checker` | string | `rule_id` 在场时 | 该 finding 的 checker id |
  | `offsets` | number[] | finding 带 offsets 时 | 命中 UTF-16 码元起始偏移，与 `finding.offsets` 逐值相同 |
  | `hit` | `{prefix,len,sha256}` | **当且仅当主阻断 finding 带命中摘要**（内容型阻断规则：`egress-secret-scan` 全部规则、`dangerous-command-scan/credential-file-read`、`invisible-unicode-scan` 双规则；`shape_partial_coverage` 有 UnseenFinding 时才有；纯覆盖缺口无命中摘要）。结构型阻断（`tool-call-shape` 的 `unknown-tool-name`/`missing-required-args`/`invalid-json-arguments` 无命中串）与其它 reason（`url_secret`、checker error、`shape_unrecognized`）无 `hit` | 见下。内容型阻断 checker 必须提供摘要；新增内容型阻断规则同批附摘要，并由注册表守卫测试强制（守卫范围 = 上述内容型阻断规则清单；结构型规则不在其列）。`prefix` 在 `prefixLen===0`（len ≤ 2）时为**空串**，不含省略号 |
  | `blocking_rules` | string[] | 恒在 | 本次阻断的全部规则 id（去重保序）；coverage_gap 与无规则 id 的阻断（`url_secret`、checker error、`shape_unrecognized`）为 `[]` |
  | `json_path` | string \| null | 仅 `shape_partial_coverage` 且有命中详情（UnseenFinding） | 复用 `mapJsonPath(rawText, hit, 0)`；键段脱敏沿用其既有语义 |
  | `projection_status` | `"no"` | 仅 `shape_partial_coverage` 且有命中详情（UnseenFinding） | 运行期恒为 `"no"`（覆盖缺口定义） |
  | `retry` | `{same_body:boolean}` | 恒在 | 见 REQ-ESC-003 |
  | `remediation` | string[] | 恒在，长度 ≥ 1 | 见 REQ-ESC-004 |
  | `escape` | `{available:boolean, command?:string, requires_tty?:boolean, note?:string}` | 恒在 | `available=true` **当且仅当** 网关配置了 `escapeGrantDir`（逃生已启用）**且** reason 属于 `rule_hit:*` 或 `shape_partial_coverage`；此时 `command="llmveto allow-once"`、`requires_tty=true`。未配置 `escapeGrantDir` 或 reason 不可逃生时 `available=false` 且 `command`/`requires_tty` 缺席。`note` 为封闭集合（仅当逃生启用且 reason 可逃生时可能出现）：`insufficient` → 固定 `existing grant does not cover this block; run: llmveto allow-once`；`expired` → 固定 `existing grant has expired; run: llmveto allow-once`；`claim_failed` → 固定 `existing grant could not be consumed; run: llmveto allow-once`；其余情形 `note` 缺席。优先级：`claim_failed` > `insufficient` > `expired`（若同时存在则只出现一个） |

- `hit` 单位与脱敏规则（与 REQ-DIAG-002 同源，由 `shared` 单一实现）：
  - `prefix`：前 `min(8, floor(len/3))` 个 Unicode 码点 + `…`；`prefixLen===0` 时为空串（不含 `…`）。
  - `len`：命中串 Unicode 码点数。
  - `sha256`：命中串 UTF-8 的 SHA-256，小写 hex64，不做归一化。
  - `hit` **绝不**包含完整命中串；`prefix` 是唯一可见片段。
- 数据来源：
  - `rule_hit`：来自阻断 finding 在 checker 产出时附带的 `hit` 摘要（`egress-secret-scan` 全部规则；`dangerous-command-scan` 仅 `credential-file-read`；`invisible-unicode-scan` 双规则；结构型 `tool-call-shape` 不带）。摘要只在内存对象上传递，**不写入** `findings[]` 证据条目（保持 evidence 既有字段集）。`offsets` 沿用 finding.offsets（转义投影无可回指偏移时缺席/空数组按既有约定）。
  - `shape_partial_coverage`：存在未投影字段凭据命中（`shapeVerdict` 的 `UnseenFinding`）时，来自该 finding（rule_id、offset、hit、projection_status、json_path）与请求体 SHA-256；纯覆盖缺口（无 UnseenFinding）时无 `rule_id`/`checker`/`offsets`/`hit`/`json_path`/`projection_status`，仅保留 `reason`/`blocking_rules=[]`/`escape` 等字段。**与 `LLMVETO_COVERAGE_DIAGNOSTICS` 开关无关**：关闭态仍计算这些内存字段并写入 502；仍不写诊断文件、不输出诊断 stderr 行（REQ-DIAG-001 的关闭态判据不变）。
  - `request_body_sha256`：对每次 pre-forward 阻断计算一次并记忆；与 evidence 写入复用同一值（evidence 既有 `evidenceRequestBodySha256` 的 `p.requestBodySha256 ?? sha256Hex(forwarded)` 语义不变）。
- 验收标准：
  - AC-ESC-002a（coverage_gap 型，复现 llm-wiki 误报）：`messages` 之外的未投影字段含合成 `sk-` 串的真实网关请求返回 502，`error.type==="coverage_gap"`、`reason==="shape_partial_coverage"`、`rule_id==="openai-sk"`、`checker==="egress-secret-scan"`、`offsets` 等于诊断路径的 offset、`hit.prefix==="sk-abcde…"`、`hit.len===36`、`hit.sha256===<该串 sha256>`、`json_path` 为路径或 `null`、`projection_status==="no"`、`blocking_rules` 深等于 `[]`、`escape.available===true`、`escape.command==="llmveto allow-once"`。
  - AC-ESC-002b（content_rule_hit 型，复现本会话误报）：含 `sk-abcdefghijklmnopqrstuvwxyz…` 的消息被 `egress-secret-scan/openai-sk` 阻断时，502 含 `rule_id==="openai-sk"`、`checker==="egress-secret-scan"`、`offsets` 与 finding 相同、`hit` 三字段正确、`blocking_rules` 含 `openai-sk`、`escape.available===true`。
  - AC-ESC-002c：对任何 502 响应（含上述两型），把命中串记为 `h`（长度 ≥ 20），`JSON.stringify(error)` 不含 `h`，且不含请求体原文片段（长于 40 字符的连续子串）；出现 `hit.prefix` 是允许的。
  - AC-ESC-002d：同请求 evidence 的 `request_body_sha256` 与 502 的 `request_body_sha256` 相等（socket 集成断言，取客户端入站 body 文本的 UTF-8；与 evidence 同一计算）。命中摘要 `hit.sha256` **不写入** evidence findings；`hit.sha256` 与诊断 JSONL 的 `hit_sha256` 相等（见 AC-002f）。
  - AC-ESC-002e：`escape.available` 为 false 的阻断（如 `shape_unrecognized`、`url_secret`、checker error）仍返回既有 `code`/`type`/`message` + `reason`/`request_body_sha256`/`blocking_rules`（`[]`）/`retry`/`remediation`；不存在可为 true 的 `rule_hit`/coverage 之外的逃生；这些场景 `rule_id`/`checker`/`offsets`/`hit`/`json_path`/`projection_status` 均缺席，且不出现 `null` 占位。
  - AC-ESC-002j：`hit` 在场不变量：对内容型阻断规则（`egress-secret-scan` 五条规则、`dangerous-command-scan/credential-file-read`、`invisible-unicode-scan` 的 `invisible-unicode` 与 `invisible-unicode-escaped`）构造命中夹具，502 的 `hit` 三字段齐全；结构型阻断（`tool-call-shape` 的规则）与 `url_secret`、checker error、`shape_unrecognized` 夹具 `hit` 缺席。另有一条对 checker 注册表的守卫测试：内容型阻断规则清单（上述）中的每条规则，其命中夹具必须产出 `Finding.hit`（未来新增内容型阻断规则不附摘要则测试失败）。
  - AC-ESC-002k：网关以库形态 `startGateway` 且未配置 `escapeGrantDir` 时，对 `rule_hit` 与 `shape_partial_coverage` 的 502 均 `escape.available===false`、`command`/`requires_tty` 缺席、`message`/`remediation` 不出现 `llmveto allow-once`（不向用户承诺一个不会被消费的逃生入口）；同一请求在配置了 `escapeGrantDir` 的网关上 `escape.available===true`。
  - AC-ESC-002f：diagnostics 开关关闭时，AC-002a 的 502 字段完整；仍无诊断文件新建/追加，stderr 无 `[llmveto] shape_partial_coverage` 行。开关开启时同一请求的 502 字段与关闭态相同，诊断 JSONL 的 `hit_prefix`/`hit_len`/`hit_sha256` 与 502 的 `hit` 逐字段相等。
  - AC-ESC-002g：`hit.prefix` 的码点比例规则对 `len ≤ 2`、`len = 20/23/24/36` 的输入与 REQ-DIAG-002c 断言一致（同一函数、共享测试）。
  - AC-ESC-002h：非 BMP 命中串：`hit.len`/`hit.prefix` 按码点，`offsets` 按 UTF-16 码元。
  - AC-ESC-002i：502 的 `error` 最终键集合 = 上表在场字段；不出现 `undefined`/`null` 占位（`json_path` 显式 `null` 合法）。JSON 可 `JSON.parse` 往返无损。

### REQ-ESC-003 同 body 重试提示

- 描述：网关进程内维护 pre-forward 阻断的请求体 SHA-256 近期窗口：
  - 结构：最多 1024 条，键为 `request_body_sha256`，值为最近一次出现（记录/刷新）时间戳；TTL = 10 分钟（600_000 ms，自最近一次出现起算）；超过容量时按 LRU 淘汰最久未出现记录；进程重启清空；不落盘、不改 evidence。
  - 判定：构造本次 502 时（记录本次之前）若同 sha 仍在窗口内 → `retry.same_body=true`；否则 `false`；随后把本次 sha 记录/刷新时间戳（已存在则刷新，LRU 语义）。
  - 计入范围：所有 pre-forward 502 阻断（无论 reason）。放行的请求（含逃生放行）不记录、不查询窗口（逃生请求不产生 502）。
  - 可注入时钟（测试用），生产用 `Date.now()`。
  - `retry.same_body===true` 的文案分型（与 REQ-ESC-004 吻合）：可逃生阻断（`rule_hit:*` / `shape_partial_coverage` 且逃生已启用）→ message 固定短语 `will be blocked again` + 指向修改内容或 `llmveto allow-once`；不可逃生阻断（无论 reason 类型、或逃生未启用）→ message 同样含固定短语 `will be blocked again`，指向修复原因后重试，**不得**出现 `llmveto allow-once`。
- 验收标准：
  - AC-ESC-003a：同一 body 首次阻断 → `retry.same_body===false`；第二次 → `true`；第三次 → `true`。
  - AC-ESC-003b：同规则、不同 body → 各自首次均 `false`。
  - AC-ESC-003c：注入时钟，第一次阻断后时间前进 > 600_000 ms，再阻断同 body → `false`。
  - AC-ESC-003d：容量上限：写入 1025 个不同 sha 后，按 **LRU（最近一次记录/刷新时间为准）** 淘汰最久未出现的一个（其再次阻断为 `false`），最新一个仍命中（`true`）；测试断言精确的淘汰对象。
  - AC-ESC-003e：`retry.same_body===true` 时 `message` 含固定短语 `will be blocked again`；可逃生场景含 `llmveto allow-once`，不可逃生场景不含 `llmveto allow-once`（含"逃生未配置"场景）。`false` 时 remediation 仍说明原样重试无效（内容规则命中场景）。
  - AC-ESC-003f：逃生放行的请求不会使后续同 body 阻断的 `same_body` 变 `true`（因为未阻断）。
  - AC-ESC-003g：非逃生原因的重复阻断（如 `url_secret` 或 `window_overflow`）`retry.same_body===true`，message 含 `will be blocked again` 且不含 `llmveto allow-once`。

### REQ-ESC-004 可自解释的 message 与 remediation

- 描述：
  - `message` 必须自包含回答：什么原因、哪个规则/哪类覆盖问题、请求是否已转发、接下来能做什么。对可逃生阻断**且逃生已启用**（`escape.available===true`），`message` 必须包含 `llmveto allow-once`；逃生未启用时**不出现**该命令（避免指向一个不会被消费的入口）。不再出现 "matched text is not shown" 却无可替代信息；`message` 不含完整命中串。
  - `message` 长度上限 1024 字符。
  - `remediation` 按 `(type, checker, rule_id, escape 可用性)` 确定性生成，长度 ≥ 1，元素为可执行英文短句；仅在 `escape.available===true` 时包含 `llmveto allow-once`：
    - `content_rule_hit` + `egress-secret-scan`：指出请求上下文含凭据形字符串（示例 key/测试 key 需移除或换成明显占位符，但不能是真实凭据形状）；确认误报可在本机终端运行 `llmveto allow-once`；原样重试无效。逃生未启用时只给"移除/替换并重试"建议。
    - `content_rule_hit` + `dangerous-command-scan`：复核 `offsets` 处命令；确认无害可改写命令；确认误报可用 `llmveto allow-once`（仅逃生启用时）。
    - `shape_partial_coverage`：命中串位于网关未投影的字段；依据 `rule_id`/`checker`/`json_path`（或 `hit`+`offsets`）定位并移出/改写；确认误报可用 `llmveto allow-once`（仅逃生启用时）。
    - 其它 type：给出通用下一步（查看 evidence/`llmveto doctor`、修复请求或上游后重试），且不宣称 `allow-once` 可用。
- 验收标准：
  - AC-ESC-004a：AC-002a 与 AC-002b 的 502（逃生启用配置）中 `message` 含规则 id（`openai-sk`）与 `llmveto allow-once`，且不含完整命中串；`remediation.length >= 1`。
  - AC-ESC-004b：`content_rule_hit`/`coverage_gap` 之外类型的 502：`escape.available===false`，`message` 与 `remediation` 均不出现 `llmveto allow-once`。
  - AC-ESC-004c：`retry.same_body===true` 的 `message` 含 `will be blocked again`（固定文案由实现定义并测试钉死），其中可逃生且启用时同时含 `llmveto allow-once`，否则不含。
  - AC-ESC-004d：`message` 长度 ≤ 1024 字符（对全部类型/规则组合的生成函数做属性/表驱动断言）。
  - AC-ESC-004e：逃生未启用（无 `escapeGrantDir`）时，`content_rule_hit` 与 `coverage_gap` 的 `message`/`remediation` 均不含 `llmveto allow-once`，且仍给出可执行的移除/改写建议。

### REQ-ESC-005 `llmveto allow-once` CLI（人机确认的单次逃生 grant）

- 描述：新增顶层命令 `llmveto allow-once [--ttl <seconds>] [--seq <n>]`。
  1. 选记录：读当前 `<state-dir>/evidence.jsonl`（**流式逐行解析，不在内存中保留整份文件/全部记录**；损坏/无法解析的行按既有读取端容错跳过）；默认（无 `--seq`）从文件尾部反向/流式查找最后一条 `action_taken === "blocked_before_forward"` 记录后即停；`--seq <n>` 时流式扫描到 `seq === n` 即停。`seq` 的语义即当前 evidence 文件内的单调递增序号（append-only、不复用；若文件被替换/导出后重放导致同一 seq 指向不同记录，本 CLI 不做跨文件校验——因此摘要必须同时打印 `ts` 与 `request_body_sha256` 供用户核对；该轮转/替换 caveat 写入 KNOWN-ISSUES）。无记录/`--seq` 未找到/`--seq` 选中记录不是 `blocked_before_forward` → exit 1，stderr 说明，不创建文件。
  2. 判定可逃生：
     - `reason` 为 `rule_hit:<id>`：`rules` = 该记录 `findings` 中按 `isBlockingFinding` 判定的全部阻断规则 id（去重保序）；若结果为空或以 `reason` 中的 id 回退；至少包含 `reason` 里的 id。`reasons = []`。
     - `reason === "shape_partial_coverage"`：`rules = []`，`reasons = ["shape_partial_coverage"]`。
     - 其它 → exit 1，stderr 打印实际 reason 并说明该阻断类型不可逃生。
  3. 输出摘要（stdout，供用户确认）：`seq`、`ts`、`reason`、`rules` 或 `reasons`、`request_body_sha256`、阻断 findings 的 `checker/rule_id` 列表。
  4. 人机确认：
     - 默认要求 `process.stdin.isTTY === true` **且** `env.CI` 不为 `"true"`/`"1"`（自动化流水线即使分配了 PTY 也拒绝；`CliCtx.env` 可注入）；非 TTY 或 CI 环境 → exit 1，stderr 明确 "allow-once requires an interactive terminal"，**不创建任何 grant 文件**。
     - TTY 下提示用户输入精确字符串 `yes`（大小写敏感）；其它输入、空行、EOF → 不创建，exit 1。
     - `CliCtx` 增加可选 `isTTY` 与 `confirm(prompt)` 注入点，仅测试使用；默认实现走 `process.stdin`/`readline`。生产默认路径（非 TTY 拒绝）有测试覆盖。
  5. 创建 grant：目录 `<state-dir>/escape-grants/`（不存在则 `mkdir 0700`）；文件 `<grant_id>.json` 权限 `0600`，内容原子写（临时文件名固定为 `<grant_id>.json.tmp`——不以 `.json` 结尾，不匹配网关的 `*.json` 扫描；先写 tmp、再 rename 到最终名；失败时清理 tmp，临时文件不残留；最终名已存在（uuid 碰撞）则不覆盖并报错）：
     ```json
     {
       "grant_id": "esc-<uuid>",
       "created_at": "<ISO-8601>",
       "expires_at": "<ISO-8601>",
       "rules": ["..."],
       "reasons": ["..."],
       "original_reason": "rule_hit:openai-sk",
       "evidence_seq": 2415,
       "request_body_sha256": "<hex64>",
       "source": "cli-allow-once",
       "confirmed": true
     }
     ```
     `--ttl` 默认 `300` 秒，合法范围 `[1, 1800]` 的整数；越界/非整数/缺值 → exit 1，不创建文件，不写临时文件。`expires_at = created_at + ttl 秒`。
  6. 成功：stdout 打印 `grant_id`、`expires_at`、被豁免的 rules/reasons 与提示"next matching request will be allowed once"；exit 0。
  7. 安全：grant 只能由本 CLI 交互创建；不存在经 HTTP、请求头、环境变量、配置文件创建/激活 grant 的路径；网关不暴露任何逃生开关 API。
- 验收标准：
  - AC-ESC-005a：TTY + 输入 `yes` → exit 0；grant 文件存在；字段恰为上述 10 个、类型正确；文件权限 0600（POSIX 上断言 mode）；`expires_at - created_at === ttl*1000`（按 ttl 参数）；无临时文件残留。
  - AC-ESC-005b：非 TTY（即使 stdin 提供 `yes`）→ exit 1；不创建目录/文件。
  - AC-ESC-005c：TTY 下输入 `y`、`Y`、空字符串、`no`、EOF → exit 1；不创建 grant 文件。
  - AC-ESC-005k：`isTTY=true` 且 `env.CI==="true"`（或 `"1"`）→ exit 1；不创建 grant 文件；stderr 指明非交互环境。
  - AC-ESC-005l：摘要输出包含 `seq`、`ts`、`reason`、`request_body_sha256` 与 rules/reasons；测试断言这些字段在 stdout 中出现（防止 --seq 语义漂移时用户无从核对）。
  - AC-ESC-005m：大文件/损坏行容错：10,000 行 evidence（中间夹无法解析行）上默认路径选中最后一条 `blocked_before_forward` 且不崩溃；CLI 不因全量解析导致内存/延迟异常（实现按行流式读取；测试可用 10k 行断言结果正确与耗时上界宽松阈值）。
  - AC-ESC-005d：`--ttl` 为 `0`、`-1`、`1801`、`abc`、`1.5`、缺值，或非整数 → exit 1；不创建 grant 文件；stderr 指明 ttl 范围。
  - AC-ESC-005e：最近 `blocked_before_forward` 记录的 reason 为不可逃生类型（`url_secret`、`window_overflow`、`shape_unrecognized` 之一）→ exit 1；stderr 含实际 reason；不创建 grant 文件。
  - AC-ESC-005f：`rule_hit` 记录含 `blocking` 规则 A + warn 规则 B（及可选第二阻断规则 C）→ grant.rules 含全部阻断规则、不含 B；摘要列出阻断规则；`blocking_rules` 顺序稳定。
  - AC-ESC-005g：evidence 不存在 / 无 `blocked_before_forward` 记录 / `--seq` 不存在 → exit 1；不创建任何文件。
  - AC-ESC-005h：`--seq <n>` 精确选中该记录（即使其后有更新的阻断）；选中的记录不是 `blocked_before_forward` → exit 1。
  - AC-ESC-005i：README（中英）命令表与用法含 `allow-once`；命令总数为 12（既有 11 + 新增 1）。
  - AC-ESC-005j：默认（不注入）路径在非 TTY 测试进程下拒绝；注入 `isTTY:true` 的测试覆盖确认分支。

### REQ-ESC-006 网关 grant 消费与逃生留痕

- 描述：
  - 配置：`GatewayConfig.escapeGrantDir?: string`（CLI `start` 传 `<state-dir>/escape-grants`；库调用不传 = 逃生禁用）。网关不创建该目录。
  - 查询时机：只在 pre-forward 阻断即将返回 502 时。
  - 匹配：扫描目录内 `*.json`（忽略 `*.used*.json` 与临时文件）；grant 必须未过期（`now < expires_at`，`now` 可注入测试时钟）且覆盖本次全部阻断原因：
    - `rule_hit`：本次全部阻断规则 id 集合 ⊆ `grant.rules`；`grant.rules` 非空。`blocking_rules` 为空时（只有 reason 回退 id）以 `[reason 的 id]` 作为集合。
    - `shape_partial_coverage`：`grant.reasons` 含 `"shape_partial_coverage"`。
    - 其它 reason：不匹配。
    - 若多个 grant 匹配，取 `expires_at` 最早的一个（更小权限窗口优先）；同则按文件名字典序。
    - 若存在未过期 grant 但其覆盖不满足（`rule_hit` 缺规则，或 coverage grant 的 reasons 不含该 reason），且本阻断本来可逃生、逃生已启用：不消费该 grant，继续阻断，并在 502 的 `escape.note` 写入固定提示 `existing grant does not cover this block; run: llmveto allow-once`（`escape.available` 仍为 true——重新运行 allow-once 可创建覆盖当前原因的新 grant）。若原因可逃生且逃生已启用、目录中只有**已过期**的 grant（无未过期匹配/未覆盖），`escape.note` 写固定 `existing grant has expired; run: llmveto allow-once`。若存在未过期且覆盖的 grant 但 claim（rename）失败，且错误**不是** `ENOENT`/`EEXIST`（即不是竞争失败/已被消费）：请求保持阻断、grant 保留在 `.json`，`escape.note` 写固定 `existing grant could not be consumed; run: llmveto allow-once`，并向 stderr 写一行固定告警（含错误码，不含路径/密钥）；`ENOENT`/`EEXIST` 仍按未匹配处理（无 note）。若逃生未启用或 reason 不可逃生，`escape.note` 缺席。`note` 的优先级：`claim_failed` > `insufficient` > `expired`。
  - 消费：在**应用逃生决策、进入转发之前**执行原子 `rename(<grant>.json, <used_target>)`——`rename` 是唯一裁决点：同一 source 文件只有一个 rename 能成功。`<used_target>` 每次尝试唯一生成：`<grant_id>.used.<pid>.<random-hex>.<ms>.json`（`randomBytes(6)`；不做存在性预检，无目标碰撞）。错误分类：`ENOENT`/`EEXIST`（另一个请求已消费/竞争失败）→ 捕获为"未匹配"，继续阻断、无 note；其它错误（`EPERM`/`EACCES`/`ENOSPC`/`EROFS`/`EIO`/`EXDEV` 等）→ 捕获为 `claim_failed`：请求保持阻断、grant 保留在 `.json`、502 写固定 note、stderr 写一行固定告警（含错误码，不含路径/密钥）。两类都不抛出、不崩溃、不留部分状态；不需要额外锁文件。`.used*.json` 保留（审计/排查），网关不删除，权限 0600；扫描忽略文件名含 `.used.` 的项。**burn-on-attempt**：授权在尝试转发前即被消耗；上游随后失败（连接错误/5xx/超时）不返还 grant，用户需针对新的阻断重新运行 `allow-once`。此取舍写入 KNOWN-ISSUES。
  - claim 后的留痕：claim 成功的请求本质上已通过逃生并被放行，必须走既有 outcome/evidence 写入路径（正常转发、上游失败、响应侧终止等都会写 evidence 并带 `escape`）。唯一的审计缺口是网关进程在 claim 与 evidence 写入之间硬崩溃：此时没有 evidence 记录，但被改名保留的 `.used*.json`（文件名含 grant_id）是消费痕迹；该窄窗口写入 KNOWN-ISSUES，不声称可完全消除。
  - 放行：该请求继续原有转发流程（转发到 upstream）；evidence 记录：
    - `action_taken` 与 `reason`：按该请求**实际结果**沿用既有路径语义（正常转发 = `allowed`，若同时观测到 degraded 则既有 `degraded_observational`；上游失败/上游非 2xx 走上游失败 outcome，其既有 `action_taken`/`reason` 逻辑不变）。`escape` 字段只陈述"逃生被应用/哪个 grant"，不宣称上游已成功；上游失败时该记录仍带 `escape` 与 `findings`，因此审计上同时可见"逃生已消耗"与"上游失败"两个事实。
    - `findings`：保留全部原 findings（含被豁免的阻断 finding），不得删除或改写其 rule_id；上游失败路径沿用既有 `reqFindings` 传递。
    - 成功转发的逃生记录顶层 `reason`：不写（逃生不是降级/不是阻断）。
    - 新增 `escape` 字段：`{grant_id, original_reason, waived_rules, waived_reasons, created_at, expires_at, source}`（值取自 grant；`waived_rules` 为本次被豁免的阻断规则 id 列表）。
  - 不改变 502 的构造：被逃生的请求不返回 502；未被逃生（无/过期/覆盖不全/不可逃生/逃生未启用）的 502 字段与 `retry.same_body` 行为照常（`retry` 窗口只在真正返回 502 时记录）。
  - 响应侧扫描不因逃生而豁免：upstream 响应若再次命中阻断规则，按既有响应侧路径处理（`terminated_after_delivery` 等），grant 不适用于响应侧。
- 验收标准：
  - AC-ESC-006a：rule_hit（egress-secret-scan/openai-sk）+ 同规则未过期 grant → socket 请求成功（200），mock upstream 收到原始 body；grant 文件被改名为 `.used*.json`；evidence：`action_taken==="allowed"`、`findings` 含 openai-sk finding、`escape` 字段完整、成功转发无 `reason`。
  - AC-ESC-006b：`shape_partial_coverage` + reason grant → 请求到达 upstream；evidence 同上（`original_reason:"shape_partial_coverage"`、`waived_reasons`）。
  - AC-ESC-006c：过期 grant → 仍 502；grant 文件未改名/未删除；第二次同 body 的 `retry.same_body===true`。
  - AC-ESC-006d：本次阻断规则集 {A,B}，grant 只有 {A} → 仍 502；grant 不被消费（文件仍为 `.json`）；`escape.note` 含固定提示（逃生启用时）。
  - AC-ESC-006e：单次：同 body 第一次被放行并消费 grant；第二次同 body → 502（grant 已 `.used*` 不再匹配）。
  - AC-ESC-006f：未配置 `escapeGrantDir` → 即使目录/文件存在也不放行（不读取、不消费），502 的 `escape.available===false`。
  - AC-ESC-006g：不可逃生 reason（如 `window_overflow`、`url_secret`、`shape_unrecognized`）即使有 `reasons` 覆盖的 grant 仍 502，grant 未被消费。
  - AC-ESC-006h：并发/重复消费：对同一 grant 的两次消费尝试只有一次成功（第二次返回未匹配）；目录中该 grant 只产生一个 `.used*.json`；不依赖覆盖已存在目标。
  - AC-ESC-006i：逃生请求的响应仍执行响应侧阻断（构造 upstream 响应含阻断内容 → 结果为 `terminated_after_delivery`/502 响应侧既有行为）。
  - AC-ESC-006j：`llmveto verify` 对含 escape 记录的 evidence 链返回 0 且全部链有效；`escape` 不改变 `evidence_version`（仍为 1）。
  - AC-ESC-006k：上游失败后 burn-on-attempt：匹配 grant 的逃生请求转发到不可达/5xx upstream → 请求失败；grant 已消耗（第二次同 body 不再匹配，需重新 allow-once）；evidence 含 `escape`、`findings` 保留、`action_taken` 按上游失败既有语义；不出现"逃生后错误地再次放行同 body"。
  - AC-ESC-006l：`escape.note` 的在场条件：存在未过期但不覆盖的 grant 且逃生启用且 reason 可逃生时出现 `insufficient` 固定文案；存在未过期且覆盖的 grant 但 rename 以非 ENOENT/EEXIST 错误（如 EPERM/EACCES/ENOSPC/EIO）失败时出现 `claim_failed` 固定文案并写 stderr 告警；目录中仅有已过期 grant 时出现 `expired` 固定文案；无 grant、覆盖充分且消费成功、逃生未启用或 reason 不可逃生时缺席；同时存在多类时按 `claim_failed` > `insufficient` > `expired` 只出现一个。测试用注入/伪造 fs 错误覆盖 `claim_failed`。
  - AC-ESC-006m：rename 失败路径：claim 时 source 已被删除/目标已存在（ENOENT/EEXIST）→ 视为未匹配（无 note，继续 502）；权限不足/磁盘或 I/O 等其它错误 → `claim_failed`（502 note + stderr 告警，grant 保留）。两类都不抛未捕获异常、不留下半消费状态；单元测试直接调用消费函数覆盖 `ENOENT` 与伪造 `EPERM`/`EIO` 分支。

### REQ-ESC-007 evidence 可选字段 `escape`

- 描述：`EvidenceRecord` 增加可选字段 `escape: { grant_id, original_reason, waived_rules, waived_reasons, created_at, expires_at, source }`。
  - 键缺席 = 非逃生记录，旧记录/普通记录形状不变；`evidence_version` 保持 1。
  - 链式哈希：与其它字段一样参与 canonical 序列化与 `record_hash` 计算（写入端与 verify 端同源）；篡改任一字端 verify 失败。
  - 校验：`validateEvidence` 在 `escape` 在场时校验：对象；`grant_id`/`source` 非空字符串；`original_reason` 为非空字符串（合法 reason 或 `rule_hit:<id>`）；`created_at`/`expires_at` 为可解析 ISO-8601 字符串；`waived_rules`/`waived_reasons` 为字符串数组；失败消息含 `escape`。
  - 文档：evidence schema 文档/README 记录该字段。
- 验收标准：
  - AC-ESC-007a：旧版（无 `escape`）记录 `verify` 通过；无 escape 的新记录键集合与改动前一致。
  - AC-ESC-007b：含 escape 的记录 write → verify 通过；改动 escape 的任一字段 → verify 失败（hash/chain）。
  - AC-ESC-007c：`validateEvidence` 对 `escape:"x"`、缺 `grant_id`、`waived_rules:[1]`、非法 `created_at` 等返回 ok:false 且错误信息含 `escape`。
  - AC-ESC-007d：`escape` 只在逃生放行记录出现；普通 allowed/blocked 记录不写空对象/`null`。

### REQ-ESC-008 文档与 DSH 契约同批

- 描述：
  - README（中英）：能力表增加"可判断的拦截与临时逃生"；命令表/用法增加 `llmveto allow-once`；502 可判断字段与逃生流程；边界（只 pre-forward、单次、TTL、TTY、本地信任域）。
  - QUICKSTART：从一次 502 到处置的完整步骤（读字段 → 修复 → 或终端运行 `allow-once`）。
  - KNOWN-ISSUES：记录 REQ §3 的各项；并显式写明：mid-stream/响应侧阻断没有逃生路径（只有 `rule_id` 归因，误报仍无路可走，登记为后续）；证据文件轮转/替换后 `--seq` 不跨文件校验（摘要打印 ts+sha 供核对）；`request_body_sha256` 对非法 UTF-8 输入按 `toString("utf8")` 替换后的文本计算（两个不同原始字节序列可能同值）；burn-on-attempt 后上游失败需重新 allow-once，且该失败请求不进入 retry 窗口（`same_body` 维持 false，文案不声称会再次被规则阻断）；claim 与 evidence 写入之间硬崩溃的审计窄窗口（`.used*.json` 为痕迹）；同用户 PTY/直接写文件可绕过 TTY 性质。`hit_sha256` 可离线猜测；内置重试窗口仅进程内；DSH 渲染为后续。
  - CONFIGURATION（如有相关）：`escape-grants` 目录、`LLMVETO_STATE_DIR` 影响；无新增环境变量/配置项除 `escapeGrantDir`（CLI 派生）。
  - CHANGELOG + VERSION 同批更新（生产源码到 main 的 Gate 0 要求）。
  - 一份 502 契约文档（设计文档或 `docs/` 下）：字段表 + 两型示例 + DSH 渲染建议（DSH 侧实现标记 out of scope）。
- 验收标准：
  - AC-ESC-008a：`node scripts/check-readme-parity.mjs` 通过。
  - AC-ESC-008b：`VERSION` 与 `package.json` 版本一致；CHANGELOG 含本 sprint 条目。
  - AC-ESC-008c：README 中英命令数一致且为 12；`npx xp-gate check --all` passed、failed 0。
  - AC-ESC-008d：KNOWN-ISSUES 含本需求 §3 的全部边界条目（可逐条 grep 关键词）。
  - AC-ESC-008e：`npx vitest run` 全绿；`bun run typecheck`、`npx biome check .` 通过；`node scripts/check-orphan-exports.mjs` 通过。

## 5. 关键设计决定（待 R1 评审）

1. 502 详情在**阻断点**构造，诊断开关只控制 JSONL/stderr 落盘；不因默认关闭而丢失可判断性。
2. `hit` 摘要与诊断共用同一 `shared` 实现，前缀按码点比例规则，避免两处漂移。
3. `Finding` 新增可选 `hit` 摘要（内存），**不进入 evidence findings**；`evidence` 只新增顶层可选 `escape`。
4. 归因：policy 导出单一 `isBlockingFinding`/阻断规则集合；gateway 用 policy 的 decision 结果；SSE veto 同样带 rule id。
5. 逃生：grant 文件 + 单次消费（rename 到唯一 `.used*.json` 即原子裁决；burn-on-attempt，上游失败不返还）+ TTL（默认 300s，上限 1800s）+ 只覆盖 pre-forward 的 rule_hit/coverage_gap；`--seq` 可精确定位记录；TTY（且非 CI）+ 精确 `yes` 确认；grant 未覆盖本次阻断时 `escape.note` 提示重新 allow-once。
6. 重试提示：网关进程内有界窗口（1024 条 / 10 分钟），不落盘；`same_body=true` 文案按"可逃生且启用/否则"分型，都含固定短语 `will be blocked again`。
7. 逃生可用性如实反映配置：`escape.available` 与 message/remediation 中的 `allow-once` 只在 `escapeGrantDir` 已配置且 reason 可逃生时为真/出现；未配置时 502 不指向不会被消费的入口。
8. DSH 侧渲染不在本仓库；`message` 自包含 + 502 结构化字段 + 文档契约即交付。

## 6. 风险与待确认

- 本地状态目录同用户可写 → grant 可被伪造：接受并写明（与 policy 配置同信任域）。
- 逃生若被用于真实凭据泄露场景，会在用户明确确认下放行一次；TTL + 单次 + evidence 留痕限制滥用；审计信息可见。
- 覆盖缺口逃生意味着未投影字段的内容不经过扫描直接转发；这是用户明确接受的风险，必须留痕。
- D1（放宽 `isNonSecretText` 允许连续字母 key）**不在本 sprint**；需用户单独签核。
