import { describe, expect, it } from "vitest";
import { isPrivateAddress } from "../src/shared/private-address.ts";

// @test REQ-VETO-004
// @intent 私网地址判定的**边界值**（2026-12-14）。
//
// 这个函数是 SSRF 拦截的判定核心：判定为私网就拒绝连接。重构把 isPrivateV6 拆成
// "回环/未指定"与"唯一本地"两个谓词，边界因此更容易被挪动——而这里的每一条边界
// 都对应一个真实的保留段，挪一格就是放行或误拦一整类地址。

describe("isPrivateAddress：IPv6 保留段", () => {
  const privateV6 = [
    "::",       // 未指定
    "::1",      // 回环
    "fe80::1",  // 链路本地
    "FE80::1",  // 大小写不影响
    "fc00::1",  // 唯一本地 fc00::/7
    "fd12:3456::1",
    "FD00::1",
  ];
  for (const ip of privateV6) {
    it(`判为私网: ${ip}`, () => expect(isPrivateAddress(ip)).toBe(true));
  }

  const publicV6 = ["2001:4860::8888", "2606:4700::1111", "::ffff:8.8.8.8"];
  for (const ip of publicV6) {
    it(`判为公网: ${ip}`, () => expect(isPrivateAddress(ip)).toBe(false));
  }
});

describe("isPrivateAddress：IPv4 保留段", () => {
  const privateV4 = ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.16.5.5", "169.254.1.1", "0.0.0.0"];
  for (const ip of privateV4) {
    it(`判为私网: ${ip}`, () => expect(isPrivateAddress(ip)).toBe(true));
  }

  it("公网 IPv4 不判私网", () => expect(isPrivateAddress("8.8.8.8")).toBe(false));

  it("非 IP 字面量返回 false（解析失败不混成私网判定）", () => {
    // 语义约定：这里回答的是"是不是私网地址"，不是"能不能连"。
    // 域名/空串由调用方按解析失败处理，不能在此被当成私网而不处理。
    for (const s of ["example.com", "", "not-an-ip"]) expect(isPrivateAddress(s)).toBe(false);
  });
});
