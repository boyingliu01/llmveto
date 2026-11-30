import { describe, expect, it } from "vitest";
import { checkConnectTarget, parseConnectTarget } from "../../../src/tls/connect.ts";
import { validateTarget } from "../../../src/tls/guard.ts";

// @test REQ-V3-03
// @intent CONNECT 目标的解析与校验。
//
//         抽成纯函数的原因：socket 回调不可测，而"放行了哪个地址"是本功能最该被断言的事。
//
//         **架构约束**（AC18）由 tests/unit/architecture-boundaries.test.ts 保证：
//         `src/tls/` 只能 import shared 与 gateway，物理上无法 import checkers/policy。

describe("parseConnectTarget", () => {
  it("host:port 正常解析", async () => {
    expect(parseConnectTarget("api.anthropic.com:443")).toEqual({ host: "api.anthropic.com", port: 443 });
  });

  it("IPv6 字面量（末段冒号后是端口）", async () => {
    expect(parseConnectTarget("[2606:4700::1111]:443")).toEqual({ host: "[2606:4700::1111]", port: 443 });
  });

  it.each([
    ["空串", ""],
    ["缺端口", "api.anthropic.com"],
    ["缺主机", ":443"],
    ["端口非数字", "api.anthropic.com:https"],
    ["只有冒号", ":"],
  ])("%s → null", (_n, input) => {
    expect(parseConnectTarget(input)).toBeNull();
  });
});

/** 带 DNS 桩的校验（避免测试依赖真实网络）。 */
async function checkConnectTargetWithResolve(authority: string, allowlist: string[], ips: string[]) {
  const target = parseConnectTarget(authority);
  if (target === null) return { ok: false as const, reason: "bad_authority" as const, detail: authority };
  return await validateTarget({ host: target.host, port: target.port, allowlist, resolve: () => ips });
}

describe("checkConnectTarget", () => {
  const allow = ["api.anthropic.com"];

  it("白名单 + 443 → 通过（域名走 DNS 校验）", async () => {
    // 注入 resolve 避免测试依赖真实 DNS：本用例要验的是"通过守门人"，不是解析
    const r = await checkConnectTargetWithResolve("api.anthropic.com:443", allow, ["1.2.3.4"]);
    expect(r.ok).toBe(true);
  });

  it("非白名单 → 拒绝", async () => {
    const r = await checkConnectTarget("evil.example.com:443", { allowlist: allow });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not_allowlisted");
  });

  it("空白名单 → 全拒绝", async () => {
    const r = await checkConnectTarget("api.anthropic.com:443", { allowlist: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not_allowlisted");
  });

  it("非 443 端口 → 拒绝", async () => {
    const r = await checkConnectTarget("api.anthropic.com:8443", { allowlist: allow });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("bad_port");
  });

  it("无法解析的 authority → bad_authority", async () => {
    const r = await checkConnectTarget("garbage", { allowlist: allow });
    expect(r.ok).toBe(false);
    expect("reason" in r && r.reason).toBe("bad_authority");
  });
});
