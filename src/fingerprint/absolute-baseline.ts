// @no-test-required: 测试在 tests/unit/fingerprint/baseline.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）

/**
 * 绝对基线：**已登记的降级形态**及其数值签名（设计 D-03c）。
 *
 * 与 `baseline.ts` 的相对基线是两件事，因此分开：
 *   - 相对：拿本次观测和**自己的历史**比（"它变了没有"）。
 *   - 绝对：拿本次观测和**已知退化形态的区间**比（"它变成了什么"）。
 *
 * 分开的另一个原因是这里的表是纯数据 + 一次区间查找，改动性质与相对基线截然不同；
 * 混在一个模块里会让"调阈值"与"改判定逻辑"表现为同一种 diff。
 */

/** 降级形态的数值签名：观测值落在 `[min, max)` 即匹配。 */
export interface AbsoluteSignatures {
  readonly [signature: string]: {
    /** 该形态的判据：观测值落在区间内即匹配。 */
    readonly min: number;
    readonly max: number;
    readonly label: string;
  };
}

/** 登记的降级形态（数值维度用；区间是宽的——归因不需要精确）。 */
export const KNOWN_DEGRADATIONS: AbsoluteSignatures = Object.freeze({
  quantized_4bit: { min: 0.5, max: 0.72, label: "疑似 4-bit 量化的 tokenizer 偏差" },
  quantized_8bit: { min: 0.72, max: 0.85, label: "疑似 8-bit 量化" },
  smaller_model: { min: 0.85, max: 1.0, label: "疑似被替换成明显更小的模型" },
});

/** 数值观测是否匹配某个已登记的降级形态（返回 label 或 undefined）。 */
export function absoluteLabel(deviation: number): string | undefined {
  for (const sig of Object.values(KNOWN_DEGRADATIONS)) {
    if (deviation >= sig.min && deviation < sig.max) return sig.label;
  }
  return undefined;
}
