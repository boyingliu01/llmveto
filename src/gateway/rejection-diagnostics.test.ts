import { expect, it } from "vitest";
import { renderRejectionBody } from "./rejection-diagnostics.ts";

it("renders the bounded fixed diagnostic for every current fixed emitter", () => {
  for (const reason of [
    "registry_unavailable", "inject_skipped", "no-upstream-route", "window_overflow", "checker_timeout",
    "scanner_error", "input_malformed", "scan_budget_exhausted", "unsupported_content_encoding",
    "url_secret", "shape_partial_coverage", "shape_unrecognized", "shape_known_empty",
  ]) {
    const body = renderRejectionBody(reason);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(512);
    expect(JSON.parse(body).error.code).toBe("llmveto:rejected");
  }
});

it("renders identical public diagnostics for different rule identifiers", () => {
  expect(renderRejectionBody("rule_hit:first-rule")).toBe(renderRejectionBody("rule_hit:second-rule"));
});
