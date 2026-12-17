import { expect, it } from "vitest";
import { coverageDiagnosticsEnabledFromEnv, renderCoverageDiagnostic } from "./coverage-diagnostics.ts";

it("keeps the opt-in switch off unless explicitly enabled", () => {
  expect(coverageDiagnosticsEnabledFromEnv({})).toBe(false);
  expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: "true" })).toBe(true);
});

it("never includes the complete credential in a rendered diagnostic", () => {
  const credential = "sk-ant-api03-abcdefghijklmnop";
  const line = renderCoverageDiagnostic({ direction: "request", scanIndex: 1, offset: 4, hit: credential, found: "no", projectionChars: 2 });
  expect(line).toContain("hit=sk-ant-api03…");
  expect(line).not.toContain(credential);
});
