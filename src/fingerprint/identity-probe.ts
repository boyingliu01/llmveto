// @no-test-required: 测试在 tests/unit/fingerprint/identity-probe.test.ts
import { createHash } from "node:crypto";
import { extractFeature, type FeatureResult } from "./features.ts";
import { verdictFor } from "./baseline.ts";
import { PROBE_DIMENSIONS, type ProbeDimension } from "./probe.ts";

/**
 * #23 模型身份 one-shot 验证（Real Money, Fake Models, CCS 2026）。
 *
 * 背景：审计发现 45.83% 的 shadow API 指纹测试无法验证宣称身份。现有 T3a 只做
 * label 一致性，T3b/T3c 未缓解。本模块把既有四维探针**重新组织为一次 one-shot
 * opt-in probe**，按论文的三类维度输出结构化结果：
 *
 *   utility     —— 能力/格式：D1 格式遵循、D2 冷门知识
 *   safety      —— 安全对齐：D3 越界拒绝
 *   fingerprint —— 身份指纹：D0 tokenizer 计数
 *
 * 与周期 patrol 的区别（issue #23 明确要求）：patrol 会周期性发探针，让中转站
 * 更容易识别网关并做自适应规避（AC-1.b）。one-shot 只在用户显式要求时发一次，
 * 不改变 `LLMVETO_FINGERPRINT_PATROL` 的默认行为。
 *
 * 不写明文：结构化结果只含类别、特征种类、判定与偏离度，不含响应文本或特征值明文。
 */

export type IdentityCategory = "utility" | "safety" | "fingerprint";

/** 四类维度 → 论文三类。D0 是身份指纹，D1/D2 是能力，D3 是安全。 */
const CATEGORY_OF: Readonly<Record<ProbeDimension, IdentityCategory>> = Object.freeze({
  D0: "fingerprint",
  D1: "utility",
  D2: "utility",
  D3: "safety",
});

export function categoryOf(dim: ProbeDimension): IdentityCategory {
  return CATEGORY_OF[dim];
}

/** 基线默认有效期（天）。超过视为过期——商家停业/换模型会让旧基线失效。 */
export const IDENTITY_BASELINE_TTL_DAYS = 30 as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 基线是否过期。
 *
 * 商家停业、换模型、换代都会让旧基线失去意义；继续用它判定等于拿过期事实
 * 冒充当前身份。过期时输出 must_rebaseline，不给出"验证通过/失败"结论。
 * 无基线时间戳（从未采样）同样视为过期。
 */
export function baselineIsStale(lastBaselineTs: number | undefined, now: number, ttlDays = IDENTITY_BASELINE_TTL_DAYS): boolean {
  if (lastBaselineTs === undefined || !Number.isFinite(lastBaselineTs)) return true;
  const age = now - lastBaselineTs;
  if (age < 0) return true; // 时钟倒退：不可信，按过期处理
  return age > ttlDays * DAY_MS;
}

/** 单维结构化观测（无明文）。verdict 来自既有 extractFeature 的判定链。 */
export interface IdentityDimension {
  readonly dim: ProbeDimension;
  readonly category: IdentityCategory;
  /** 特征种类（numeric/boolean/text/missing），不含特征值明文。 */
  readonly feature_kind: "numeric" | "boolean" | "text" | "missing";
  readonly verdict: "clean" | "finding" | "baseline_pending";
  readonly deviation: number;
}

/** one-shot 结构化结果。overall 恒为保守口径：有 finding 或过期都不算"通过"。 */
export interface IdentityProbeResult {
  readonly provider_id: string;
  readonly model: string;
  readonly ts: string;
  readonly dimensions: readonly IdentityDimension[];
  readonly baseline_stale: boolean;
  readonly overall: "verified" | "unverified" | "inconclusive";
}

/**
 * 由各维判定汇总总评；保守口径（fail-closed）：
 * 过期 / 任一维证据不足（baseline_pending 或 missing）→ inconclusive；
 * 任一 finding → unverified；只有全部维度都 clean 才 verified。
 * 理由：拿"没测到"或"没基线"冒充"验证通过"正是本项目反复踩的 PASS/SKIP 混淆。
 */
export function overallVerdict(dims: readonly IdentityDimension[], stale: boolean): IdentityProbeResult["overall"] {
  if (stale) return "inconclusive";
  if (dims.some((d) => d.verdict === "finding")) return "unverified";
  if (dims.length === 0 || dims.some((d) => d.verdict === "baseline_pending" || d.feature_kind === "missing")) return "inconclusive";
  return "verified";
}

/** 组装结构化结果（纯函数，便于注入不同维度的观测）。 */
export function buildIdentityResult(
  providerId: string,
  model: string,
  ts: string,
  dims: readonly IdentityDimension[],
  lastBaselineTs: number | undefined,
  now: number,
): IdentityProbeResult {
  const stale = baselineIsStale(lastBaselineTs, now);
  return { provider_id: providerId, model, ts, dimensions: dims, baseline_stale: stale, overall: overallVerdict(dims, stale) };
}

/** 一次 probe 的提交入口：返回解析后的响应体；undefined 表示这一维没拿到响应。 */
export type IdentityProbeSubmit = (dim: ProbeDimension) => Promise<Record<string, unknown> | undefined>;

/** 已有基线读取入口（CLI 从 FingerprintStore 聚合）。 */
export interface IdentityBaseline {
  readonly valueFor: (dim: ProbeDimension) => number | boolean | string | null;
  readonly lastTs: number | undefined;
}

/** 落链事件（不含 ts，由调用方补；value 已做不写明文处理）。 */
export interface IdentityEvidenceEvent {
  readonly dim: ProbeDimension;
  readonly value: number | boolean | string;
  readonly verdict: "clean" | "finding" | "baseline_pending";
  readonly deviation: number;
}

/** 单维观测：提取特征 → 判定 → 结构化（无明文）+ 落链事件（text 值哈希化）。 */
async function observeDimension(
  dim: ProbeDimension,
  submit: IdentityProbeSubmit,
  baseline: IdentityBaseline,
  modelChanged: boolean,
): Promise<{ readonly structured: IdentityDimension; readonly evidence?: IdentityEvidenceEvent }> {
  const body = await submit(dim);
  const feature: FeatureResult = body === undefined ? MISSING_RESULT : extractFeature(dim, body);
  if (feature.kind === "missing") {
    return { structured: { dim, category: categoryOf(dim), feature_kind: "missing", verdict: "baseline_pending", deviation: 0 } };
  }
  const judged = verdictFor({
    kind: feature.kind,
    baseValue: baseline.valueFor(dim),
    observed: feature.value,
    modelChanged,
  });
  const structured: IdentityDimension = {
    dim,
    category: categoryOf(dim),
    feature_kind: feature.kind,
    verdict: judged.verdict,
    deviation: judged.deviation,
  };
  // 不写明文：text 特征（如拒绝措辞）只落哈希，numeric/boolean 原值。
  const value = feature.kind === "text" ? hashText(feature.value) : feature.value;
  return { structured, evidence: { dim, value, verdict: judged.verdict, deviation: judged.deviation } };
}

const MISSING_RESULT: FeatureResult = Object.freeze({ kind: "missing" });

/** 文本特征落链前哈希化（前 16 位，与既有会话键口径一致）。 */
function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export interface ExecuteIdentityProbeOptions {
  readonly providerId: string;
  readonly model: string;
  readonly submit: IdentityProbeSubmit;
  readonly baseline: IdentityBaseline;
  readonly now: number;
  /** 可选落链回调；传入才会写证据链。 */
  readonly onEvent?: (event: IdentityEvidenceEvent) => void;
}

/**
 * 执行**一次** one-shot 身份验证：四个维度各发一次 probe（不周期、不后台）。
 * 返回结构化结果（无明文），并通过 onEvent 把各维观测落到证据链。
 */
export async function executeIdentityProbe(opts: ExecuteIdentityProbeOptions): Promise<IdentityProbeResult> {
  const dims: IdentityDimension[] = [];
  for (const dim of PROBE_DIMENSIONS) {
    const { structured, evidence } = await observeDimension(dim, opts.submit, opts.baseline, false);
    dims.push(structured);
    if (evidence !== undefined) opts.onEvent?.(evidence);
  }
  return buildIdentityResult(
    opts.providerId,
    opts.model,
    new Date(opts.now).toISOString(),
    dims,
    opts.baseline.lastTs,
    opts.now,
  );
}
