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

/**
 * 流式**请求级**扫描预算（2026-12-09）。
 *
 * 已有的是每帧预算（G1/G3 分档），缺的是**一条流**的累计上限。攻击面不是"单帧耗爆预算"，
 * 而是"帧数无界"：单帧耗时被约束，累计耗时 = 帧数 × 单帧耗时，而帧数由上游决定。
 *
 * 阈值是**启发式**，不是安全保证。依据是实测分布（本机 evidence 1296 条样本的
 * chunk_count）：p50=150 / p90=568 / p99=1393 / p99.9=2772 / max=2777。
 * 取约 7× 观测最大值，给正常长响应留出增长空间——阈值过低会截断正常流量，
 * 那是 fail-closed 的可用性代价，不是安全增强。
 *
 * 双阈值各自防一种形态：
 *   - `maxFrames` 防"极快无限流"（每帧极短，耗时不涨，但帧数无界）
 *   - `maxScanMs` 防"少量大帧"（帧数不多，但每帧都吃满档位预算）
 */
export const STREAM_BUDGET = Object.freeze({
  /** 每条流允许的扫描总耗时上限（毫秒，performance.now 单调时钟累计）。 */
  maxScanMs: 30_000,
  /** 每条流允许扫描的帧数上限（兜底，防极快流耗尽计时器精度）。 */
  maxFrames: 20_000,
} as const);
