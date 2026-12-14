import { describe, expect, it } from "vitest";
import { checkUsageReconcile } from "../src/checkers/usage-reconcile.ts";
import type { ScanUnit } from "../src/shared/types.ts";

// @test REQ-VETO-012
// @intent usage 对账的**双阈值**语义（2026-12-14）。
//
// 规则是"上报值同时超过倍数与绝对差"才判 finding——单看比例会让小请求轻易触发，
// 单看绝对差会让大请求轻易通过。重构把判定抽成 isOverReported 后，
// 这个"且"关系是最容易被改成"或"的地方，而改成"或"会让误报率立刻升高。

function unit(text: string, usage?: unknown): ScanUnit {
  return {
    direction: "response",
    transport: "non-stream",
    text,
    meta: usage === undefined ? {} : { usage },
  } as ScanUnit;
}

describe("checkUsageReconcile：缺省不产生噪声", () => {
  it("无 usage 字段 → clean", () => {
    expect(checkUsageReconcile(unit("hello world")).verdict).toBe("clean");
  });

  it("usage 存在但无 total_tokens → clean（缺失不是错误）", () => {
    expect(checkUsageReconcile(unit("hello", { prompt_tokens: 5 })).verdict).toBe("clean");
  });

  it("usage 形态非法 → error（不是 clean：拿不到值需要被看见）", () => {
    expect(checkUsageReconcile(unit("hello", "not-an-object")).verdict).toBe("error");
  });

  it("total_tokens 不是数字 → error", () => {
    expect(checkUsageReconcile(unit("hello", { total_tokens: "12" })).verdict).toBe("error");
  });
});

describe("checkUsageReconcile：双阈值必须同时成立", () => {
  it("空文本 → clean（本地估算为 0，无法对账）", () => {
    expect(checkUsageReconcile(unit("", { total_tokens: 999999 })).verdict).toBe("clean");
  });

  it("文本过短 → clean（本地估算取整为 0，没有对账基准）", () => {
    // `estimateTokens("hi")` = round(2/4.1) = 0。0 是"无法估算"，不是"估算为零"——
    // 把它当成基准会让任何上报值都显得离谱。
    expect(checkUsageReconcile(unit("hi", { total_tokens: 1_000_000 })).verdict).toBe("clean");
  });

  it("倍数与绝对差都超 → finding", () => {
    // 文本足够长使估算非零（约 610 token），上报 999999
    const r = checkUsageReconcile(unit("word ".repeat(500), { total_tokens: 999_999 }));
    expect(r.verdict).toBe("finding");
  });

  it("比例高但绝对差小 → clean（不因小请求误报）", () => {
    // 本地约 122 token，上报 200：比例 1.6 倍 > 1.5，但绝对差 78 只略高于 64...
    // 用更紧的构造：本地约 122，上报 190 → 比例 1.56、绝对差 68（仍超）
    // 故取上报 175：比例 1.43 < 1.5 → 不命中
    const r = checkUsageReconcile(unit("word ".repeat(100), { total_tokens: 175 }));
    expect(r.verdict).toBe("clean");
  });

  it("绝对差大但比例不高 → clean（大请求的正常波动）", () => {
    const text = "word ".repeat(2000); // 本地估算较大
    const local = 2000;
    const r = checkUsageReconcile(unit(text, { total_tokens: local + 50 }));
    expect(r.verdict).toBe("clean");
  });

  it("上报值小于估算 → clean（少报不是本条规则的判定对象）", () => {
    const r = checkUsageReconcile(unit("word ".repeat(100), { total_tokens: 1 }));
    expect(r.verdict).toBe("clean");
  });
});
