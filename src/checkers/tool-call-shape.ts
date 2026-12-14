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

function checkUnknownTool(call: ToolCallShape, declared: readonly string[]): Finding | null {
  return declared.includes(call.name) ? null : makeFinding("unknown-tool-name");
}

function checkMissingRequired(
  call: ToolCallShape,
  reqMap: Readonly<Record<string, readonly string[]>>,
): Finding | null {
  const fields = reqMap[call.name];
  if (!fields?.length) return null;
  const args = parseArgs(call.arguments);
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

function checkInvalidJson(call: ToolCallShape): Finding | null {
  try { JSON.parse(call.arguments); } catch { return makeFinding("invalid-json-arguments"); }
  return null;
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
): Finding[] {
  const findings: Finding[] = [];
  if (declared.length) {
    const f1 = checkUnknownTool(call, declared);
    if (f1) findings.push(f1);
    const f2 = checkMissingRequired(call, reqMap);
    if (f2) findings.push(f2);
  }
  const f3 = checkInvalidJson(call);
  if (f3) findings.push(f3);
  return findings;
}

function checkUnit(unit: ScanUnit): CheckerResult {
  const declared = declaredToolsOf(unit);
  const reqMap = declaredRequiredOf(unit);
  for (const text of scanTexts(unit)) {
    const findings = extractToolCalls(text).flatMap((call) => checkCall(call, declared, reqMap));
    if (findings.length) return { verdict: "finding", evidence: findings };
  }
  return { verdict: "clean", evidence: [] };
}

export const checkToolCallShapeNonStream: NonStreamChecker = (unit) => checkUnit(unit);

export const checkToolCallShapeStream: StreamChecker = (window, chunk) => {
  // 256KiB 硬顶的计量对象是**未闭合的 arguments 片段**（§4.2），不是普通正文。
  // content/reasoning 片不累积、不参与越顶判定：各片独立判定，正文长度不受此顶约束。
  if (chunk.meta.has_tool_call_payload !== true) return [checkUnit(chunk), advance(window, chunk)] as const;
  return judgeAccumulated(window, chunk);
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
