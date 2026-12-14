// @no-test-required: 测试在 tests/unit/checkers/usage-reconcile.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import type { CheckerResult, NonStreamChecker, ScanUnit } from "../shared/types.ts";

/**
 * @test REQ-V2a-04 / AC-V2a-05
 * @intent T4a usage-reconcile（观测类）：三段本地估算 vs 上游自报 usage。
 *         过报：报值 > 估算×1.5 且差值>64 → finding；虚低<0.7× → clean；严格不等边界。
 *         错误降级：malformed → error + degraded_observational（D-10/D-11）。
 */

export const CHECKER_ID = "usage-reconcile";

// DESIGN §4.2 定值
const ASCII_CHARS_PER_TOKEN = 4.1;
const CJK_CHARS_PER_TOKEN = 1.0;
const OVER_REPORT_MULTIPLIER = 1.5;
const OVER_REPORT_ABSOLUTE_DIFF = 64;

function isCJK(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3400 && code <= 0x4DBF);
}

function estimateTokens(text: string): number {
  let asciiCount = 0;
  let cjkCount = 0;
  for (const char of text) {
    if (isCJK(char)) cjkCount += 1;
    else asciiCount += 1;
  }
  return Math.round(asciiCount / ASCII_CHARS_PER_TOKEN + cjkCount / CJK_CHARS_PER_TOKEN);
}

type UsageExtract =
  | { kind: "missing" }
  | { kind: "malformed" }
  | { kind: "valid"; value: number };

function extractUpstreamUsage(meta: Readonly<Record<string, unknown>>): UsageExtract {
  if (!("usage" in meta)) return { kind: "missing" };
  const usage = meta.usage;
  if (!isRecord(usage)) return { kind: "malformed" };
  const totalTokens = usage.total_tokens;
  if (totalTokens === undefined) return { kind: "missing" };
  return isFiniteNumber(totalTokens) ? { kind: "valid", value: totalTokens } : { kind: "malformed" };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export const checkUsageReconcile: NonStreamChecker = (unit: ScanUnit): CheckerResult => {
  try {
    return judgeUsage(unit, extractUpstreamUsage(unit.meta));
  } catch {
    return SCANNER_ERROR_RESULT;
  }
};

/** 按上游上报值与本地估算的差异给出裁决。 */
function judgeUsage(unit: ScanUnit, extractResult: UsageExtract): CheckerResult {
  if (extractResult.kind === "missing") return CLEAN;
  if (extractResult.kind === "malformed") return SCANNER_ERROR_RESULT;
  const localEstimate = estimateTokens(unit.text);
  if (localEstimate === 0) return CLEAN;
  return isOverReported(extractResult.value, localEstimate) ? OVER_REPORT_RESULT : CLEAN;
}

/** 同时超过倍数与绝对差才算上报过多——单看比例会让小请求轻易触发。 */
function isOverReported(upstreamReported: number, localEstimate: number): boolean {
  const absoluteDiff = upstreamReported - localEstimate;
  return upstreamReported > OVER_REPORT_MULTIPLIER * localEstimate && absoluteDiff > OVER_REPORT_ABSOLUTE_DIFF;
}

const CLEAN: CheckerResult = { verdict: "clean", evidence: [] };

const SCANNER_ERROR_RESULT: CheckerResult = {
  verdict: "error",
  reason: "scanner_error",
  evidence: [{ checker: CHECKER_ID, threat: "T4a", verdict: "error", severity: "medium", rule_id: "usage-reconcile-error" }],
};

const OVER_REPORT_RESULT: CheckerResult = {
  verdict: "finding",
  evidence: [{ checker: CHECKER_ID, threat: "T4a", verdict: "finding", severity: "medium", rule_id: "usage-over-reporting" }],
};

export const USAGE_RECONCILE_SPEC = {
  id: CHECKER_ID,
  side: "response",
  synchronous: true,
  safetyClass: false,
  threat: "T4a",
  runNonStream: checkUsageReconcile,
} as const;
