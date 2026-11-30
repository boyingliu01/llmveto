import { describe, expect, it } from "vitest";
import { isPrivateAddress, normalizeIpLiteral } from "../../../src/shared/private-address.ts";

// @test REQ-V3-03
// @intent 私网/回环/链路本地地址判定，供 SSRF 防护与 checker 共用**同一份定义**。
//
//         为什么要提到 shared（2026-11-30）：这段逻辑原本只在
//         `dangerous-command-scan.ts` 里，TLS 的 SSRF 检查需要它，但
//         `src/tls/` 不允许 import `checkers/`（架构边界）。
//         两份"什么算内网"的定义必然漂移——那正是 SSRF 防护最危险的失效形态。

describe("IPv4 私网段", () => {
  it.each([
    ["0.0.0.0/8", "0.0.0.1"],
    ["10/8", "10.1.2.3"],
    ["127/8 回环", "127.0.0.1"],
    ["169.254/16 链路本地", "169.254.169.254"],
    ["172.16/12 下界", "172.16.0.0"],
    ["172.16/12 上界", "172.31.255.255"],
    ["192.168/16", "192.168.1.1"],
  ])("%s → 私网", (_n, ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(["1.2.3.4", "8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1"])("%s → 公网", (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("IPv6", () => {
  it("回环 ::1 → 私网", () => {
    expect(isPrivateAddress("::1")).toBe(true);
  });

  it("IPv4-mapped 私网 → 私网（不归一化就会漏）", () => {
    expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateAddress("::ffff:192.168.1.1")).toBe(true);
  });

  it("IPv4-mapped 公网 → 公网", () => {
    expect(isPrivateAddress("::ffff:1.2.3.4")).toBe(false);
  });

  it("公网 IPv6 → 公网", () => {
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
  });

  it("未指定 :: → 私网", () => {
    expect(isPrivateAddress("::")).toBe(true);
  });

  it("链路本地 fe80:: → 私网", () => {
    expect(isPrivateAddress("fe80::1")).toBe(true);
  });

  it("唯一本地 fc00::/7 → 私网", () => {
    expect(isPrivateAddress("fd00::1")).toBe(true);
  });
});

describe("非法输入", () => {
  it("不是 IP 的字符串 → false（交给调用方判定为解析失败）", () => {
    expect(isPrivateAddress("api.example.com")).toBe(false);
    expect(isPrivateAddress("")).toBe(false);
    expect(isPrivateAddress("999.1.1.1")).toBe(false);
  });
});

describe("normalizeIpLiteral", () => {
  it("IPv4-mapped 归一化为 IPv4", () => {
    expect(normalizeIpLiteral("::ffff:10.0.0.1")).toBe("10.0.0.1");
  });

  it("普通 IPv4 原样返回", () => {
    expect(normalizeIpLiteral("10.0.0.1")).toBe("10.0.0.1");
  });

  it("非 IPv4-mapped 的 IPv6 原样返回", () => {
    expect(normalizeIpLiteral("2606:4700::1111")).toBe("2606:4700::1111");
  });
});
