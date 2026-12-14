import { describe, expect, it } from "vitest";
import { signForHost } from "../src/tls/cert-cache.ts";
import { validateTarget } from "../src/tls/guard.ts";

// @test REQ-VETO-009
// @intent 主机名与白名单校验的**顺序与边界**（2026-12-14）。
//
// 这些检查是拦截层的第一道门，重构时最容易被"整理成更整齐的形式"——
// 而它们的价值恰恰在顺序上：路径分隔符必须**先于**任何文件操作被拒绝，
// 白名单必须在规范化**之后**比对（否则 `Example.COM.` 与 `example.com` 会被当成两个目标）。

const TLS_DIR = "/nonexistent-ca-for-test";

function sign(host: string) {
  return signForHost(host, { caDir: TLS_DIR, hostDir: `${TLS_DIR}/hosts` });
}

describe("signForHost：非法主机名一律先被拒绝", () => {
  const pathEscapes = ["../../etc/passwd", "a/b", "a\\b", "..", "foo/../bar"];

  for (const host of pathEscapes) {
    it(`拒绝路径逃逸形态: ${JSON.stringify(host)}`, () => {
      const r = sign(host);
      expect(r.status).toBe("invalid_host");
    });
  }

  it("空串与超长名被拒绝", () => {
    expect(sign("").status).toBe("invalid_host");
    expect(sign("a".repeat(300)).status).toBe("invalid_host");
  });

  it("合法主机名通过名字校验（随后因 CA 缺失而停）", () => {
    // 关键：证明上面的拒绝不是因为"CA 不存在"——合法名会走到 ca_missing 这一步。
    expect(sign("api.example.com").status).toBe("ca_missing");
  });

  it("规范化后仍合法：大小写与尾点不影响判定", () => {
    expect(sign("API.Example.COM.").status).toBe("ca_missing");
  });
});

describe("validateTarget：白名单在规范化之后比对", () => {
  const base = { port: 443, resolve: async () => ["93.184.216.34"] };

  it("端口不是 443 → bad_port", async () => {
    const r = await validateTarget({ ...base, port: 80, host: "a.example", allowlist: ["a.example"] });
    expect(r).toMatchObject({ ok: false, reason: "bad_port" });
  });

  it("白名单大小写/尾点差异视为同一目标", async () => {
    const r = await validateTarget({ ...base, host: "API.Example.COM.", allowlist: ["api.example.com"] });
    // 该地址是公网 IP → 会被地址策略拒绝，但**不是** not_allowlisted
    expect(r).not.toMatchObject({ reason: "not_allowlisted" });
  });

  it("不在白名单 → not_allowlisted", async () => {
    const r = await validateTarget({ ...base, host: "evil.example", allowlist: ["a.example"] });
    expect(r).toMatchObject({ ok: false, reason: "not_allowlisted" });
  });

  it("字面 IP 不查 DNS（注入的 resolve 不被调用）", async () => {
    let called = false;
    const r = await validateTarget({
      port: 443,
      host: "127.0.0.1",
      allowlist: ["127.0.0.1"],
      resolve: async () => {
        called = true;
        return ["127.0.0.1"];
      },
    });
    expect(called).toBe(false);
    // 回环地址应被地址策略拒绝——但它是因为"地址"而不是因为"解析"被拒
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).not.toBe("resolve_failed");
  });

  it("解析失败 → resolve_failed（不是放行）", async () => {
    const r = await validateTarget({
      port: 443,
      host: "a.example",
      allowlist: ["a.example"],
      resolve: async () => {
        throw new Error("NXDOMAIN");
      },
    });
    expect(r).toMatchObject({ ok: false, reason: "resolve_failed" });
  });
});
