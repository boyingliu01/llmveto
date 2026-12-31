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

