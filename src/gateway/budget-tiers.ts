/**
 * 判定预算的**档位常量**（2026-12-04 从 `budget.ts` 拆出）。
 *
 * 与 `budget.ts` 的算法分开：这里只有"多少毫秒"这类可被设计文档引用的数值，
 * 改动它的性质是"调参"，而改动 `budget.ts` 的性质是"改判定"。混在一个模块里，
 * 两种改动会表现为同一种 diff，评审时无法区分哪一次需要重新测量。
 */

/** G3 档位常量（ms）—— 2-design-v1.md:79 G3 行源表值（单笔硬超时门）。 */
export const G3_TIER_8KB = 20 as const;
export const G3_TIER_64KB = 50 as const;
export const G3_TIER_512KB = 120 as const;

/** G1 每 chunk 门（ms）—— 2-design-v1.md:77 G1 行 p99<12ms 封顶（流式路径逐调用）。 */
export const G1_PER_CHUNK = 12 as const;

/** G3 档位表：≤ maxBytes 归该档（边界含入）；超表尾按顶档。fixture 引用非复抄。 */
export const G3_TIER_TABLE: readonly { readonly maxBytes: number; readonly ms: number }[] = Object.freeze([
  { maxBytes: 8 * 1024, ms: G3_TIER_8KB },
  { maxBytes: 64 * 1024, ms: G3_TIER_64KB },
  { maxBytes: 512 * 1024, ms: G3_TIER_512KB },
]);
