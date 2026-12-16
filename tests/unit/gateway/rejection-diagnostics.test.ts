import { describe, expect, it } from "vitest";
import { diagnose, DIAGNOSIS_TABLE, renderRejectionBody } from "../../../src/gateway/rejection-diagnostics.ts";
import { REASON_VOCAB } from "../../../src/evidence/schema.ts";

describe("static rejection diagnosis", () => {
  it.each([
    ["rule_hit:openai-sk", "content_rule_hit"],
    ["shape_partial_coverage", "coverage_gap"],
    ["shape_unrecognized", "shape_unrecognized"],
    ["shape_known_empty", "shape_known_empty"],
    ["checker_timeout", "checker_error"],
    ["unsupported_content_encoding", "encoding"],
    ["registry_unavailable", "route_or_config"],
    [undefined, "unknown"], [null, "unknown"], [" ", "unknown"],
    ["rule_hit:invalid secret", "unknown"], ["unexpected private value", "unknown"],
  ])("maps %s to %s without reflecting input", (reason, type) => {
    const diagnosis = diagnose(reason);
    expect(diagnosis).toStrictEqual({ type, message: DIAGNOSIS_TABLE[type as keyof typeof DIAGNOSIS_TABLE] });
    const body = renderRejectionBody(reason);
    expect(JSON.parse(body)).toStrictEqual({ error: { code: "llmveto:rejected", ...diagnosis } });
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(512);
    if (reason === "unexpected private value" || reason === "rule_hit:invalid secret") expect(body).not.toContain(reason);
  });

  it("classifies all existing evidence vocabulary values", () => {
    expect(REASON_VOCAB.map((reason) => diagnose(reason).type)).not.toContain("unknown");
  });
});
