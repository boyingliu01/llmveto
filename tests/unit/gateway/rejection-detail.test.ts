import { describe, expect, it } from "vitest";
import { buildGuidance } from "../../../src/gateway/rejection-guidance.ts";
import { renderRejectionBody, type BlockDetail } from "../../../src/gateway/rejection-diagnostics.ts";

// @test REQ-ESC-002 / REQ-ESC-004
// @intent 502 的结构化 detail 字段与顺序、自包含 message（重试/逃生提示）、确定性 remediation；
//         hit 只在有摘要时出现；escape.note 只在可用时出现。

const hit = { prefix: "sk-abcde…", len: 36, sha256: "b".repeat(64) };

function detail(over: Partial<BlockDetail> = {}): BlockDetail {
  return {
    type: "content_rule_hit",
    reason: "rule_hit:openai-sk",
    requestBodySha256: "c".repeat(64),
    ruleId: "openai-sk",
    checker: "egress-secret-scan",
    offsets: [12],
    hit,
    blockingRules: ["openai-sk"],
    retrySameBody: false,
    escapeAvailable: false,
    ...over,
  };
}

describe("buildGuidance", () => {
  const base = {
    type: "content_rule_hit" as const,
    reason: "rule_hit:openai-sk",
    ruleId: "openai-sk",
    checker: "egress-secret-scan",
    offsets: [12],
    hit,
    retrySameBody: false,
    escapeAvailable: false,
  };

  it("message 说出规则与命中摘要，不出现旧死胡同措辞", () => {
    const g = buildGuidance(base);
    expect(g.message).toContain("egress-secret-scan/openai-sk");
    expect(g.message).toContain("hit sk-abcde… at offset 12");
    expect(g.message).toContain("The request was not forwarded upstream.");
    expect(g.message).not.toContain("matched text is not shown");
    expect(g.message.length).toBeLessThanOrEqual(1024);
  });

  it("重试与逃生提示按开关追加；remediation 确定性且非空", () => {
    const plain = buildGuidance(base);
    expect(plain.message).not.toContain("will be blocked again");
    expect(plain.message).not.toContain("allow-once");
    const full = buildGuidance({ ...base, retrySameBody: true, escapeAvailable: true });
    expect(full.message).toContain("Retrying the identical request body will be blocked again.");
    expect(full.message).toContain("llmveto allow-once");
    expect(full.message.length).toBeLessThanOrEqual(1024);
    expect(full.remediation).toStrictEqual(buildGuidance({ ...base, retrySameBody: true, escapeAvailable: true }).remediation);
    expect(full.remediation.length).toBeGreaterThan(plain.remediation.length);
    expect(full.remediation.at(-1)).toContain("llmveto allow-once");
  });

  it("无命中摘要时用 offset 或 length 表述，仍是可判断的 message", () => {
    const { hit: _dropHit, ...withoutHit } = base;
    const noHit = buildGuidance(withoutHit);
    expect(noHit.message).toContain("offset 12");
    const shortHit = buildGuidance({ ...base, hit: { prefix: "", len: 2, sha256: "d".repeat(64) } });
    expect(shortHit.message).toContain("hit length 2 at offset 12");
  });
});

describe("renderRejectionBody(detail)", () => {
  it("字段顺序为 code,type,message,reason,request_body_sha256,rule_id,checker,offsets,hit,blocking_rules,json_path,projection_status,retry,remediation,escape", () => {
    const body = renderRejectionBody("rule_hit:openai-sk", detail({ jsonPath: "metadata.note", projectionStatus: "no" }));
    const error = JSON.parse(body).error as Record<string, unknown>;
    expect(Object.keys(error)).toStrictEqual([
      "code", "type", "message", "reason", "request_body_sha256", "rule_id", "checker", "offsets", "hit",
      "blocking_rules", "json_path", "projection_status", "retry", "remediation", "escape",
    ]);
    expect(error.retry).toStrictEqual({ same_body: false });
    expect(error.escape).toStrictEqual({ available: false });
    expect(error.blocking_rules).toStrictEqual(["openai-sk"]);
  });

  it("结构阻断且无 hit/offsets 时这些键缺席；blocking_rules=[] 仍在", () => {
    const { hit: _h, offsets: _o, ...rest } = detail();
    const body = renderRejectionBody("rule_hit:tool-call-shape", { ...rest, reason: "rule_hit:tool-call-shape", ruleId: "tool-call-shape", checker: "tool-call-shape", blockingRules: [] });
    const error = JSON.parse(body).error as Record<string, unknown>;
    expect("hit" in error).toBe(false);
    expect("offsets" in error).toBe(false);
    expect(error.blocking_rules).toStrictEqual([]);
  });

  it("逃生可用时给出 command/requires_tty，note 只在提供时出现", () => {
    const available = detail({ escapeAvailable: true });
    const error = JSON.parse(renderRejectionBody("rule_hit:openai-sk", available)).error as Record<string, unknown>;
    expect(error.escape).toStrictEqual({ available: true, command: "llmveto allow-once", requires_tty: true });
    const noted = detail({ escapeAvailable: true, escapeNote: "existing grant has expired; run: llmveto allow-once" });
    expect((JSON.parse(renderRejectionBody("rule_hit:openai-sk", noted)).error as Record<string, unknown>).escape).toStrictEqual({
      available: true, command: "llmveto allow-once", requires_tty: true,
      note: "existing grant has expired; run: llmveto allow-once",
    });
  });

  it("非规则原因（shape_unrecognized）不出现 rule_id/checker/offsets/hit/json_path/projection_status", () => {
    const body = renderRejectionBody("shape_unrecognized", {
      type: "shape_unrecognized",
      reason: "shape_unrecognized",
      requestBodySha256: "c".repeat(64),
      blockingRules: [],
      retrySameBody: false,
      escapeAvailable: false,
    });
    const error = JSON.parse(body).error as Record<string, unknown>;
    expect(Object.keys(error)).toStrictEqual(["code", "type", "message", "reason", "request_body_sha256", "blocking_rules", "retry", "remediation", "escape"]);
    expect(error.blocking_rules).toStrictEqual([]);
    expect(error.escape).toStrictEqual({ available: false });
  });

  it("无 detail 时保持旧行为（兼容调用方）", () => {
    expect(JSON.parse(renderRejectionBody("rule_hit:openai-sk"))).toStrictEqual({
      error: { code: "llmveto:rejected", type: "content_rule_hit", message: "A content rule matched. Review the request before retrying; matched text is not shown." },
    });
  });
});
