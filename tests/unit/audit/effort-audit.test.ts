/**
 * #22 SWAP 推理努力审计的统计核心单测（null=作弊，e-process 认证兑现）。
 * 口径：λ=0.5 → W=1.5 / L=0.5 / T=1；阈值 1/α=20（α=0.05）。
 */
import { describe, expect, it } from "vitest";
import {
  auditEffort,
  EFFORT_DEFAULT_ALPHA,
  pairEValue,
  type EffortPair,
} from "../../../src/audit/effort-audit.ts";

const W: EffortPair = { paidCorrect: true, controlCorrect: false };
const L: EffortPair = { paidCorrect: false, controlCorrect: true };
const T: EffortPair = { paidCorrect: true, controlCorrect: true };
const B: EffortPair = { paidCorrect: false, controlCorrect: false };

describe("pairEValue（betting e-variable，null 下期望=1）", () => {
  it("paid 胜 control → 1+λ；负 → 1−λ；平 → 1", () => {
    expect(pairEValue(W, 0.5)).toBe(1.5);
    expect(pairEValue(L, 0.5)).toBe(0.5);
    expect(pairEValue(T, 0.5)).toBe(1);
    expect(pairEValue(B, 0.5)).toBe(1);
  });
  it("null 下（W/L 各半）e-value 期望恰为 1", () => {
    expect((pairEValue(W, 0.5) + pairEValue(L, 0.5)) / 2).toBe(1);
  });
});

describe("auditEffort（SWAP 三情形）", () => {
  it("诚实：paid 持续优于 control → fulfilled，且在最少对数处认证", () => {
    const pairs = [W, W, W, W, W, W, W, W]; // 1.5^8=25.6 ≥ 20
    const r = auditEffort(pairs);
    expect(r.verdict).toBe("fulfilled");
    expect(r.certified).toBe(true);
    expect(r.pairsUsed).toBe(8); // 1.5^7=17.1 < 20
    expect(r.eValue).toBeGreaterThanOrEqual(20);
  });

  it("降级：paid 与 control 同错 → e 不增长 → downgraded，不认证", () => {
    const r = auditEffort([B, B, B, B, B, B]);
    expect(r.verdict).toBe("downgraded");
    expect(r.certified).toBe(false);
    expect(r.eValue).toBe(1);
  });

  it("升级：低 effort 的 control 也几乎全对 → upgraded，不认证", () => {
    const r = auditEffort([T, T, T, T, T, T]);
    expect(r.verdict).toBe("upgraded");
    expect(r.certified).toBe(false);
    expect(r.controlCorrectRate).toBe(1);
  });

  it("L 出现使 e-value 下降但不永久归零（betting 优于 0/2 激进形式）", () => {
    // 1 W + 1 L + 9 W = 0.75 × 1.5^9 ≈ 28.8 ≥ 20 → 仍能认证
    const r = auditEffort([W, L, W, W, W, W, W, W, W, W, W]);
    expect(r.eValue).toBeGreaterThan(0);
    expect(r.verdict).toBe("fulfilled");
  });

  it("认证后 pairsUsed 记录首次越阈值点，后续对不改变它", () => {
    const r = auditEffort([W, W, W, W, W, W, W, W, W, W]);
    expect(r.pairsUsed).toBe(8);
    expect(r.eValue).toBeGreaterThan(20);
  });

  it("0 样本 → inconclusive，绝不误认证", () => {
    const r = auditEffort([]);
    expect(r.verdict).toBe("inconclusive");
    expect(r.certified).toBe(false);
  });

  it("默认 α=0.05，可用 options 覆盖阈值", () => {
    expect(EFFORT_DEFAULT_ALPHA).toBe(0.05);
    const loose = auditEffort([W, W, W, W], { alpha: 0.2 }); // 阈值 5，1.5^4=5.06
    expect(loose.certified).toBe(true);
    const strict = auditEffort([W, W, W, W], { alpha: 0.01 }); // 阈值 100
    expect(strict.certified).toBe(false);
  });
});
