// @no-test-required: 测试在 tests/request-instruction-spans.test.ts（经真实网关与请求判定路径覆盖）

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
