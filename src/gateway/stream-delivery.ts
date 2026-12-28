/**
 * 流式交付（2026-12-04 从 `core.ts` 拆出）。
 *
 * 这个模块承担响应流的逐帧扫描与交付：SSE 帧切分、逐帧判定、veto 截断、tool_call
 * arguments 跨帧归并、留痕去重。它与"请求侧判定"和"非流式响应"共享很少的状态，却占了
 * `core.ts` 近 250 行——混在一起时，一个只改流式的地方也会让 core 的复杂度基线上涨。
 *
 * **依赖是注入的窄接口，不是 `GatewayCore` 本身**：这里只需要四个扫描方法和一组纯函数。
 * 传进整个 core 会让本模块可以顺手访问它不该碰的状态（"能访问"与"该访问"是两件事），
 * 也让单测必须构造一个完整 core 才能测一帧的处置。
 */

import { performance } from "node:perf_hooks";
import type { ActionTaken, ScanUnit, ScanWindow } from "../shared/types.ts";
import type { WireFormat } from "./protocols/types.ts";
import type { EvidenceFinding } from "../evidence/schema.ts";
import type { PolicyInput } from "../policy/engine.ts";
import type { CanaryRequestMeta } from "./core.ts";
import type { createDangerousCommandDedup } from "../checkers/dangerous-command-scan.ts";
import type { BehaviorScenario } from "../policy/engine.ts";
import { decide, decideRequestAndResponse, pickScenario } from "../policy/engine.ts";
import { blockingCauseOf } from "./blocking-cause.ts";
import type { EscapeApplication } from "./escape-gate.ts";
import { resolveActionTaken } from "../policy/mapping.ts";
import { buildMergedToolCallScanUnit, createToolCallArgsMerger } from "./scan-unit.ts";
import { STREAM_BUDGET } from "./budget-tiers.ts";
import { createWindowStore, type WindowStore } from "./window-store.ts";
import { HTTP_STATUS } from "../shared/http-status.ts";
import { encodeVetoEvent, parseSseFrames, type SseFrame } from "./sse-tee.ts";

/** 流式路径用到的扫描能力（由 `GatewayCore` 实现，见 `core.ts` 的 `streamDeps`）。 */
export interface StreamScanCore {
  scanResponseStreamChunk(
    windows: ReadonlyMap<string, ScanWindow>,
    chunkData: string,
    requestedModel: string | null,
    declaredMeta?: Readonly<Record<string, unknown>>,
    opts?: { readonly advance?: boolean },
  ): { inputs: PolicyInput[]; nextWindows: ReadonlyMap<string, ScanWindow>; parsed: Record<string, unknown> | null };
  scanResponseStreamUnit(
    windows: ReadonlyMap<string, ScanWindow>,
    unit: ScanUnit,
    opts?: { readonly advance?: boolean },
  ): { inputs: PolicyInput[]; nextWindows: ReadonlyMap<string, ScanWindow> };
  scanWithDangerousCommandDedup(unit: ScanUnit, dedup: ReturnType<typeof createDangerousCommandDedup>): PolicyInput[];
  acceptedRules(): readonly string[];
}

/** 与 `core.ts` 同名的重投影标记：归并文本是已消费内容的重放，累积型 checker 据此跳过。 */
export const REPROJECTION_META_KEY = "llmveto_reprojected" as const;

/** 流式交付的最终产出（与 `ChatOutcome` 对齐；core 侧只取这些字段）。 */
export interface StreamOutcome {
  readonly status: number;
  readonly body: string;
  readonly sse?: AsyncIterable<string>;
  readonly actionTaken: ActionTaken;
  readonly findings: EvidenceFinding[];
  readonly deliveredChunks: number;
  readonly scenario: BehaviorScenario;
  readonly reason?: string | undefined;
  readonly forwardedBody: string;
  readonly canaryMeta: CanaryRequestMeta | null;
  /** 上游自报的响应模型；流式下这是唯一可靠来源（body 恒为空）。 */
  readonly modelResponded?: string | null;
  /** REQ-ESC-006：请求侧逃生留痕。 */
  readonly escape?: EscapeApplication;
}

/** 流式状态机与判定函数需要的**非扫描**钩子（由 core 注入，避免本模块反向依赖 core）。 */
export interface StreamHelpers {
  /** 把 checker 输入折算成证据条目（含 error 条目）；带账本时按请求去重。 */
  flatten(inputs: readonly PolicyInput[], ledger: FindingLedger | undefined): EvidenceFinding[];
  /** 顶层 reason 的单点推导。 */
  reasonOf(findings: readonly EvidenceFinding[], gatewayReasons?: readonly string[]): string | undefined;
  /** 归并扫描时的去重包装（与 core 的非流式路径共用）。 */
  withDedupScan(
    meta: Record<string, unknown>,
    regular: readonly PolicyInput[],
    dedup: readonly PolicyInput[],
  ): readonly PolicyInput[];
}

/** 逐请求留痕去重账本：checkerId → 已记过的 rule_id。 */
export type FindingLedger = Map<string, Set<string>>;

/**
 * 从响应 meta 读线格式：只接受三种已知值，其余（缺席/unknown/脏数据）一律 undefined，
 * 让归并器回落到既有 Chat 投影路径。窄化在这里单点完成，调用方不碰原值。
 */
function wireFormatOf(meta: Readonly<Record<string, unknown>>): WireFormat | undefined {
  const f = meta.wire_format;
  return f === "chat" || f === "anthropic-messages" || f === "openai-responses" ? f : undefined;
}

/**
 * 区间缺席时让键整体不出现（exactOptionalPropertyTypes 下不能用 undefined 赋值）。
 * 抽成函数是为了不把那一个三元分支算进调用方的 CCN（复杂度棘轮不放宽）。
 */
function spansProp(
  spans: readonly { readonly start: number; readonly end: number }[] | undefined,
): { instructionSpans?: readonly { readonly start: number; readonly end: number }[] } {
  return spans === undefined ? {} : { instructionSpans: spans };
}

/** handleStreaming 入参：请求侧扫描结果 + 已注入的转发体 + 上游响应体流。 */
export interface StreamParams {
  readonly core: StreamScanCore;
  readonly helpers: StreamHelpers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly requested: string | null;
  readonly responseMeta: Record<string, unknown>;
  readonly requestInputs: readonly PolicyInput[];
  /**
   * 请求侧「当前指令」区间（#15）。响应侧重判会重新合并请求输入，必须带上它，
   * 否则请求侧已按位置分级降为 warn 的历史命中会在响应第一帧被重新升成 block
   * （表现为 veto-mid-stream / delivered_chunks=0）。响应输入本身不参与区间判定。
   */
  readonly instructionSpans?: readonly { readonly start: number; readonly end: number }[];
  readonly degraded: boolean;
  readonly reqFindings: readonly EvidenceFinding[];
  readonly forwardedBody: string;
  readonly canaryMeta: CanaryRequestMeta | null;
  readonly gwReasons: readonly string[] | undefined;
  readonly cmdDedup: ReturnType<typeof createDangerousCommandDedup>;
  /** REQ-ESC-006：请求侧逃生留痕（透传到 outcome/evidence）。 */
  readonly escape?: EscapeApplication;
}

/** 流式交付的跨帧可变状态：扫描窗口、归并桶与交付计数同住一处，收束时由 getter 读真值。 */
interface StreamState {
  readonly core: StreamScanCore;
  readonly helpers: StreamHelpers;
  readonly windows: WindowStore;
  readonly requested: string | null;
  readonly responseMeta: Record<string, unknown>;
  readonly requestInputs: readonly PolicyInput[];
  /** 请求侧指令区间（#15）：只作用于请求输入那一组判定，见 `decideRequestAndResponse`。 */
  readonly instructionSpans?: readonly { readonly start: number; readonly end: number }[];
  readonly argsMerger: ReturnType<typeof createToolCallArgsMerger>;
  /** 危险命令去重（0.6.0）：与请求侧共持一份，响应里复述请求中的同一命令不再二次告警。 */
  readonly cmdDedup: ReturnType<typeof createDangerousCommandDedup>;
  readonly allFindings: EvidenceFinding[];
  /** REQ-ESC-006：请求逃生已豁免的请求侧 finding 不再参与响应阶段阻断。 */
  readonly escape?: EscapeApplication;
  /** 最近一帧上报的响应模型（上游逐帧自报；全流一致是常态，取最后一次以便缺帧时不丢）。 */
  respondedModel: string | null;
  /** 逐帧去重账本：仅观测类 checker 的重复留痕被合并（见 CheckerSpec.dedupeStreamFindings）。 */
  readonly findingLedger: FindingLedger;
  pending: string;
  /**
   * #20 有界 hold：含工具调用载荷的帧暂存于此，待判定稳定（[DONE]/EOF）才放行。
   * 违规时整批丢弃——确保"字节交付前已完成判定"。纯文本帧不入此缓冲。
   * 有界性由 merger 的 256 KiB / 64 桶上限保证：越顶即 window_overflow 阻断，缓冲随之丢弃。
   */
  heldToolFrames: string[];
  deliveredChunks: number;
  /** 本流累计的 checker 实际耗时（毫秒，单调时钟）；请求级预算据此判断是否超限。 */
  scannedMs: number;
  /** 已扫描帧数（兜底计数，防极快流耗尽计时器精度）。 */
  scannedFrames: number;
  /** 因预算耗尽而终止（与"因内容命中而终止"区分，由 reason 区分两者）。 */
  budgetExhausted: boolean;
  terminated: boolean;
  degradedSeen: boolean;
  mergedOverflowReported: boolean;
  /** 响应侧阻断归因：最近一次 veto 的主规则 id（预算耗尽不带）。 */
  vetoRuleId: string | undefined;
}

/**
 * 本流是否已超出请求级预算。
 *
 * 这是**资源度量，不是内容判定**：达到阈值只说明"网关为这条流花了多少时间"，
 * 不能推断该流可疑。因此超限时写的是 `reason: scan_budget_exhausted`，
 * 不产生任何 finding——把资源事实伪装成内容命中会让 evidence 消费者误读。
 */
function budgetExceeded(st: StreamState): boolean {
  return st.scannedFrames >= STREAM_BUDGET.maxFrames || st.scannedMs >= STREAM_BUDGET.maxScanMs;
}

/** 记下本帧的响应模型。`null` 帧不覆盖已有值：上游中途少报一帧不代表它换了模型。 */
function captureRespondedModel(st: StreamState, parsed: Record<string, unknown> | null): void {
  if (parsed !== null && typeof parsed.model === "string") st.respondedModel = parsed.model;
}

/**
 * 一帧的处置结论。
 *
 * 用枚举而不是 `boolean`：`true` 曾同时表示"命中安全规则"与"预算耗尽"，
 * 调用方无法区分这两件事——前者是内容判定，后者是资源事实，下游要据此做不同的决策
 * （前者复核内容，后者复核"这段流没扫完"）。
 */
type ScanVerdict = "continue" | "block" | "budget_exhausted";

/** 交付前扫描（含非 SSE 内容）：返回本帧的处置结论，调用方据 block/budget 改发 veto。 */
function scanDelivered(st: StreamState, text: string): ScanVerdict {
  // 请求级预算：累计**实际扫描耗时**（不是流存活时间），超限即终止。
  // 判在扫描之前：已超限的流不该再花更多时间在它上面。
  // 注意 `scanResponseStreamChunk` 内部会跑完所有 checker（经 scanResponseStreamUnit），
  // 所以这里测到的就是完整的判定开销，不是只测了外壳。
  if (budgetExceeded(st)) {
    st.budgetExhausted = true;
    return "budget_exhausted";
  }
  const t0 = performance.now();
  const scan = st.core.scanResponseStreamChunk(st.windows, text, st.requested, st.responseMeta);
  st.scannedMs += performance.now() - t0;
  st.scannedFrames += 1;
  captureRespondedModel(st, scan.parsed);
  st.argsMerger.feed(scan.parsed); // 帧内 delta 片段进归并桶（归并后统一扫描，不逐 chunk 扫碎片）
  // 0.6.0 去重只覆盖非流式与归并单元：逐帧窗口才承载跨帧命令拼接（dangerous-command-scan 的
  // 流式语义），用逐帧原文另做一遍去重扫描会丢跨帧命中（2026-11-24 实测回归）。
  const inputs = scan.inputs;
  st.allFindings.push(...st.helpers.flatten(inputs, st.findingLedger));
  const d = deliveryDecision(st, inputs);
  if (d.degraded) st.degradedSeen = true;
  if (d.action === "block") {
    st.vetoRuleId = responseBlockRuleId(st, inputs);
    return "block";
  }
  st.vetoRuleId = undefined;
  return "continue";
}

/**
 * 交付阶段的判定域（REQ-ESC-006）：请求侧逃生已豁免的 finding 不得在后续帧再次
 * 阻断同一请求——逃生请求的响应阶段只判响应输入；未逃生时保持既有的合并判定。
 */
function deliveryDecision(st: StreamState, inputs: readonly PolicyInput[]): ReturnType<typeof decideRequestAndResponse> {
  const acceptedRules = st.core.acceptedRules();
  if (st.escape !== undefined) return decide(inputs, { acceptedRules });
  return decideRequestAndResponse(st.requestInputs, inputs, {
    acceptedRules,
    ...spansProp(st.instructionSpans),
  });
}

/** 响应输入单独归因（请求输入在流进入前已判定，不参与 veto 的 rule_id）。 */
function responseBlockRuleId(st: StreamState, inputs: readonly PolicyInput[]): string | undefined {
  const acceptedRules = st.core.acceptedRules();
  const responseDecision = decide(inputs, { acceptedRules });
  if (responseDecision.action !== "block") return undefined;
  return blockingCauseOf(inputs, responseDecision, { acceptedRules }).primary?.ruleId;
}

/**
 * 归并缓冲溢出只报一次（window_overflow）；注册表缺项也不得抛错，合成 scanner_error 的威胁面兜底。
 * 威胁映射由调用方经 `threatOf` 注入，避免本模块直接依赖 registry。
 */
function reportArgsOverflow(st: StreamState, threatOf: (id: string) => string | undefined): void {
  if (st.mergedOverflowReported) return;
  st.mergedOverflowReported = true;
  st.allFindings.push({
    checker: "tool-call-shape",
    threat: threatOf("tool-call-shape") ?? "T2a",
    verdict: "error",
    rule_id: "window_overflow",
  });
}

/** 归并内容为空（既无参数片段也无可判定的调用形状）→ 无需扫描。 */
function hasMergedPayload(merged: string, calls: readonly unknown[]): boolean {
  return merged !== "" || calls.length > 0;
}

function scanMergedArgs(st: StreamState, threatOf: (id: string) => string | undefined): boolean {
  if (st.argsMerger.overflowed) {
    reportArgsOverflow(st, threatOf);
    return true;
  }
  return scanMergedPayload(st);
}

function scanMergedPayload(st: StreamState): boolean {
  const merged = st.argsMerger.mergedText();
  const calls = st.argsMerger.calls();
  if (!hasMergedPayload(merged, calls)) return false;
  const mergedUnit = buildMergedToolCallScanUnit(merged, st.responseMeta, calls);
  const scan = st.core.scanResponseStreamUnit(st.windows, mergedUnit, { advance: false });
  const dedupInputs = st.core.scanWithDangerousCommandDedup(mergedUnit, st.cmdDedup);
  const inputs = st.helpers.withDedupScan(st.responseMeta, scan.inputs, dedupInputs);
  st.allFindings.push(...st.helpers.flatten(inputs, st.findingLedger));
  const d = deliveryDecision(st, inputs);
  if (d.degraded) st.degradedSeen = true;
  if (d.action === "block") {
    st.vetoRuleId = responseBlockRuleId(st, inputs);
    return true;
  }
  return false;
}

type FrameStep =
  | { readonly kind: "veto"; readonly why: "block" | "budget" }
  | { readonly kind: "hold"; readonly text: string }
  | { readonly kind: "emit"; readonly text: string; readonly delivers: boolean };

/** 单帧处置：非 `data:` 帧（上游按 body 判模态而回整段 JSON 时即此类）同样先扫描后转发：
 * transport=stream 由本端判定（`?stream=1` / 头），与上游模态可能不一致，免检直通会让
 * 该子类的响应侧 checker 全部落空（R2-N1 扫描回归）。 */
function stepForFrame(st: StreamState, f: SseFrame, threatOf: (id: string) => string | undefined): FrameStep {
  if (f.data === undefined) return stepRawFrame(st, f.raw, threatOf);
  if (f.data === "[DONE]") return emitStepWithHeld(st, f.data, false);
  // SL-01：归并增量扫描在交付当前帧之前——跨帧才完整的载荷此刻已可判定
  const veto = vetoReason(st, f.data, threatOf);
  if (veto !== null) return { kind: "veto", why: veto };
  // #20：含工具调用载荷的帧暂存，待归并判定稳定（[DONE] / EOF）后再放行；
  // 纯文本帧照常交付，不增加全局延迟。frameHadPayload 由本帧 feed 置位。
  if (st.argsMerger.frameHadPayload) return { kind: "hold", text: `data: ${f.data}\n\n` };
  return emitStep(f.data, true);
}

/** [DONE] 帧：先放行此前暂存的合法工具帧（在终止帧之前），再发 [DONE]。 */
function emitStepWithHeld(st: StreamState, data: string, delivers: boolean): FrameStep {
  const held = flushHeld(st);
  return { kind: "emit", text: held + `data: ${data}\n\n`, delivers };
}

/** 取出暂存的合法工具帧文本，清空缓冲并计入真实交付数。 */
function flushHeld(st: StreamState): string {
  if (st.heldToolFrames.length === 0) return "";
  const text = st.heldToolFrames.join("");
  st.deliveredChunks += st.heldToolFrames.length;
  st.heldToolFrames = [];
  return text;
}

/** 交付一帧；`delivers` 表示是否计入已交付内容（尾部终止帧不计）。 */
function emitStep(data: string, delivers: boolean): FrameStep {
  return { kind: "emit", text: `data: ${data}\n\n`, delivers };
}

/** 对该帧做两次扫描；返回否决原因，或 null 表示放行。 */
function vetoReason(
  st: StreamState,
  data: string,
  threatOf: (id: string) => string | undefined,
): "block" | "budget" | null {
  const delivered = scanDelivered(st, data);
  if (delivered !== "continue") return delivered === "budget_exhausted" ? "budget" : "block";
  return scanMergedArgs(st, threatOf) ? "block" : null;
}

/** 无 data 字段的帧：按原文扫描，命中即 veto。 */
function stepRawFrame(st: StreamState, raw: string, threatOf: (id: string) => string | undefined): FrameStep {
  const delivered = scanDelivered(st, raw);
  if (delivered !== "continue") return { kind: "veto", why: delivered === "budget_exhausted" ? "budget" : "block" };
  if (scanMergedArgs(st, threatOf)) return { kind: "veto", why: "block" };
  return { kind: "emit", text: raw + "\n\n", delivers: false };
}

/** EOF 残尾（未以空行收束的最后一帧，含"上游返回非 SSE JSON 体"的整段内容）：
 * 补帧终止符后按帧规则解析出可扫描文本，命中则不发残尾直接 veto。 */
function scanPendingTail(st: StreamState): ScanVerdict {
  const tail = parseSseFrames(st.pending + "\n\n").frames[0];
  return scanDelivered(st, tail?.data ?? tail?.raw ?? st.pending);
}

/** 上游响应体的最小读取面（只取 `read()`，避免绑定 DOM/Node 两套 ReadableStream 类型）。 */
interface ByteReader {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
}

/**
 * 从 st.pending 切出一批完整帧并逐帧判定：遇 veto 立即停止（后续帧不再交付），
 * 记录已交付计数。返回值里 texts 是待交给客户端的帧文本。
 */
/**
 * 把单帧处置落到交付账本；返回 false 表示 veto（调用方须立即停止并以 veto 收束）。
 * 从 takeFrames 抽出，让"逐帧循环"与"三类 step 的分派"各自可独立阅读，
 * 也避免 takeFrames 的 CCN 随 hold 分支增长（棘轮不接受增长）。
 */
function applyFrameStep(st: StreamState, step: FrameStep, texts: string[]): boolean {
  if (step.kind === "veto") return false;
  if (step.kind === "hold") {
    st.heldToolFrames.push(step.text);
    return true;
  }
  texts.push(step.text);
  if (step.delivers) st.deliveredChunks += 1;
  return true;
}

function takeFrames(st: StreamState, threatOf: (id: string) => string | undefined): { readonly texts: string[]; readonly veto: boolean } {
  const { frames, rest } = parseSseFrames(st.pending);
  st.pending = rest;
  const texts: string[] = [];
  for (const f of frames) {
    const step = stepForFrame(st, f, threatOf);
    if (!applyFrameStep(st, step, texts)) return { texts, veto: true };
  }
  return { texts, veto: false };
}

/** 逐帧 generator：读上游流 → 扫描 → 产出待转发文本；命中则发 veto 事件并终止（置 terminated）。 */
async function* streamSseFrames(
  st: StreamState,
  reader: ByteReader,
  decoder: TextDecoder,
  threatOf: (id: string) => string | undefined,
): AsyncIterable<string> {
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    st.pending += decoder.decode(value, { stream: true });
    const batch = takeFrames(st, threatOf);
    // 先交付本批已判定通过的帧，再按需收束——命中前的 benign 帧必须已送达客户端
    // （AC-VETO-014：delivered_chunks 反映真实交付数，不可因后帧 veto 而回退）。
    yield* batch.texts;
    if (batch.veto) {
      yield encodeVetoEvent(st.deliveredChunks, st.budgetExhausted ? "scan_budget_exhausted" : "rule_hit", st.vetoRuleId);
      st.terminated = true;
      return;
    }
  }
  yield* flushStreamTail(st, threatOf);
}

/**
 * 流收束：残尾（未以空行收束的最后一帧）先行判定与交付，再对归并文本做末次整体扫描
 * （SL-01：残尾帧可能补进最后的 arguments 片段）。命中则产 veto 并置 terminated。
 */
async function* flushStreamTail(st: StreamState, threatOf: (id: string) => string | undefined): AsyncIterable<string> {
  if (st.pending.length === 0) {
    // 无残尾也要放行暂存的合法工具帧（EOF 即判定稳定点）。
    yield flushHeld(st);
    return;
  }
  if (scanPendingTail(st) !== "continue") {
    yield encodeVetoEvent(st.deliveredChunks, st.budgetExhausted ? "scan_budget_exhausted" : "rule_hit", st.vetoRuleId);
    st.terminated = true;
    return;
  }
  yield st.pending;
  if (scanMergedArgs(st, threatOf)) {
    yield encodeVetoEvent(st.deliveredChunks, "rule_hit", st.vetoRuleId);
    st.terminated = true;
    return;
  }
  // 归并判定通过 → 放行暂存的合法工具帧（在流终止前）。
  yield flushHeld(st);
}

function emptyStreamAction(degraded: boolean): ActionTaken {
  const actions: readonly ActionTaken[] = degraded ? ["allowed", "degraded_observational"] : ["allowed"];
  return resolveActionTaken(actions);
}

function escapeProp(app: EscapeApplication | undefined): { escape?: EscapeApplication } {
  return app === undefined ? {} : { escape: app };
}

/** 上游 200 但无响应体：按"零交付 + 场景 3"收束（reason / 降级仍取请求侧结果）。 */
function emptyStreamOutcome(p: StreamParams): StreamOutcome {
  return {
    status: HTTP_STATUS.OK,
    body: "",
    actionTaken: emptyStreamAction(p.degraded),
    findings: [...p.reqFindings],
    reason: p.helpers.reasonOf(p.reqFindings, p.gwReasons),
    forwardedBody: p.forwardedBody, canaryMeta: p.canaryMeta,
    deliveredChunks: 0,
    scenario: "3",
    modelResponded: null,
    ...escapeProp(p.escape),
  };
}

/**
 * 一条流的初始状态。
 *
 * 抽成工厂而不是写在 handleStreaming 里：这些字段的**默认值本身就是设计**（预算计数从 0 起、
 * 去重账本每流一份、降级标记继承请求侧），与"如何逐帧处理"是两件事。分开后两者可以各自被读。
 */
function initialState(p: StreamParams, reqFindings: readonly EvidenceFinding[]): StreamState {
  return {
    core: p.core,
    helpers: p.helpers,
    windows: createWindowStore(),
    requested: p.requested,
    responseMeta: p.responseMeta,
    requestInputs: p.requestInputs,
    ...spansProp(p.instructionSpans),
    // 线格式由请求侧协议识别一路下传；一条流只认一种格式，三种键空间永不混用。
    // 缺席/unknown 时传 undefined → 既有 Chat 投影路径（零行为变化）。
    argsMerger: createToolCallArgsMerger(wireFormatOf(p.responseMeta)),
    cmdDedup: p.cmdDedup,
    ...escapeProp(p.escape),
    allFindings: [...reqFindings],
    respondedModel: null,
    findingLedger: new Map(),
    pending: "",
    heldToolFrames: [],
    deliveredChunks: 0,
    // 请求级预算计数：每流从 0 起（跨流共享会让长会话逐渐失能）。
    scannedMs: 0,
    scannedFrames: 0,
    budgetExhausted: false,
    terminated: false,
    // D-11：流式路径的观测类降级累积——任一帧扫描出现观测类 error 即置位；
    // 收束时（即便无 veto）action_taken 如实降级为 degraded_observational。
    degradedSeen: p.degraded,
    mergedOverflowReported: false,
    vetoRuleId: undefined,
  };
}

/** 流式交付：逐帧扫描 + veto 截断 + tool_call arguments 归并；上游无 body 时按空交付收束。 */
export function handleStreaming(
  p: StreamParams,
  threatOf: (id: string) => string | undefined,
): StreamOutcome {
  const { body, reqFindings } = p;
  if (!body) return emptyStreamOutcome(p);
  // D-07：窗口按 checkerId 分持的 store（含 per-checker 字节账本）；推进/落账在
  // scanResponseStreamUnit 重组点单点发生，本层不再持有任何单一窗口变量。
  const st = initialState(p, reqFindings);
  // 用 getter 而不是快照：sse() 是惰性 generator，调用方 server.ts 在 `for await` 完成后才写 evidence；
  // 届时 actionTaken / deliveredChunks / scenario / findings 需要反映终止时的真值（AC-VETO-014-05 场景 4）。
  // D-11：action_taken 经 resolveActionTaken 单值化——顶层档（terminated）> degraded_observational
  // > allowed；流式路径不掺 warned 候选（v1 流式 warn 语义本就不改 action_taken，零回归）。
  // D-10：reason 同为 getter —— findings 是惰性累积的，终止时刻的 error 条目集才完整。
  return {
    status: HTTP_STATUS.OK,
    body: "",
    sse: streamSseFrames(st, body.getReader(), new TextDecoder("utf-8", { fatal: false }), threatOf),
    forwardedBody: p.forwardedBody, canaryMeta: p.canaryMeta, // 注入产物请求侧定型（流式只改请求体，SL-02 债边界）
    get actionTaken(): ActionTaken {
      return resolveActionTaken([
        ...(st.terminated ? (["terminated_after_delivery"] as const) : []),
        ...(st.degradedSeen ? (["degraded_observational"] as const) : []),
        "allowed",
      ]);
    },
    get findings(): EvidenceFinding[] { return st.allFindings; },
    get reason(): string | undefined {
      // 预算耗尽优先于内容成因地报告：它是本次交互的**资源事实**，
      // 且必须可被下游与 `rule_hit:*` / `checker_timeout` 区分开。
      if (st.budgetExhausted) return "scan_budget_exhausted";
      return p.helpers.reasonOf(st.allFindings, p.gwReasons);
    },
    get deliveredChunks(): number { return st.deliveredChunks; },
    get scenario(): BehaviorScenario { return pickScenario({ side: "response", transport: "stream", deliveredChunks: st.deliveredChunks }); },
    get modelResponded(): string | null { return st.respondedModel; },
    ...escapeProp(p.escape),
  };
}

/** 供 core 使用的 checker 威胁查表签名。 */
export type ThreatOf = (checkerId: string) => string | undefined;
