/**
 * #22 SWAP 成对主动探测的执行层：把"发请求 → 判正确性 → 累积 e-process"编排起来。
 * HTTP 提交是可注入的（CLI 注入真实 fetch；测试注入 mock 中转站），
 * 使"诚实/降级/升级"三情形可在本地受控验证。
 *
 * 关键：不依赖中转站上报的 usage——正确性是调用方用已知答案对响应文本做的判定。
 * opt-in：默认不运行，由用户显式发起；探测会暴露网关存在（见 KNOWN-ISSUES）。
 *
 * @no-test-required: 测试在 tests/integration/effort-audit.test.ts
 */
import { auditEffort, type EffortAuditResult, type EffortPair } from "./effort-audit.ts";

/** 一道探测题：question 提交给两端，answer 用于在响应文本里判定正确性。 */
export interface EffortQuestion {
  readonly question: string;
  readonly answer: string;
}

/** 一次提交的结果（只取用于判正确性的文本）。 */
export interface EffortSubmission {
  readonly text: string;
}

/** 注入点：以给定 effort 提交一道题，返回响应文本。 */
export type EffortSubmit = (effort: string, question: string) => Promise<EffortSubmission>;

export interface EffortProbeConfig {
  readonly model: string;
  readonly paidEffort: string;
  readonly controlEffort: string;
  /** 最多探测多少对（防止无限循环；认证后会提前停止）。 */
  readonly maxPairs: number;
}

export interface EffortProbeResult extends EffortAuditResult {
  readonly pairs: readonly EffortPair[];
  /** 每对的细节（调试用；不含响应明文，只含正确性）。 */
  readonly history: readonly { readonly paidCorrect: boolean; readonly controlCorrect: boolean }[];
}

/** 响应文本是否命中预期答案（大小写不敏感；不依赖 usage）。 */
export function isCorrect(text: string, answer: string): boolean {
  return text.toLowerCase().includes(answer.toLowerCase());
}

/** 随机顺序提交 paid/control 两端，返回一对正确性判定。 */
async function submitPair(config: EffortProbeConfig, submit: EffortSubmit, q: EffortQuestion, paidFirst: boolean): Promise<EffortPair> {
  const first = paidFirst ? config.paidEffort : config.controlEffort;
  const second = paidFirst ? config.controlEffort : config.paidEffort;
  const r1 = await submit(first, q.question);
  const r2 = await submit(second, q.question);
  const paidText = paidFirst ? r1.text : r2.text;
  const controlText = paidFirst ? r2.text : r1.text;
  return {
    paidCorrect: isCorrect(paidText, q.answer),
    controlCorrect: isCorrect(controlText, q.answer),
  };
}

/**
 * 序贯探测：逐对提交，每对后重算 e-process；一旦认证即停止（sequential，省成本），
 * 否则跑满 maxPairs。随机顺序打破"paid 总在前"的位置偏差。
 */
export async function probeEffort(
  config: EffortProbeConfig,
  submit: EffortSubmit,
  questions: readonly EffortQuestion[],
  random: () => number = Math.random,
): Promise<EffortProbeResult> {
  const pairs: EffortPair[] = [];
  let last = auditEffort([]);
  for (let i = 0; i < config.maxPairs && questions.length > 0; i += 1) {
    const q = questions[Math.floor(random() * questions.length)]!;
    pairs.push(await submitPair(config, submit, q, random() < 0.5));
    last = auditEffort(pairs);
    if (last.certified) break; // 序贯停止：证据已足
  }
  return { ...last, pairs, history: pairs };
}
