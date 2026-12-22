import type { ScanUnit, Transport } from "../shared/types.ts";
import { STREAM_WINDOW_OVERFLOW_LIMIT } from "../shared/types.ts";
import type { Projection, WireFormat, WireProtocol } from "./protocols/types.ts";
import { protocolFor } from "./protocols/table.ts";
import { exceedsWindowOverflowLimit } from "./window-store.ts";

/**
 * @test REQ-VETO-002
 * @intent 扫描单元组装（AC-VETO-002-06）：
 *   1. 认证类头（Authorization / x-api-key / api-key / x-goog-api-key / Proxy-Authorization / Cookie）
 *      一律**排除**出扫描单元 → 不进 text；
 *   2. 结构性字段（model / usage / finish_reason）解析后作为 meta 传入；
 *   3. text = messages + system + tools + extra_headers 的 UTF-8 解码文本投影，
 *      **含 tool_calls / function_call 的 arguments**（T2a 载荷，见下）；
 *   4. SSE data 无法解析 JSON → 原文本 + malformed: true（edge case）；
 *   5. decoded = 转义还原投影（`\uXXXX` 等），供 checker 同时扫描两份文本。
 *
 * 两处历史缺陷（本文件的回归守护对象）：
 *   A. **tool_call 载荷丢失**：只取 `content` 时，工具调用的实际载荷
 *      `tool_calls[*].function.arguments`（此时 content 恒为 null）完全不进扫描单元，
 *      响应侧全部 checker 落空。这是"扫描单元构造阶段丢数据"，比"不做 T2a 判定"更隐蔽。
 *   B. **转义序列绕过**：只在解码后的字面文本上匹配，则 `"\u200b"`（六个字符的转义写法）
 *      绕过整类检查。故额外投影 decoded 文本。
 */

export const AUTH_HEADERS: readonly string[] = Object.freeze([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "proxy-authorization",
  "cookie",
]);

export function isAuthHeader(name: string): boolean {
  return AUTH_HEADERS.includes(name.toLowerCase());
}

/**
 * 转义还原投影：把文本里的 `\uXXXX` / `\u{XXXXX}` / `\xXX` 序列还原为真实字符。
 * 用于对抗"用转义写法书写同一字符以绕过匹配"这一整类绕过（编码层）。
 *
 * 刻意**不做**通用 JSON 解转义（不处理 `\"` `\\` `\n` 等）：目标是让转义编码的
 * 敏感字符以真实码点出现在被扫文本里，而非重建原文；保持转换单向、幂等、无状态。
 * 无转义序列时返回原串（`scanTexts` 据此省略第二遍扫描）。
 *
 * 已知边界（PWR1 Round 1 成文，均在 README 扫描面口径有对应申报）：
 *   - 多重反斜杠（如 `\\u200b`）：最内层"单个反斜杠 + uXXXX"总会被还原，前置的多余
 *     反斜杠留作字面量——多层转义**不**构成绕过面（逐层实测见 decodeEscapes 单测）。
 *   - `\uD83D\uDE00` 类代理对逐元还原为两个代理码元；两语法（`\uXXXX` / `\u{XXXXX}`）在
 *     PWR3-B-m2 后统一走 safeFromCodePoint，孤立代理码元两式同样**保留**该码元（改前 `\u{d800}`
 *     会被 fromCodePoint 拒绝而丢字，是 `\uXXXX` 式没有的绕过面）。v1 冻结码点集全为 BMP。
 *   - URL 编码（`%E2%80%8B`）、base64 等**二次编码不还原**（排场外语，非疏漏）。
 */
/** 十六进制基数：`\\uXXXX` / `\\xXX` 捕获组都是十六进制字面量。 */
const HEX_RADIX = 16;

export function decodeEscapes(s: string): string {
  if (!s.includes("\\")) return s;
  return s
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_m, h: string) => safeFromCodePoint(parseInt(h, HEX_RADIX)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => safeFromCodePoint(parseInt(h, HEX_RADIX)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, h: string) => safeFromCodePoint(parseInt(h, HEX_RADIX)));
}

function safeFromCodePoint(cp: number): string {
  if (cp < 0 || cp > 0x10ffff) return "";
  try {
    return String.fromCodePoint(cp);
  } catch {
    // 孤立代理码元（0xD800–0xDFFF）：fromCodePoint 按规范拒绝，但解码投影要**保留**该码元
    // 而非静默丢弃——丢弃会让 `\u{d800}` 写法从第二遍扫描里消失，反而造出绕过面（PWR3-B-m2）。
    return String.fromCharCode(cp);
  }
}

/**
 * 从 tool_call 形态的对象里抽取可扫文本（T2a 载荷）。
 * 覆盖 OpenAI 兼容协议的三种形态：
 *   - `tool_calls[*].function.{name,arguments}`（现代）
 *   - `tool_calls[*].{name,arguments}`（部分网关扁平化）
 *   - `function_call.{name,arguments}`（legacy）
 * `arguments` 协议规定为字符串，但个别网关直发对象形态——一并 `JSON.stringify` 入扫描面，
 * 否则又构成"载体丢失"（PWR1-B-m5）。`tool_call_id`/`id` 是随机标识、无可扫文本，**不**入单元
 * （原注释声称"另含 id"与代码不符，PWR1-B-m1 订正）。
 */
/** 收一个 tool_call 的名字与参数；`function` 包裹与扁平两种形态并存。 */
function collectToolCallParts(tc: unknown, out: string[]): void {
  if (!isRecord(tc)) return;
  const fn = tc.function;
  if (isRecord(fn)) {
    // OpenAI 标准形态：{ function: { name, arguments } }
    pushIfString(fn.name, out);
    pushArguments(fn.arguments, out);
    return;
  }
  // 扁平形态：{ name, arguments }（部分客户端与 MCP 桥接层这样发）
  pushIfString(tc.name, out);
  pushArguments(tc.arguments, out);
}

/** arguments 可为 string（协议）或 object（非标准网关直发）；其余类型不可扫。 */
function pushArguments(args: unknown, out: string[]): void {
  if (typeof args === "string") out.push(args);
  else if (args && typeof args === "object") out.push(JSON.stringify(args));
}

/** content 投影：string 直取；多模态分段数组取 seg.text。请求侧 messages 与响应侧 choices 共用。 */
/** 内容块数组里的 `text` 段（其余段型不是文本，忽略）。 */
function pushTextSegments(segments: readonly unknown[], out: string[]): void {
  for (const seg of segments) {
    if (isRecord(seg) && "text" in seg) out.push(String(seg.text));
  }
}

/** 消息 content：字符串直接收，数组收每个 text 段。 */
function pushContentParts(content: unknown, out: string[]): void {
  if (typeof content === "string") {
    out.push(content);
    return;
  }
  if (Array.isArray(content)) pushTextSegments(content, out);
}

/** 请求侧单条 message 投影：content + 工具调用载荷（助手历史里的 arguments 同为 T2a 载体）。 */
function collectMessageParts(m: unknown, out: string[]): void {
  if (!isRecord(m)) return;
  if ("content" in m) pushContentParts(m.content, out);
  collectMessageToolCalls(m, out);
}

/** message 盒子的两类工具载荷：现代 `tool_calls` 与 legacy `function_call`。 */
function collectMessageToolCalls(mm: Record<string, unknown>, out: string[]): void {
  if (Array.isArray(mm.tool_calls)) for (const tc of mm.tool_calls) collectToolCallParts(tc, out);
  if (mm.function_call) collectToolCallParts(mm.function_call, out);
}

/** 单个 delta/message 盒子的文本投影 + 工具调用载荷回填（content/工具调用/reasoning 三源）。 */
/**
 * 收一个 choice/message 盒子里的工具调用载荷（T2a 载体）。
 *
 * `has_tool_call_payload` 让流式 checker 区分"本片是 arguments 片段"与"本片是
 * content/reasoning 文本"：256KiB 单笔硬顶只约束前者（G-WINDOW §4.2 计量口径），
 * 否则一段超长正文会被误判 window_overflow 而阻断。标记与收集必须同进同退，
 * 所以合成一个函数。
 */
function collectToolPayloads(b: Record<string, unknown>, out: string[], meta: Record<string, unknown>): void {
  const legacy = b.function_call;
  const calls = Array.isArray(b.tool_calls) ? b.tool_calls : [];
  if (calls.length === 0 && legacy === undefined) return;
  meta.has_tool_call_payload = true;
  collectMessageToolCalls({ tool_calls: calls, function_call: legacy }, out);
}

/** 一条结构化工具调用（meta.tool_call_shapes 的元素；名字可缺席——仅携带名字的帧才有）。 */
interface ToolCallPayload {
  readonly name?: string;
  readonly arguments?: string;
}

/**
 * 响应体里的工具调用对象 → 结构化载荷（T2a `tool-call-shape` 的输入）。
 *
 * 为什么必须由这里提供：投影把工具名与 arguments 当**普通文本片段**拼接
 * （`malicious_tool{"cmd":…}`），checker 的 JSON 形状提取器无法从文本还原调用结构；
 * 且协议投影器只在请求侧记录结构化区间，响应侧拿不到 toolName。0.3.0–0.18.3 的
 * tool-call-shape 因此从未在真实网关路径触发过——单元测试喂的是人造的
 * `{"name":…,"arguments":…}` 文本，测试全绿但生产路径没有接线。
 */
function responseToolCallsOf(parsed: Record<string, unknown>): ToolCallPayload[] {
  const out: ToolCallPayload[] = [];
  collectChatToolCalls(parsed.choices, out);
  collectAnthropicToolCalls(parsed.content, out);
  collectResponsesToolCalls(parsed.output, out);
  return out;
}

/** 数组里的对象项（非数组、非对象一律跳过）。 */
function recordItemsOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => isRecord(item));
}

/** 按 type 过滤的对象条目（Anthropic 块 / Responses 项共用）。 */
function typedItemsOf(value: unknown, type: string): Record<string, unknown>[] {
  return recordItemsOf(value).filter((item) => item.type === type);
}

/** Chat 形态：choices[*].message / choices[*].delta 的 tool_calls[] 与 legacy function_call。 */
function collectChatToolCalls(choices: unknown, out: ToolCallPayload[]): void {
  for (const c of recordItemsOf(choices)) {
    for (const box of recordItemsOf([c.message, c.delta])) {
      pushToolCallShapes(toolCallObjectsOf(box), out);
    }
  }
}

/** Anthropic 形态：content[] 的 tool_use 块（name + input；input 对象按 JSON.stringify）。 */
function collectAnthropicToolCalls(content: unknown, out: ToolCallPayload[]): void {
  for (const block of typedItemsOf(content, "tool_use")) {
    const shape = toolCallShapeOf({ name: block.name, arguments: block.input });
    if (shape !== null) out.push(shape);
  }
}

/** Responses 形态：output[] 的 function_call 项（name + arguments 平铺）。 */
function collectResponsesToolCalls(output: unknown, out: ToolCallPayload[]): void {
  for (const item of typedItemsOf(output, "function_call")) {
    const shape = toolCallShapeOf(item);
    if (shape !== null) out.push(shape);
  }
}

/** 一批调用对象 → 结构化载荷（不可判定的条目跳过）。 */
function pushToolCallShapes(calls: readonly unknown[], out: ToolCallPayload[]): void {
  for (const tc of calls) {
    const shape = toolCallShapeOf(tc);
    if (shape !== null) out.push(shape);
  }
}

/**
 * 一条工具调用对象 → 结构化载荷：名字取 `function.name`（包裹）或 `name`（扁平），
 * arguments 协议为字符串；对象形态按 JSON.stringify 入（与非标准网关直发同一口径）。
 */
function toolCallShapeOf(tc: unknown): ToolCallPayload | null {
  if (!isRecord(tc)) return null;
  const name = toolNameOf(tc, functionBoxOf(tc));
  const args = argumentsTextOf(tc);
  const shape: { name?: string; arguments?: string } = {};
  if (name === null) return args === undefined ? null : { arguments: args };
  shape.name = name;
  if (args !== undefined) shape.arguments = args;
  return shape;
}

function collectChoiceBox(box: unknown, out: string[], meta: Record<string, unknown>): void {
  if (!isRecord(box)) return;
  pushContentParts(box.content, out);
  collectToolPayloads(box, out, meta);
  pushIfString(box.reasoning_content, out);
}

/** 抽 choices[*] 里 message/delta 的文本 + 工具调用载荷；同时回填结构性 meta。 */
/** 单个 choice：收 delta 与 message 两个盒子，并记下 finish_reason。 */
function collectOneChoice(c: unknown, out: string[], meta: Record<string, unknown>): void {
  if (!isRecord(c)) return;
  collectChoiceBox(c.delta, out, meta);
  collectChoiceBox(c.message, out, meta);
  if (typeof c.finish_reason === "string") meta.finish_reason = c.finish_reason;
}

function collectChoiceParts(parsed: Record<string, unknown>, out: string[]): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (!Array.isArray(parsed.choices)) return meta;
  for (const c of parsed.choices) collectOneChoice(c, out, meta);
  return meta;
}

/** 请求侧 extra_headers 投影：认证类头跳过（AC-VETO-002-06）。 */
function collectExtraHeaderParts(parsed: Record<string, unknown>, parts: string[]): void {
  const extra = parsed.extra_headers;
  if (!extra || typeof extra !== "object") return;
  for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
    if (isAuthHeader(k)) continue; // AC-VETO-002-06
    parts.push(`${k}: ${String(v)}`);
  }
}

/**
 * D-12（SL-01/REQ-V2a-01）：声明面进请求 meta，经 core 下传给响应侧扫描单元
 * （非流式 / 流式逐帧 / 归并单元三处同参）—— SL-09 tool-call-shape 的
 * "未知工具名 / 缺 required" 判定源；declared_tools 为空时两子规则不适用
 * （无声明即漏检，#C 登记）。
 */
function collectDeclaredMeta(tools: readonly unknown[], meta: Record<string, unknown>): void {
  const declared = extractDeclaredTools(tools);
  if (declared.declared_tools.length > 0) meta.declared_tools = declared.declared_tools;
  if (Object.keys(declared.declared_required).length > 0) meta.declared_required = declared.declared_required;
}

/** 展平收集结果：片段 + 其中属于工具结果的片段下标 + 工具参数片段下标。 */
interface FlatParts {
  readonly parts: string[];
  readonly resultIndices: number[];
  readonly argIndices: number[];
  /** 每条 message 占据的片段下标区间（用于标出"当前指令"的位置）。 */
  readonly messageSpans: { readonly role: string; readonly from: number; readonly to: number }[];
}

/**
 * 请求体展平投影：messages → system → tools(JSON) → 非认证 extra_headers，
 * 额外记录每个片段**来自哪个容器**（tool 结果 / 工具参数）。
 *
 * 片段产出顺序与内容必须与重构前逐字节一致——tests/unit/gateway/scan-unit.test.ts
 * 与 protocols 的快照钉住这一点，新增的只有旁边记录的下标。
 */
function collectFlatRequestParts(parsed: Record<string, unknown>, meta: Record<string, unknown>): FlatParts {
  const acc: FlatParts = { parts: [], resultIndices: [], argIndices: [], messageSpans: [] };
  const msgs = parsed.messages;
  if (Array.isArray(msgs)) for (const m of msgs) collectOneFlatMessage(m, acc);
  appendFlatTail(parsed, acc.parts, meta);
  return acc;
}

/** 单条消息的展平片段 + 容器归类（tool 角色整段记为工具结果；arguments 记为工具载荷）。 */
function collectOneFlatMessage(m: unknown, acc: FlatParts): void {
  const before = acc.parts.length;
  collectMessageParts(m, acc.parts);
  if (!isRecord(m)) return;
  acc.messageSpans.push({ role: roleOf(m), from: before, to: acc.parts.length });
  if (m.role === "tool") for (let i = before; i < acc.parts.length; i++) acc.resultIndices.push(i);
  collectArgIndices(m, acc.parts, before, acc.argIndices);
}

/** messages 之后的固定尾巴：system 正文、tools 声明面（JSON 文本）、非认证 extra_headers。 */
function appendFlatTail(parsed: Record<string, unknown>, parts: string[], meta: Record<string, unknown>): void {
  if (typeof parsed.system === "string") parts.push(parsed.system);
  if (Array.isArray(parsed.tools)) {
    parts.push(JSON.stringify(parsed.tools));
    collectDeclaredMeta(parsed.tools, meta);
  }
  collectExtraHeaderParts(parsed, parts);
}

/** 消息角色；缺省或非字符串时为空串（视为"非 user"，不影响指令边界判定）。 */
function roleOf(m: Record<string, unknown>): string {
  const r = m.role;
  return typeof r === "string" ? r : "";
}

/** 一条消息里 tool_calls/function_call 的 arguments 片段下标（工具名片段不算载荷）。 */
function collectArgIndices(m: Record<string, unknown>, parts: readonly string[], before: number, out: number[]): void {
  for (const tc of toolCallObjectsOf(m)) {
    const text = argumentsTextOf(tc);
    if (text === undefined) continue;
    // 片段即内容本身：从本消息新增的那一段里按值定位（collectMessageParts 的产出顺序固定）。
    for (let i = before; i < parts.length; i++) if (parts[i] === text) { out.push(i); break; }
  }
}

/** 一条消息里的工具调用对象（tool_calls 数组 + legacy function_call）。 */
function toolCallObjectsOf(m: Record<string, unknown>): readonly unknown[] {
  const out: unknown[] = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  return m.function_call !== undefined ? [...out, m.function_call] : out;
}

/** 工具调用的 arguments 文本（协议规定为字符串；对象形态按 JSON.stringify 入投影）；无则 undefined。 */
function argumentsTextOf(tc: unknown): string | undefined {
  if (!isRecord(tc)) return undefined;
  // 扁平形态把 arguments 放在工具自身
  const args = functionBoxOf(tc)?.arguments ?? tc.arguments;
  if (typeof args === "string") return args;
  return isRecord(args) ? JSON.stringify(args) : undefined;
}

/**
 * SL-02/SL-03/SL-04（REQ-V2bA-01/02）：按协议线格式取得投影结果。
 *
 * 契约：`format` 缺席 → 返回 null，调用方沿用既有 Chat 投影，既有行为**逐字节不变**
 * （由 tests/unit/gateway/protocols/chat-baseline.test.ts 的快照钉住）。
 * 流式逐帧走 `projectFrame`（SSE 帧与整体响应形态不同，不能共用 `projectResponse`）。
 *
 * 返回的 `format` 非空即"本次走了协议投影器"，调用方只需据此写 meta——
 * 这样构造器里的分支数不随协议数量增长（Gate 3 复杂度门的实测教训：
 * 第一版把这套分派内联进两个构造器，CCN 从 5/7 涨到 9/12）。
 */
interface ProtocolProjection {
  readonly text: string;
  readonly derived: boolean;
  readonly format: WireFormat;
  /** 结构化工具载荷片段（见 protocols/types.ts 的 StructuredPayload）。 */
  readonly structured: readonly { readonly partIndex: number; readonly kind: "tool_arguments" | "tool_result"; readonly toolName?: string }[];
  /** 投影片段（仅在存在结构化载荷时才需要换算偏移）。 */
  readonly parts: readonly string[];
}

/** 按方向/传输形态选择投影器并投影（纯分派，不含结果整形）。 */
function projectWith(proto: WireProtocol, direction: "request" | "response", parsed: Record<string, unknown>, transport: Transport, requestedModel: string | null): Projection {
  if (direction === "request") return proto.projectRequest(parsed);
  return transport === "stream" ? proto.projectFrame(parsed) : proto.projectResponse(parsed, requestedModel);
}

function projectVia(direction: "request" | "response", parsed: Record<string, unknown>, format: WireFormat | undefined, transport: Transport, requestedModel: string | null): ProtocolProjection | null {
  const proto = format === undefined ? undefined : protocolFor(format);
  if (proto === undefined) return null;
  const p = projectWith(proto, direction, parsed, transport, requestedModel);
  return { text: p.parts.join("\n"), derived: p.derived, format: format as WireFormat, structured: p.structured ?? [], parts: p.parts };
}

/**
 * 把结构化载荷的**字符区间**写进 meta（2026-12-01 事故根因修复的第二半）。
 *
 * 为什么要换算成区间而不是直接传片段下标：下游拿到的是一个拼接后的字符串，
 * `parts[3]` 在拼接后的文本里没有直接对应位置。这里按 `join("\n")` 的同一口径
 * 累计偏移，产出的 `[start, end)` 就是**投影文本里的真实位置**，checker 用命中
 * offset 二分即可判定"这一处命中落在工具参数里，还是落在正文里"。
 *
 * 区间为空时不写该键：缺席 = 本次没有工具载荷，而不是"没有声明"。
 */
/**
 * 结构化载荷 → 投影文本里的 `[start, end)` 区间。
 *
 * 成本纪律（G2 实测）：绝大多数请求没有任何工具载荷，此时**不遍历 parts**——
 * 空数组同样要写出去（「没有载荷」是确定性结论），但换算偏移的 O(parts) 遍历可以省。
 * 早期实现无条件先建 starts 表再过滤，8KB 档投影成本 +22%（进程内 min 口径）。
 */
function markStructuredMeta(meta: Record<string, unknown>, p: ProtocolProjection): void {
  if (p.structured.length === 0) {
    if (meta.structured_declared === true) meta.structured_spans = [];
    return;
  }
  const starts: number[] = [];
  let cursor = 0;
  for (const part of p.parts) {
    starts.push(cursor);
    cursor += part.length + 1; // join("\n")
  }
  // 同一 partIndex 可能被多条声明引用，但每个下标只需算一次：按下标直接取。
  const spans = p.structured.map((s) => {
    const start = starts[s.partIndex] ?? 0;
    const len = p.parts[s.partIndex]?.length ?? 0;
    return { start, end: start + len, ...(s.toolName !== undefined ? { toolName: s.toolName } : {}), kind: s.kind };
  });
  meta.structured_spans = spans;
}

/** 协议投影的分派结果落 meta（wire_format / derived_text）。 */
function markProtocolMeta(meta: Record<string, unknown>, p: ProtocolProjection): void {
  meta.wire_format = p.format;
  if (p.derived) meta.derived_text = true;
  markStructuredMeta(meta, p);
}

/** 展平结果的片段下标 → 投影文本里的字符区间（与 join("\n") 同口径）。 */
function markFlatResultSpans(flat: FlatParts, meta: Record<string, unknown>): void {
  // 不因"没有载荷"提前返回：空数组是有效声明（见 markRequestStructureDeclared）。
  const starts = startOffsets(flat.parts);
  const spans = [
    ...spansFor(flat.resultIndices, starts, flat.parts, "tool_result"),
    ...spansFor(flat.argIndices, starts, flat.parts, "tool_arguments"),
  ];
  // 声明了结构信息就写出该键（含空数组）：「没有工具载荷」是确定性结论，
  // 与「调用方不知道」必须可区分（见 markRequestStructureDeclared）。
  if (meta.structured_declared === true || spans.length > 0) meta.structured_spans = spans;
}

/** 每个分段在扁平文本里的起始偏移（分段以 `\n` 连接，故步长 = 长度 + 1）。 */
function startOffsets(parts: readonly string[]): number[] {
  const starts: number[] = [];
  let cursor = 0;
  for (const part of parts) {
    starts.push(cursor);
    cursor += part.length + 1;
  }
  return starts;
}

/** 把一组分段下标转成结构化区间；越界下标跳过（调用方给的下标可能与分段不同步）。 */
function spansFor(
  indices: readonly number[],
  starts: readonly number[],
  parts: readonly string[],
  kind: "tool_arguments" | "tool_result",
): { start: number; end: number; kind: "tool_arguments" | "tool_result" }[] {
  const out: { start: number; end: number; kind: "tool_arguments" | "tool_result" }[] = [];
  for (const i of indices) {
    const s = starts[i];
    const p = parts[i];
    if (s !== undefined && p !== undefined) out.push({ start: s, end: s + p.length, kind });
  }
  return out;
}

/**
 * 请求侧文本：协议投影优先；否则沿用既有 Chat 展平（含声明面收集）。
 *
 * 两条路径都必须声明结构化载荷（2026-12-01 事故根因修复）：协议投影器已在
 * projectRequest 里声明，展平路径在这里补 `tool_result` 声明。少补这一处，
 * "识别到协议格式"与"没识别到"两种情形会得到相反的判定——正是本项目
 * 反复出现的"接线只接了一半"形态。
 */
function requestTextFor(parsed: Record<string, unknown>, meta: Record<string, unknown>, proto?: { readonly format: WireFormat }): string {
  markRequestStructureDeclared(meta);
  const direct = projectVia("request", parsed, proto?.format, "non-stream", null);
  if (direct !== null) {
    markProtocolMeta(meta, direct);
    // 声明面（tools）仍按既有口径收集：tool-call-shape 依赖 declared_tools
    if (Array.isArray(parsed.tools)) collectDeclaredMeta(parsed.tools, meta);
    // 位置分级两条路径都要标：协议投影与展平产出的文本不同，区间不能互相套用，
    // 但"末条 user 之后到末尾"这个**规则**相同。漏了这一处，走协议的路由（DSH 默认）
    // 就完全没有指令区间 —— 位置分级形同未接线。
    markProjectedInstructionSpans(parsed, direct.text, meta);
    return direct.text;
  }
  // messages 展平为 text；extra_headers 里的 auth 头跳过（AC-VETO-002-06）
  const flat = collectFlatRequestParts(parsed, meta);
  markFlatResultSpans(flat, meta);
  markInstructionSpans(flat, meta);
  return flat.parts.join("\n");
}

/**
 * 标出"当前指令"在展平文本里的区间——只有**最后一条 user message** 算当前指令。
 *
 * 为什么需要（2026-12-15 事故）：一次 1.75MB 的请求被 blocked_before_forward，命中
 * remote-pipe-exec ×5 / download-then-execute ×5 / inline-require-exec ×5 等共 17 条，
 * 偏移全落在 8KB–518KB 的**会话历史**里——之前几轮讨论过的 `curl | sh` 示例、aws-akia
 * 样例、release-gate 代码片段。规则本身没错，错在把整个 body 当成"一个即将执行的请求"：
 * 长会话里只要出现过危险示例，累积后必然命中。
 *
 * 位置分级不改任何规则：规则照常在全文上跑，由 policy 层决定"只在指令区间内的命中
 * 才能升级为 block"。没有 user message（纯 system / 只有 assistant）时**不给区间**，
 * 由调用方按全文处理——那种形态罕见，宁可保持严格。
 */
function markInstructionSpans(flat: FlatParts, meta: Record<string, unknown>): void {
  const from = lastUserIndex(flat.messageSpans);
  if (from === null) return;
  // 注意：`system` 与 tools 声明面在 appendFlatTail 里排在 messages 之后，
  // 因此"末条 user 到末尾"已经覆盖它们——那是当前请求的一部分，不是历史。
  // 区间一直到文本末尾：末条 user 之后的**工具调用/工具结果也是当前轮次的一部分**。
  // 只圈 user message 本身会让 `cat .env` 这类"工具参数里的危险命令"降级成 warn
  // —— 那正是真实攻击最常出现的位置（集成测试立即抓到了这一点）。
  meta.instruction_spans = [spanInText(flat.parts, { from, to: flat.parts.length })];
}

/**
 * 协议投影路径的指令区间。
 *
 * 投影文本没有逐片段的对应关系，所以按**文本搜索**定位：取末条 user message 的纯文本内容，
 * 在投影结果里找它的最后一次出现，从那里到末尾即当前指令。
 *
 * 找不到（内容被投影改写过）→ 不写区间，退回全文判定 —— 与"标不出位置就别放宽"一致。
 */
function markProjectedInstructionSpans(
  parsed: Record<string, unknown>,
  projectedText: string,
  meta: Record<string, unknown>,
): void {
  const lastUser = lastUserContentOf(parsed);
  if (lastUser === null) return;
  const at = projectedText.lastIndexOf(lastUser);
  if (at < 0) return;
  // 区间从末条 user 起，但**同时**把 system / 配置面算作当前请求：它们不是"历史"，
  // 而是本次调用要发给上游的一部分。只圈 user 会让 `system` 里的凭据直接出境。
  // spanFrom 已返回数组——不要再包一层，否则是 [[{...}]]，isSpan 会把内层数组当对象过滤掉，
  // 结果是"有 spans 但过滤后为空 → 退回全文判定"，位置分级静默失效（2026-12-15 实测）。
  meta.instruction_spans = spanFrom({ start: at, end: projectedText.length }, configFaceSpans(parsed, projectedText));
}

/** 配置面（system / instructions）在投影文本里的区间；找不到则为空。 */
function configFaceSpans(parsed: Record<string, unknown>, text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const v of [parsed.system, parsed.instructions]) {
    const t = plainTextOf(v);
    if (t === null) continue;
    const at = text.indexOf(t);
    if (at >= 0) out.push({ start: at, end: at + t.length });
  }
  return out;
}

/** 合并主区间与附加区间（区间之间不重叠即可并列）。 */
function spanFrom(main: { start: number; end: number }, extra: readonly { start: number; end: number }[]): { start: number; end: number }[] {
  return extra.length === 0 ? [main] : [main, ...extra];
}

/** 末条 user message 的纯文本内容；取不到返回 null。 */
function lastUserContentOf(parsed: Record<string, unknown>): string | null {
  const msgs = parsed.messages;
  if (!Array.isArray(msgs)) return null;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!isRecord(m) || m.role !== "user") continue;
    return plainTextOf(m.content);
  }
  return null;
}

/** content 是字符串就直接用；是 parts 数组则拼出其中的 text。 */
function plainTextOf(content: unknown): string | null {
  if (typeof content === "string") return content.length > 0 ? content : null;
  if (!Array.isArray(content)) return null;
  const texts = content
    .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
    .filter((t) => t.length > 0);
  return texts.length === 0 ? null : texts.join("\n");
}

/** 最后一条 user message 的片段下标；没有则 null。 */
function lastUserIndex(
  spans: readonly { readonly role: string; readonly from: number; readonly to: number }[],
): number | null {
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    if (spans[i]!.role === "user") return spans[i]!.from;
  }
  return null;
}

/** 片段下标区间 → 展平文本里的字符区间（片段以 `\n` 连接，步长 = 长度 + 1）。 */
function spanInText(
  parts: readonly string[],
  span: { readonly from: number; readonly to: number },
): { readonly start: number; readonly end: number } {
  const start = startOffsets(parts)[span.from] ?? 0;
  const end = joinEndOffset(parts, span.to);
  return { start, end };
}

/** 前 `count` 个片段拼接后的长度（含分隔换行，但不含末尾那个）。 */
function joinEndOffset(parts: readonly string[], count: number): number {
  let n = 0;
  for (let i = 0; i < count; i += 1) n += (parts[i] ?? "").length + 1;
  return n > 0 ? n - 1 : 0;
}

/**
 * 声明"请求侧已具备结构信息"。
 *
 * 为什么必须有这一位（2026-12-01 事故的最后一环）：「没有工具载荷」与「调用方没声明」
 * 是两件不同的事。若用 `structured_spans` 缺席来同时表达两者，正文里的讨论文本就
 * 会退回到标点启发式——而那正是造成事故的反向判定。请求侧投影**一定**知道哪些片段
 * 是工具参数，所以这里无条件声明，并把"没有载荷"编码成空数组。
 *
 * 响应侧不声明该位：响应片段（模型正文）本就不是工具载荷，缺省语义即可。
 */
function markRequestStructureDeclared(meta: Record<string, unknown>): void {
  meta.structured_declared = true;
}

/** 请求侧：把 body JSON 展平为 text 投影 + meta。 */
export function buildRequestScanUnit(
  body: string,
  parsed: Record<string, unknown> | null,
  _headers: Readonly<Record<string, string>>,
  transport: Transport,
  proto?: { readonly format: WireFormat },
): ScanUnit {
  const meta: Record<string, unknown> = {};
  if (!parsed || typeof parsed !== "object") {
    // parsed 失败：原样 text，标记 malformed
    return withDecoded({ direction: "request", transport, text: body, meta, malformed: true });
  }
  if (typeof parsed.model === "string") meta.model_requested = parsed.model;
  return withDecoded({ direction: "request", transport, text: requestTextFor(parsed, meta, proto), meta });
}

interface DeclaredTool {
  readonly name: string;
  readonly fn: Record<string, unknown> | null;
}

/** tools[*] 的 name + function 包裹（扁平形态无 function）；无名字则该条不可判定。 */
function declaredToolOf(t: Record<string, unknown>): DeclaredTool | null {
  const fn = functionBoxOf(t);
  const name = toolNameOf(t, fn);
  return name === null ? null : { name, fn };
}

/** `tool.function` 盒子；非对象时缺席（扁平形态把字段放在工具自身）。 */
function functionBoxOf(t: Record<string, unknown>): Record<string, unknown> | null {
  return isRecord(t.function) ? t.function : null;
}

/** 工具名：优先 `function.name`，扁平形态退化为工具自身的 `name`。 */
function toolNameOf(t: Record<string, unknown>, fn: Record<string, unknown> | null): string | null {
  if (fn !== null && typeof fn.name === "string") return fn.name;
  return typeof t.name === "string" ? t.name : null;
}

/** parameters.required 里的字符串项（未声明 required 的工具返回 null）；扁平形态取工具自身的 parameters。 */
function requiredFieldsOf(t: Record<string, unknown>, fn: Record<string, unknown> | null): string[] | null {
  const params = fn ? fn.parameters : t.parameters;
  if (!isRecord(params)) return null;
  const req = stringItems(params.required);
  return req.length === 0 ? null : req;
}

/** 取出数组里的字符串项；不是数组时返回空（调用方据此判"未声明"）。 */
function stringItems(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

/**
 * D-12：请求体 tools 声明面提取。declared_tools = tools[*].function.name
 * （扁平形态退化为 tools[*].name）；declared_required = 工具名 → parameters.required
 * （仅收字符串项；未声明 required 的工具不进表 —— "缺 required" 子规则只对
 * 已声明 required 的工具适用）。
 */
function extractDeclaredTools(tools: readonly unknown[]): {
  declared_tools: string[];
  declared_required: Record<string, string[]>;
} {
  const names: string[] = [];
  const required: Record<string, string[]> = {};
  for (const t of tools) {
    if (!isRecord(t)) continue;
    const tool = declaredToolOf(t);
    if (tool === null) continue;
    names.push(tool.name);
    const req = requiredFieldsOf(t, tool.fn);
    if (req !== null) required[tool.name] = req;
  }
  return { declared_tools: names, declared_required: required };
}

/** core 据此把请求 meta 里的声明面键喂给响应侧扫描单元（只挑 declared_*，不夹带其他 meta）。 */
export function declaredToolsMeta(meta: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (meta.declared_tools !== undefined) out.declared_tools = meta.declared_tools;
  if (meta.declared_required !== undefined) out.declared_required = meta.declared_required;
  // v2b-A：线格式必须随声明面一路下传到响应侧。
  // 这是第三个"逐键构造导致静默丢弃"的点（前两个见 P1-2）：请求侧识别出了格式，
  // 若不带上这一键，响应侧就永远走既有 Chat 投影，Anthropic 的 content[] 与
  // Responses 的 output[] 依然不可见——那正是本 sprint 要消灭的那一半缺口。
  if (meta.wire_format !== undefined) out.wire_format = meta.wire_format;
  return out;
}

/** 从响应侧 meta 里取线格式（缺席 = 走既有 Chat 投影）。 */
function wireFormatOfMeta(meta: Readonly<Record<string, unknown>> | undefined): { readonly format: WireFormat } | undefined {
  const f = meta?.wire_format;
  return typeof f === "string" ? { format: f as WireFormat } : undefined;
}

/** 响应侧：SSE data 或 body 文本 → 扫描单元；已解析 JSON 时提取 model / usage / finish_reason。 */
/** 响应单元的 meta：声明面 + 请求模型 + 已解析出的结构字段。 */
function responseMetaOf(
  parsed: Record<string, unknown> | null,
  requestedModel: string | null,
  declaredMeta?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const meta: Record<string, unknown> = { ...declaredMeta };
  if (requestedModel) meta.model_requested = requestedModel;
  applyResponseFields(parsed, meta);
  return meta;
}

/** 把响应里可解析出的结构字段并入 meta；`parsed` 缺席即无可并入。 */
function applyResponseFields(parsed: Record<string, unknown> | null, meta: Record<string, unknown>): void {
  if (!parsed) return;
  if (typeof parsed.model === "string") meta.model_responded = parsed.model;
  if (isRecord(parsed.usage)) meta.usage = parsed.usage;
}

export function buildResponseScanUnit(
  text: string,
  parsed: Record<string, unknown> | null,
  requestedModel: string | null,
  transport: Transport,
  declaredMeta?: Readonly<Record<string, unknown>>,
  proto?: { readonly format: WireFormat },
): ScanUnit {
  // v2b-A：调用方未显式给协议时，按声明面里的 wire_format 走（这是响应侧的唯一接线点，
  // 三个调用点都只需经过 declaredToolsMeta 就会自动带上）。
  const effectiveProto = proto ?? wireFormatOfMeta(declaredMeta);
  // SL-01/D-12：声明面（declared_tools/declared_required）随单元下传；先展开，
  // 让下方解析出的结构性字段（model/usage/finish_reason）保持优先。
  const meta = responseMetaOf(parsed, requestedModel, declaredMeta);
  if (!parsed) {
    return withDecoded({ direction: "response", transport, text, meta, malformed: true });
  }
  // 非流式：wire 层的工具调用对象挂进 meta（T2a tool-call-shape 的输入）。独立于协议投影器：
  // 投影器只在请求侧记录结构化区间，响应侧的文本里工具名与 arguments 是分开的普通片段。
  attachToolCallShapes(meta, parsed, transport);
  return withDecoded({ direction: "response", transport, text: responseTextFor(parsed, meta, effectiveProto, transport, requestedModel), meta });
}

/** 响应侧文本：协议投影优先；否则沿用既有 Chat 展平（choices 逐段空串拼接）。 */
function responseTextFor(
  parsed: Record<string, unknown>,
  meta: Record<string, unknown>,
  proto: { readonly format: WireFormat } | undefined,
  transport: Transport,
  requestedModel: string | null,
): string {
  const direct = projectVia("response", parsed, proto?.format, transport, requestedModel);
  if (direct !== null) {
    markProtocolMeta(meta, direct);
    if (typeof parsed.stop_reason === "string") meta.finish_reason = parsed.stop_reason;
    return direct.text;
  }
  // 提取内容文本（choices[*].delta/message.content + **tool_calls/function_call.arguments**）
  const parts: string[] = [];
  const choiceMeta = collectChoiceParts(parsed, parts);
  if (choiceMeta.finish_reason !== undefined) meta.finish_reason = choiceMeta.finish_reason;
  return parts.join("");
}

/**
 * 非流式响应才挂结构化调用：流式逐帧的 arguments 是碎片，判定在 argsMerger 归并出的
 * 单元上做（见 buildMergedToolCallScanUnit 与 stream-delivery 的 scanMergedArgs）。
 */
function attachToolCallShapes(meta: Record<string, unknown>, parsed: Record<string, unknown>, transport: Transport): void {
  if (transport !== "non-stream") return;
  const calls = responseToolCallsOf(parsed);
  if (calls.length > 0) meta.tool_call_shapes = calls;
}

// ── SL-01（AC-V2a-01）：流式 tool-call arguments 跨 chunk 归并 ─────────────────

/**
 * 流式 delta.tool_calls arguments 归并器（AC-V2a-01）。
 *
 * v1 缺陷：流式管线逐帧扫描，而 OpenAI 兼容协议把 arguments 按**任意切点**分片进
 * 不同 SSE 帧（`delta.tool_calls[*].function.arguments` 增量拼接）。隐形字符的
 * 字面转义（如六字符的 `\u200b`）被帧边界切开时，任一单帧均无完整命中——
 * invisible-unicode-scan 的参数覆盖面从声明落空为事实漏检。
 *
 * 修法：同一 response 内按 tool_call index 累积片段，**归并完成后再进扫描域**
 * （不能逐 chunk 扫碎片）；不丢字节 = 任意切分点下重组结果与原始字符串逐字符
 * 相等（纯字符串拼接，零归一化）。归并只覆盖流式 delta 增量；非流式
 * message.tool_calls 与"流式传输但整段 JSON"的载体在单帧内载荷完整，
 * 由 buildResponseScanUnit 的逐帧提取直接覆盖，无需归并。
 */
export interface ToolCallArgsMerger {
  /** 吸收一帧的 parsed JSON（SSE data 解析结果；null / 非 chat 帧为 no-op）。 */
  feed(parsed: Record<string, unknown> | null): void;
  /**
   * 归并文本：各 tool_call 的片段按到达序拼接；**工具之间以 \n 分隔**——
   * 防止工具 A 尾部的半个转义与工具 B 开头的字符跨桶拼出原文里不存在的伪转义（FP 面）。
   * 工具顺序 = 首次到达序，不保证 index 序；判定不依赖工具顺序（只做逐行结构校验）。
   */
  mergedText(): string;
  /**
   * 已到达的工具调用（按首次到达序）：name 取携带名字的帧，arguments 为该调用归并后的
   * 参数串（未到达为空串）。`tool-call-shape` 需要它们——扫描文本里工具名与 arguments
   * 是分开的普通文本片段，checker 无法从文本还原调用结构（0.18.3 及之前的接线缺口）。
   */
  calls(): readonly { readonly name?: string; readonly arguments: string }[];
  /** 已累积的 tool_call 数（0 = 本流未出现工具调用载荷）。 */
  readonly toolCallCount: number;
  /** AC-V2a-14：arguments 累积是否越过 256 KiB 硬顶（越顶后不再增长）。 */
  readonly overflowed: boolean;
  /**
   * 最近一次 feed 是否真正吸收了工具载荷（名字或参数片段）。
   * #20 有界 hold 用它判定"本帧是否须暂存到归并判定完成再交付"——
   * 只有实际写入桶/名字的帧才是危险帧，纯文本帧照常转发。
   * 每次 feed 开头清空；越顶写入失败不置位（那类帧走 window_overflow 阻断路径）。
   */
  readonly frameHadPayload: boolean;
}

interface MergerState {
  readonly acc: Map<string, string>;
  readonly names: Map<string, string>;
  readonly order: string[];
  /** 每桶当前累积的 UTF-8 字节数；REPLACE 时用 priorBytes 从总量中扣回旧值。 */
  readonly bytesByKey: Map<string, number>;
  /** Responses `…done` 已成功写入的 item_id：后续同键 delta 直接忽略（done 携带完整参数）。 */
  readonly doneKeys: Set<string>;
  /** 最近一次 feed 是否写入了工具载荷；由 feed() 每次清空，writeBucket/recordName 成功时置位。 */
  frameHadPayload: boolean;
  bytes: number;
  overflowed: boolean;
}

export function createToolCallArgsMerger(format?: WireFormat): ToolCallArgsMerger {
  const state: MergerState = {
    acc: new Map(), names: new Map(), order: [], bytesByKey: new Map(), doneKeys: new Set(),
    frameHadPayload: false, bytes: 0, overflowed: false,
  };
  return {
    get toolCallCount() {
      return state.acc.size;
    },
    get overflowed() {
      return state.overflowed;
    },
    get frameHadPayload() {
      return state.frameHadPayload;
    },
    feed(parsed) {
      state.frameHadPayload = false;
      if (!parsed || typeof parsed !== "object") return;
      feedFrame(state, format, parsed);
    },
    mergedText() {
      let out = "";
      for (const v of state.acc.values()) out = out === "" ? v : out + "\n" + v;
      return out;
    },
    calls() {
      const out: { name?: string; arguments: string }[] = [];
      for (const key of state.order) {
        const name = state.names.get(key);
        const args = state.acc.get(key) ?? "";
        out.push(name === undefined ? { arguments: args } : { name, arguments: args });
      }
      return out;
    },
  };
}

/**
 * 单帧按线格式分派到对应的 delta 吸收器。
 *
 * 线格式由请求侧协议识别经 declaredToolsMeta → responseMeta 一路下传，一条流只认一种格式，
 * 三种键空间（chat `ci:ti` / anthropic `index` / responses `item_id`）永不混用。
 * 缺席/unknown/`"chat"` 一律走既有 Chat 投影（不新增阻断行为）。
 */
function feedFrame(state: MergerState, format: WireFormat | undefined, parsed: Record<string, unknown>): void {
  if (format === "anthropic-messages") {
    feedAnthropicFrame(state, parsed);
    return;
  }
  if (format === "openai-responses") {
    feedResponsesFrame(state, parsed);
    return;
  }
  const choices = parsed.choices;
  if (!Array.isArray(choices)) return;
  for (let ci = 0; ci < choices.length; ci++) feedChoiceDelta(state, ci, choices[ci]);
}

/** Anthropic Messages 流式帧：`content_block_start`（带 name）与 `content_block_delta.partial_json`。 */
function feedAnthropicFrame(state: MergerState, parsed: Record<string, unknown>): void {
  if (parsed.type === "content_block_start") {
    const block = objectField(parsed, "content_block");
    if (block === undefined || block.type !== "tool_use") return;
    const key = `a:${parsed.index ?? 0}`;
    recordName(state, key, typeof block.name === "string" ? block.name : null);
    return;
  }
  if (parsed.type !== "content_block_delta") return;
  const delta = objectField(parsed, "delta");
  if (delta === undefined || delta.type !== "input_json_delta") return;
  writeBucket(state, `a:${parsed.index ?? 0}`, delta.partial_json, "append");
}

/** OpenAI Responses 流式帧：按 type 分发到三类轻量处理器（各自 CCN 低于阻断阈值）。 */
function feedResponsesFrame(state: MergerState, parsed: Record<string, unknown>): void {
  const type = parsed.type;
  if (type === "response.output_item.added") {
    responsesAdded(state, parsed);
    return;
  }
  if (type === "response.function_call_arguments.done") {
    responsesDone(state, parsed);
    return;
  }
  if (type === "response.function_call_arguments.delta") responsesDelta(state, parsed);
}

function responsesAdded(state: MergerState, parsed: Record<string, unknown>): void {
  const item = objectField(parsed, "output_item");
  if (item === undefined) return;
  const key = `r:${item.id ?? 0}`;
  recordName(state, key, typeof item.name === "string" ? item.name : null);
}

function responsesDone(state: MergerState, parsed: Record<string, unknown>): void {
  const key = `r:${parsed.item_id ?? 0}`;
  const written = writeBucket(state, key, parsed.arguments, "replace");
  // done 携带完整参数：只有成功写入（未越顶）才封键；失败则 overflowed 已置位，整体阻断。
  if (written) state.doneKeys.add(key);
}

function responsesDelta(state: MergerState, parsed: Record<string, unknown>): void {
  const key = `r:${parsed.item_id ?? 0}`;
  // done 已封键后到达的迟到 delta 是重复片段（完成帧带全量），直接忽略，避免二次拼接。
  if (state.doneKeys.has(key)) return;
  writeBucket(state, key, parsed.delta, "append");
}

type BucketMode = "append" | "replace";

/**
 * 单桶写入：check-then-write 在同一同步块内完成，无 await，无部分写回。
 *
 * 越顶（桶数硬上限 64 或全流 256KiB）时置 `overflowed` 并原样返回 false，
 * `acc` / `bytesByKey` / `bytes` 均不变；`overflowed` 是粘性标志，由 scanMergedArgs
 * 唯一消费（报 window_overflow 并阻断）。成功路径只经 commitBucket 一次落三处状态。
 */
function writeBucket(state: MergerState, key: string, value: unknown, mode: BucketMode): boolean {
  if (state.overflowed) return false;
  if (typeof value !== "string") return false;
  const candidate = mode === "append" ? (state.acc.get(key) ?? "") + value : value;
  const candidateBytes = Buffer.byteLength(candidate, "utf8");
  const priorBytes = state.bytesByKey.get(key) ?? 0;
  const isNewKey = !state.acc.has(key);
  const wouldExceed = isNewKey && state.acc.size >= 64;
  if (wouldExceed || state.bytes - priorBytes + candidateBytes > STREAM_WINDOW_OVERFLOW_LIMIT) {
    state.overflowed = true;
    return false;
  }
  commitBucket(state, key, candidate, candidateBytes, priorBytes);
  state.frameHadPayload = true;
  return true;
}

/** 三处状态一次落地，消除"校验后、写入中"的部分写回窗口。 */
function commitBucket(state: MergerState, key: string, candidate: string, candidateBytes: number, priorBytes: number): void {
  state.acc.set(key, candidate);
  state.bytesByKey.set(key, candidateBytes);
  state.bytes = state.bytes - priorBytes + candidateBytes;
  noteBucket(state, key);
}

/** 桶键 = choice 序 + tool_call index（协议字段；缺省退化为帧内数组位）——
 * 跨帧稳定，保证同一 tool_call 的片段落进同一桶按到达序拼接。 */
function toolCallBucketKey(ci: number, ti: number, t: Record<string, unknown>): string {
  return `${ci}:${typeof t.index === "number" ? t.index : ti}`;
}

/** 工具名：`function.name`（包裹）或 `name`（扁平，含 legacy function_call）。 */
function toolCallNameOf(t: Record<string, unknown>): string | null {
  return toolNameOf(t, functionBoxOf(t));
}

/** 登记桶的首次到达序（calls() 的输出顺序与 mergedText 一致）。 */
function noteBucket(state: MergerState, key: string): void {
  if (!state.order.includes(key)) state.order.push(key);
}

/** 记下桶对应的工具名：只收首个非空字符串（后续帧的 name 通常缺席）。 */
function recordName(state: MergerState, key: string, name: string | null): void {
  if (name === null || name === "" || state.names.has(key)) return;
  state.names.set(key, name);
  noteBucket(state, key);
  state.frameHadPayload = true;
}

/** 单条 tool_call 的名字与 arguments 片段入桶（function 包裹 / 扁平两种形态）。 */
function feedToolCall(state: MergerState, ci: number, ti: number, t: unknown): void {
  if (!isRecord(t)) return;
  const key = toolCallBucketKey(ci, ti, t);
  recordName(state, key, toolCallNameOf(t));
  appendFragment(state, key, argumentsOfCall(t));
}

/** 工具调用的 arguments 载荷：有 `function` 盒子取盒子里，否则取扁平形态的字段。 */
function argumentsOfCall(t: Record<string, unknown>): unknown {
  const fn = t.function;
  return fn === undefined ? t.arguments : functionBoxOf(t)?.arguments;
}

/** 吸收单条 choice 的 delta：tool_calls 数组按 index 分桶，旧式 function_call 单独一桶。 */
/** 字符串才收（其余形态不是内容，收了只会制造噪声）。 */
function pushIfString(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value);
}

/** 非 null、非数组的对象（JSON 层面唯一的"记录"形态）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 取一个对象字段；不是记录时返回 undefined。 */
function objectField(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const inner = value[key];
  return isRecord(inner) ? inner : undefined;
}

/** 旧式 `function_call` 增量（与 `tool_calls[]` 二选一，OpenAI 两种形态并存）。 */
function feedLegacyFunctionCall(state: MergerState, ci: number, delta: Record<string, unknown>): void {
  const fc = objectField(delta, "function_call");
  if (fc === undefined) return;
  const key = `${ci}:fc`;
  recordName(state, key, toolCallNameOf(fc));
  appendFragment(state, key, fc.arguments);
}

function feedChoiceDelta(state: MergerState, ci: number, choice: unknown): void {
  const delta = objectField(choice, "delta");
  if (delta === undefined) return;
  if (Array.isArray(delta.tool_calls)) {
    for (let ti = 0; ti < delta.tool_calls.length; ti += 1) feedToolCall(state, ci, ti, delta.tool_calls[ti]);
  }
  feedLegacyFunctionCall(state, ci, delta);
}

/** arguments 协议为 string 且流式分片只对 string 有意义；对象形态直发由逐帧单元覆盖（非字符串不归并）。
 *  累积按 UTF-8 字节封顶 256 KiB（AC-V2a-14 同口径）：越顶即停，防止无界内存与越顶后的重扫。 */
/**
 * 记入一段增量字节；超限时把 state 标记为 overflowed 并返回 false。
 *
 * 与 `appendFragment` 拆开是因为两件事：**能不能再收**（容量判定）与
 * **收到哪里去**（按 key 累积）。合在一起时 CCN 6，且溢出这条早退路径
 * 在测试里很难被单独瞄准。
 */
function accountBytes(state: MergerState, args: string): boolean {
  if (state.overflowed) return false;
  const add = Buffer.byteLength(args, "utf8");
  if (exceedsWindowOverflowLimit(state.bytes, add)) {
    state.overflowed = true;
    return false;
  }
  state.bytes += add;
  return true;
}

function appendFragment(state: MergerState, key: string, args: unknown): void {
  if (typeof args !== "string" || args.length === 0) return;
  if (!accountBytes(state, args)) return;
  noteBucket(state, key);
  const prev = state.acc.get(key);
  state.acc.set(key, prev === undefined ? args : prev + args);
}

/**
 * 归并文本 → 扫描单元（AC-V2a-01）：与逐帧单元同一套转义还原投影（withDecoded），
 * 使 `\u200b` 跨帧切开的字面转义在归并后经 decoded 投影命中。meta 只携带下传的
 * 声明面（declared_tools/declared_required）——不携带 model_*，避免喂出
 * model-label-consistency 的结构性噪声 finding。
 */
export function buildMergedToolCallScanUnit(
  text: string,
  declaredMeta?: Readonly<Record<string, unknown>>,
  calls?: readonly { readonly name?: string; readonly arguments?: string }[],
): ScanUnit {
  const meta = attachCallsMeta({ ...declaredMeta }, calls);
  return withDecoded({ direction: "response", transport: "stream", text, meta });
}

/** 归并单元 meta：有结构化调用时挂上；空或缺席不写键（既有调用点的行为不变）。 */
function attachCallsMeta(
  meta: Record<string, unknown>,
  calls?: readonly { readonly name?: string; readonly arguments?: string }[],
): Record<string, unknown> {
  if (calls === undefined || calls.length === 0) return meta;
  return { ...meta, tool_call_shapes: calls };
}

/**
 * 附加转义还原投影。契约：无转义序列时不产出 `decoded` 字段，
 * 使 `scanTexts()` 退化为单遍扫描（与修复前行为逐字一致，零额外开销、零误报面）。
 */
function withDecoded(unit: ScanUnit): ScanUnit {
  const decoded = decodeEscapes(unit.text);
  return decoded === unit.text ? unit : { ...unit, decoded };
}

/**
 * 从扫描单元 meta 取"当前指令"区间。
 *
 * 缺席（没有 user message / 解析失败）时返回 undefined —— 那意味着按全文判定，
 * 宁可严格，也不因为"标不出位置"而放宽。
 */
export function instructionSpansOf(
  meta: Readonly<Record<string, unknown>>,
): readonly { readonly start: number; readonly end: number }[] | undefined {
  const v = meta.instruction_spans;
  if (!Array.isArray(v)) return undefined;
  const spans = v.filter(isSpan);
  return spans.length === 0 ? undefined : spans;
}


function isSpan(v: unknown): v is { readonly start: number; readonly end: number } {
  if (v === null || typeof v !== "object") return false;
  const s = v as { start?: unknown; end?: unknown };
  return typeof s.start === "number" && typeof s.end === "number";
}

