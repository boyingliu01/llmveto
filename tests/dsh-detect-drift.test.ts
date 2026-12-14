import { describe, expect, it } from "vitest";
import { dshAdapter } from "../src/adapters/dsh.ts";

// @test REQ-VETO-013
// @intent DSH 漂移检测的四种「不算漂移」（2026-12-14）。
//
// 每条豁免都对应一次真实误报，其中"用户声明的直连"最严重：2026-12-10 实测，
// 用户刻意直连的 provider 被反复报漂移并接回网关，当天会话因此被误拦 42 次。
//
// 所以这里逐个钉住：少一条豁免 = 重演那次误报；多一条 = 真正的绕过不再被发现。

const GW = "http://127.0.0.1:8787";

function drift(providers: Record<string, { baseURL?: string }>, direct: string[] = []) {
  return dshAdapter.detectDrift({ providers, directProviders: direct }, GW);
}

describe("dshAdapter.detectDrift", () => {
  it("provider 直连外部 → 报漂移", () => {
    const d = drift({ ailb: { baseURL: "https://api.example.com/v1" } });
    expect(d).toHaveLength(1);
    expect(d[0]!.id).toBe("dsh.provider.ailb.baseURL");
  });

  it("已指向网关 → 不报", () => {
    expect(drift({ ailb: { baseURL: `${GW}/dsh/ailb` } })).toHaveLength(0);
  });

  it("没有 baseURL → 不报（这条 provider 不走 HTTP）", () => {
    expect(drift({ ailb: {} })).toHaveLength(0);
  });

  it("指向本机回环代理 → 不报（本地代理不是绕过网关去外部）", () => {
    expect(drift({ ailb: { baseURL: "http://127.0.0.1:9999/v1" } })).toHaveLength(0);
    expect(drift({ ailb: { baseURL: "http://localhost:9999/v1" } })).toHaveLength(0);
  });

  it("用户在直连名单里声明过 → 不报（这是他的选择）", () => {
    // 2026-12-10 那次误报的回归守卫
    expect(drift({ ailb: { baseURL: "https://api.example.com/v1" } }, ["ailb"])).toHaveLength(0);
  });

  it("直连名单只豁免被列出的那个，其余照报", () => {
    const d = drift(
      { a: { baseURL: "https://a.example" }, b: { baseURL: "https://b.example" } },
      ["a"],
    );
    expect(d).toHaveLength(1);
    expect(d[0]!.id).toBe("dsh.provider.b.baseURL");
  });

  it("多个 provider 各自判定", () => {
    const d = drift({
      a: { baseURL: "https://a.example" },
      b: { baseURL: `${GW}/dsh/b` },
      c: {},
      d: { baseURL: "https://d.example" },
    });
    expect(d.map((x) => x.id).sort()).toEqual(["dsh.provider.a.baseURL", "dsh.provider.d.baseURL"]);
  });

  it("空 providers → 无漂移", () => {
    expect(drift({})).toHaveLength(0);
  });
});
