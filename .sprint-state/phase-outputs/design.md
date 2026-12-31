# 设计：滚动详细诊断日志（coverage_gap 可定位化）

- sprint: sprint-20261222-85
- 状态: DESIGN 终稿（§10/§11 为规范性终稿；§9 为历史决议，冲突处以 §10/§11 为准）
- 关联问题: 2026-12-21/22 三次各 6 连拒，`findings=[]` + `body_capture=metadata_only`，证据无法区分"真凭据在未投影字段"与"判据坐标系缺陷"

## 1. 问题与目标

`shape_partial_coverage` 触发时网关 502，用户只拿到 `coverage_gap` + 通用文案。evidence 有 `reason` 但无 body 快照；opt-in 的 stderr 诊断行只给 12 字符前缀 + scan 序号 + 偏移 + `projection=no`，缺三样决定性信息：

1. **JSON 路径**：命中在 body 的哪个字段（决定误报/真拦截）
2. **rule_id**：是哪条凭据规则命中
3. **可持久化、可轮转、可查询**：stderr 行是一次性的，无法回溯

目标：在保持 opt-in、不写完整凭据、不碰判定逻辑的前提下，输出结构化、脱敏、有界轮转的诊断日志，使下一次 502 可直接定位根因。

## 2. 非目标（明确不做）

- 不削弱/放宽任何检查（含 coverage guard 本身）
- 不改默认值（保持 `LLMVETO_COVERAGE_DIAGNOSTICS=1` 才开启）
- 不引入新运行时依赖（仅 `node:fs` / `node:crypto`）
- 不做 UI 展示、不做自动告警：只落盘 + 保留 stderr 行
- 不记录完整 body 或完整凭据值

## 3. 术语（对齐 CONTEXT.md）

- `诊断记录 (diagnostic record)`：判据命中后落盘的一条脱敏结构化事实，属证据域的可观测扩展，不参与 verdict→action 映射。
- `投影 (projection)`：`扫描单元` 的文本投影，沿用 CONTEXT.md 定义。
- `覆盖缺口 (coverage gap)`：`shape_partial_coverage` reason 的用户可见类型，沿用现有 `rejection-diagnostics.ts`。

## 4. 需求与验收标准

> 本节已按 §10/§11 规范性终稿对齐：无去重、无 tokenizer、每进程独立文件、码点比例前缀；数值单位与取值域显式定义。

### REQ-DIAG-001 诊断开关与默认安全

- 描述：诊断日志沿用 `LLMVETO_COVERAGE_DIAGNOSTICS=1|true` 开关；未开启时零输出、零文件写入、不构造诊断对象、不计算 hash。
- AC-DIAG-001a：关闭态四条可证伪判据全部成立：① 本进程不新建 `gateway.diagnostics*` 文件，且既有诊断文件大小与 mtime 不变；② stderr 总字节增量 0 且不出现 `[llmveto] shape_partial_coverage` / `[llmveto] diagnostics_jsonl_*` 行（关闭态仅不产生诊断日志；502 响应体按既有 fail-closed 语义照常返回，用户可见诊断由响应体承担）；③ `buildDiagnosticRecord` 未被调用；④ 关闭态下诊断路径不调用 `createHash`（开启态计算 `hit_sha256` 的一次 SHA-256 不在此列；evidence 既有的 `request_body_sha256` 计算不受影响）。
- AC-DIAG-001b：开启且 sink 注入时，每次命中产生一条 stderr 行与一条 JSONL 记录（不去重，重发 N 次落 N 条）。

### REQ-DIAG-002 结构化记录字段（脱敏）

- 描述：JSONL 每条记录字段固定如下（共 15 个字段，以下清单即唯一定义），且**不含完整命中串**：
  ```
  ts, request_id, session_id, route(client/provider), reason,
  rule_id, hit_prefix, hit_sha256, hit_len,
  scan_index, offset, json_path, projection_status, projection_chars,
  request_body_sha256
  ```
- 单位约定：`hit_len`、`hit_prefix` 以 Unicode 码点计；`offset`、`projection_chars` 以 UTF-16 码元计（与 JS string 索引一致）。`hit_prefix` 直接对命中串取码点前缀，不用 `offset` 切片。
- 关闭态语义：诊断关闭时不构造记录对象，`request_body_sha256` 字段不存在（不是空值）；记录构造与 hash 均不发生。
- 字段来源：`ts` 为记录构造时刻 ISO-8601 UTC 字符串；`request_id` 为网关请求 ID；`session_id` 与同一请求 evidence 的 `session_id` 同源；`route` = `${client}/${provider_id}`（evidence 的 client 与 provider_id）；`request_body_sha256`：唯一权威计算点为 evidence 写入处的 `sha256Hex(forwarded)`，其中 `forwarded = p.forwardedBody ?? p.bodyText`；shape_partial_coverage 恒为 blocked_before_forward，`p.forwardedBody` 为 undefined，故 `forwarded === p.bodyText`，即客户端原始入站 body 的 UTF-8 字节；诊断通过同一次请求的 evidence 写入参数透传、不重算，开启态记录中该字段恒存在（非缺失、非空），小写 hex 64。
- `projection_status` 来源：`unseenDetail` 中 `projectionMatch(hit, scannedText)` 的返回值；诊断仅在 `found === "no"`（覆盖缺口）时发射，故 shape_partial_coverage 记录中运行期恒为 `"no"`；`literal|escaped|stripped` 为类型保留值，在本需求中不可达（不存在发射它们的路径）；四值联合为前向兼容类型，运行期契约由 AC-DIAG-002h 定义（仅 `"no"` 可达）。
- 字段取值域：
  - `reason`：恒为 `"shape_partial_coverage"`（诊断仅在该 reason 发射）。
  - `rule_id`：命中规则 ID，取自 egress-secret-scan 五条规则（openai-sk / anthropic-sk-ant / github-ghp / aws-akia / pem-private-key）。
  - `projection_status`：`no | literal | escaped | stripped`。
  - `scan_index`：0 基候选文本下标；0 = rawText，1 = `\n`/`\r` 还原文本，2 = 解码变体文本，3 = 解码后 JSON 文本。
  - `offset`：命中串在对应候选文本中的 **UTF-16 码元**起始下标（egress-secret-scan `finding.offsets[0]`，与既有 stderr 行同源）；非负整数；`scan_index ≥ 1` 时为该候选文本内下标（此时 `json_path=null`）。
  - `hit_len`：命中串 Unicode 码点数。
  - `projection_chars`：投影文本长度（`scannedText.length`，UTF-16 码元）。
- 脱敏边界：`hit_prefix` = 前 `prefixLen` 个 Unicode 码点 + `…`（仅当 `prefixLen > 0`）；`prefixLen = min(8, floor(hit_len/3))`；`prefixLen === 0` → 空串。`hit_sha256` = 完整命中串 UTF-8 字节的 SHA-256（小写 hex 64，不做 Unicode 归一化）。
- 规则集实际边界：五条规则的最短命中串为 20 码点（aws-akia = `AKIA` + 16），故 `prefixLen` 实际为 6..8（20→6、23→7、≥24→8），最长前缀 8 码点 + `…`；`hit_len ≤ 2` → 空串的分支为未来更短规则保留。
- 风险声明：`hit_sha256` 无盐，仅用于等值取证（判断是否同一凭据串），不承担保密义务；短/低熵命中串可被离线猜测；写入 KNOWN-ISSUES，不宣称不可反推。
- AC-DIAG-002a：对规则集可能产生的命中串 h（`hit_len ≥ 20` 码点），`JSON.stringify(record)` 中不出现 `JSON.stringify(h)`，且 `hit_prefix !== h`（属性测试）。
- AC-DIAG-002b：`hit_sha256` 对同一命中串稳定、对不同串不同。
- AC-DIAG-002c：`hit_len ≤ 2` → `hit_prefix` 为空串（长度 0，不追加省略号）；`hit_len ≥ 3` → `hit_prefix` 长度为 `min(8, floor(hit_len/3)) + 1`（含 `…`，上限 9）。
- AC-DIAG-002d：记录键集合恰为 REQ-DIAG-002 清单的 15 个字段（无额外、无缺失）；`projection_status` 的联合类型为四值（类型层校验）。
- AC-DIAG-002e：shape_partial_coverage 记录中 `projection_status === "no"` 且 `reason === "shape_partial_coverage"`。
- AC-DIAG-002f：`session_id`、`request_id`、`request_body_sha256` 与同一请求 evidence 的同名字段一致；`route` 无 evidence 同名字段，按 `client + "/" + provider_id` 派生并与 evidence 的 `client` / `provider_id` 一致；`ts` 为诊断构造时刻，不要求与 evidence 的 `ts` 相等。
- AC-DIAG-002g：每次 shape 判定（每次请求进入覆盖检查）只写一条记录（首个未覆盖 finding 的首次偏移，finding.offsets[0]）；同一请求内的多次命中（多个候选文本/多个 finding）不产生多条；同一请求重发 N 次 = N 次独立判定 → N 条（§10.1）。
- AC-DIAG-002h：运行期不变量：诊断开启时任何被发射的 shape 记录 `projection_status` 恒为 `"no"`，不存在发射其他值的代码路径（测试穷举 shape 路径）。
- AC-DIAG-002i：含非 BMP（代理对）字符的命中串：`hit_len` 按 Unicode 码点计、`hit_prefix` 按码点取前缀；`offset`/`projection_chars` 按 UTF-16 码元计；测试断言码点与码元计数差异。

### REQ-DIAG-003 json_path 映射

- 描述：对 `JSON.parse(rawText)` 得到的树递归遍历**字符串值**（不遍历键），按确定性顺序返回第一个解码后内容包含命中串的值的路径。遍历顺序：对当前值，若为对象则按 `Object.keys(obj).sort()` 升序访问各子项；若为数组则按索引升序；对象与数组不混合；"首个匹配"指该确定性遍历顺序下第一个内容含命中串的字符串值。首个匹配即终止。
- 路径序列化格式：根路径为 `""`；对象键匹配 `^[A-Za-z_$][A-Za-z0-9_$]*$` 时以 `.key` 拼接（首段无前导点），否则以 `["<JSON.stringify(key)>"]`（含双引号）拼接；数组元素以 `[i]`（十进制索引）拼接。例：`metadata.note`、`messages[1].content`。
- 键段脱敏：匹配判定只看字符串值，键名不参与匹配、不改变"首个匹配"的选择；路径在匹配确定后构造。若命中串只出现在键名、无任何字符串值命中 → `json_path=null`（键段脱敏不适用）。若命中串同时出现在某字符串值与被遍历的祖先键名中，序列化该路径时含命中串的键段整体替换为 `["<redacted>"]`（保留位置），确保 `JSON.stringify(record)` 不含完整命中串。脱敏只作用于序列化后的路径字符串，不影响匹配判定；路径中所有被序列化的键段（即匹配值的祖先键）都适用该规则，兄弟键不在路径中、不适用；若某真实键名恰为 `<redacted>`，脱敏后与含命中串的键段不可区分（接受的取证歧义，KNOWN-ISSUES 记录）。
- 深度与节点：根值 depth = 0，进入对象/数组的每个子项 depth + 1；`depth > 32` → SKIPPED_DEPTH。每访问一个值（对象/数组/字符串/数字/布尔/null）计 1 节点，上限 10000，每次下钻前检查。路径长度按 Unicode 码点数计，在构造候选子路径后、递归子项前检查，>256 → SKIPPED_PATH_LEN。
- 取值域（互斥三分）：
  - `string`：确定命中路径（仅 `scan_index = 0` 时可能）。
  - `null`：确定无可报告路径——已完整遍历且无字符串值匹配（含键/数字/空白命中、重复键被 `JSON.parse` 丢弃的盲区），或按规范不报告（`scan_index ≥ 1`）。
  - `SKIPPED_*`：未能完成判定——`SKIPPED_SIZE_LIMIT`（rawText UTF-8 字节 > 2,000,000，解析前闸门）、`SKIPPED_PARSE`、`SKIPPED_BUDGET`（节点预算 10000）、`SKIPPED_DEPTH`（深度 >32）、`SKIPPED_PATH_LEN`（路径长度 >256 Unicode 码点）。
- 执行顺序与互斥：先 size 闸门（超限直接 `SKIPPED_SIZE_LIMIT`，不 parse）→ `JSON.parse`（失败 `SKIPPED_PARSE`）→ 遍历（下钻前依次检查 BUDGET → DEPTH → PATH_LEN，命中即短路）。因此 SIZE_LIMIT 与 PARSE 不可能同时成立；遍历中途确定的哨兵即最终值，不被更早条件覆盖。
- 联合取值域：`scan_index = 0` 时 `json_path ∈ {string, null, SKIPPED_*}`；`scan_index ∈ {1,2,3}` 时 `json_path = null`（不进行路径映射，也不报 `SKIPPED_*`）。index 1 由 rawText 展开 `\n`/`\r` 而来，但展开改变了偏移与引号结构，无法回指原始 JSON 树；路径映射只对 index 0（原始 rawText）定义。`offset` 始终为非负整数。
- AC-DIAG-003a：`metadata.note` 中的命中映射为 `metadata.note`。
- AC-DIAG-003b：`messages[1].content` 中的命中映射为 `messages[1].content`。
- AC-DIAG-003c：`scan_index ≥ 1` → `json_path=null`。
- AC-DIAG-003d：非 JSON → `SKIPPED_PARSE`；>2,000,000 字节 → `SKIPPED_SIZE_LIMIT`（不解析）。
- AC-DIAG-003e：确定性键序——相同内容不同键序的 body 产生相同路径。
- AC-DIAG-003f：`null` 与 `SKIPPED_*` 互斥：完整遍历且无匹配 → `null`；遍历未完成（预算/深度/路径长）→ 对应哨兵。
- AC-DIAG-003g：节点预算耗尽 → `SKIPPED_BUDGET`；深度 >32 → `SKIPPED_DEPTH`；路径 >256 码点 → `SKIPPED_PATH_LEN`。
- AC-DIAG-003h：`scan_index ∈ {1,2,3}` 时 `json_path === null` 且不出现 `SKIPPED_*`；`json_path` 为 string 或 `SKIPPED_*` 仅当 `scan_index === 0`。
- AC-DIAG-003i：键含 `.`/`[`/`]`/空串时路径使用 `["..."]` 形式；深度基线 root=0；节点计数含容器与叶子。
- AC-DIAG-003j：命中位于根字符串值（JSON 顶层为字符串）时 `json_path === ""`。
- AC-DIAG-003k：命中串同时出现在某字符串值与祖先键名时，`json_path` 中该键段为 `["<redacted>"]`；`JSON.stringify(record)` 不含 `JSON.stringify(hit)`。
- AC-DIAG-003l：命中串只出现在键名、无字符串值命中时 `json_path === null`。
- AC-DIAG-003m：BUDGET/DEPTH/PATH_LEN 同时满足时按 BUDGET → DEPTH → PATH_LEN 优先级报唯一哨兵（优先 BUDGET）。
- AC-DIAG-003n：路径中每个键段要么原样（不含命中串），要么整体为 `["<redacted>"]`；不存在部分替换。

### REQ-DIAG-004 轮转 JSONL writer

- 描述：每进程独立文件 `<state-dir>/gateway.diagnostics.<pid>.jsonl`；state-dir 与 `gateway.stderr.log` 同目录（默认 `~/.llmveto`，可由 `LLMVETO_STATE_DIR` 覆盖）。归档 `.1/.2/.3`（KEEP=3），`MAX_BYTES = 5MB`（5*1024*1024 UTF-8 字节），无 entryCount。
- 单位：`len(line) = Buffer.byteLength(line,"utf8")`（字节）；`size(current) = statSync.size`（字节）；`MAX_BYTES`（字节）；单条记录上限 2048 同样以 UTF-8 字节计。
- PID 复用：文件首行写 pid-tag（格式 `#pid=<pid>`）；在首次创建/写入当前文件时（懒创建）读取首行：若文件为 0 字节、无 tag、tag 不可解析或 pid ≠ 自身，均视为 alien → 先轮转为归档再新建当前文件，绝不向 alien-tag 文件追加；tag 行计入文件大小与 MAX_BYTES，读取聚合时跳过 `#` 开头的行；同机多实例 PID 不同 → 文件互异；诊断关闭时不读不写诊断文件。并发同 PID 风险：容器重启/PID 复用下两个进程可能同时判定同一 PID 文件；本需求接受该风险（不要求 O_EXCL），表现为该文件可能混入两个进程的记录；写入使用 `fs.appendFileSync`（O_APPEND 语义），单条 ≤2048 字节，不保证跨进程原子性，接受 torn-write 风险，读取端跳过无法解析的行。
- 写前检查：`len(line) > MAX_BYTES` 严格大于才成立；因单条记录 ≤2048 字节，该分支为防御性（未来字段增长/异常记录）：命中时跳过 JSONL、不轮转、不计失败计数、不触发熔断（stderr 仍输出）；等于 MAX_BYTES 时不跳过。否则 `size(current) + len(line) > MAX_BYTES` → 轮转后追加；等于 MAX_BYTES 时不轮转（文件恰好达到上限），下一次写入触发轮转。
- 轮转：KEEP=3；①删 .3 ②.2→.3、.1→.2 ③当前→.1 ④新建当前（0600）；ENOENT 为 no-op；崩溃最坏丢最旧的 1 个归档（步骤①删 .3 后崩溃）。容错：归档不一致（缺 .1、序号断裂、仅有 .3）不报错，缺失步骤 ENOENT 跳过，读取聚合按文件名 glob 排序、不依赖序号连续。
- 全同步 API（无 await）；单条序列化记录以 2048 字节（UTF-8）为写入上限：>2048 → 跳过 JSONL（stderr 仍输出），不轮转、不计失败、不熔断；≤2048 正常写入；每次命中最多 1 次 stat + 1 次 append、无 fsync、无重试；文件 0600；懒创建（仅命中时创建）。
- 陈旧文件：进程退出后保留，不自动清理，KNOWN-ISSUES 写明手动删除；每 PID 最多 4 个文件。
- 失败降级：I/O 失败降级为仅 stderr，且每次失败输出一行 `[llmveto] diagnostics_jsonl_write_failed <op> <errno>`（`<op>` ∈ {stat, append, rename, unlink, read-tag}；`<errno>` 为 Node 错误码字符串，如 ENOSPC / EACCES / EPERM）；连续 3 次失败后输出一行 `[llmveto] diagnostics_jsonl_disabled consecutive_failures=3` 并熔断（后续不再尝试 JSONL，仅 stderr）；成功一次写入则失败计数清零；熔断后不自动恢复，仅进程重启复位。
- AC-DIAG-004a：任何一次写入完成后当前文件大小 ≤ MAX_BYTES（>2048 与 >MAX_BYTES 分支不写入当前文件）。
- AC-DIAG-004b：轮转后归档序号连续、数量 ≤ KEEP。
- AC-DIAG-004c：I/O 失败降级为仅 stderr，网关不崩溃；连续 3 次失败熔断；成功写入清零计数；熔断后仅进程重启复位。
- AC-DIAG-004d：pid-tag 复用场景：当前文件 pid-tag ≠ 自身 → 先轮转再新建，不追加。
- AC-DIAG-004e：文件位于 state dir（与 gateway.stderr.log 同目录），权限 0600。
- AC-DIAG-004f：每次 JSONL 写失败 stderr 出现 `[llmveto] diagnostics_jsonl_write_failed` 行；第 3 次连续失败后出现 `[llmveto] diagnostics_jsonl_disabled consecutive_failures=3` 行。
- AC-DIAG-004g：归档不一致的目录上写入/轮转不崩溃，glob 仍能读到全部诊断文件。
- AC-DIAG-004h：诊断写入路径不调用 fsync、无重试；其失败不改变 502 响应。
- AC-DIAG-004i：单条序列化 JSONL 记录 > 2048 字节（UTF-8）时跳过 JSONL 且 stderr 仍输出、不轮转、不计失败、不熔断；≤2048 时写入。
- AC-DIAG-004j：`len(line) == MAX_BYTES` 不触发超长跳过（走 size 检查）；`len(line) > MAX_BYTES` 跳过且不轮转、不计失败、不熔断。
- AC-DIAG-004k：读取端跳过 `#` 开头行与无法解析的行（torn-write 容错）；本需求不实现读取器，QUICKSTART 记录手工查看方式。

### REQ-DIAG-005 接线

- 描述：诊断 sink 从 CLI 配置传入 core → outcome → diagnostic，替换 `console.error(renderCoverageDiagnostic(...))` 为「stderr 行 + JSONL 记录」。`diagnostic()` 的 sink 为必填参数（TypeScript 编译期拦截未传 sink 的调用点）。stderr 行保持既有 `renderCoverageDiagnostic` 格式：`[llmveto] shape_partial_coverage <direction>/scan#<scanIndex>@<offset> hit=<prefix> projection=<found> projectionChars=<n>`，其中 `hit` 前缀按 REQ-DIAG-002 同一比例规则（改 `clip()`）。不去重；`request_body_sha256` 仅作关联字段。
- 性能边界：同步写只发生在 `shape_partial_coverage` 命中且诊断开启的异常路径（502 路径，罕见）；正常放行流量不触发任何诊断 I/O。同步 CPU 成本上界：诊断路径单请求最多一次 `JSON.parse`（2,000,000 字节预闸门）+ 10,000 节点遍历 + 1 次 ≤2048 字节 append；不设墙钟超时（同步系统调用不可超时）；同步 I/O 残余风险（磁盘争用/网络文件系统）接受并记录于 KNOWN-ISSUES；如需硬超时须改异步 writer，超出本需求范围。
- AC-DIAG-005a：同一 `request_body_sha256` 连续命中每次写一条 JSONL（stderr 行逐次输出）。
- AC-DIAG-005b：sink 为必填参数（tsc 拦截未传 sink 的调用点）；单测注入 spy sink 断言真实 shape 路径写入一条记录。
- AC-DIAG-005c：502 响应体不含 `rule_id`（shape 测试）。
- AC-DIAG-005d：stderr 行格式与既有 `renderCoverageDiagnostic` 一致（含 hit 前缀按比例规则）。
- AC-DIAG-005e：无 shape 命中的请求不调用诊断 writer，不新建也不追加诊断文件（既有文件大小/mtime 不变）。
- AC-DIAG-005f：诊断开启的 502 路径同步工作量受 size/node 上限约束，不产生额外异步任务；残余 CPU 放大在 KNOWN-ISSUES 登记。

### REQ-DIAG-006 文档同批

- 描述：README（能力表）、KNOWN-ISSUES（边界：opt-in、脱敏、轮转、每进程文件、不落完整凭据、hit_sha256 可离线猜测、陈旧文件手动清理、重复键盲区）、QUICKSTART（如何开启与查看：glob + mtime 排序）、CHANGELOG、VERSION 同批更新；中英 README 用 `check-readme-parity` 校验。
- AC-DIAG-006a：`node scripts/check-readme-parity.mjs` 通过。
- AC-DIAG-006b：VERSION 与 package.json 一致。

## 5. 架构设计

### 5.1 数据流

```
请求到达 → 协议识别 → coverageShape()
  → unseenSecret() → firstUnseenFinding() 拿到 {offset, hit, found, rule_id}
  → diagnostic():
       ├─ console.error(renderCoverageDiagnostic(...))   [保留现有行]
       └─ diagnosticLog.append(record)                    [新增]
            → JSONL writer（脱敏 + hash + 每进程轮转）
```

### 5.2 模块划分

| 文件 | 职责 |
|---|---|
| `src/gateway/coverage-diagnostics.ts` | 扩展 `renderCoverageDiagnostic` 参数；新增 `buildDiagnosticRecord()`（脱敏 + hash）与 `renderDiagnosticJsonLine()` |
| `src/gateway/diagnostic-log.ts`（新） | 轮转 JSONL writer：`append(record)`、`rotateIfNeeded()`；每进程独立文件、全同步 API |
| `src/gateway/protocols/outcome.ts` | `UnseenFinding` 增加 `rule_id`；`diagnostic()` 改走 sink；新增 json_path 内容匹配函数（递归遍历字符串值 + 哨兵） |
| `src/cli/index.ts` | 配置构建处传入 `diagnosticLog` 实例；stderr 行为不变 |

### 5.3 关键约束

- `coverage-diagnostics.ts` 保持纯函数（`buildDiagnosticRecord` 不读时钟/文件；ts 与 request_id 由调用方注入）。
- 轮转 writer 的 I/O 失败必须吞掉并降级，不进入判定路径。
- 每进程独立文件，无共享文件 → 无跨进程锁。
- 不改 `MANAGED_ROUTE_KEYS`、不改 `shapeVerdict` 判定、不改 `coverageReason`。

## 6. 测试策略（TDD）

- 单元：`tests/unit/gateway/coverage-diagnostics.test.ts` 扩充（脱敏、hash、record 字段）；`tests/unit/gateway/diagnostic-log.test.ts` 新增（轮转、超长行、失败降级、0600）；`tests/unit/gateway/protocols/outcome.test.ts` 扩充（rule_id 传递、json_path 内容匹配与哨兵）。
- 集成：`tests/integration/` 真实起网关发一次 coverage_gap 请求，断言 JSONL 落盘一条、字段正确、不含完整凭据。
- 属性：任意 body 不泄漏完整命中串。
- 架构边界：断言 diagnostic-log 不引入异步写 API。

## 7. 风险与取舍

- **路径映射局限**：只报首个匹配路径；重复键被 JSON.parse 丢弃；仅遍历字符串值。均文档写明。
- **凭据前缀落盘**：码点比例前缀（≤33%）仍泄露部分 key；项目已接受此风险（opt-in + 脱敏边界写明）。
- **轮转删除历史**：KEEP=3 会丢旧日志；陈旧进程文件不自动清理，文档写明。
- **hit_sha256 可离线猜测**：短串可被枚举；仅用于等值取证，不承担保密义务。

## 8. 回归与验证

- `bun run typecheck` / `npx biome check .` / `npx vitest run` / `node scripts/check-orphan-exports.mjs` / `node scripts/check-readme-parity.mjs` / `npx xp-gate check --all`
- 真实复现：本地起网关（诊断开）→ 发 metadata 凭据请求 → 断言 502 + JSONL 一条 + 字段完整。

## 9. 历史决议表（回应早期 delphi 阻塞项；已被 §10/§11 取代，冲突处以 §10/§11 为准）

R1/R2 两轮评审收敛到同一组未定义契约，逐条定稿如下。**注：本节为历史记录，§10/§11 为规范性终稿并已取代本节冲突项（去重、entryCount、tokenizer、12 字符前缀）。**

| ID | 阻塞项 | 定稿决议 |
|---|---|---|
| AR-01 | 哈希/前缀语义 | `hit_sha256` = 对**完整命中串**的 UTF-8 字节做 SHA-256，小写 hex 64 字符；输入**仅**命中串，不含 rule_id/offset/found（防反推）。`hit_prefix` = 命中串前 12 个码点 + `…`（仅当 `hit_len > 12`）；**`hit_len ≤ 12` 时前缀置空串**，从而属性测试"序列化不含完整命中串"对短串也成立。`hit_len` = Unicode 码点数。 |
| AR-02 | 去重键 | 键 = 网关已算的 `request_body_sha256`（evidence 同源，仅覆盖 body 字节，不含 headers/route）。生成点：诊断上下文从 evidence 计算处取得并透传，不重算。状态：进程内 `Set<string>`，容量上限 **1000**，FIFO 淘汰；**不持久化**，进程重启即清空（文档写明）。去重**只抑制 JSONL 写入**，stderr 行每次都输出。 |
| AR-03 | 轮转 | **写前检查**：若 `currentSize + lineBytes > MAX_BYTES` 或 `entryCount ≥ MAX_ENTRIES` 则先轮转再写，保证当前文件恒 ≤ MAX_BYTES。归档命名 `gateway.diagnostics.1.jsonl`（1=最新）…`.N`。轮转顺序：先删 `.KEEP+1` 及更旧 → `.K-1`…`.1` 依次后移一位 → 当前文件 rename 为 `.1` → open 新当前文件。`entryCount` 为进程内计数器，启动时按当前文件行数初始化。单写者不变式：state dir 由单一 daemon 进程独占，无并发写，故不加锁（文档写明）。 |
| AR-04 | json_path 边界 | 规范：`scan_index > 0` → `json_path=null`（不可靠，不硬凑）。`scan_index === 0` 且 body 非 JSON → null。tokenizer 按字符串 token 的 `[start,end)` 判断命中偏移归属，返回该 token 的路径；偏移落在转义序列/多字节字符内部仍归属其所在字符串 token。深度上限 32、路径长度上限 256 字符，超出 → null。任何解析失败 → null，不抛错。 |
| AR-05 | 零开销可证伪 | 关闭时判据：① 不创建 `gateway.diagnostics*.jsonl` 任何文件；② stderr 不因此增加任何字节；③ `buildDiagnosticRecord` 未被调用（spy 断言）；④ 未调用 `createHash`（mock 断言）。负向测试断言全部四条。 |
| FC-01 | 去重 vs ts/逐次 | 不冲突：被去重的后续请求**不写 JSONL**，故不存在"第二条 ts"；`ts`/`request_id` 取首次落盘记录。stderr 行逐次输出保持既有行为。 |
| FC-02 | 零开销歧义 | 精确定义见 AR-05 四条，覆盖文件/字节/函数/哈希四个可观测面，不含"配置解析是否分配"等不可测项。 |
| FC-03 | 轮转竞态 | 单写者不变式（AR-03）消除竞态；集成测试断言顺序轮转后归档序号连续、无半写文件。 |
| 短串前缀 | 属性测试矛盾 | 由 AR-01 的"`hit_len ≤ 12` 前缀置空"消解。 |
| 设计 AR-02 | sink 未注入行为 | `diagnosticLog` 为构造期可选注入；库调用方/未注入时用 **no-op sink**，stderr 行仍输出（既有行为不变）。契约：CLI 注入真实 writer，其余默认 no-op。 |
| 设计 AR-03 | 去重跨轮转 | 去重集合是进程内全局；跨轮转文件仍生效（同一 sha256 只落一次）。文档写明"重启后去重记忆清空，可能重复落盘一条"为已知边界。 |
| 设计 AR-04 | 轮转中途 I/O 失败 | 原子性顺序按 AR-03：删除→后移→rename→open 新文件。若 open 新文件失败，吞掉错误、后续写入降级为仅 stderr，不回滚已轮转文件（归档完整，当前文件可能短暂缺失下一批写入）。 |
| 设计 AR-05 | tokenizer 转义处理 | 见 AR-04；"确定"的标准 = 命中偏移落入某个字符串 token 的字节区间且 body 为合法 JSON。 |
| 设计 AR-06 | 测试缺项 | 补：轮转后旧归档不含完整凭据；KEEP=3 丢弃显式测试；属性生成器覆盖超长(>12)/多字节/二进制转义串。 |
| 设计 FC-01 | 纯函数性 | `buildDiagnosticRecord` 纯函数性 = 仅依赖入参（hit/rule_id/offset/found/ts/request_id），hash 用入参命中串，不读时钟/文件/全局；可验证。 |
| 设计 FC-02 | hash 性能 | `shape_partial_coverage` 是 fail-closed 的 502 异常路径，非稳态流量；hash 仅在此路径且诊断开启时发生。无采样需求，文档写明触发上界。 |
| 设计 FC-03 | 集成断言 | 集成测试显式断言字段级脱敏（含短串前缀为空）、去重后内容不变量、轮转后归档内容。 |

## 10. 终稿简化（第三轮评审后：删复杂度而非加补丁）

第三轮评审的 20+ 项阻塞中，多数源自三个自找的复杂度源。整段砍掉，用更简单的机制替代——以下为**规范性终稿**，与第 9 表冲突处以本节为准。

### 10.1 取消去重（消除 AR-01/TC-02/FC-01 及去重键全部争议）

- **不按 `request_body_sha256` 去重**。每次命中写一条 JSONL；DSH 的 6 次重发产生 6 条，这是**可接受且更诚实**的：日志有界轮转，重复条目不损害诊断，反而保留"重试了几次"的事实。
- `request_body_sha256` 仍作为**关联字段**写入记录（便于 grep），但不参与任何抑制。
- 于是 REQ-001 的"每次命中一条 JSONL"字面成立，无"第二 ts"冲突、无复合键争议、无部署边界问题。

### 10.2 json_path 改为"按字符串值内容匹配"，取消 offset tokenizer（消除 TC-01/TC-03/AR-04）

- 不写 token 化 offset 映射器。改为：对 `JSON.parse(rawText)` 得到的树递归遍历，**只遍历字符串值**（不遍历键），返回第一个其**解码后内容包含命中串**的值的路径。
- **确定性遍历顺序**：对象键用 `Object.keys(obj).sort()`（默认 UTF-16 码元字典序，显式排序**覆盖** JS 对整数键的隐式数值优先顺序，且不受引擎版本影响）；数组按**数值索引升序**（`for i=0..n-1`），不复用 `Object.keys().sort()`。相同内容不同键序的 body 产生相同 `json_path`，可复现。
- **解析前尺寸闸门**：仅当 `Buffer.byteLength(rawText, 'utf8') ≤ 2_000_000` 时才 `JSON.parse`；超过 → `json_path="SKIPPED_SIZE_LIMIT"`（独立哨兵，区别"未找到"的 null），不解析、不遍历。
- **节点访问预算**：遍历最多访问 10000 个节点；耗尽仍无匹配 → `json_path="SKIPPED_BUDGET"`（独立哨兵）。
- **深度/路径/解析失败哨兵**：深度 >32 → `SKIPPED_DEPTH`；路径长度 >256 → `SKIPPED_PATH_LEN`；`JSON.parse` 失败 → `SKIPPED_PARSE`。三者均为独立哨兵，不与"确定非命中"的 null 混同。
- **哨兵优先级（全序）**：多条件同时成立时按 `SKIPPED_PARSE → SKIPPED_SIZE_LIMIT → SKIPPED_BUDGET → SKIPPED_DEPTH → SKIPPED_PATH_LEN` 唯一判定（先解析成功才有后续；解析失败直接 PARSE）。节点计数：仅计容器与叶子的访问次数，每次下钻前检查，超限返回 BUDGET。哨兵确定、可复现。
- `json_path` 取值域：`string` 路径（确定命中）| `null`（确定非命中：无存活字符串值匹配；含键/空白/数字命中，及重复键被 JSON.parse 丢弃的盲区）| `SKIPPED_*`（跳过/不可报告类，可诊断）。**重复键盲区**（JSON.parse 保留最后一个同名键）文档写明为已知局限。
- `scan_index ≥ 1` → `json_path=null`（规范，不硬凑）；scan#0 字面命中时解码值必包含它 → 正确映射。多字段命中只报第一个（已知局限）。
- 遍历在首个匹配处终止（同内容重复值按索引升序取第一个）；**只给首个路径是已知局限**（多个字段含同一命中串时只报其一），文档写明为可接受风险；若需可加 `match_count` 字段（非本轮必需）。仅发生在 `shape_partial_coverage`（fail-closed 502 异常路径）且诊断开启时，非稳态流量。

### 10.3 诊断日志写入（每进程独立文件，架构上消除共享竞争）

- **每进程独立文件（架构决策）**：当前文件 `gateway.diagnostics.<pid>.jsonl`，归档 `gateway.diagnostics.<pid>.1/.2/.3.jsonl`（KEEP=3）。每个进程只写自己的文件，无共享文件 → 无跨进程写入竞争，从架构上消除锁、PID 复用、原子夺锁、判活、超时降级、stat-then-append 竞态等整类问题，不再依赖端口绑定=单写者的论证。
- **文件懒创建**：仅当 `shape_partial_coverage` 命中才创建文件（502 异常路径，罕见）；未命中不产生任何文件（与关闭态判据一致）。
- **陈旧文件**：进程退出后其文件保留（每 PID 最多 4 个，靠轮转）；不做自动清理（避免清理自身的竞争），KNOWN-ISSUES 写明用户可手动删除。因文件懒创建且 502 罕见，PID 累积速度极低。
- **读取聚合**：诊断时 glob `gateway.diagnostics.*.jsonl`，按 mtime 排序；QUICKSTART 写明查看命令。
- **只看字节数**：`MAX_BYTES = 5MB`，无 entryCount。
- **检查谓词**：`len(line) > MAX_BYTES` 先判断 → 跳过 JSONL（stderr 仍输出 + 计数），先于轮转谓词；否则 `size(current) + len(line) > MAX_BYTES` → 先轮转再追加。`len(line)` 用 `Buffer.byteLength(line,"utf8")`、`size(current)` 用 `statSync.size`（同为 UTF-8 字节）。对应测试：近满+亚5MB长行（轮转追加）、近满+超长行（跳过）、空+超长行（跳过）。
- **串行化**：全同步 API（statSync/renameSync/appendFileSync），单线程事件循环无 await 断点，check→rotate→append 天然串行。
- **轮转步骤（KEEP=3，归档 `.1/.2/.3`）**：①删.3 ②.2→.3、.1→.2 ③当前→.1 ④新建当前(0600)。每步 rm/rename 以 ENOENT 为 no-op；启动时对本进程文件做容错恢复。崩溃在①后④前最坏丢两个最旧归档（文档写明）。
- **原子性**：单文件内 rename 原子、O_APPEND 追加原子；无跨进程共享，故无需文件锁。
- **不变量**：当前文件在每次完成写入后 ≤ MAX_BYTES（超长行跳过为显式例外）。记录字段均定长，正常 < 1KB。
- **I/O 失败降级**：写入失败吞掉并降级为仅 stderr；连续 3 次失败后熔断（进程重启复位），避免每请求刷 stderr。

### 10.4 脱敏前缀统一按码点比例（消除 12→13 悬崖 / 短串泄露）

- `prefixLen = min(8, floor(hit_len / 3))`；`prefixLen === 0` → 前缀为空串；否则取前 `prefixLen` 个**码点**（`Array.from(hit)`）+ `…`。
- 保证任何长度下落盘前缀 ≤ 命中串的 ~33%，不存在"13 字符泄露 92%"的悬崖。
- `hit_sha256` = `TextEncoder` 取完整命中串 UTF-8 字节做 SHA-256，小写 hex 64；不做 Unicode 归一化（输入原样，确定性）。
- **相关性字段**：`hit_sha256` 只是"凭据串指纹"，跨请求会碰撞，**不作为关联键**；关联用 `request_body_sha256 + scan_index + offset`（同 body 同命中点稳定），可区分不同请求与同 body 内多个命中。
- 同一比例规则用于 stderr 行与 JSONL 记录（改 `clip()`，同步更新既有测试）。

### 10.5 三态可证伪（消除 off / no-op-sink 混淆）

| 状态 | stderr | JSONL | 文件/哈希 |
|---|---|---|---|
| 诊断关闭（默认） | 零新增字节 | 不创建 | 无文件、无 hash、无 record 构造 |
| 诊断开、sink 未注入（库调用方） | 输出诊断行（既有行为） | 不写 | 无文件 |
| 诊断开、sink 已注入（CLI） | 输出诊断行 | 写一条 | 文件 + hash |

四条可证伪判据只针对**第一行（关闭态）**；第二行是独立状态，不与"零开销"混淆。

### 10.6 其余 minor 定稿

- 文件权限：JSONL 与归档以 `0600` 创建（`openSync(path, 'a', 0o600)`）。
- 保留期：无 TTL；轮转 KEEP=3 是唯一保留策略，文档写明。
- 写失败降级后熔断：同一进程内连续 3 次 I/O 失败后关闭 JSONL 写入（仅 stderr），避免每请求刷 stderr。
- 熔断复位：进程重启复位（不自动恢复）。
- 测试补：键token命中→null、非JSON→SKIPPED_PARSE、scan≥1→null、确定性键序、字节闸门→SKIPPED_SIZE_LIMIT、节点预算→SKIPPED_BUDGET、深度/路径→SKIPPED_DEPTH/LEN、多字节/代理对前缀按码点、检查谓词三分支、崩溃顺序归档不丢、0600 权限。

## 11. 规格精度补充（回应第十轮评审）

- **哨兵链语义**：SKIPPED_* 列表是报告优先级（tie-break），不是执行顺序。执行顺序固定为：先 Buffer.byteLength(rawText,"utf8") > 2MB 闸门（pre-parse，超限直接 SKIPPED_SIZE_LIMIT，绝不先 JSON.parse 大 body）；再 JSON.parse（失败 SKIPPED_PARSE）；再遍历（下钻前检查节点数→SKIPPED_BUDGET、深度→SKIPPED_DEPTH、路径长→SKIPPED_PATH_LEN，命中即短路终止）。多条件同时命中时按 §10.2 全序报告。
- **offset / scan_index 单位**：offset = 命中串在对应候选文本中的 UTF-16 码元起始下标（egress-secret-scan `finding.offsets[0]`，与既有 stderr 行同源；非 UTF-8 字节偏移）；scan_index 为 0 基候选文本下标（0=rawText，1=
/ 还原，2=解码变体，3=解码后 JSON 文本）。`scan_index ≥ 1` 时 `json_path=null`。budget/depth 中止时 offset 不随中止改变。
- **size(current) freshness**：每次 append 前 fstatSync 取 size（不缓存、不依赖懒创建时的计数）。陈旧文件与 PID 复用：文件首行写 pid-tag；若启动时发现当前文件非空且 pid-tag ≠ 自身（PID 被复用），先将其轮转为 archived 再新建当前文件，绝不向带 alien tag 的文件追加。
- **崩溃恢复算法（明确）**：启动时对本进程命名空间的文件重放：①扫描 .1/.2/.3/current 存在性；②对缺失的归档位用 ENOENT-no-op 语义补齐（rename 链可重放）；③若 current 缺失则新建空文件；④归档数>3 时删最旧。每步幂等，重放收敛到"归档≤3、最新在.1、current 存在"。崩溃最坏丢两个最旧归档，文档写明。
- **hit_sha256 目的与风险**：无盐 SHA-256 对短命中串可离线猜测，故 hit_sha256 仅用于等值命中取证（判断"是否同一凭据串在多请求出现"），不承担保密义务；前缀同理已按码点比例收紧。不宣称不可反推。
- **rule_id 序列化边界**：UnseenFinding（含 rule_id）是内部类型，其唯一序列化出口是诊断 JSONL；任何 HTTP response/wire 边界不得序列化 UnseenFinding。由类型不透明（不导出到 response 层）+ shape 测试（断言 502 响应体不含 rule_id 字段）保证，形状冻结范围外新增字段不进入响应。
- **FC-01 不变式化**：check→rotate→append 的原子性当前由"全同步 API 无 await 断点"保证；以架构边界测试断言 diagnostic-log 不引入异步写 API（fs.promises/createWriteStream），防止未来引入 await 破坏串行化。
