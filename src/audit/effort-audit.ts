/**
 * #22 SWAP 推理努力审计的纯统计核心。
 *
 * null = 作弊（付费 effort 被降级）→ paid 与 control 响应可交换 → "哪个更好"是公平硬币。
 * 诚实 → paid 系统性优于 control → 累积 e-value 越过 1/α → 拒绝 null、认证兑现。
 * e-variable 取 betting 形式 λ=0.5：W→1.5 / L→0.5 / T→1，null 下 E[e]=1；
 * 由 Ville 不等式，任意停止时刻的误认证概率 ≤ α（默认 0.05）。
 *
 * @no-test-required: 测试在 tests/unit/audit/effort-audit.test.ts
 */
export interface EffortPair {
  /** paid effort 的回答是否正确（由调用方用已知答案判定）。 */
  readonly paidCorrect: boolean;
  /** control（低 effort）的回答是否正确。 */
  readonly controlCorrect: boolean;
}

export interface EffortAuditResult {
  readonly verdict: "fulfilled" | "downgraded" | "upgraded" | "inconclusive";
  readonly certified: boolean;
  /** 累积 e-value（乘积）。 */
  readonly eValue: number;
  /** 达到认证阈值时用了多少对；未达阈值则为实际用到的对数。 */
  readonly pairsUsed: number;
  /** control 正确率（升级检出用：低 effort 却几乎全对 → 疑似升级）。 */
  readonly controlCorrectRate: number;
}

export interface EffortAuditOptions {
  /** 误认证上界（默认 0.05 → 阈值 1/0.05=20）。 */
  readonly alpha?: number;
  /** betting e-variable 的步长（默认 0.5）。 */
  readonly lambda?: number;
  /** control 正确率超过此值视为疑似升级（默认 0.8）。 */
  readonly upgradeThreshold?: number;
}

export const EFFORT_DEFAULT_ALPHA = 0.05;
export const EFFORT_DEFAULT_LAMBDA = 0.5;
export const EFFORT_DEFAULT_UPGRADE_THRESHOLD = 0.8;

/** 单对 e-value：paid 胜 control → 1+λ；负 → 1−λ；平 → 1。null 下期望恰为 1。 */
export function pairEValue(pair: EffortPair, lambda: number): number {
  if (pair.paidCorrect && !pair.controlCorrect) return 1 + lambda;
  if (!pair.paidCorrect && pair.controlCorrect) return 1 - lambda;
  return 1;
}

interface Accumulation {
  readonly eValue: number;
  readonly certifiedAt: number;
  readonly controlCorrectRate: number;
}

/** 逐对累积 e-value、control 正确数、首次越阈值点。 */
function accumulate(pairs: readonly EffortPair[], lambda: number, threshold: number): Accumulation {
  let eValue = 1;
  let certifiedAt = 0;
  let controlCorrect = 0;
  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i]!;
    if (pair.controlCorrect) controlCorrect += 1;
    eValue *= pairEValue(pair, lambda);
    if (eValue >= threshold && certifiedAt === 0) certifiedAt = i + 1;
  }
  return { eValue, certifiedAt, controlCorrectRate: controlCorrect / pairs.length };
}

/** 由累积结果定 verdict；认证优先于升级检出。 */
function verdictFor(acc: Accumulation, pairs: number, upgradeThreshold: number): EffortAuditResult["verdict"] {
  if (acc.certifiedAt > 0) return "fulfilled";
  if (acc.controlCorrectRate >= upgradeThreshold) return "upgraded";
  return pairs === 0 ? "inconclusive" : "downgraded";
}

/**
 * 逐对累积 e-process 并判定。
 * - eValue ≥ 1/α → fulfilled（拒绝"降级"null，认证 effort 兑现）
 * - 否则 control 正确率 ≥ upgradeThreshold → upgraded（低 effort 异常好）
 * - 否则 → downgraded（null 未被拒绝，无法证明兑现）
 * 样本不足（0 对）→ inconclusive，不误认证。
 */
export function auditEffort(pairs: readonly EffortPair[], options: EffortAuditOptions = {}): EffortAuditResult {
  const alpha = options.alpha ?? EFFORT_DEFAULT_ALPHA;
  const lambda = options.lambda ?? EFFORT_DEFAULT_LAMBDA;
  const upgradeThreshold = options.upgradeThreshold ?? EFFORT_DEFAULT_UPGRADE_THRESHOLD;
  const threshold = 1 / alpha;

  if (pairs.length === 0) {
    return { verdict: "inconclusive", certified: false, eValue: 1, pairsUsed: 0, controlCorrectRate: 0 };
  }
  const acc = accumulate(pairs, lambda, threshold);
  const verdict = verdictFor(acc, pairs.length, upgradeThreshold);
  return {
    verdict,
    certified: verdict === "fulfilled",
    eValue: acc.eValue,
    pairsUsed: acc.certifiedAt > 0 ? acc.certifiedAt : pairs.length,
    controlCorrectRate: acc.controlCorrectRate,
  };
}
