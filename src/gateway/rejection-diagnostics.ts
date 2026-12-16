import { isRuleHitReason } from "../shared/rule-hit-reason.ts";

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

export function renderRejectionBody(reason: unknown): string {
  const diagnosis = diagnose(reason);
  return JSON.stringify({ error: { code: "llmveto:rejected", ...diagnosis } });
}
