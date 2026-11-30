// @no-test-required: 测试在 tests/unit/tls/guard.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { isPrivateAddress } from "../shared/private-address.ts";

/**
 * TLS 拦截的入站守门人：白名单 + SSRF 校验。
 *
 * CONNECT 的 `host:port` 由**客户端提供**，完全不可信。这里是唯一的把关点，
 * 漏一条就是开放代理（帮别人连任意地址）或 SSRF（借网关的权限访问内网）。
 *
 * 三条硬约束（delphi 需求 R3 / 设计 R2）：
 *   ① 默认拒绝：空白名单 = 全拒绝。反过来（默认允许）会让启用开关本身成为危险操作
 *   ② 私网一律拒绝，**白名单也不能豁免**——把 10.0.0.1 写进白名单仍拒绝，
 *      因为那说明配置者可能被诱导了
 *   ③ 多地址**全部校验**：任一私网即整体拒绝。只查第一个是可利用的——
 *      攻击者让 DNS 返回 [公网, 私网]，第一次查合法，连的时候取到私网
 */

/** CONNECT 只允许 443。 */
export const CONNECT_PORT = 443 as const;

export type RejectReason = "not_allowlisted" | "bad_port" | "private_address" | "resolve_failed";

export type ValidateResult =
  | { readonly ok: true; readonly host: string; readonly addresses: readonly string[] }
  | { readonly ok: false; readonly reason: RejectReason; readonly detail: string };

export interface ValidateOptions {
  readonly host: string;
  readonly port: number;
  readonly allowlist: readonly string[];
  /** DNS 解析；测试注入。默认用 `dns.lookup(all:true)`。 */
  readonly resolve?: (host: string) => readonly string[];
}

/**
 * 归一化主机名：小写 + 去尾点。
 *
 * `api.openai.com.` 是合法的 FQDN 写法，`API.OpenAI.com` 是同样主机的不同书写。
 * 不归一化会让白名单出现"看起来配了但没匹配上"或反之的偏差。
 */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/** 是否是 IPv4 / IPv6 字面量（不含域名）。 */
function isIpLiteral(host: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  return host.includes(":");
}

/** 拒绝结果的构造器。 */
function reject(reason: RejectReason, detail: string): ValidateResult {
  return { ok: false, reason, detail };
}

/** 全部地址都必须是公网；任一私网即拒绝。 */
function checkAddresses(addresses: readonly string[], host: string): ValidateResult {
  if (addresses.length === 0) return reject("resolve_failed", `${host} 解析结果为空`);
  const priv = addresses.find((a) => isPrivateAddress(a));
  if (priv !== undefined) {
    return reject("private_address", `${host} 解析到私网地址 ${priv}（全部解析结果：${addresses.join(", ")}）`);
  }
  return { ok: true, host, addresses };
}

/**
 * 校验一个 CONNECT 目标是否允许被隧道。
 *
 * 顺序刻意固定：端口 → 白名单 → 地址。先做便宜的字符串判断，
 * 且**白名单在 DNS 之前**——不在白名单的域名不该触发解析（减少信息泄露面）。
 */
export function validateTarget(opts: ValidateOptions): ValidateResult {
  if (opts.port !== CONNECT_PORT) return reject("bad_port", `只允许 ${CONNECT_PORT}，收到 ${opts.port}`);

  const host = normalizeHost(opts.host);
  const allowed = new Set(opts.allowlist.map(normalizeHost));
  if (!allowed.has(host)) return reject("not_allowlisted", `${host} 不在白名单`);

  // 字面 IP 不查 DNS：客户端已经指定了地址，解析它既无意义又会引入可绕过的窗口
  if (isIpLiteral(host)) return checkAddresses([host], host);

  try {
    const resolve = opts.resolve ?? defaultResolve;
    return checkAddresses(resolve(host), host);
  } catch (err) {
    return reject("resolve_failed", `${host} 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 默认 DNS 解析：取全部地址（不只第一个，否则多地址绕过就成立）。 */
function defaultResolve(host: string): readonly string[] {
  // 延迟 require 避免在不需要 TLS 功能时引入 dns 依赖链
  const { lookup } = require("node:dns") as typeof import("node:dns");
  // `lookupSync` 在 Node 20+ 才有；用 all:true 的同步变体，失败自然抛出
  return (lookup as unknown as (h: string, o: { all: true }) => { address: string }[])(host, { all: true }).map((r) => r.address);
}
