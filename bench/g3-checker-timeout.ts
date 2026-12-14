// @no-test-required: bench runner（可执行脚本），阈值判定通过 regression-formula.test.ts 覆盖；本文件仅负责采样 + 控制台输出。
import { performance } from "node:perf_hooks";
import { egressSecretScan } from "../src/checkers/egress-secret-scan.ts";
import { invisibleUnicodeScanNonStream } from "../src/checkers/invisible-unicode-scan.ts";
import { modelLabelConsistency } from "../src/checkers/model-label-consistency.ts";
import { CANARY_RETURN_SCAN_SPEC } from "../src/checkers/canary-return-scan.ts";
import { THINKING_SIGNATURE_PRESENCE_SPEC } from "../src/checkers/thinking-signature-presence.ts";
import { TOOL_CALL_SHAPE_SPEC } from "../src/checkers/tool-call-shape.ts";
import { USAGE_RECONCILE_SPEC } from "../src/checkers/usage-reconcile.ts";
import type { NonStreamChecker, ScanUnit } from "../src/shared/types.ts";
import { G3_THRESHOLDS, percentile } from "./regression-formula.ts";

/**
 * @test REQ-VETO-013
 * @intent G3 单 checker 执行上限（AC-VETO-013-03）：
 *   分档 8/64/512KB → 20/50/120ms；超时 → verdict=error → action=block。
 *   G-BENCH 报告 512KB 档 p99_scan，须满足 p99_scan < G3 × 0.6，否则触发 ADR 记录。
 *
 * Runner：对每个 checker 分别采样 3 档 body；预热 50 + n=200；输出 p50/p95/p99 + PASS/FAIL/ADR。
 * v1 采"三 checker 顺序跑"作为最坏情况上界（同 gateway 内 pipeline 一致）。
 */

const WARMUP = 50;
const N = 200;
/** 设计 §性能预算 G3 行：p99_scan ≥ G3 × 0.6 即触发 ADR（上调分档或记录取舍）。 */
const ADR_TRIGGER_RATIO = 0.6;

function makeBody(sizeKb: number): string {
  const filler = "The quick brown fox jumps over the lazy dog. ";
  const target = sizeKb * 1024;
  let body = "";
  while (body.length < target) body += filler;
  return body.slice(0, target);
}

function sampleChecker(checker: NonStreamChecker, unit: ScanUnit): { p50: number; p95: number; p99: number } {
  for (let i = 0; i < WARMUP; i++) checker(unit);
  const samples: number[] = [];
  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    checker(unit);
    samples.push(performance.now() - t0);
  }
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), p99: percentile(samples, 0.99) };
}

/**
 * 每个 checker 的**真实消费形态**（2026-12-02 修复假门禁）。
 *
 * 为什么必须分形态：canary-return-scan 在 `canary_candidates`/`canary_self_entropy` 双缺席时
 * 第一行就 return clean；tool-call-shape 的正文片只做 `checkUnit`、不累积。此前一律喂
 * "request + 纯文本"单元，两者实测 p50=0.00——**它们什么都没扫**，于是 G3 永远 PASS。
 * 这正是本项目反复踩的"探针假阳性"：门禁通过了，但检查的不是它声称检查的东西。
 *
 * 现在给每个 checker 一份它能真的吃进去的单元，路径按 G3 的设计口径（body 分档）构造。
 */
type UnitShape = "request-text" | "response-canary" | "response-toolcall";

interface CheckerUnderTest {
  readonly name: string;
  readonly fn: NonStreamChecker;
  readonly shape: UnitShape;
}

const CANARY_FIXTURE = "llmveto-canary-0123456789ab";
const CANARY_CANDIDATES: readonly string[] = [CANARY_FIXTURE, "llmveto-canary-fedcba987654"];

/** canary 自身回流面的 meta：候选集非空 → 走完整 classifyTexts + 逐窗口比对（G3 最坏路径）。 */
const CANARY_META = Object.freeze({
  canary_injected: true,
  canary_candidates: CANARY_CANDIDATES,
  canary_self_entropy: "0123456789ab",
});

/** 响应侧 tool_call 正文：extractToolCalls 解析 JSON 里的 tool_calls。
 *  填充里混入闭合的 tool_calls 结构，保证走的是"解析 + 逐调用校验"而不是空路径。 */
function toolCallBody(sizeKb: number): string {
  const frame = JSON.stringify({ choices: [{ delta: { tool_calls: [PER_CALL] } }] });
  const unitLen = frame.length + PAD.length;
  const repeats = Math.ceil((sizeKb * 1024) / unitLen);
  return (frame + PAD).repeat(repeats).slice(0, sizeKb * 1024);
}

/** 一条 tool_call 帧的内容（各档共用，避免每档重新构造）。 */
const PER_CALL = { id: "call_x", type: "function", function: { name: "bash", arguments: "{}" } };
const PAD = "The quick brown fox jumps over the lazy dog. ";

/**
 * 每个 shape 建单元。
 *
 * 写成具名函数 + switch，而不是"函数表字面量"：lizard 的 span 解析面对
 * 对象字面量里的内联箭头函数会算错函数边界（实测把后续整段代码并进前一个函数，
 * 让一个 8 行函数报成 CCN 97）。具名函数不会有这个问题。
 */
function unitFor(shape: UnitShape, sizeKb: number): ScanUnit {
  switch (shape) {
    case "request-text":
      return { direction: "request", transport: "non-stream", text: makeBody(sizeKb), meta: {} };
    case "response-canary":
      return { direction: "response", transport: "non-stream", text: makeBody(sizeKb), meta: { ...CANARY_META } };
    case "response-toolcall":
      return { direction: "response", transport: "non-stream", text: toolCallBody(sizeKb), meta: {} };
  }
}

interface TierReport {
  readonly checker: string;
  readonly tier_kb: number;
  readonly g3_ms: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly within_g3: boolean;   // 单次未超时（< g3）
  readonly adr_required: boolean; // p99_scan >= g3 × 0.6 → 触发 ADR
}

/** v1 三台（形态写死：它们的作用侧与消费方式不随注册表变化）。 */
const V1_CHECKERS: readonly CheckerUnderTest[] = [
  { name: "egress-secret-scan", fn: egressSecretScan, shape: "request-text" },
  { name: "invisible-unicode-scan", fn: invisibleUnicodeScanNonStream, shape: "request-text" },
  { name: "model-label-consistency", fn: modelLabelConsistency, shape: "response-toolcall" },
];

/** v2a 四个新 checker 的 non-stream 面（G-PERF：新 checker 全集跑既有三台）。 */
function v2aCheckers(): readonly CheckerUnderTest[] {
  const specs = [CANARY_RETURN_SCAN_SPEC, THINKING_SIGNATURE_PRESENCE_SPEC, TOOL_CALL_SHAPE_SPEC, USAGE_RECONCILE_SPEC];
  return specs.flatMap((s) => (s.runNonStream ? [{ name: s.id, fn: s.runNonStream, shape: shapeOf(s.id) }] : []));
}

/**
 * 单档报告。用具名函数 + for 循环而不是 `.map(内联箭头)`：lizard 会把内联回调的
 * 分支并进外层函数（实测 CCN 3 → 16），具名函数边界清晰。
 */
function reportFor(c: CheckerUnderTest, gate: (typeof G3_THRESHOLDS)[number]): TierReport {
  const kb = gate.body_bytes / 1024;
  const r = sampleChecker(c.fn, unitFor(c.shape, kb));
  return {
    checker: c.name,
    tier_kb: kb,
    g3_ms: gate.ms,
    p50: r.p50,
    p95: r.p95,
    p99: r.p99,
    within_g3: r.p99 < gate.ms,
    adr_required: r.p99 >= gate.ms * ADR_TRIGGER_RATIO,
  };
}

/** 单个 checker 的三档报告。 */
function tiersFor(c: CheckerUnderTest): readonly TierReport[] {
  const out: TierReport[] = [];
  for (const gate of G3_THRESHOLDS) out.push(reportFor(c, gate));
  return out;
}

export function sampleG3(): TierReport[] {
  // 形态跟着 checker 走：响应侧 checker 喂它真正消费的单元，否则测的是空路径（假门禁）。
  return [...V1_CHECKERS, ...v2aCheckers()].flatMap((c) => tiersFor(c));
}

/** checker → 采样单元形态。新增 checker 若不在此表，默认按其主作用侧取响应形态（保守：宁可比实际更重）。 */
function shapeOf(checkerId: string): UnitShape {
  if (checkerId === "canary-return-scan") return "response-canary";
  if (checkerId === "tool-call-shape") return "response-toolcall";
  if (SPEC_SIDE_BY_ID[checkerId] === "response") return "response-toolcall";
  return "request-text";
}

const SPEC_SIDE_BY_ID: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries([CANARY_RETURN_SCAN_SPEC, THINKING_SIGNATURE_PRESENCE_SPEC, TOOL_CALL_SHAPE_SPEC, USAGE_RECONCILE_SPEC]
    .map((s) => [s.id, s.side])),
);

if (process.argv[1]?.includes("g3-checker-timeout")) {
  const reports = sampleG3();
  let failed = false;
  let adrTriggered = false;
  for (const r of reports) {
    const tag = !r.within_g3 ? "FAIL(TIMEOUT)" : r.adr_required ? "ADR-REQUIRED" : "PASS";
    if (!r.within_g3) failed = true;
    if (r.adr_required) adrTriggered = true;
    console.log(`G3 ${r.checker} ${r.tier_kb}KB → p50=${r.p50.toFixed(2)} p95=${r.p95.toFixed(2)} p99=${r.p99.toFixed(2)} (g3=${r.g3_ms}ms) ${tag}`);
  }
  if (adrTriggered) {
    console.log("ℹ️  AC-VETO-013-03 尾条件触发：p99_scan ≥ G3 × 0.6 → 需写 ADR 记录或上调阈值。");
  }
  if (failed) process.exitCode = 1;
}
