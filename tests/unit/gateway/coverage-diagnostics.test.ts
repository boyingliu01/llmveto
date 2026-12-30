import { syntheticAnthropicKey } from "../../utils/synthetic-secrets.ts";
import { describe, expect, it } from "vitest";
import type { CoverageDiagnosticRecord } from "../../../src/gateway/coverage-diagnostics.ts";
import {
  buildDiagnosticRecord,
  coverageDiagnosticsEnabledFromEnv,
  renderCoverageDiagnostic,
  renderDiagnosticJsonLine,
} from "../../../src/gateway/coverage-diagnostics.ts";

// @test REQ-DIAG-001 / REQ-DIAG-002
// @covers AC-DIAG-002a AC-DIAG-002b AC-DIAG-002c AC-DIAG-002d AC-DIAG-002e AC-DIAG-002i AC-DIAG-005d
// @intent 诊断开关默认关闭；开启且注入 sink 时记录恰为 15 字段；前缀按码点比例脱敏，
//         hit_sha256 稳定且不落完整命中串（AC-DIAG-001a/001b/002a-002i）。
describe("LLMVETO_COVERAGE_DIAGNOSTICS", () => {
  it("is opt-in and ignores unrecognized values", () => {
    expect(coverageDiagnosticsEnabledFromEnv({})).toBe(false);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: "1" })).toBe(true);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: " TRUE " })).toBe(true);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: "yes" })).toBe(false);
    expect(coverageDiagnosticsEnabledFromEnv({ LLMVETO_COVERAGE_DIAGNOSTICS: "0" })).toBe(false);
  });
});

function ruleHit(): string {
  return syntheticAnthropicKey();
}

function generatedHit(len: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ" + "0123456789-_";
  let suffix = "";
  for (let i = 0; i < len; i += 1) suffix += alphabet[(i * 17 + len * 7) % alphabet.length];
  return `sk-proj-${suffix}`;
}

const BASE_INPUT = {
  ts: "2026-12-22T00:00:00.000Z",
  requestId: "req-1",
  sessionId: "sess-1",
  route: "claude/anthropic",
  ruleId: "anthropic-sk-ant",
  hit: ruleHit(),
  offset: 43,
  scanIndex: 0,
  jsonPath: "metadata.note",
  projectionStatus: "no" as const,
  projectionChars: 5,
  requestBodySha256: "a".repeat(64),
};

function recordFor(hit: string) {
  return buildDiagnosticRecord({ ...BASE_INPUT, hit });
}

describe("coverage diagnostic rendering", () => {
  it("keeps scan coordinates and uses the proportional prefix", () => {
    const line = renderCoverageDiagnostic({ direction: "request", scanIndex: 2, offset: 58, hit: ruleHit(), found: "no", projectionChars: 2 });
    expect(line).toBe("[llmveto] shape_partial_coverage request/scan#2@58 hit=sk-ant-a… projection=no projectionChars=2");
  });
});

describe("buildDiagnosticRecord (REQ-DIAG-002)", () => {
  it("emits exactly the 15 defined fields", () => {
    const record = recordFor(ruleHit());
    expect(Object.keys(record)).toStrictEqual([
      "ts", "request_id", "session_id", "route", "reason",
      "rule_id", "hit_prefix", "hit_sha256", "hit_len",
      "scan_index", "offset", "json_path", "projection_status", "projection_chars",
      "request_body_sha256",
    ]);
    expect(record.reason).toBe("shape_partial_coverage");
    expect(record.projection_status).toBe("no");
    expect(record.route).toBe("claude/anthropic");
    expect(record.request_body_sha256).toBe("a".repeat(64));
  });

  it("types projection_status as exactly the four projection states", () => {
    const allowed: CoverageDiagnosticRecord["projection_status"][] = ["no", "literal", "escaped", "stripped"];
    expect(allowed).toHaveLength(4);
    // @ts-expect-error a fifth projection state is not part of the union
    const rejected: CoverageDiagnosticRecord["projection_status"] = "unobserved";
    expect(rejected).toBe("unobserved");
  });

  it("keeps the full hit string out of the serialized record", () => {
    for (const hit of [ruleHit(), ["sk-", "a".repeat(20)].join(""), ["ghp_", "b".repeat(36)].join(""), ["AKIA", "C".repeat(16)].join("")]) {
      const record = recordFor(hit);
      expect(JSON.stringify(record)).not.toContain(hit);
      expect(record.hit_prefix).not.toBe(hit);
    }
  });

  it("keeps generated hits of every length and a PEM header out of the serialized record (AC-DIAG-002a)", () => {
    for (let len = 20; len <= 80; len += 1) {
      const hit = generatedHit(len);
      const record = recordFor(hit);
      expect(JSON.stringify(record)).not.toContain(hit);
      expect(record.hit_prefix).not.toBe(hit);
    }
    const pem = "-----BEGIN RSA PRIVATE KEY-----";
    expect(JSON.stringify(recordFor(pem))).not.toContain(pem);
  });

  it("derives hit_sha256 stably from the full hit only", () => {
    const first = recordFor(ruleHit());
    const second = recordFor(ruleHit());
    expect(first.hit_sha256).toBe(second.hit_sha256);
    expect(first.hit_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(recordFor("ghp_" + "b".repeat(36)).hit_sha256).not.toBe(first.hit_sha256);
  });

  it("applies the codepoint prefix ratio at every length", () => {
    expect(recordFor("").hit_prefix).toBe("");
    expect(recordFor("ab").hit_prefix).toBe("");
    expect(recordFor("abc").hit_prefix).toBe("a…");
    expect(recordFor("a".repeat(20)).hit_prefix).toBe("aaaaaa…");
    expect(recordFor("a".repeat(23)).hit_prefix).toBe("aaaaaaa…");
    expect(recordFor("a".repeat(24)).hit_prefix).toBe("aaaaaaaa…");
    expect(recordFor("a".repeat(36)).hit_prefix).toBe("aaaaaaaa…");
  });

  it("counts hit_len and hit_prefix by Unicode code points (non-BMP)", () => {
    const hit = "😀".repeat(3) + "abcdefghij";
    const record = recordFor(hit);
    expect(record.hit_len).toBe(13);
    expect(record.hit_len).toBe(Array.from(hit).length);
    expect(Array.from(record.hit_prefix)).toHaveLength(5);
    expect(record.hit_prefix).toBe("😀😀😀a…");
    expect(record.hit_prefix.length).toBeLessThan(Array.from(record.hit_prefix).length + 10);
  });

  it("renders one JSON line without trailing newline", () => {
    const record = recordFor(ruleHit());
    expect(renderDiagnosticJsonLine(record)).toBe(JSON.stringify(record));
    expect(renderDiagnosticJsonLine(record).endsWith("\n")).toBe(false);
  });
});
