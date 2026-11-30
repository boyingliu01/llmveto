// @no-test-required: 测试在 tests/unit/tls/tunnel.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { type ConnectionOptions, checkServerIdentity } from "node:tls";

/**
 * TLS 拦截隧道：上游连接的参数构造。
 *
 * ## 这里是 SSRF 与证书验证的交界处，两条要求方向相反
 *
 *   SSRF 要求**连校验过的 IP**（否则 DNS 重绑定：校验时是公网，连接时变私网）
 *   证书验证要求**用原主机名**（否则 IP 无法与证书 SAN 匹配）
 *
 * Node 的 `tls.connect` 用一个 `host` 同时承担这两件事，所以必须拆开：
 *   `host: ip`              → 实际连接目标
 *   `servername: host`      → SNI
 *   `checkServerIdentity`   → 显式指定用 `host` 校验证书
 *
 * **不写第三条就会得到 `ERR_TLS_CERT_ALTNAME_INVALID`**：Node 默认拿 `host`
 * （此时是 IP）去比对证书 SAN，而正式证书的 SAN 里没有那个 IP。
 */

/** 上游 TLS 连接参数。 */
export type UpstreamTlsOptions = ConnectionOptions & {
  readonly host: string;
  readonly servername: string;
};

export interface BuildOptions {
  /** 已通过 guard 校验的 IP（连接目标）。 */
  readonly ip: string;
  /** 原主机名（SNI 与证书校验目标）。 */
  readonly host: string;
}

/**
 * 构造上游 TLS 连接参数。
 *
 * `ca` 不设：用系统根证书校验上游真实身份——我们防的是自己被冒充，
 * 不是防上游；上游的证书必须由公共 CA 签发。
 */
export function buildUpstreamTlsOptions(opts: BuildOptions): UpstreamTlsOptions {
  return {
    host: opts.ip, // 连校验过的 IP，防 DNS 重绑定
    servername: opts.host, // SNI 必须是原主机名，否则上游按错误 vhost 响应
    rejectUnauthorized: true, // 绝不关闭证书验证
    minVersion: "TLSv1.2",
    // 关键：Node 默认用 `host`（= IP）做主机名校验，会报 ERR_TLS_CERT_ALTNAME_INVALID。
    // 这里显式改用原主机名。
    checkServerIdentity: (_h: string, cert) => checkServerIdentity(opts.host, cert),
  };
}
