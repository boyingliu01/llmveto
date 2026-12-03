import { describe, expect, it } from "vitest";
import { REGISTRY } from "../../../src/gateway/registry.ts";

// @test REQ-VETO-005
// @intent 留痕去重的不变量守卫（2026-12-03）。逐帧去重只允许出现在**流式且观测类**的
//         checker 上；阻断类必须逐帧全量留痕。写反了不是噪音问题，是漏掉真实命中。

describe("CheckerSpec.dedupeStreamFindings 不变量", () => {
  it("声明了去重的 checker 必须是观测类，且确实在流式路径逐帧运行", () => {
    const deduped = REGISTRY.filter((c) => c.dedupeStreamFindings !== undefined);
    expect(deduped.length).toBeGreaterThan(0); // 存在性：否则这条守卫本身在空转
    for (const c of deduped) {
      expect(c.safetyClass, `${c.id}: 阻断类不得去重流式留痕`).toBe(false);
      // 流式路径在缺 runStream 时回落到 runNonStream（core.runStreamSpec），两者都可逐帧运行；
      // 都没有才是声明空转。
      expect(c.runStream ?? c.runNonStream, `${c.id}: 不在流式路径运行，去重声明是空转`).toBeDefined();
    }
  });

  it("阻断类 checker 一律逐帧全量留痕（缺省语义）", () => {
    for (const c of REGISTRY.filter((x) => x.safetyClass)) {
      expect(c.dedupeStreamFindings, `${c.id}: 阻断类不许声明去重`).toBeUndefined();
    }
  });
});
