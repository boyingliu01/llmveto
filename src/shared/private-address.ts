// @no-test-required: 测试在 tests/unit/shared/private-address.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）

/**
 * 私网 / 回环 / 链路本地地址判定。
 *
 * 这份逻辑原本只存在于 `src/checkers/dangerous-command-scan.ts`（判"可疑下载源"）。
 * TLS 拦截的 SSRF 防护需要同一份定义，但 `src/tls/` 不允许 import `checkers/`
 * （架构边界：TLS 层只能依赖 shared 与 gateway）。
 *
 * **两份"什么算内网"的定义必然漂移**，而那正是 SSRF 防护最危险的失效形态——
 * 一边拒绝了 172.16/12，另一边忘了，攻击面就出现了。所以提到 shared 共用。
 */

/**
 * IPv4 私网段：首段固定，第二段落在闭区间。
 *
 * 导出是因为 `checkers/dangerous-command-scan.ts` 需要同一张表做**宽松**判定
 * （URL 主机名可能只有一两段，见 `matchesPrivateRange`）。表共用、判定函数各留一个：
 * 两者对"什么算完整 IP"的要求不同，硬合并会改变任一侧的行为。
 */
export interface V4Range {
  readonly first: number;
  readonly lo: number;
  readonly hi: number;
}

/** IPv4 点分十进制的一段：0–255，共 4 段。 */
const OCTET_MAX = 255;
const IPV4_SEGMENTS = 4;

export const V4_PRIVATE: readonly V4Range[] = Object.freeze([
  { first: 0, lo: 0, hi: 255 }, // 0.0.0.0/8     本网络
  { first: 10, lo: 0, hi: 255 }, // 10.0.0.0/8
  { first: 127, lo: 0, hi: 255 }, // 127.0.0.0/8   回环
  { first: 169, lo: 254, hi: 254 }, // 169.254.0.0/16 链路本地（含云元数据 169.254.169.254）
  { first: 172, lo: 16, hi: 31 }, // 172.16.0.0/12
  { first: 192, lo: 168, hi: 168 }, // 192.168.0.0/16
]);

const V4_MAPPED_PREFIX = "::ffff:";

/**
 * 把 IPv4-mapped IPv6 归一化为点分 IPv4。
 *
 * `::ffff:10.0.0.1` 与 `10.0.0.1` 是同一台主机；不归一化就会绕过私网检查，
 * 这是 SSRF 防护的经典绕过手法。
 */
export function normalizeIpLiteral(ip: string): string {
  if (!ip.toLowerCase().startsWith(V4_MAPPED_PREFIX)) return ip;
  return ip.slice(V4_MAPPED_PREFIX.length);
}

/** 点分十进制 IPv4 是否是私网段。非 IPv4 字面量返回 false（判定域之外）。 */
function isPrivateV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== IPV4_SEGMENTS || parts.some((n) => !Number.isInteger(n) || n < 0 || n > OCTET_MAX)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  return V4_PRIVATE.some((r) => r.first === a && b >= r.lo && b <= r.hi);
}

/** IPv6 的私网/特殊段（按前两个 hextet 的数值区间判定）。 */
function isPrivateV6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (isV6LoopbackOrUnspecified(lower)) return true;
  if (lower.startsWith("fe80:") || lower.startsWith("fe80::")) return true; // 链路本地 fe80::/10
  return isUniqueLocal(lower);
}

/** 未指定（`::`）与回环（`::1`）。 */
function isV6LoopbackOrUnspecified(lower: string): boolean {
  return lower === "::" || lower === "::1";
}

/** 唯一本地 fc00::/7：fc00 与 fd00 开头。 */
function isUniqueLocal(lower: string): boolean {
  return lower.startsWith("fc") || lower.startsWith("fd");
}

/**
 * 该地址是否属于私网 / 回环 / 链路本地 / 未指定。
 *
 * 非 IP 字面量（域名、空串、非法 IP）返回 false——那是"解析失败"，
 * 由调用方决定怎么处理，不在这里混成一个布尔。
 */
export function isPrivateAddress(ip: string): boolean {
  const normalized = normalizeIpLiteral(ip.trim());
  if (normalized === "") return false;
  // 含冒号 → IPv6 路径；IPv4-mapped 已在 normalizeIpLiteral 里转成点分
  if (normalized.includes(":")) return isPrivateV6(normalized);
  return isPrivateV4(normalized);
}

/**
 * 宽松判定：给定首段与第二段，是否落在任一私网段内。
 *
 * 与 `isPrivateV4` 的区别是**不要求完整四段**——调用方拿到的是 URL 主机名的一部分
 * （`192.168.x` 这种写法在正则命中里很常见），此时仍应识别为内网。完整 IP 的严格判定
 * 仍走 `isPrivateAddress`。
 */
export function matchesPrivateRange(first: number, second: number): boolean {
  return V4_PRIVATE.some((r) => r.first === first && second >= r.lo && second <= r.hi);
}
