import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attemptEscape } from "../../../src/gateway/escape-gate.ts";
import { createGrant } from "../../../src/gateway/escape-grants.ts";

// @test REQ-ESC-006
// @intent 逃生查询：未启用/不可逃生不读目录；无覆盖时 note 优先级（有候选→insufficient，
//         仅过期→expired）；消费成功后返回 waiver 字段；shape 逃生 waived_rules=[]。

let dir: string;
const now = Date.parse("2026-12-24T00:00:00.000Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-escape-gate-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function addGrant(rules: readonly string[], reasons: readonly string[], ttlSeconds = 300, nowMs = now) {
  return createGrant(dir, {
    rules,
    reasons,
    originalReason: reasons[0] ?? "rule_hit:openai-sk",
    evidenceSeq: 1,
    requestBodySha256: "a".repeat(64),
    ttlSeconds,
    nowMs,
  });
}

describe("attemptEscape", () => {
  it("escapeGrantDir 缺省或 reason 不可逃生 → {}，不消费目录", () => {
    addGrant(["openai-sk"], ["rule_hit:openai-sk"]);
    expect(attemptEscape(undefined, { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk"] }, now)).toStrictEqual({});
    expect(attemptEscape(dir, { reason: "url_secret", blockingRules: [] }, now)).toStrictEqual({});
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("过期 grant → expired；有候选但不覆盖 → insufficient（优先级高于 expired）", () => {
    const expired = addGrant(["openai-sk"], ["rule_hit:openai-sk"], 1, now - 10_000);
    expect(attemptEscape(dir, { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk"] }, now)).toStrictEqual({ note: "expired" });
    rmSync(join(dir, `${expired.grant_id}.json`));
    addGrant(["other"], ["rule_hit:other"]);
    addGrant(["expired"], ["rule_hit:expired"], 1, now - 10_000);
    expect(attemptEscape(dir, { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk"] }, now)).toStrictEqual({ note: "insufficient" });
  });

  it("覆盖 grant → escape，含原始 reason 与 waived 字段，且 grant 已被消费", () => {
    const g = addGrant(["openai-sk", "other"], ["rule_hit:openai-sk"]);
    const attempt = attemptEscape(dir, { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk", "other"] }, now);
    expect(attempt.note).toBeUndefined();
    expect(attempt.escape).toMatchObject({
      original_reason: "rule_hit:openai-sk",
      waived_rules: ["openai-sk", "other"],
      waived_reasons: ["rule_hit:openai-sk"],
    });
    expect(attempt.escape?.grant.grant_id).toBe(g.grant_id);
    expect(readdirSync(dir).some((n) => n.includes(".used."))).toBe(true);
    // 同一 grant 第二次不会命中
    expect(attemptEscape(dir, { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk", "other"] }, now)).toStrictEqual({});
  });

  it("shape_partial_coverage grant：waived_rules=[]，waived_reasons=[原始 reason]", () => {
    addGrant([], ["shape_partial_coverage"]);
    const attempt = attemptEscape(dir, { reason: "shape_partial_coverage", blockingRules: [] }, now);
    expect(attempt.escape).toMatchObject({ waived_rules: [], waived_reasons: ["shape_partial_coverage"], original_reason: "shape_partial_coverage" });
  });
});
