import { describe, expect, it } from "vitest";
import { coverageDiagnosticsEnabledFromEnv, renderCoverageDiagnostic } from "../../../src/gateway/coverage-diagnostics.ts";

describe("LLMVETO_COVERAGE_DIAGNOSTICS", () => {
  it("is opt-in and ignores unrecognized values", () => {
    expect(coverageDiagnosticsEnabledFromEnv({})).toBe(false);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: "1" })).toBe(true);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: " TRUE " })).toBe(true);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: "yes" })).toBe(false);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: "0" })).toBe(false);
  });
});


describe("coverage diagnostic rendering", () => {
  it("keeps scan coordinates and clips the hit token", () => {
    const line = renderCoverageDiagnostic({ direction: "request", scanIndex: 2, offset: 58, hit: "sk-ant-api03-abcdefghijklmnop", found: "no", projectionChars: 2 });
    expect(line).toBe("[llmveto] shape_partial_coverage request/scan#2@58 hit=sk-ant-api03… projection=no projectionChars=2");
  });
});
