import { isRuleHitReason } from "../shared/rule-hit-reason.ts";
import type { HitDigest } from "../shared/hit-digest.ts";
import { buildGuidance } from "./rejection-guidance.ts";

export const DIAGNOSIS_TABLE = Object.freeze({
  content_rule_hit: "A content rule matched. Review the request before retrying; matched text is not shown.",
  coverage_gap: "Some request content could not be inspected. Review the request format before retrying.",
  shape_unrecognized: "The gateway could not identify this request format.",
  shape_known_empty: "The request contained no inspectable payload.",
  checker_error: "A safety check could not complete; the request was blocked.",
  encoding: "The request encoding is unsupported and could not be inspected.",
  route_or_config: "The gateway could not route this request. Check provider configuration.",
  unknown: "The gateway blocked this request but could not classify the reason. Review gateway diagnostics.",
} as const);

export type DiagnosisType = keyof typeof DIAGNOSIS_TABLE;
export interface Diagnosis {
  readonly type: DiagnosisType;
  readonly message: string;
}

const REASON_TYPES: ReadonlyMap<string, DiagnosisType> = new Map([
  ["shape_partial_coverage", "coverage_gap"],
  ["shape_unrecognized", "shape_unrecognized"],
  ["shape_known_empty", "shape_known_empty"],
  ...["window_overflow", "checker_timeout", "scanner_error", "input_malformed", "scan_budget_exhausted"].map(
    (reason): [string, DiagnosisType] => [reason, "checker_error"],
  ),
  ["unsupported_content_encoding", "encoding"],
  ["url_secret", "content_rule_hit"],
  ...["registry_unavailable", "inject_skipped", "no-upstream-route"].map(
    (reason): [string, DiagnosisType] => [reason, "route_or_config"],
  ),
]);

export function diagnose(reason: unknown): Diagnosis {
  const type = diagnosisType(reason);
  return { type, message: DIAGNOSIS_TABLE[type] };
}

function diagnosisType(reason: unknown): DiagnosisType {
  if (typeof reason !== "string") return "unknown";
  if (isRuleHitReason(reason)) return "content_rule_hit";
  return REASON_TYPES.get(reason) ?? "unknown";
}

/** REQ-ESC-002：pre-forward 502 的结构化详情（纯数据，命中摘要已脱敏）。 */
export interface BlockDetail {
  readonly type: DiagnosisType;
  readonly reason: string;
  readonly requestBodySha256: string;
  readonly ruleId?: string;
  readonly checker?: string;
  readonly offsets?: readonly number[];
  readonly hit?: HitDigest;
  readonly jsonPath?: string | null;
  readonly projectionStatus?: "no";
  readonly blockingRules: readonly string[];
  readonly retrySameBody: boolean;
  readonly escapeAvailable: boolean;
  readonly escapeNote?: string;
}

export function renderRejectionBody(reason: unknown, detail?: BlockDetail): string {
  if (detail === undefined) {
    const diagnosis = diagnose(reason);
    return JSON.stringify({ error: { code: "llmveto:rejected", ...diagnosis } });
  }
  const guidance = buildGuidance({
    type: detail.type,
    reason: detail.reason,
    ...(detail.ruleId !== undefined ? { ruleId: detail.ruleId } : {}),
    ...(detail.checker !== undefined ? { checker: detail.checker } : {}),
    ...(detail.offsets !== undefined ? { offsets: detail.offsets } : {}),
    ...(detail.hit !== undefined ? { hit: detail.hit } : {}),
    retrySameBody: detail.retrySameBody,
    escapeAvailable: detail.escapeAvailable,
  });
  return JSON.stringify({ error: renderError(detail, guidance) });
}

function renderError(detail: BlockDetail, guidance: { readonly message: string; readonly remediation: readonly string[] }): Record<string, unknown> {
  return {
    code: "llmveto:rejected",
    type: detail.type,
    message: guidance.message,
    reason: detail.reason,
    request_body_sha256: detail.requestBodySha256,
    ...(detail.ruleId !== undefined ? { rule_id: detail.ruleId } : {}),
    ...(detail.checker !== undefined ? { checker: detail.checker } : {}),
    ...(detail.offsets !== undefined ? { offsets: detail.offsets } : {}),
    ...(detail.hit !== undefined ? { hit: detail.hit } : {}),
    blocking_rules: detail.blockingRules,
    ...(detail.jsonPath !== undefined ? { json_path: detail.jsonPath } : {}),
    ...(detail.projectionStatus !== undefined ? { projection_status: detail.projectionStatus } : {}),
    retry: { same_body: detail.retrySameBody },
    remediation: guidance.remediation,
    escape: escapeView(detail),
  };
}

function escapeView(detail: BlockDetail): Record<string, unknown> {
  if (!detail.escapeAvailable) return { available: false };
  return {
    available: true,
    command: "llmveto allow-once",
    requires_tty: true,
    ...(detail.escapeNote !== undefined ? { note: detail.escapeNote } : {}),
  };
}
