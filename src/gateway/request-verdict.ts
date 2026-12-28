// @no-test-required: 由 tests/instruction-span-e2e.test.ts 与集成测试经真实网关覆盖

/**
 * 请求侧判定（2026-12-15 从 core.ts 抽出）。
 *
 * 抽出的直接理由是 core.ts 触到 1150 行上限；内容上它也是自洽的一段：把"扫过的输入
 * 变成裁决"单独成模块，core 只管编排。
 */
import type { EvidenceFinding } from "../evidence/schema.ts";
import { decide } from "../policy/engine.ts";
import { blockingCauseOf, type BlockingCause } from "./blocking-cause.ts";
import type { EscapeApplication } from "./escape-gate.ts";
import type { PolicyInput } from "../policy/engine.ts";
import { instructionSpansOf } from "./instruction-spans.ts";

/** blockWith 的两种结果：仍阻断（outcome）或单次逃生成功（escape）。 */
export type BlockResult<T> =
  | { readonly kind: "blocked"; readonly outcome: T }
  | { readonly kind: "escaped"; readonly escape: EscapeApplication };

/** 请求侧判定的产出：声明面、命中列表、降级标记，以及（可选）立即返回的阻断结果。 */
export interface RequestVerdict<T> {
  readonly declaredMeta: Readonly<Record<string, unknown>>;
  readonly reqFindings: EvidenceFinding[];
  readonly degraded: boolean;
  readonly outcome: T | null;
  /** REQ-ESC-006：请求被逃生放行时的授权留痕（与 outcome 互斥）。 */
  readonly escape?: EscapeApplication;
}

/** 判定所需的、来自 core 的协作函数（显式传入以避免循环依赖）。 */
export interface JudgeDeps<T> {
  readonly acceptedRules: () => readonly string[];
  readonly flatten: (inputs: readonly PolicyInput[]) => EvidenceFinding[];
  readonly declaredMeta: (meta: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;
  readonly blockWith: (findings: EvidenceFinding[], degraded: boolean, body: string, cause: BlockingCause) => BlockResult<T>;
}

/**
 * 判定请求侧的扫描结果。
 *
 * 位置分级：只有"当前指令"（末条 user 及其后的工具调用）区间内的命中可升 block；
 * 历史里的危险示例与凭据样例照常进 evidence，但不因为会话里出现过就拦住后续每一轮。
 * 这是 2026-12-15 事故的修法——那天一次 1.75MB 请求命中 17 条规则，偏移全在会话历史里。
 *
 * @param rawBody 客户端原始字节：evidence 的 request_body_sha256 必须对应它，
 *                而不是投影文本（投影会丢字段顺序、改换行）。
 */
export function judgeRequest<T>(
  inputs: readonly PolicyInput[],
  scanUnitMeta: Readonly<Record<string, unknown>>,
  rawBody: string,
  deps: JudgeDeps<T>,
): RequestVerdict<T> {
  // SL-01/D-12：请求体 tools 声明面（declared_tools/declared_required）提取自请求扫描
  // 单元 meta，下传给响应侧全部扫描单元（非流式 / 流式逐帧 / 归并单元）。
  const opts = {
    acceptedRules: deps.acceptedRules(),
    ...withSpans(instructionSpansOf(scanUnitMeta)),
  };
  const decision = decide(inputs, opts);
  const findings = deps.flatten(inputs);
  const base = {
    declaredMeta: deps.declaredMeta(scanUnitMeta),
    reqFindings: findings,
    degraded: decision.degraded,
  };
  if (decision.action !== "block") return { ...base, outcome: null };
  const result = deps.blockWith(findings, decision.degraded, rawBody, blockingCauseOf(inputs, decision, opts));
  if (result.kind === "escaped") return { ...base, outcome: null, escape: result.escape };
  return { ...base, outcome: result.outcome };
}

/** 区间缺席时让键整体不出现（exactOptionalPropertyTypes 下不能用 undefined 赋值）。 */
function withSpans(
  spans: readonly { readonly start: number; readonly end: number }[] | undefined,
): { instructionSpans?: readonly { readonly start: number; readonly end: number }[] } {
  return spans === undefined ? {} : { instructionSpans: spans };
}
