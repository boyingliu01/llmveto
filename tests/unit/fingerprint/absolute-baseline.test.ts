import { describe, expect, it } from "vitest";
import { KNOWN_DEGRADATIONS, absoluteLabel } from "../../../src/fingerprint/absolute-baseline.ts";

// @test REQ-V2bC-03
// @intent 绝对基线：已登记降级形态的数值签名（2026-12-04 从 baseline.ts 拆出）。
//         它回答的是"变成了什么"，而相对基线回答"变没变"——两者混在一起时，
//         调阈值的 diff 与改判定的 diff 无法区分。

describe("absoluteLabel", () => {
  it("区间左闭右开：下界命中，上界落到下一形态", () => {
    expect(absoluteLabel(0.5)).toBe(KNOWN_DEGRADATIONS.quantized_4bit!.label);
    expect(absoluteLabel(0.72)).toBe(KNOWN_DEGRADATIONS.quantized_8bit!.label);
    expect(absoluteLabel(0.85)).toBe(KNOWN_DEGRADATIONS.smaller_model!.label);
  });

  it("低于最小形态阈值时不做归因（偏离太小，不像是被换掉）", () => {
    expect(absoluteLabel(0.49)).toBeUndefined();
  });

  it("区间是左闭右开：恰好 1.0 不落在任何形态内", () => {
    // 这是实现的真实语义，不是遗漏：deviation=1 意味着观测值与基线毫无共同点，
    // 已超出"降级"这一族的解释范围，交给调用方按其它判据处理。
    expect(absoluteLabel(0.999)).toBe(KNOWN_DEGRADATIONS.smaller_model!.label);
    expect(absoluteLabel(1.0)).toBeUndefined();
  });

  it("负值不归因：调用方用 -1 表示\"偏离但无法量化\"（base=0 的除零保护）", () => {
    expect(absoluteLabel(-1)).toBeUndefined();
  });

  it("签名区间首尾相接，没有空洞也没有重叠", () => {
    const sigs = Object.values(KNOWN_DEGRADATIONS).sort((a, b) => a.min - b.min);
    for (let i = 1; i < sigs.length; i++) {
      expect(sigs[i]!.min, `第 ${i} 段起点应等于上一段终点`).toBe(sigs[i - 1]!.max);
    }
  });
});
