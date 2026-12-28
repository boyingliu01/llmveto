// @no-test-required: 单元测试在 tests/unit/gateway/blocking-cause.test.ts
/**
 * REQ-ESC-001：真实阻断归因。
 *
 * 旧实现取"第一个带 rule_id 的 finding"，会把先声明的 warn-only 规则（如
 * `dangerous-command-scan/remote-pipe-exec`）误报成阻断原因，而真正阻断的
 * `egress-secret-scan/openai-sk` 被隐藏。这里沿 policy 的输入顺序 + finding 顺序，
 * 只收 `decision.reasons[i].action === "block"` 的 input 中 `isBlockingFinding` 判为
 * 阻断的 finding。
 */
import { isBlockingFinding } from "../policy/engine.ts";
import type { DecideOptions, PolicyDecision, PolicyInput } from "../policy/engine.ts";
import type { HitDigest } from "../shared/hit-digest.ts";
import { isValidRuleId } from "../shared/rule-hit-reason.ts";

export interface BlockingHit {
  readonly ruleId: string;
  readonly checker: string;
  readonly offsets?: readonly number[];
  readonly hit?: HitDigest;
}

export interface BlockingCause {
  /** 第一个带合法 rule_id 的阻断 finding（主因）。 */
  readonly primary?: BlockingHit;
  /** 全部阻断规则 id（去重保序，policy input 顺序 + finding 顺序）。 */
  readonly blockingRules: readonly string[];
}

const EMPTY_CAUSE: BlockingCause = Object.freeze({ blockingRules: [] });

/**
 * @param inputs 产生该 decision 的同一批输入（顺序一致）
 * @param decision 必须由 `decide(inputs, opts)` 直接产生；`decideRequestAndResponse` 的合并
 *   decision 长度对不上，会得到空 cause（不抛异常，调用方回退旧归因并继续 fail-closed）。
 * @param opts 与调用 `decide` 时相同的选项（acceptedRules / instructionSpans），否则归因
 *   会与真实 action 不一致。
 */
export function blockingCauseOf(
  inputs: readonly PolicyInput[],
  decision: PolicyDecision,
  opts?: DecideOptions,
): BlockingCause {
  if (decision.reasons.length !== inputs.length) return EMPTY_CAUSE;
  const ruleIds: string[] = [];
  let primary: BlockingHit | undefined;
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i]!;
    const reason = decision.reasons[i]!;
    if (reason.checker !== input.checkerId) return EMPTY_CAUSE;
    if (reason.action !== "block") continue;
    const hit = collectBlockingHit(input, opts, ruleIds);
    primary ??= hit;
  }
  return primary === undefined ? { blockingRules: ruleIds } : { primary, blockingRules: ruleIds };
}

function collectBlockingHit(
  input: PolicyInput,
  opts: DecideOptions | undefined,
  ruleIds: string[],
): BlockingHit | undefined {
  let primary: BlockingHit | undefined;
  for (const finding of input.result.evidence) {
    if (!isBlockingFinding(input, finding, opts)) continue;
    if (finding.rule_id === undefined || !isValidRuleId(finding.rule_id)) continue;
    if (!ruleIds.includes(finding.rule_id)) ruleIds.push(finding.rule_id);
    primary ??= hitOf(finding, input.checkerId);
  }
  return primary;
}

function hitOf(
  finding: PolicyInput["result"]["evidence"][number],
  checker: string,
): BlockingHit {
  return {
    ruleId: finding.rule_id!,
    checker,
    ...(finding.offsets !== undefined ? { offsets: finding.offsets } : {}),
    ...(finding.hit !== undefined ? { hit: finding.hit } : {}),
  };
}
