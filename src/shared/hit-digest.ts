// @no-test-required: 纯函数模块，测试在 tests/unit/shared/hit-digest.test.ts
/**
 * 命中串的公开脱敏摘要（REQ-ESC-002）：码点比例前缀 + 码点长度 + 无盐 sha256。
 *
 * 三层消费者（502 响应、诊断 JSONL、CLI 输出）共用同一份定义，避免"每一处自己算
 * 前缀"导致的长度口径漂移（UTF-16 单元 vs Unicode 码点）。
 */
import { createHash } from "node:crypto";

export interface HitDigest {
  /** 码点比例前缀（min(8, floor(len/3)) 个码点 + "…"）；len≤2 时为空串。 */
  readonly prefix: string;
  /** 命中串的 Unicode 码点数。 */
  readonly len: number;
  /** 命中串 UTF-8 的小写 hex sha256（无盐，仅用于等值取证）。 */
  readonly sha256: string;
}

const MAX_HIT_PREFIX = 8;
const PREFIX_RATIO_DIVISOR = 3;

export function hitPrefixOf(hit: string): string {
  const codePoints = Array.from(hit);
  const prefixLen = Math.min(MAX_HIT_PREFIX, Math.floor(codePoints.length / PREFIX_RATIO_DIVISOR));
  if (prefixLen === 0) return "";
  return `${codePoints.slice(0, prefixLen).join("")}…`;
}

export function hitDigestOf(hit: string): HitDigest {
  return {
    prefix: hitPrefixOf(hit),
    len: Array.from(hit).length,
    sha256: createHash("sha256").update(hit, "utf8").digest("hex"),
  };
}
