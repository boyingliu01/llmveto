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

import type { ActionTaken, ScanUnit, ScanWindow } from "../shared/types.ts";
import type { EvidenceFinding } from "../evidence/schema.ts";
import type { PolicyInput } from "../policy/engine.ts";
import type { CanaryRequestMeta } from "./core.ts";
import type { createDangerousCommandDedup } from "../checkers/dangerous-command-scan.ts";
import type { BehaviorScenario } from "../policy/engine.ts";
import { decide, pickScenario } from "../policy/engine.ts";
import { resolveActionTaken } from "../policy/mapping.ts";
import { buildMergedToolCallScanUnit, createToolCallArgsMerger } from "./scan-unit.ts";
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

/** handleStreaming 入参：请求侧扫描结果 + 已注入的转发体 + 上游响应体流。 */
export interface StreamParams {
  readonly core: StreamScanCore;
  readonly helpers: StreamHelpers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly requested: string | null;
  readonly responseMeta: Record<string, unknown>;
  readonly requestInputs: readonly PolicyInput[];
  readonly degraded: boolean;
  readonly reqFindings: readonly EvidenceFinding[];
  readonly forwardedBody: string;
  readonly canaryMeta: CanaryRequestMeta | null;
  readonly gwReasons: readonly string[] | undefined;
  readonly cmdDedup: ReturnType<typeof createDangerousCommandDedup>;
}

/** 流式交付的跨帧可变状态：扫描窗口、归并桶与交付计数同住一处，收束时由 getter 读真值。 */
interface StreamState {
  readonly core: StreamScanCore;
  readonly helpers: StreamHelpers;
  readonly windows: WindowStore;
  readonly requested: string | null;
  readonly responseMeta: Record<string, unknown>;
  readonly requestInputs: readonly PolicyInput[];
  readonly argsMerger: ReturnType<typeof createToolCallArgsMerger>;
  /** 危险命令去重（0.6.0）：与请求侧共持一份，响应里复述请求中的同一命令不再二次告警。 */
  readonly cmdDedup: ReturnType<typeof createDangerousCommandDedup>;
  readonly allFindings: EvidenceFinding[];
  /** 最近一帧上报的响应模型（上游逐帧自报；全流一致是常态，取最后一次以便缺帧时不丢）。 */
  respondedModel: string | null;
  /** 逐帧去重账本：仅观测类 checker 的重复留痕被合并（见 CheckerSpec.dedupeStreamFindings）。 */
  readonly findingLedger: FindingLedger;
  pending: string;
  deliveredChunks: number;
  terminated: boolean;
  degradedSeen: boolean;
  mergedOverflowReported: boolean;
}

/** 记下本帧的响应模型。`null` 帧不覆盖已有值：上游中途少报一帧不代表它换了模型。 */
function captureRespondedModel(st: StreamState, parsed: Record<string, unknown> | null): void {
  if (parsed !== null && typeof parsed.model === "string") st.respondedModel = parsed.model;
}

/** 交付前扫描（含非 SSE 内容）：命中 block → true，调用方改发 veto 终止流。 */
function scanDelivered(st: StreamState, text: string): boolean {
  const scan = st.core.scanResponseStreamChunk(st.windows, text, st.requested, st.responseMeta);
  captureRespondedModel(st, scan.parsed);
  st.argsMerger.feed(scan.parsed); // 帧内 delta 片段进归并桶（归并后统一扫描，不逐 chunk 扫碎片）
  // 0.6.0 去重只覆盖非流式与归并单元：逐帧窗口才承载跨帧命令拼接（dangerous-command-scan 的
  // 流式语义），用逐帧原文另做一遍去重扫描会丢跨帧命中（2026-11-24 实测回归）。
  const inputs = scan.inputs;
  st.allFindings.push(...st.helpers.flatten(inputs, st.findingLedger));
  const d = decide([...st.requestInputs, ...inputs], { acceptedRules: st.core.acceptedRules() });
  if (d.degraded) st.degradedSeen = true;
  return d.action === "block";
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

function scanMergedArgs(st: StreamState, threatOf: (id: string) => string | undefined): boolean {
  if (st.argsMerger.overflowed) {
    reportArgsOverflow(st, threatOf);
    return true;
  }
  const merged = st.argsMerger.mergedText();
  if (merged === "") return false;
  const mergedUnit = buildMergedToolCallScanUnit(merged, st.responseMeta);
  const scan = st.core.scanResponseStreamUnit(st.windows, mergedUnit, { advance: false });
  const dedupInputs = st.core.scanWithDangerousCommandDedup(mergedUnit, st.cmdDedup);
  const inputs = st.helpers.withDedupScan(st.responseMeta, scan.inputs, dedupInputs);
  st.allFindings.push(...st.helpers.flatten(inputs, st.findingLedger));
  const d = decide([...st.requestInputs, ...inputs], { acceptedRules: st.core.acceptedRules() });
  if (d.degraded) st.degradedSeen = true;
  return d.action === "block";
}

type FrameStep =
  | { readonly kind: "veto" }
  | { readonly kind: "emit"; readonly text: string; readonly delivers: boolean };

/** 单帧处置：非 `data:` 帧（上游按 body 判模态而回整段 JSON 时即此类）同样先扫描后转发：
 * transport=stream 由本端判定（`?stream=1` / 头），与上游模态可能不一致，免检直通会让
 * 该子类的响应侧 checker 全部落空（R2-N1 扫描回归）。 */
function stepForFrame(st: StreamState, f: SseFrame, threatOf: (id: string) => string | undefined): FrameStep {
  if (f.data === undefined) return stepRawFrame(st, f.raw, threatOf);
  if (f.data === "[DONE]") return { kind: "emit", text: `data: ${f.data}\n\n`, delivers: false };
  // SL-01：归并增量扫描在交付当前帧之前——跨帧才完整的载荷此刻已可判定
  if (scanDelivered(st, f.data) || scanMergedArgs(st, threatOf)) return { kind: "veto" };
  return { kind: "emit", text: `data: ${f.data}\n\n`, delivers: true };
}

/** 无 data 字段的帧：按原文扫描，命中即 veto。 */
function stepRawFrame(st: StreamState, raw: string, threatOf: (id: string) => string | undefined): FrameStep {
  if (scanDelivered(st, raw) || scanMergedArgs(st, threatOf)) return { kind: "veto" };
  return { kind: "emit", text: raw + "\n\n", delivers: false };
}

/** EOF 残尾（未以空行收束的最后一帧，含"上游返回非 SSE JSON 体"的整段内容）：
 * 补帧终止符后按帧规则解析出可扫描文本，命中则不发残尾直接 veto。 */
function scanPendingTail(st: StreamState): boolean {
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
function takeFrames(st: StreamState, threatOf: (id: string) => string | undefined): { readonly texts: string[]; readonly veto: boolean } {
  const { frames, rest } = parseSseFrames(st.pending);
  st.pending = rest;
  const texts: string[] = [];
  for (const f of frames) {
    const step = stepForFrame(st, f, threatOf);
    if (step.kind === "veto") return { texts, veto: true };
    texts.push(step.text);
    if (step.delivers) st.deliveredChunks += 1;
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
      yield encodeVetoEvent(st.deliveredChunks);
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
  if (st.pending.length === 0) return;
  if (scanPendingTail(st)) {
    yield encodeVetoEvent(st.deliveredChunks);
    st.terminated = true;
    return;
  }
  yield st.pending;
  if (scanMergedArgs(st, threatOf)) {
    yield encodeVetoEvent(st.deliveredChunks);
    st.terminated = true;
  }
}

/** 上游 200 但无响应体：按"零交付 + 场景 3"收束（reason / 降级仍取请求侧结果）。 */
function emptyStreamOutcome(p: StreamParams): StreamOutcome {
  return {
    status: HTTP_STATUS.OK,
    body: "",
    actionTaken: resolveActionTaken([
      "allowed",
      ...(p.degraded ? (["degraded_observational"] as const) : []),
    ]),
    findings: [...p.reqFindings],
    reason: p.helpers.reasonOf(p.reqFindings, p.gwReasons),
    forwardedBody: p.forwardedBody, canaryMeta: p.canaryMeta,
    deliveredChunks: 0,
    scenario: "3",
    modelResponded: null,
  };
}

/** 流式交付：逐帧扫描 + veto 截断 + tool_call arguments 归并；上游无 body 时按空交付收束。 */
export function handleStreaming(
  p: StreamParams,
  threatOf: (id: string) => string | undefined,
): StreamOutcome {
  const { core, body, requested, responseMeta, requestInputs, reqFindings } = p;
  if (!body) return emptyStreamOutcome(p);
  // D-07：窗口按 checkerId 分持的 store（含 per-checker 字节账本）；推进/落账在
  // scanResponseStreamUnit 重组点单点发生，本层不再持有任何单一窗口变量。
  const st: StreamState = {
    core, helpers: p.helpers, windows: createWindowStore(), requested, responseMeta, requestInputs,
    argsMerger: createToolCallArgsMerger(),
    cmdDedup: p.cmdDedup,
    allFindings: [...reqFindings],
    respondedModel: null,
    findingLedger: new Map(),
    pending: "",
    deliveredChunks: 0,
    terminated: false,
    // D-11：流式路径的观测类降级累积——任一帧扫描出现观测类 error 即置位；
    // 收束时（即便无 veto）action_taken 如实降级为 degraded_observational。
    degradedSeen: p.degraded,
    mergedOverflowReported: false,
  };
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
    get reason(): string | undefined { return p.helpers.reasonOf(st.allFindings, p.gwReasons); },
    get deliveredChunks(): number { return st.deliveredChunks; },
    get scenario(): BehaviorScenario { return pickScenario({ side: "response", transport: "stream", deliveredChunks: st.deliveredChunks }); },
    get modelResponded(): string | null { return st.respondedModel; },
  };
}

/** 供 core 使用的 checker 威胁查表签名。 */
export type ThreatOf = (checkerId: string) => string | undefined;
