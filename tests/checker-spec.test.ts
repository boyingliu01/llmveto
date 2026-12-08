import { describe, expect, it } from "vitest";
import { directionsOf } from "../src/shared/checker-spec.ts";
import { REGISTRY } from "../src/gateway/registry.ts";

// @test REQ-VETO-002
// @intent checker 注册契约的作用侧推导（2026-12-04 从 types.ts 拆出）。
//         `directionsOf` 决定一个 checker 出现在请求侧、响应侧还是两侧——分派集合因此
//         是枚举（registry ∩ 请求/响应），而不是"所有 checker 到处跑"。

describe("directionsOf", () => {
  it("未声明 sides 时作用域就是主侧", () => {
    expect(directionsOf({ side: "request" })).toEqual(["request"]);
    expect(directionsOf({ side: "response" })).toEqual(["response"]);
  });

  it("声明 sides 后以它为准（0.6.0 双侧 checker）", () => {
    expect(directionsOf({ side: "response", sides: ["request", "response"] })).toEqual([
      "request",
      "response",
    ]);
  });
});

describe("注册表内的 checker 都不声明空作用域", () => {
  it("每个 checker 至少有一个作用侧", () => {
    // 空作用域等于"注册了但永不分派"，是一种静默失效——门禁抓不到，只有运行期表现为
    // "这个 checker 从没跑过"。
    for (const spec of REGISTRY) {
      expect(directionsOf(spec).length, spec.id).toBeGreaterThan(0);
    }
  });

  it("声明了 sides 的 checker 必须包含主侧（否则 side 字段是谎）", () => {
    for (const spec of REGISTRY.filter((s) => s.sides !== undefined)) {
      expect(directionsOf(spec), spec.id).toContain(spec.side);
    }
  });
});
