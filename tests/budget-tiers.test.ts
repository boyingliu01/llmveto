import { describe, expect, it } from "vitest";
import {
  G1_PER_CHUNK,
  G3_TIER_8KB,
  G3_TIER_512KB,
  G3_TIER_64KB,
  G3_TIER_TABLE,
  g3BudgetForBodyBytes,
} from "../src/gateway/budget.ts";

// @test REQ-VETO-002
// @intent G3 档位表与其查表函数（2026-12-04 常量拆到 budget-tiers.ts，经 budget.ts 转发）。
//         这里同时验证**转发仍然有效**：拆分最容易出的错是调用方 import 路径断了或拿到
//         另一份副本，那种缺陷只在运行期才暴露。

describe("G3 档位常量（经 budget.ts 转发）", () => {
  it("转发可见且数值与设计文档一致", () => {
    expect(G3_TIER_8KB).toBe(20);
    expect(G3_TIER_64KB).toBe(50);
    expect(G3_TIER_512KB).toBe(120);
    expect(G1_PER_CHUNK).toBe(12);
  });

  it("档位表按 maxBytes 递增（查表依赖这个顺序）", () => {
    const bounds = G3_TIER_TABLE.map((t) => t.maxBytes);
    expect(bounds).toEqual([...bounds].sort((a, b) => a - b));
  });
});

describe("g3BudgetForBodyBytes", () => {
  it("边界含入：恰好等于档位上限走该档", () => {
    expect(g3BudgetForBodyBytes(8 * 1024)).toBe(G3_TIER_8KB);
    expect(g3BudgetForBodyBytes(64 * 1024)).toBe(G3_TIER_64KB);
    expect(g3BudgetForBodyBytes(512 * 1024)).toBe(G3_TIER_512KB);
  });

  it("边界 +1 落到下一档", () => {
    expect(g3BudgetForBodyBytes(8 * 1024 + 1)).toBe(G3_TIER_64KB);
    expect(g3BudgetForBodyBytes(64 * 1024 + 1)).toBe(G3_TIER_512KB);
  });

  it("超过表尾按顶档（不回落、不无限增长）", () => {
    expect(g3BudgetForBodyBytes(10 * 1024 * 1024)).toBe(G3_TIER_512KB);
  });

  it("空体走最小档", () => {
    expect(g3BudgetForBodyBytes(0)).toBe(G3_TIER_8KB);
  });
});
