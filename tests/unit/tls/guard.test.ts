import { describe, expect, it } from "vitest";
import { normalizeHost, validateTarget } from "../../../src/tls/guard.ts";

// @test REQ-V3-03
// @intent TLS 拦截的白名单与 SSRF 校验。
//
//         **这是本功能唯一的入站守门人**：CONNECT 的 host:port 由客户端提供，
//         完全不可信。漏一条就是开放代理或 SSRF。
//
//         三条硬约束（delphi 需求 R3 / 设计 R2）：
//           ① 默认拒绝：空白名单 = 全拒绝（不是全允许）
//           ② 私网地址一律拒绝（复用 dangerous-command-scan 已验证的段表，不新写一份）
//           ③ 多地址时**全部校验**，任一私网即拒绝（不能"第一个合法就用"）

describe("normalizeHost（R3 约束：小写 + 去尾点）", () => {
  it("统一小写", async () => {
    expect(normalizeHost("API.Anthropic.COM")).toBe("api.anthropic.com");
  });

  it("去掉尾点（FQDN 写法）", async () => {
    expect(normalizeHost("api.openai.com.")).toBe("api.openai.com");
  });

  it("同时处理大小写与尾点", async () => {
    expect(normalizeHost("API.OpenAI.com.")).toBe("api.openai.com");
  });
});

/** 断言拒绝并返回 reason（避免每处手写类型收窄）。 */
function rejectReason(r: Awaited<ReturnType<typeof validateTarget>>): string | undefined {
  return r.ok ? undefined : r.reason;
}

describe("白名单：默认拒绝（设计 Q5）", () => {
  const allow = ["api.anthropic.com"];

  it("空白名单 → 全部拒绝（不是全允许）", async () => {
    const r = await validateTarget({ host: "api.anthropic.com", port: 443, allowlist: [] });
    expect(rejectReason(r)).toBe("not_allowlisted");
  });

  it("白名单内的 host → 通过到 IP 校验阶段", async () => {
    const r = await validateTarget({ host: "api.anthropic.com", port: 443, allowlist: allow, resolve: () => ["1.2.3.4"] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.host).toBe("api.anthropic.com");
  });

  it("不在白名单 → 拒绝并说明", async () => {
    const r = await validateTarget({ host: "evil.example.com", port: 443, allowlist: allow, resolve: () => ["1.2.3.4"] });
    expect(rejectReason(r)).toBe("not_allowlisted");
  });

  it("大小写不同仍视为白名单内（归一化后比较）", async () => {
    const r = await validateTarget({ host: "API.ANTHROPIC.COM", port: 443, allowlist: allow, resolve: () => ["1.2.3.4"] });
    expect(r.ok).toBe(true);
  });
});

describe("端口与协议（设计 Q5）", () => {
  it("非 443 端口 → 拒绝", async () => {
    const r = await validateTarget({ host: "api.anthropic.com", port: 8443, allowlist: ["api.anthropic.com"], resolve: () => ["1.2.3.4"] });
    expect(rejectReason(r)).toBe("bad_port");
  });
});

describe("SSRF：私网地址（复用已验证的段表）", () => {
  const allow = ["api.example.com"];
  const check = async (ip: string) => await validateTarget({ host: "api.example.com", port: 443, allowlist: allow, resolve: () => [ip] });

  it.each([
    ["回环 v4", "127.0.0.1"],
    ["回环 v4 变体", "127.255.255.254"],
    ["RFC1918 10/8", "10.0.0.1"],
    ["RFC1918 192.168/16", "192.168.1.1"],
    ["RFC1918 172.16/12", "172.16.0.1"],
    ["链路本地", "169.254.1.1"],
    ["云元数据", "169.254.169.254"],
    ["0.0.0.0", "0.0.0.0"],
    ["IPv6 回环", "::1"],
  ])("%s → 拒绝", async (_name, ip) => {
    expect(rejectReason(await check(ip))).toBe("private_address");
  });

  it("公网地址 → 通过", async () => {
    expect((await check("1.2.3.4")).ok).toBe(true);
    expect((await check("2606:4700::1111")).ok).toBe(true);
  });

  it("IPv4-mapped IPv6 也要被识别为私网（R3 约束：归一化前不能漏）", async () => {
    // ::ffff:10.0.0.1 是 10.0.0.1 的映射形态，不归一化就绕过了私网检查
    expect((await check("::ffff:10.0.0.1")).ok).toBe(false);
    expect((await check("::ffff:127.0.0.1")).ok).toBe(false);
  });
});

describe("多地址：全部校验（R3 约束）", () => {
  const allow = ["api.example.com"];

  it("任一地址是私网 → 整体拒绝（不能只取第一个）", async () => {
    const r = await validateTarget({
      host: "api.example.com",
      port: 443,
      allowlist: allow,
      resolve: () => ["1.2.3.4", "10.0.0.1"],
    });
    expect(rejectReason(r)).toBe("private_address");
  });

  it("全部公网 → 通过，并给出全部地址（供固定拨号）", async () => {
    const r = await validateTarget({
      host: "api.example.com",
      port: 443,
      allowlist: allow,
      resolve: () => ["1.2.3.4", "5.6.7.8"],
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.addresses).toEqual(["1.2.3.4", "5.6.7.8"]);
  });

  it("DNS 解析失败 → 拒绝（fail-closed，不是放着不管）", async () => {
    const r = await validateTarget({
      host: "api.example.com",
      port: 443,
      allowlist: allow,
      resolve: () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(rejectReason(r)).toBe("resolve_failed");
  });

  it("解析为空数组 → 拒绝", async () => {
    const r = await validateTarget({ host: "api.example.com", port: 443, allowlist: allow, resolve: () => [] });
    expect(rejectReason(r)).toBe("resolve_failed");
  });
});

describe("字面 IP 的 CONNECT 目标（R3 约束：不做 DNS）", () => {
  it("白名单里的字面公网 IP → 通过，且不调 resolve", async () => {
    let called = false;
    const r = await validateTarget({
      host: "1.2.3.4",
      port: 443,
      allowlist: ["1.2.3.4"],
      resolve: () => {
        called = true;
        return ["1.2.3.4"];
      },
    });
    expect(r.ok).toBe(true);
    expect(called).toBe(false);
  });

  it("白名单里的字面私网 IP → 仍拒绝（白名单不能绕过 SSRF 检查）", async () => {
    const r = await validateTarget({ host: "10.0.0.1", port: 443, allowlist: ["10.0.0.1"], resolve: () => ["10.0.0.1"] });
    expect(rejectReason(r)).toBe("private_address");
  });
});
