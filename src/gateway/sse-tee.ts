/**
 * @test REQ-VETO-002
 * @intent SSE 帧解析：`data: <json>\n\n` → payload。v1 只支持 chat.completions 常用形态；
 *         无法解析时返回 null（上层置 malformed: true）。
 */

export interface SseFrame {
  readonly raw: string;
  readonly event?: string;
  readonly data?: string;
}

/** 单帧字段解析：`event:` 取末次，`data:` 多行以 `\n` 拼接（SSE 规范）。 */
/** SSE 字段名含冒号（协议规定 `field: value`）；切片直接按名字长度走，免得再写一遍数字。 */
const SSE_EVENT_FIELD = "event:";
const SSE_DATA_FIELD = "data:";

function toFrame(raw: string): SseFrame {
  const acc: FrameAcc = {};
  for (const line of raw.split("\n")) applyLine(line, acc);
  return { raw, ...(acc.event !== undefined ? { event: acc.event } : {}), ...(acc.data !== undefined ? { data: acc.data } : {}) };
}

/** 逐行累加器；两个字段都可能缺席，选项键据此决定是否写出。 */
interface FrameAcc {
  event?: string;
  data?: string;
}

/** 一行 SSE 字段 → 累加器。非 `event:`/`data:` 行忽略（id/retry 等与本网关无关）。 */
function applyLine(line: string, acc: FrameAcc): void {
  if (line.startsWith(SSE_EVENT_FIELD)) {
    acc.event = line.slice(SSE_EVENT_FIELD.length).trim();
    return;
  }
  if (line.startsWith(SSE_DATA_FIELD)) acc.data = appendData(acc.data, line);
}

/** 多行 `data:` 按协议以换行相连（首行不加前导换行）。 */
function appendData(prev: string | undefined, line: string): string {
  const value = line.slice(SSE_DATA_FIELD.length).trimStart();
  return prev === undefined ? value : `${prev}\n${value}`;
}

/** 从字节流中拆 SSE 帧；返回剩余未解析缓冲。 */
export function parseSseFrames(buf: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let rest = buf;
  for (let idx = rest.indexOf("\n\n"); idx >= 0; idx = rest.indexOf("\n\n")) {
    frames.push(toFrame(rest.slice(0, idx)));
    rest = rest.slice(idx + 2);
  }
  return { frames, rest };
}

export function tryParseJson(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 生成 veto-mid-stream 终止流事件（AC-VETO-002-03 契约）。 */
/**
 * veto 事件：告诉客户端"流在这里被网关截断"。
 *
 * `reason` 区分截断成因——这对客户端是**可编程的信号**，不是日志措辞：
 *   - `rule_hit`：内容被判为危险（客户端应把已收到的部分视为不可信）
 *   - `scan_budget_exhausted`：网关的资源预算用完（内容是**未判定**，不是已判为危险）
 * 客户端对这两种的响应应当不同：前者要撤回/告警，后者要重新请求或缩短上下文。
 */
export type VetoReason = "rule_hit" | "scan_budget_exhausted";

function ruleIdProp(reason: VetoReason, ruleId: string | undefined): { rule_id?: string } {
  return reason === "rule_hit" && ruleId !== undefined ? { rule_id: ruleId } : {};
}

export function encodeVetoEvent(deliveredChunks: number, reason: VetoReason, ruleId?: string): string {
  const payload = JSON.stringify({
    error: {
      code: "llmveto:veto-mid-stream",
      delivered_chunks: deliveredChunks,
      reason,
      ...ruleIdProp(reason, ruleId),
    },
  });
  return `event: error\ndata: ${payload}\n\n`;
}
