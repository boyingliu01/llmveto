import { describe, expect, it } from "vitest";
import { computeRecordHash, GENESIS_HASH, sealRecord, verifyRecord } from "../../../src/evidence/chain.ts";
import { EVIDENCE_VERSION, validateEvidence, type EvidenceRecord } from "../../../src/evidence/schema.ts";

// @test REQ-ESC-007
// @intent escape 为可选键（缺席时不落 null、不破坏 canonical hash）；在场时 7 字段校验、
//         version 仍为 1、canonical hash 覆盖 escape（篡改可被 verify 发现）。

const sampleEscape = {
  grant_id: "esc-1",
  original_reason: "rule_hit:openai-sk",
  waived_rules: ["openai-sk"],
  waived_reasons: ["rule_hit:openai-sk"],
  created_at: "2026-12-24T00:00:00.000Z",
  expires_at: "2026-12-24T00:05:00.000Z",
  source: "cli-allow-once" as const,
};

function base(): Omit<EvidenceRecord, "record_hash" | "prev_hash"> {
  return {
    evidence_version: 1,
    event_id: "e1",
    seq: 1,
    ts: "2026-12-24T00:00:00.000Z",
    session_id: "s",
    turn_id: "t",
    request_id: "r",
    client: "claude",
    provider_id: "anthropic",
    endpoint_host: "api.anthropic.com",
    model_requested: "m",
    model_responded: "m",
    transport: "non-stream",
    request_bytes: 1,
    response_bytes: 1,
    chunk_count: 1,
    latency: 1,
    findings: [],
    action_taken: "allowed",
    response_delivered: { partial: false, delivered_chunks: 1 },
    request_body_sha256: "a".repeat(64),
    response_body_sha256: "b".repeat(64),
    canary: null,
    body_capture: "metadata_only",
  };
}

describe("evidence escape 可选位", () => {
  it("缺席合法：键整体不出现、不落 null，validateEvidence 通过", () => {
    const rec = sealRecord({ record: base(), prev_hash: GENESIS_HASH });
    expect("escape" in rec).toBe(false);
    expect(validateEvidence(rec).ok).toBe(true);
    expect(verifyRecord(rec, null).ok).toBe(true);
  });

  it("合法 escape：validate 通过、version 仍为 1、hash 覆盖 escape 且篡改被发现", () => {
    const rec = sealRecord({ record: { ...base(), escape: sampleEscape }, prev_hash: GENESIS_HASH });
    expect(EVIDENCE_VERSION).toBe(1);
    expect(validateEvidence(rec).ok).toBe(true);
    expect(verifyRecord(rec, null).ok).toBe(true);
    const without = sealRecord({ record: base(), prev_hash: GENESIS_HASH });
    expect(rec.record_hash).not.toBe(without.record_hash);
    const tampered = { ...rec, escape: { ...sampleEscape, waived_rules: ["other"] } };
    expect(computeRecordHash(tampered)).not.toBe(rec.record_hash);
    expect(verifyRecord(tampered, null).ok).toBe(false);
  });

  it("非法 escape 报错全部带 escape: 前缀", () => {
    const badCases: unknown[] = [
      "not-an-object",
      [],
      { ...sampleEscape, source: "gateway" },
      { ...sampleEscape, grant_id: "" },
      { ...sampleEscape, waived_rules: "openai-sk" },
      { ...sampleEscape, waived_reasons: [1] },
      { ...sampleEscape, expires_at: "not-a-date" },
      { ...sampleEscape, original_reason: 3 },
    ];
    for (const bad of badCases) {
      const rec = { ...sealRecord({ record: base(), prev_hash: GENESIS_HASH }), escape: bad };
      const v = validateEvidence(rec);
      expect(v.ok).toBe(false);
      if (!v.ok) {
        expect(v.errors.length).toBeGreaterThan(0);
        expect(v.errors.every((e) => e.startsWith("escape"))).toBe(true);
      }
    }
  });
});
