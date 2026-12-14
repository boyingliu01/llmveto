// @no-test-required: 测试专用的 Markdown 子集解析，由 backlog-integrity.test.ts 覆盖

/**
 * 登记处校验用的 Markdown 子集解析（2026-12-14 从 backlog-integrity.test.ts 抽出）。
 *
 * 抽出的理由有两层：
 *  1. 这是完整的"切表 / 认围栏 / 提取 ID"逻辑，与断言无关，放在测试文件里只是历史顺序；
 *  2. **lizard 的 TS span 解析会把相邻函数的分支累加进前一个函数**（上游 #544 同族），
 *     1495 行的文件里一个 `idColumn` 能被报成 CCN 6 而它实际只有 2 个分支。
 *     把工具函数移出大文件，测量这才如实反映代码。
 */

export const ID_TOKEN = /^(?:R[A-Za-z0-9]*|PWR[0-9])-[A-Za-z0-9-]+$/;

/**
 * ID 表里首格刻意**不写**规范 ID 的说明行（按整格全文匹配）。它就是登记处头部「三种计数的定义体」① 里
 * 那句"ID 格写成非 ID 的说明行"，也是差值算式中被减去的 `无 ID 行数`。
 * 新增这类行必须同批把整格文案登记进来 —— 与下调棘轮同型：刻意、进 diff、走查可见。每条又都被下面的
 * "白名单不自腐"断言要求仍能在文件里找到，所以删那行时漏删条目同样会红。
 * **扩写标准**（`R11R9-C-m1` 成文，防止本数组变成万能豁免口）：仅当登记处新增一行**刻意不带** `R…-…` ID 的
 * 说明行时才可加条目，且必须同批把它数进头部「三种计数的定义体」差值算式里的"无 ID 行数"——下面的
 * 长度对齐断言要求本数组长度恒等于实测无 ID 行数，所以"只想放行一条异形行"而没造出真无 ID 行，会直接红。
 */
export const IDLESS_ROW_CELLS = ["（并入 R8-B-M1）"] as const;

/**
 * 拆一行表格。**转义 `\|` 不作分隔符**（R10R1-C-m1：旧实现裸 `split("|")`，一旦某格文案含 `\|`
 * 即凭空多出一格 → 格数断言假红）；行尾 `\|` 也不当收尾分隔符裁掉。
 */
export function splitRow(line: string): string[] {
  const s = stripOuterPipes(line.trim());
  const cells: string[] = [];
  let cur = "";
  let i = 0;
  while (i < s.length) {
    const step = consume(charAt(s, i), s, i, cur);
    cur = step.cur;
    if (step.cell !== undefined) cells.push(step.cell);
    i += step.advance;
  }
  cells.push(cur.trim());
  return cells;
}

/** 消费一个字符后的状态：新的累积串、可能的完整单元格、以及前进多少个字符。 */
interface Step {
  readonly cur: string;
  readonly cell?: string;
  readonly advance: number;
}

/**
 * 处理一个字符。
 *
 * 两种"消费两个字符"的情形：转义竖线（`\|`）作为内容，以及真正的分隔竖线（切出单元格）。
 */
function consume(ch: string, s: string, i: number, cur: string): Step {
  if (isEscapedPipe(ch, s, i)) return { cur: cur + "|", advance: 2 };
  if (ch === "|") return { cur: "", cell: cur.trim(), advance: 1 };
  return { cur: cur + ch, advance: 1 };
}

/** 越界返回空串（循环边界已保证不越界，这里只是让类型收敛）。 */
function charAt(s: string, i: number): string {
  const ch = s[i];
  return ch === undefined ? "" : ch;
}

function isEscapedPipe(ch: string, s: string, i: number): boolean {
  return ch === "\\" && s[i + 1] === "|";
}
export interface MarkdownTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/**
 * 以 `|` 起首却不以 `|` 收尾的行 —— GFM 表格行必须单行，末格**内部**换行会把该行从中截断。
 * 围栏内不判（示例文本里的竖排行不归表格解析管，与 `parseTables` 同一口径）。
 * 本条存在的理由见 `R11R7-SR-2`：这类截断恰好在"格数与表头一致"断言的盲区里（截断点之后的格还留着，
 * 前半仍解析成满格数），所以它需要一条独立的、按**行**而非按**格**判的断言。
 * **本条的边界**（`R11R8-B-m3` / `C-M1` 成文，勿把"能红"读成"全覆盖"）：只拦"以 `|` 起首却不以 `|` 收尾"
 * 这一类；一行被拆成两行**且两行都以 `|` 收尾**时本条为绿，那类破坏改由首格形状断言（身份维）与行数**恒等**
 * 断言（数量维）拦，三条互不冗余、共同残余见各自 `it` 内注释。
 */
/** 去掉首尾的表格竖线；末尾若是转义竖线（`\|`）则保留。 */
export function stripOuterPipes(trimmed: string): string {
  return trimTrailingPipe(startsWithPipeRemoved(trimmed));
}

export function startsWithPipeRemoved(s: string): string {
  return s.startsWith("|") ? s.slice(1) : s;
}

/** 去掉末尾竖线；末尾是转义竖线（`\|`）时保留——那是单元格内容，不是表格边界。 */
export function trimTrailingPipe(s: string): string {
  if (!s.endsWith("|") || s.endsWith("\\|")) return s;
  return s.slice(0, -1);
}
export type Fence = { readonly ch: string; readonly len: number } | null;
export type FenceStep = { readonly kind: "consumed"; readonly fence: Fence } | { readonly kind: "code" };

/**
 * 围栏状态机的一次推进。
 *
 * `consumed` 表示这一行属于围栏（开启/闭合/围栏内内容），调用方跳过它；
 * `code` 表示这是普通 Markdown 正文，应照常检查。
 */
export function advanceFence(fence: Fence, line: string): FenceStep {
  if (fence === null) return openOrCode(fenceMarker(line, "open"));
  return { kind: "consumed", fence: closeIfMatched(fence, line) };
}

/** 闭合成功返回 null（离开围栏），否则保持原围栏。 */
export function closeIfMatched(fence: NonNullable<Fence>, line: string): Fence {
  return closesFence(fence, fenceMarker(line, "close")) ? null : fence;
}

/** 不在围栏内时：看到标记就开启，否则是普通正文。 */
export function openOrCode(marker: string | null): FenceStep {
  if (marker === null) return { kind: "code" };
  return { kind: "consumed", fence: fenceOf(marker) };
}

export function fenceOf(marker: string): NonNullable<Fence> {
  return { ch: marker[0] ?? "`", len: marker.length };
}
/** 闭合围栏要求同字符且长度不短于开启标记（GFM 规则）。 */
export function closesFence(fence: Fence, marker: string | null): boolean {
  if (fence === null || marker === null) return false;
  return marker[0] === fence.ch && marker.length >= fence.len;
}

export function unterminatedTableLines(md: string): string[] {
  const st: UnterminatedState = { bad: [], fence: null };
  for (const [i, line] of md.split(/\r?\n/).entries()) applyUnterminatedLine(st, line, i);
  return st.bad;
}

interface UnterminatedState {
  readonly bad: string[];
  fence: Fence | null;
}

/** 围栏内的行一律跳过（那里的 `|` 不是表格）；其余行检查表格行是否有闭合竖线。 */
function applyUnterminatedLine(st: UnterminatedState, line: string, index: number): void {
  const step = advanceFence(st.fence, line);
  if (step.kind === "consumed") {
    st.fence = step.fence;
    return;
  }
  const t = line.trim();
  if (isUnterminatedRow(t)) st.bad.push(`${String(index + 1)}: ${t.slice(0, 40)}`);
}

/** 以竖线开头却没有以竖线结尾的表格行。 */
function isUnterminatedRow(t: string): boolean {
  return t.startsWith("|") && !t.endsWith("|");
}

/**
 * 取一行的围栏标记（` ``` ` / `~~~` 前缀），按 GFM 判该行的**角色**（开启 or 闭合），不匹配返回 null。
 * 两条 GFM 规则是 R10R2 inFence 的欠账、R10R3 收口（A-m2 / B-m1 / B-m2）：
 *   - 缩进 >3 空格（tab 记 4）的 ` ``` ` 行是**缩进代码内容**，既不开启围栏也不闭合它；
 *   - 闭合行**不得带 info string** —— ` ```ts ` 在 GFM 里只是围栏内的一行文本，把它当闭合会让其后的
 *     示例表格变成幻影表（多认表 = 有害方向，正是 R10R2-A-m1 要堵的类）。
 */
export function fenceMarker(raw: string, role: "open" | "close"): string | null {
  const marker = parseMarker(raw);
  if (marker === null) return null;
  return mayClose(raw, role, marker);
}

/** 判断该行能否作为指定角色使用，能则原样返回 marker。 */
function mayClose(raw: string, role: "open" | "close", marker: string): string | null {
  if (role === "open") return marker;
  return isUniform(raw.trim()) ? marker : null;
}

/** 缩进合规且以 3+ 个反引号/波浪号开头时取出 marker。 */
export function parseMarker(raw: string): string | null {
  if (!hasFenceIndent(raw)) return null;
  const m = /^(`{3,}|~{3,})/.exec(raw.trim());
  return m === null ? null : m[0];
}/** 缩进 >3 空格（tab 记 4）的行是缩进代码内容，不开启也不闭合围栏。 */
export function hasFenceIndent(raw: string): boolean {
  const lead = /^[ \t]*/.exec(raw)?.[0] ?? "";
  return lead.replace(/\t/g, "    ").length <= 3;
}

/** 整行必须全为同一字符（带 info string 或混合字符都不算闭合行）。 */
export function isUniform(trimmed: string): boolean {
  return new Set(trimmed).size === 1;
}
/**
 * 按块解析 markdown 表格：连续 `|` 开头行构成一块，且第二行必须是全 `-`/`:` 分隔线，否则不视为表格
 * （正文里以 `|` 起始的引用行、ASCII 竖排段都不入表）。**代码围栏内的 `|` 行一律不入表**
 * （R10R2-A-m1/R10R2-B-1：文档示例表格会虚增棘轮行数——幻影行可掩护真实行被删，还会把缺「状态」列的
 * 示例表变成假红源）。围栏按 GFM：开启/闭合行的缩进均限 ≤3 空格（tab 记 4），闭合行须为同字符、
 * 不小于开启长度的**纯**标记串（带 info string 的行按 GFM 只是内容，R10R3-A-m2/B-m1/B-m2 收口）。
 */
export function parseTables(md: string): MarkdownTable[] {
  const st: ParseState = { tables: [], block: [], fence: null };
  for (const line of md.split(/\r?\n/)) applyTableLine(st, line);
  closeBlock(st);
  return st.tables;
}

/** 逐行解析的累加状态：已完成的表、当前表格块、当前围栏。 */
interface ParseState {
  readonly tables: MarkdownTable[];
  block: string[];
  fence: Fence | null;
}

/**
 * 一行 Markdown 对解析状态的影响。
 *
 * 三类行：围栏（开启/闭合/围栏内）一律先收尾当前块——围栏里的 `|` 不是表格；
 * 表格行累积；其它行收尾当前块。
 */
function applyTableLine(st: ParseState, line: string): void {
  const marker = fenceMarker(line, fenceRole(st.fence));
  if (st.fence !== null) {
    st.fence = closesFence(st.fence, marker) ? null : st.fence;
    closeBlock(st);
    return;
  }
  if (marker !== null) {
    st.fence = fenceOf(marker);
    closeBlock(st);
    return;
  }
  const t = line.trim();
  if (t.startsWith("|")) st.block.push(t);
  else closeBlock(st);
}

function fenceRole(fence: Fence): "open" | "close" {
  return fence === null ? "open" : "close";
}

/** 收尾当前块：够两行且第二行是分隔线才算一张表，之后清空。 */
function closeBlock(st: ParseState): void {
  if (isTableBlock(st.block)) st.tables.push(tableOf(st.block));
  st.block = [];
}

function isTableBlock(block: readonly string[]): boolean {
  if (block.length < 2) return false;
  const sep = splitRow(block[1] ?? "");
  return sep.length > 0 && sep.every(isSeparatorCell);
}

/** 表头分隔线单元格：`---`、`:--`、`--:`、`:-:`。 */
function isSeparatorCell(cell: string): boolean {
  return /^:?-+:?$/.test(cell);
}

function tableOf(block: readonly string[]): MarkdownTable {
  return { header: splitRow(block[0] ?? ""), rows: block.slice(2).map(splitRow) };
}

/**
 * 登记处的**backlog 表** = 表头首格为 `ID` 的表。列数与「状态」列位置一律**由表头推导**，不硬编码
 * （R10R1-A-N6：旧实现把 5 格写死，改表结构即假红）；无 `ID` 表头的表整体不参与断言。
 */
export function backlogTables(md: string): MarkdownTable[] {
  return parseTables(md).filter((t) => (t.header[0] ?? "").trim() === "ID");
}

export function idColumn(md: string): Set<string> {
  const out = new Set<string>();
  collectFromTables(backlogTables(md), out);
  return out;
}

function collectFromTables(tables: readonly MarkdownTable[], out: Set<string>): void {
  for (const t of tables) collectIdsFromRows(t.rows, out);
}/** 收集一张表里所有行首格声明的 ID。 */
export function collectIdsFromRows(rows: readonly (readonly string[])[], out: Set<string>): void {
  for (const row of rows) collectIds(cellOrEmpty(row), out);
}

/** 首格；行是空数组时视作空串（表行至少两格，这里只是防御）。 */
function cellOrEmpty(row: readonly string[]): string {
  const cell = row[0];
  return cell === undefined ? "" : cell;
}/** 首列可能写 `1/2/3` 形式的多 id，逐个清洗后收进集合。 */
export function collectIds(cell: string, out: Set<string>): void {
  const parts = cell.split("/").map(cleanIdToken);
  for (const q of parts) if (ID_TOKEN.test(q)) out.add(q);
}
/** 去掉反引号与空白，得到裸 id。 */
export function cleanIdToken(part: string): string {
  return part.replace(/`/g, "").trim();
}

export function allRows(md: string): { readonly table: MarkdownTable; readonly row: readonly string[] }[] {
  return backlogTables(md).flatMap((table) => table.rows.map((row) => ({ table, row })));
}
