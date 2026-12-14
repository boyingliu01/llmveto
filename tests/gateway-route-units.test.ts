import { describe, expect, it } from "vitest";
import { joinUpstream, parseRoute, resolveUpstream } from "../src/gateway/server.ts";

// @test REQ-VETO-002
// @intent 路由三段拆分后的**边界**（2026-12-14）。
//
// parseRoute / joinUpstream / resolveUpstream 在重构中被拆成若干具名助手。
// 既有集成测试覆盖的是"整条请求走通"，没有单独钉住这些边界值——
// 而边界正是拆分时最容易挪动的东西（谁是 provider、rest 是不是 "/"、
// 版本段会不会被拼两次）。

describe("parseRoute 边界", () => {
  it("保留段（/v1、/api）不是 client", () => {
    expect(parseRoute("/v1/messages")).toEqual({ client: null, providerId: null, rest: "/v1/messages" });
    expect(parseRoute("/api/x")).toEqual({ client: null, providerId: null, rest: "/api/x" });
  });

  it("根路径 → 全空", () => {
    expect(parseRoute("/")).toEqual({ client: null, providerId: null, rest: "/" });
  });

  it("只有 client 段 → provider 为 null，rest 为空串而不是根斜杠", () => {
    expect(parseRoute("/opencode")).toEqual({ client: "opencode", providerId: null, rest: "" });
  });

  it("client/provider/rest 三段", () => {
    expect(parseRoute("/opencode/ailb/v1/chat")).toEqual({
      client: "opencode",
      providerId: "ailb",
      rest: "/v1/chat",
    });
  });

  it("查询串被剥离", () => {
    expect(parseRoute("/c/p/v1/x?a=1").rest).toBe("/v1/x");
  });
});

describe("joinUpstream 边界", () => {
  it("头注入 → 原样返回 base，不拼 rest", () => {
    expect(joinUpstream("https://full/target", "/v1/chat", true)).toBe("https://full/target");
  });

  it("base 尾斜杠被去掉", () => {
    expect(joinUpstream("https://api.example///", "/v1/chat", false)).toBe("https://api.example/v1/chat");
  });

  it("base 已以版本段结尾、rest 又以同一段开头 → 不重复", () => {
    expect(joinUpstream("https://api.example/v1", "/v1/chat", false)).toBe("https://api.example/v1/chat");
  });

  it("base 以版本段结尾、rest 是别的路径 → 直接拼", () => {
    expect(joinUpstream("https://api.example/v1", "/chat", false)).toBe("https://api.example/v1/chat");
  });

  it("搜索串附在末尾", () => {
    expect(joinUpstream("https://api.example", "/v1/x", false, "?a=1")).toBe("https://api.example/v1/x?a=1");
  });
});

describe("resolveUpstream 三层回退顺序", () => {
  const route = parseRoute("/c/p/v1/x");
  const cfg = (t: Record<string, string>, base = "", allowHeader = false) => ({
    upstreamBaseUrl: base,
    upstreams: t,
    allowUpstreamHeaderOverride: allowHeader,
  });

  it("精确键优先于通配与兜底", () => {
    expect(resolveUpstream(route, {}, cfg({ "c/p": "https://exact", "c/*": "https://wild" }, "https://fallback"))?.base)
      .toBe("https://exact");
  });

  it("无精确键 → 客户端通配", () => {
    expect(resolveUpstream(route, {}, cfg({ "c/*": "https://wild" }, "https://fallback"))?.base).toBe("https://wild");
  });

  it("无匹配 → 全量兜底", () => {
    expect(resolveUpstream(route, {}, cfg({}, "https://fallback"))?.base).toBe("https://fallback");
  });

  it("空串键不算配置（避免被当成有效上游）", () => {
    expect(resolveUpstream(route, {}, cfg({ "c/p": "" }, "https://fallback"))?.base).toBe("https://fallback");
  });

  it("全空 → null（fail-closed，由调用方 502）", () => {
    expect(resolveUpstream(route, {}, cfg({}))).toBeNull();
  });

  it("头覆盖仅在显式允许时生效", () => {
    const h = { "x-llmveto-upstream-url": "https://from-header" };
    expect(resolveUpstream(route, h, cfg({}, "https://fallback", false))?.base).toBe("https://fallback");
    expect(resolveUpstream(route, h, cfg({}, "https://fallback", true))).toEqual({
      base: "https://from-header",
      viaHeader: true,
    });
  });
});
