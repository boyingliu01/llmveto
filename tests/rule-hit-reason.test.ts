import { describe, expect, it } from "vitest";
import {
  RULE_HIT_REASON_PREFIX,
  RULE_ID_MAX_LENGTH,
  isRuleHitReason,
  isValidRuleId,
  ruleHitReason,
} from "../src/shared/rule-hit-reason.ts";

// @test REQ-VETO-005
// @intent `rule_hit:<rule_id>` 的构造与校验单点。下游靠它做告警分组：同一个规则若出现
//         多种写法，分组就会散开。2026-12-04 从 vocab.ts 拆出——词表只声明取值，
//         格式契约随下游要求变化，两者变更节奏不同。

describe("isValidRuleId", () => {
  it("接受小写字母、数字与连字符", () => {
    expect(isValidRuleId("credential-file-read")).toBe(true);
    expect(isValidRuleId("e1")).toBe(true);
  });

  it("拒绝空、大写、空格、下划线与冒号", () => {
    for (const bad of ["", "Upper", "has space", "under_score", "-leading", "a:b"]) {
      expect(isValidRuleId(bad), bad).toBe(false);
    }
  });

  it("长度上界是闭区间（恰好 64 合法，65 非法）", () => {
    expect(isValidRuleId("a".repeat(RULE_ID_MAX_LENGTH))).toBe(true);
    expect(isValidRuleId("a".repeat(RULE_ID_MAX_LENGTH + 1))).toBe(false);
  });
});

describe("isRuleHitReason / ruleHitReason", () => {
  it("构造与识别互为逆运算", () => {
    const reason = ruleHitReason("remote-pipe-exec");
    expect(reason).toBe(`${RULE_HIT_REASON_PREFIX}remote-pipe-exec`);
    expect(isRuleHitReason(reason)).toBe(true);
  });

  it("空 rule_id（`rule_hit:`）不合法——它会被读成命中了某个规则", () => {
    expect(isRuleHitReason(RULE_HIT_REASON_PREFIX)).toBe(false);
  });

  it("带非法字符的 reason 不合法", () => {
    expect(isRuleHitReason(`${RULE_HIT_REASON_PREFIX}foo bar`)).toBe(false);
  });

  it("非 rule_hit 前缀一律不合法", () => {
    expect(isRuleHitReason("checker_timeout")).toBe(false);
  });

  it("越界的 ruleId 在构造时抛错，而不是写出非法值", () => {
    expect(() => ruleHitReason("Bad Id")).toThrow(/invalid rule_id/);
  });
});
