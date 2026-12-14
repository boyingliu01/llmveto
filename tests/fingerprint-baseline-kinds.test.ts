import { describe, expect, it } from "vitest";
import { verdictFor } from "../src/fingerprint/baseline.ts";

// @test REQ-VETO-011
// @intent 三类特征（numeric / boolean / text）都必须有判定路径（2026-12-14）。
//
// 来由：重构 `deviates` 时把三个分支拆成三个函数，`text` 分支（原来藏在末尾的
// `else` 里）被漏掉了——`deviates` 对文本特征开始恒定返回"未偏离"。
//
// **单元测试没有发现**：既有的 fingerprint 测试覆盖的是数值与布尔。发现它的是
// `check-orphan-exports`：`jaccard` 与 `TEXT_SIMILARITY_FLOOR` 一夜之间没有调用点了。
// 也就是说，一个"导出没人用"的检查替行为测试兜了底。
//
// 这条测试把三类特征各钉一个用例，让"漏掉一整类"变成会红的错误。

describe("verdictFor：三类特征都有判定", () => {
  it("numeric：明显偏离 → finding", () => {
    const r = verdictFor({ kind: "numeric", baseValue: 100, observed: 10, modelChanged: false } as never);
    expect(r.verdict).toBe("finding");
  });

  it("numeric：几乎相同 → pass", () => {
    const r = verdictFor({ kind: "numeric", baseValue: 100, observed: 100, modelChanged: false } as never);
    expect(r.verdict).toBe("clean");
  });

  it("boolean：不同 → finding", () => {
    const r = verdictFor({ kind: "boolean", baseValue: true, observed: false, modelChanged: false } as never);
    expect(r.verdict).toBe("finding");
  });

  it("text：相似度低于下限 → finding（重构时曾被漏掉的分支）", () => {
    // 两段几乎无共同字符的文本，Jaccard 远低于下限
    const r = verdictFor({ kind: "text", baseValue: "alpha bravo charlie", observed: "xyz 123 456", modelChanged: false } as never);
    expect(r.verdict).toBe("finding");
  });

  it("text：完全相同 → pass（不是恒 finding）", () => {
    const r = verdictFor({ kind: "text", baseValue: "same text", observed: "same text", modelChanged: false } as never);
    expect(r.verdict).toBe("clean");
  });
});
