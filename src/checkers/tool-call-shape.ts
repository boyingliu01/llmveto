// @no-test-required: 测试在 tests/unit/checkers/tool-call-shape.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import type {
  CheckerResult,
  Finding,
  NonStreamChecker,
  ScanUnit,
  ScanWindow,
  StreamChecker,
} from "../shared/types.ts";
import { scanTexts, STREAM_WINDOW_OVERFLOW_LIMIT } from "../shared/types.ts";

/**
 * @test REQ-V2a-02
 * @intent T2a tool-call-shape checker（安全类）：三子规则
 *   1. 未知工具名  2. 缺失 required 参数  3. arguments 非法 JSON
 * D-12 FP=0：Rule 1&2 仅 declared_tools 存在时适用；Rule 3 始终适用。
 */

export const CHECKER_ID = "tool-call-shape";
/** §4.2/ADR-0003：单个 tool_call 的 arguments 累积硬顶（常量单一来源 = window-store）。 */
const WINDOW_LIMIT = STREAM_WINDOW_OVERFLOW_LIMIT;
const ACCUMULATED_BYTES_KEY = "accumulatedBytes";

interface ToolCallShape { name: string; arguments: string }

/** 网关结构化下传的调用形状（meta.tool_call_shapes）：名字与参数都可缺席。 */
interface MetaCallShape {
  readonly name?: string;
  readonly arguments?: string;
}

function isToolCall(obj: unknown): obj is ToolCallShape {
  if (!obj || typeof obj !== "object") return false;
  const o = obj as Record<string, unknown>;
  return typeof o.name === "string" && typeof o.arguments === "string";
}

function tryParseToolCall(text: string): ToolCallShape | null {
  try {
    const obj = JSON.parse(text);
    return isToolCall(obj) ? obj : null;
  } catch { return null; }
}

function parseToolCallsByLine(text: string): ToolCallShape[] {
  const calls: ToolCallShape[] = [];
  for (const line of text.split("\n").filter((l) => l.trim())) {
    const obj = tryParseToolCall(line);
    if (obj) calls.push(obj);
  }
  return calls;
}

function parseToolCallsByRegex(text: string): ToolCallShape[] {
  const re = /\{[^{}]*"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*"[^"]*"[^{}]*\}/g;
  const calls: ToolCallShape[] = [];
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const obj = tryParseToolCall(m[0]);
    if (obj) calls.push(obj);
  }
  return calls;
}

function extractToolCalls(text: string): ToolCallShape[] {
  // 廉价前置：ToolCallShape 必然同时含 "name" 与 "arguments" 两个键。
  // 流式 arguments 片段（本 checker 逐帧累积的主体）通常一个都没有，跳过
  // JSON.parse + 全文正则，避免 O(n²) 重扫在 G1 12ms/片预算里超时误阻断。
  if (!text.includes('"name"') || !text.includes('"arguments"')) return [];
  const whole = tryParseToolCall(text);
  if (whole) return [whole];
  const byLine = parseToolCallsByLine(text);
  return byLine.length > 0 ? byLine : parseToolCallsByRegex(text);
}

function makeFinding(rule_id: string): Finding {
  return { checker: CHECKER_ID, threat: "T2a", verdict: "finding", severity: "high", rule_id };
}

function checkUnknownTool(name: string, declared: readonly string[]): Finding | null {
  return declared.includes(name) ? null : makeFinding("unknown-tool-name");
}

function checkMissingRequired(
  name: string,
  rawArgs: string,
  reqMap: Readonly<Record<string, readonly string[]>>,
): Finding | null {
  const fields = reqMap[name];
  if (!fields?.length) return null;
  const args = parseArgs(rawArgs);
  if (args === null) return null;
  return fields.some((f) => !(f in args)) ? makeFinding("missing-required-args") : null;
}

/** 解析 arguments；非对象或不可解析都返回 null（那两种情形由别的子规则负责）。 */
function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * JSON 前缀判定（#17）：流式 arguments 常在一帧中途被切开，只看 `}` 是否存在会把
 * 嵌套对象闭合后的半个 JSON 当成"结构非法"。这里区分四种状态：`complete` 完整、
 * `partial` 合法前缀（下一帧可能补齐）、`invalid` 结构上不可能成为 JSON、
 * `more` 容器还缺下一个成员。只用于**豁免流式 partial**，完整/非法仍以 JSON.parse 为准。
 */
type JsonScan = "complete" | "partial" | "invalid" | "more";

interface JsonCursor {
  readonly text: string;
  i: number;
}

const JSON_VALUE_PARSERS: Readonly<Record<string, (c: JsonCursor) => JsonScan>> = {
  "{": parseObject,
  "[": parseArray,
  '"': parseString,
  t: (c) => parseLiteral(c, "true"),
  f: (c) => parseLiteral(c, "false"),
  n: (c) => parseLiteral(c, "null"),
};

const NUMBER_CONTINUATION = /^(\.|[eE][+-]?|\d)/;

function skipWs(c: JsonCursor): void {
  while (c.i < c.text.length && /\s/.test(c.text[c.i]!)) c.i++;
}

function parseString(c: JsonCursor): JsonScan {
  c.i++;
  while (c.i < c.text.length) {
    const ch = c.text[c.i++]!;
    if (ch === '"') return "complete";
    if (ch === "\\") { if (c.i >= c.text.length) return "partial"; c.i++; }
  }
  return "partial";
}

function parseLiteral(c: JsonCursor, word: string): JsonScan {
  const rest = c.text.slice(c.i, c.i + word.length);
  if (rest === word) { c.i += word.length; return "complete"; }
  return word.startsWith(rest) ? "partial" : "invalid";
}

function parseNumber(c: JsonCursor): JsonScan {
  const rest = c.text.slice(c.i);
  const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
  if (m === null) return "-".startsWith(rest) ? "partial" : "invalid";
  c.i += m[0].length;
  return NUMBER_CONTINUATION.test(c.text.slice(c.i)) ? "partial" : "complete";
}

function isNumberStart(ch: string): boolean {
  return ch === "-" || (ch >= "0" && ch <= "9");
}

function parseValue(c: JsonCursor): JsonScan {
  if (c.i >= c.text.length) return "partial";
  const ch = c.text[c.i]!;
  if (isNumberStart(ch)) return parseNumber(c);
  const parser = JSON_VALUE_PARSERS[ch];
  return parser === undefined ? "invalid" : parser(c);
}

function parseMember(c: JsonCursor): JsonScan {
  if (c.text[c.i] !== '"') return "invalid";
  const key = parseString(c);
  if (key !== "complete") return key;
  skipWs(c);
  if (c.text[c.i] !== ":") return c.i >= c.text.length ? "partial" : "invalid";
  c.i++;
  skipWs(c);
  return parseValue(c);
}

function parseElement(c: JsonCursor): JsonScan {
  skipWs(c);
  if (c.i >= c.text.length) return "partial";
  return parseValue(c);
}

function separatorResult(ch: string, close: string): JsonScan | null {
  if (ch === close) return "complete";
  if (ch !== ",") return "invalid";
  return null; // 逗号：继续下一个成员
}

function parseSequence(c: JsonCursor, close: string, member: (c: JsonCursor) => JsonScan): JsonScan {
  for (;;) {
    const r = member(c);
    if (r !== "complete") return r;
    skipWs(c);
    if (c.i >= c.text.length) return "partial";
    const sep = separatorResult(c.text[c.i++]!, close);
    if (sep !== null) return sep;
    skipWs(c);
  }
}

function parseObject(c: JsonCursor): JsonScan {
  c.i++;
  skipWs(c);
  if (c.i >= c.text.length) return "partial";
  if (c.text[c.i] === "}") { c.i++; return "complete"; }
  return parseSequence(c, "}", parseMember);
}

function parseArray(c: JsonCursor): JsonScan {
  c.i++;
  skipWs(c);
  if (c.i >= c.text.length) return "partial";
  if (c.text[c.i] === "]") { c.i++; return "complete"; }
  return parseSequence(c, "]", parseElement);
}

function jsonShape(raw: string): JsonScan {
  const c: JsonCursor = { text: raw, i: 0 };
  skipWs(c);
  const r = parseValue(c);
  if (r !== "complete") return r;
  skipWs(c);
  return c.i === c.text.length ? "complete" : "invalid";
}

function parsedOk(raw: string): boolean {
  try { JSON.parse(raw); return true; } catch { return false; }
}

function invalidJsonOf(raw: string, stream: boolean): boolean {
  if (parsedOk(raw)) return false;
  // 流式只在扫描器能正面证明"结构上不可能成为 JSON"时阻断。扫描器认为已完整
  // 但 JSON.parse 拒绝（如字符串里的字面控制字符）属于判定能力不足，不能当结构性非法。
  if (stream) return jsonShape(raw) === "invalid";
  return true;
}

function checkInvalidJson(rawArgs: string, stream: boolean): Finding | null {
  return invalidJsonOf(rawArgs, stream) ? makeFinding("invalid-json-arguments") : null;
}

/**
 * 结构化调用（`meta.tool_call_shapes`）→ 判定输入。
 *
 * 网关的扫描文本把工具名与 arguments 当普通片段拼接（`malicious_tool{"cmd":…}`），
 * 文本提取器（extractToolCalls）只在**人造的** `{"name":…,"arguments":…}` 文本上命中。
 * 真实响应路径改成由网关下传调用对象，本 checker 直接按对象判定；文本路径保留给
 * 既有单测 / fixture 单元（无该 meta 键时回退）。0.3.0–0.18.3 缺的正是这段接线。
 */
function metaCallsOf(unit: ScanUnit): MetaCallShape[] | null {
  const raw = unit.meta.tool_call_shapes;
  if (!Array.isArray(raw)) return null;
  return raw.map(metaCallOf).filter(isMetaCall);
}

/** 过滤 null 的守卫（保持 map 链式写法）。 */
function isMetaCall(value: MetaCallShape | null): value is MetaCallShape {
  return value !== null;
}

/** 单条 meta 调用：name / arguments 都可缺席（只有名字的帧、或只有参数碎片的帧）。 */
function metaCallOf(raw: unknown): MetaCallShape | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const call: { name?: string; arguments?: string } = {};
  if (typeof rec.name === "string") call.name = rec.name;
  const args = argumentTextOf(rec.arguments);
  if (args !== undefined) call.arguments = args;
  return call;
}

/** arguments 文本：字符串直取；对象（个别网关直发对象形态）JSON.stringify；其余不判。 */
function argumentTextOf(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return undefined;
  return JSON.stringify(raw);
}

function declaredToolsOf(unit: ScanUnit): string[] {
  return Array.isArray(unit.meta.declared_tools) ? (unit.meta.declared_tools as string[]) : [];
}

function declaredRequiredOf(unit: ScanUnit): Readonly<Record<string, readonly string[]>> {
  return unit.meta.declared_required && typeof unit.meta.declared_required === "object"
    ? (unit.meta.declared_required as Record<string, readonly string[]>)
    : {};
}

function checkCall(
  call: ToolCallShape,
  declared: readonly string[],
  reqMap: Readonly<Record<string, readonly string[]>>,
  stream: boolean,
): Finding[] {
  const findings: Finding[] = [];
  if (declared.length) {
    const f1 = checkUnknownTool(call.name, declared);
    if (f1) findings.push(f1);
    const f2 = checkMissingRequired(call.name, call.arguments, reqMap);
    if (f2) findings.push(f2);
  }
  const f3 = checkInvalidJson(call.arguments, stream);
  if (f3) findings.push(f3);
  return findings;
}

/** Rule 1 & 2：仅当请求声明了 tools 且本次调用的名字已知。 */
function nameFindings(
  name: string,
  rawArgs: string | undefined,
  declared: readonly string[],
  reqMap: Readonly<Record<string, readonly string[]>>,
): Finding[] {
  if (!declared.length) return [];
  const out: Finding[] = [];
  const f1 = checkUnknownTool(name, declared);
  if (f1) out.push(f1);
  if (rawArgs === undefined) return out;
  const f2 = checkMissingRequired(name, rawArgs, reqMap);
  if (f2) out.push(f2);
  return out;
}

/**
 * Rule 3：流式归并单元每帧都会送进来，arguments 可能仍是半个 JSON。保留原有的
 * "含 `}` 才判定"时机——明文/尚未出现结构的片段不在首帧被误报；出现 `}` 后由
 * jsonShape 区分合法前缀与结构非法（#17：嵌套对象内层闭合、字符串里的 `}` 不再误报）。
 */
function judgeArgs(rawArgs: string | undefined, stream: boolean): Finding | null {
  if (rawArgs === undefined) return null;
  if (stream && !rawArgs.includes("}")) return null;
  return checkInvalidJson(rawArgs, stream);
}

function checkMetaCall(
  call: MetaCallShape,
  declared: readonly string[],
  reqMap: Readonly<Record<string, readonly string[]>>,
  stream: boolean,
): Finding[] {
  const findings: Finding[] = [];
  if (call.name !== undefined) findings.push(...nameFindings(call.name, call.arguments, declared, reqMap));
  const f3 = judgeArgs(call.arguments, stream);
  if (f3) findings.push(f3);
  return findings;
}

function checkMetaUnit(
  calls: readonly MetaCallShape[],
  declared: readonly string[],
  reqMap: Readonly<Record<string, readonly string[]>>,
  stream: boolean,
): CheckerResult {
  const findings = calls.flatMap((call) => checkMetaCall(call, declared, reqMap, stream));
  return findings.length > 0 ? { verdict: "finding", evidence: findings } : { verdict: "clean", evidence: [] };
}

function checkTextUnit(
  unit: ScanUnit,
  declared: readonly string[],
  reqMap: Readonly<Record<string, readonly string[]>>,
): CheckerResult {
  const stream = unit.transport === "stream";
  for (const text of scanTexts(unit)) {
    const findings = extractToolCalls(text).flatMap((call) => checkCall(call, declared, reqMap, stream));
    if (findings.length) return { verdict: "finding", evidence: findings };
  }
  return { verdict: "clean", evidence: [] };
}

function checkUnit(unit: ScanUnit): CheckerResult {
  const declared = declaredToolsOf(unit);
  const reqMap = declaredRequiredOf(unit);
  const calls = metaCallsOf(unit);
  if (calls !== null) return checkMetaUnit(calls, declared, reqMap, unit.transport === "stream");
  return checkTextUnit(unit, declared, reqMap);
}

export const checkToolCallShapeNonStream: NonStreamChecker = (unit) => checkUnit(unit);

/**
 * 归并单元（带 meta.tool_call_shapes）与普通文本帧走完整判定（含工具名/参数结构）；
 * 仅"纯文本载荷帧"（has_tool_call_payload 且无结构化 meta）沿用文本累积历史路径。
 */
function isTextPayloadFrame(chunk: ScanUnit): boolean {
  return chunk.meta.has_tool_call_payload === true && chunk.meta.tool_call_shapes === undefined;
}

export const checkToolCallShapeStream: StreamChecker = (window, chunk) => {
  // 256KiB 硬顶的计量对象是**未闭合的 arguments 片段**（§4.2），不是普通正文。
  // content/reasoning 片不累积、不参与越顶判定：各片独立判定，正文长度不受此顶约束。
  if (isTextPayloadFrame(chunk)) return judgeAccumulated(window, chunk);
  return [checkUnit(chunk), advance(window, chunk)] as const;
};

/** 窗口推进：cursor 前移，extra 原样透传（由调用方决定是否改写 extra）。 */
function advance(window: ScanWindow, chunk: ScanUnit): ScanWindow {
  return {
    pendingBytes: window.pendingBytes,
    cursor: window.cursor + chunk.text.length,
    ...(window.extra !== undefined ? { extra: window.extra } : {}),
  };
}

/**
 * 工具载荷帧：先算累积字节，越顶即报 window_overflow，否则判形状。
 *
 * 口径 = UTF-8 字节（与 gateway 窗口账本 consumedBytes 一致）；UTF-16 长度会在
 * CJK 文本上低估实际留存最高 3 倍。
 */
function judgeAccumulated(window: ScanWindow, chunk: ScanUnit): readonly [CheckerResult, ScanWindow] {
  const curBytes = accumulatedBytes(window) + Buffer.byteLength(chunk.text, "utf8");
  if (curBytes > WINDOW_LIMIT) return overflowOutcome(window, chunk, curBytes);
  return accumulatedVerdict(window, chunk, curBytes);
}

function accumulatedBytes(window: ScanWindow): number {
  const v = window.extra?.[ACCUMULATED_BYTES_KEY];
  return typeof v === "number" ? v : 0;
}

function overflowOutcome(window: ScanWindow, chunk: ScanUnit, curBytes: number): readonly [CheckerResult, ScanWindow] {
  return [
    { verdict: "error", evidence: [], reason: "window_overflow" },
    accumulate(window, chunk, curBytes),
  ];
}

/**
 * 未越顶时的判定。
 *
 * 只有可能闭合一个结构时才重扫累积文本：未闭合片段逐帧全文 JSON.parse 是 O(n²)，
 * 在 G1 12ms/片预算下长 arguments 流会自超时（checker_timeout 误阻断）。
 */
function accumulatedVerdict(window: ScanWindow, chunk: ScanUnit, curBytes: number): readonly [CheckerResult, ScanWindow] {
  const acc = accumulatedText(window) + chunk.text;
  const next = accumulate(window, chunk, curBytes, acc);
  if (!chunk.text.includes("}")) return [{ verdict: "clean", evidence: [] }, next] as const;
  return [checkUnit({ ...chunk, text: acc }), next] as const;
}

function accumulatedText(window: ScanWindow): string {
  const v = window.extra?.accumulatedText;
  return typeof v === "string" ? v : "";
}

/** 推进窗口并记录累积文本与字节数；`acc` 省略时不改写 accumulatedText。 */
function accumulate(window: ScanWindow, chunk: ScanUnit, curBytes: number, acc?: string): ScanWindow {
  return {
    pendingBytes: window.pendingBytes,
    cursor: window.cursor + chunk.text.length,
    extra: {
      ...window.extra,
      ...(acc === undefined ? {} : { accumulatedText: acc }),
      [ACCUMULATED_BYTES_KEY]: curBytes,
    },
  };
}

export const TOOL_CALL_SHAPE_SPEC = {
  id: CHECKER_ID, side: "response", synchronous: true, safetyClass: true, threat: "T2a",
  runNonStream: checkToolCallShapeNonStream, runStream: checkToolCallShapeStream,
} as const;
