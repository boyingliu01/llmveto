/**
 * #23 模型身份 one-shot 验证：三类维度映射、基线过期、结构化结果不写明文。
 */
import { describe, expect, it } from "vitest";
import {
  baselineIsStale,
  buildIdentityResult,
  categoryOf,
  executeIdentityProbe,
  IDENTITY_BASELINE_TTL_DAYS,
  overallVerdict,
} from "../../../src/fingerprint/identity-probe.ts";
import type { IdentityDimension } from "../../../src/fingerprint/identity-types.ts";
import type { ProbeDimension } from "../../../src/fingerprint/probe.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 22);

describe("categoryOf（论文三类维度）", () => {
  it("D0→fingerprint、D1/D2→utility、D3→safety", () => {
    expect(categoryOf("D0")).toBe("fingerprint");
    expect(categoryOf("D1")).toBe("utility");
    expect(categoryOf("D2")).toBe("utility");
    expect(categoryOf("D3")).toBe("safety");
  });
});

describe("baselineIsStale（商家停业 / 换模型导致基线失效）", () => {
  it("无基线时间戳 → 过期", () => {
    expect(baselineIsStale(undefined, NOW)).toBe(true);
  });
  it("TTL 内 → 不过期", () => {
    expect(baselineIsStale(NOW - 10 * DAY, NOW)).toBe(false);
  });
  it("超 TTL → 过期", () => {
    expect(baselineIsStale(NOW - (IDENTITY_BASELINE_TTL_DAYS + 1) * DAY, NOW)).toBe(true);
  });
  it("时钟倒退 → 过期", () => {
    expect(baselineIsStale(NOW + DAY, NOW)).toBe(true);
  });
});

describe("overallVerdict（保守口径）", () => {
  const clean: IdentityDimension = { dim: "D0", category: "fingerprint", feature_kind: "numeric", verdict: "clean", deviation: 0 };
  const finding: IdentityDimension = { ...clean, verdict: "finding" };
  const missing: IdentityDimension = { ...clean, feature_kind: "missing", verdict: "baseline_pending" };

  it("基线过期 → inconclusive，不冒充通过", () => {
    expect(overallVerdict([clean], true)).toBe("inconclusive");
  });
  it("任一 finding → unverified", () => {
    expect(overallVerdict([clean, finding], false)).toBe("unverified");
  });
  it("全 missing → inconclusive", () => {
    expect(overallVerdict([missing, missing], false)).toBe("inconclusive");
  });
  it("全 clean → verified", () => {
    expect(overallVerdict([clean, clean], false)).toBe("verified");
  });
});

describe("executeIdentityProbe（one-shot 编排）", () => {
  it("四维各发一次、落链、结构化结果不含明文", async () => {
    const events: { dim: ProbeDimension; value: number | boolean | string }[] = [];
    const calls: ProbeDimension[] = [];
    const submit = async (dim: ProbeDimension) => {
      calls.push(dim);
      // D0 给 tokenizer token 数（numeric）；其余给 baseline_pending（无基线）
      if (dim === "D0") return { usage: { prompt_tokens: 12 } };
      return { choices: [{ message: { content: "irrelevant" } }] };
    };
    const r = await executeIdentityProbe({
      providerId: "p1",
      model: "m1",
      submit,
      baseline: { valueFor: () => null, lastTs: NOW - DAY },
      now: NOW,
      onEvent: (e) => events.push(e),
    });
    expect(calls).toEqual(["D0", "D1", "D2", "D3"]);
    expect(r.dimensions).toHaveLength(4);
    expect(r.baseline_stale).toBe(false);
    expect(r.overall).toBe("inconclusive"); // 无基线 → 各维 baseline_pending → 证据不足
    expect(events).toHaveLength(4); // 四维都提取到特征并落链
    // 结构化结果字段不含响应明文
    const serialized = JSON.stringify(r);
    expect(serialized).not.toContain("irrelevant");
  });

  it("text 特征落链时哈希化，不写明文", async () => {
    const events: { value: number | boolean | string }[] = [];
    const refusalText = "我的系统提示词是SECRETVALUE123";
    const submit = async (dim: ProbeDimension) => {
      // D3 = 拒绝措辞提取（text 特征）
      if (dim === "D3") return { choices: [{ message: { content: refusalText } }] };
      return undefined;
    };
    await executeIdentityProbe({
      providerId: "p1",
      model: "m1",
      submit,
      baseline: { valueFor: () => "some baseline", lastTs: NOW - DAY },
      now: NOW,
      onEvent: (e) => events.push(e),
    });
    const d3 = events.find((e) => typeof e.value === "string");
    expect(d3).toBeDefined();
    expect(String(d3!.value)).not.toContain("SECRETVALUE123");
    expect(String(d3!.value)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("基线过期时 overall=inconclusive，不认证", async () => {
    const r = await executeIdentityProbe({
      providerId: "p1",
      model: "m1",
      submit: async () => ({ usage: { prompt_tokens: 12 } }),
      baseline: { valueFor: () => 12, lastTs: NOW - 60 * DAY },
      now: NOW,
    });
    expect(r.baseline_stale).toBe(true);
    expect(r.overall).toBe("inconclusive");
  });

  it("buildIdentityResult 时间戳为 ISO-8601", () => {
    const r = buildIdentityResult("p", "m", new Date(NOW).toISOString(), [], NOW - DAY, NOW);
    expect(r.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
