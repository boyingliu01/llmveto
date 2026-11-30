import { describe, expect, it } from "vitest";
import { buildUpstreamTlsOptions } from "../../../src/tls/tunnel.ts";

// @test REQ-V3-04
// @intent 上游 TLS 连接的参数构造。
//
//         **这是 SSRF 与证书验证的交界处**：既要连校验过的 IP（防 DNS 重绑定），
//         又要用原主机名做 SNI 与证书校验（防中间人）。写错任一条都会开洞。
//
//         Node 默认用 `host`（即 IP）做主机名校验 → ERR_TLS_CERT_ALTNAME_INVALID。
//         必须显式传 checkServerIdentity。

describe("buildUpstreamTlsOptions", () => {
  it("host 是校验过的 IP，servername 是原主机名", () => {
    const o = buildUpstreamTlsOptions({ ip: "1.2.3.4", host: "api.example.com" });
    expect(o.host).toBe("1.2.3.4");
    expect(o.servername).toBe("api.example.com");
  });

  it("rejectUnauthorized 必须为 true（不能关闭证书验证）", () => {
    const o = buildUpstreamTlsOptions({ ip: "1.2.3.4", host: "api.example.com" });
    expect(o.rejectUnauthorized).toBe(true);
  });

  it("checkServerIdentity 用原主机名校验证书（不是 IP）", () => {
    const o = buildUpstreamTlsOptions({ ip: "1.2.3.4", host: "api.example.com" });
    expect(o.checkServerIdentity).toBeTypeOf("function");
    // 伪造一张 CN/SAN 都不匹配的证书：应当报错
    const fakeCert = { subjectaltname: "DNS:evil.example.com", subject: { CN: "evil.example.com" } };
    const err = o.checkServerIdentity?.("1.2.3.4", fakeCert as never);
    expect(err).toBeInstanceOf(Error);
  });

  it("证书 SAN 匹配原主机名 → 通过", () => {
    const o = buildUpstreamTlsOptions({ ip: "1.2.3.4", host: "api.example.com" });
    const goodCert = { subjectaltname: "DNS:api.example.com", subject: { CN: "api.example.com" } };
    expect(o.checkServerIdentity?.("1.2.3.4", goodCert as never)).toBeUndefined();
  });

  it("TLS 版本下限 1.2（设计：安全补充）", () => {
    const o = buildUpstreamTlsOptions({ ip: "1.2.3.4", host: "api.example.com" });
    expect(o.minVersion).toBe("TLSv1.2");
  });
});
