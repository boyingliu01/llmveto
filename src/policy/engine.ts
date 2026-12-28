import type { Action, CheckerResult } from "../shared/types.ts";
import { type Span, mapBySpec, mapBySpecWithRules } from "./mapping.ts";
import type { Finding } from "../shared/vocab.ts";
import { BLOCKING_RULE_IDS } from "../checkers/dangerous-command-scan.ts";
import { BLOCKING_RULE_IDS as CANARY_BLOCKING_RULE_IDS } from "../checkers/canary-return-scan.ts";

/**
 * @test REQ-VETO-006
 * @intent 策略引擎：多 checker 结果的聚合 + 行为矩阵选择（场景 1/2/3/4）。
 *
 * 聚合规则（AC-VETO-006 edge_case）：action 取最严（block > warn > allow）。
 * 术语分离（DD-VETO-001）：本层输出 action ∈ {allow, warn, block}；v1 无 redact 路径。
 */

export interface PolicyDecision {
  readonly action: Action;
  /**
   * D-11（REQ-V2a-13）：观测类（safetyClass=false）输入出现 verdict=error → true。
   * 语义：本交互的观测面处于降级（部分盲区），落链 action_taken 相应取
   * degraded_observational（除非 blocked_* / terminated 顶层档压过）；安全类 error
   * 走 fail-closed block，不触发本标志（落链无分类豁免——两层痕迹对两类 error 一视同仁）。
   * 本标志只由 checker verdict 驱动，**不读**顶层 reason（reason 是落链位的派生值）。
   */
  readonly degraded: boolean;
  readonly reasons: readonly { checker: string; verdict: CheckerResult["verdict"]; action: Action }[];
}

export interface PolicyInput {
  readonly checkerId: string;
  readonly safetyClass: boolean;
  /** §4.5 威胁归属：由调用方从 CheckerSpec.threat 下传（error 落链唯一来源）。 */
  readonly threat?: string;
  readonly result: CheckerResult;
}

const SEVERITY: Record<Action, number> = { allow: 0, warn: 1, redact: 1, block: 2 };

/**
 * 按规则分级判定的 checker → 它**允许阻断**的规则集合。
 *
 * 为什么按 checker 分别给集合、而不是一张全局表：每个 checker 的"哪条规则值得阻断"
 * 是它自己的语义（`credential-file-read` 语义封闭；`canary-detected-in-response` 是跨会话
 * 串流）。混成一张表会让 A 的规则意外地让 B 阻断。
 *
 * 2026-12-08 加入 `canary-return-scan`：它的 `canary-in-session-echo`（本会话回显）
 * 此前与跨会话串流共用 `finding: "block"`，把正常回显也阻断。见两处 BLOCKING_RULE_IDS 注释。
 */
const BLOCKING_RULES_BY_CHECKER: ReadonlyMap<string, ReadonlySet<string>> = Object.freeze(
  new Map([
    ["dangerous-command-scan", BLOCKING_RULE_IDS],
    ["canary-return-scan", CANARY_BLOCKING_RULE_IDS],
  ]),
);

/**
 * 单个 checker 结果 → action。规则级分级只对声明该能力的 checker 生效；其余 checker 的
 * evidence 不参与判定，映射逐字不变。
 */
function actionFor(
  { checkerId, safetyClass, result }: PolicyInput,
  acceptedRules: ReadonlySet<string>,
  instructionSpans?: readonly Span[],
): Action {
  const blockingRules = BLOCKING_RULES_BY_CHECKER.get(checkerId);
  if (blockingRules === undefined) {
    return mapBySpec({ id: checkerId, safetyClass }, result.verdict, result.evidence, instructionSpans);
  }
  const mapped = mapBySpecWithRules(
    { id: checkerId, safetyClass },
    result.verdict,
    result.evidence,
    blockingRules,
    instructionSpans,
  );
  return applyRiskAcceptance(mapped, result.evidence, acceptedRules);
}

/**
 * 用户已声明承担该规则的风险 → 从 block 降为 warn。
 *
 * **只降 block，不降到 allow**：降级是"我看见了但选择承担"，不是"假装没发生"。
 * warn 仍写 evidence、仍在 doctor 里可见——这正是"风险接受"与"关掉检测"的区别。
 */
function applyRiskAcceptance(mapped: Action, evidence: readonly Finding[] | undefined, acceptedRules: ReadonlySet<string>): Action {
  if (mapped !== "block") return mapped;
  return hitAcceptedRule(evidence, acceptedRules) ? "warn" : mapped;
}

/**
 * 这条 finding 的规则是否在用户的"已接受风险"里。
 *
 * **只降 block 不降 allow**：降级是"我看见了但选择承担"，不是"假装没发生"。
 * warn 仍写 evidence、仍在 doctor 里可见——这正是"风险接受"与"关掉检测"的区别。
 */
function hitAcceptedRule(evidence: readonly Finding[] | undefined, acceptedRules: ReadonlySet<string>): boolean {
  if (evidence === undefined || acceptedRules.size === 0) return false;
  return evidence.some((e) => e.rule_id !== undefined && acceptedRules.has(e.rule_id));
}

/** 从选项取查找集；未配置时给空集（避免每次调用构造新对象）。 */
function acceptedSetOf(opts: DecideOptions | undefined): ReadonlySet<string> {
  const rules = opts?.acceptedRules;
  return rules === undefined || rules.length === 0 ? EMPTY_SET : new Set(rules);
}

const EMPTY_SET: ReadonlySet<string> = new Set();

/** `decide` 的选项：目前只有"用户已接受的风险"。 */
export interface DecideOptions {
  readonly acceptedRules?: readonly string[];
  /**
   * "当前指令"在扫描文本里的区间（请求侧由 buildRequestScanUnit 标出）。
   *
   * 只影响**能否升级为 block**：落在区间外的命中照常产出 finding 与 evidence，
   * 只是不阻断。缺省时保持原行为（全文可阻断）。
   */
  readonly instructionSpans?: readonly Span[];
}

/** D-11：观测类 checker 的 scanner_error 等于本交互观测面降级（safetyClass 走 fail-closed block，不在此列）。 */
function isObservationalError({ safetyClass, result }: PolicyInput): boolean {
  return !safetyClass && result.verdict === "error";
}

/**
 * 响应侧重判的分组判定（#15，2026-12-17）。
 *
 * 响应侧会重新判定「请求输入 + 响应输入」的合并集合，但两类输入的 offset 不在同一
 * 坐标系：`instructionSpans` 是**请求体**里的区间，响应输入的 offset 在响应文本里。
 * 把同一个 spans 传给整个合并集合，两个方向都会错：
 *
 *  - 传 spans 给响应输入：响应里的真实阻断（如 `cat .env`）offset 几乎必然落在
 *    请求区间之外 → `locatedInInstruction` 为 false → 降为 warn（安全回归）。
 *  - 不传 spans 给请求输入：请求历史里的命中（请求侧已按位置分级降为 warn）会被
 *    重新升成 block（fail-closed 方向误报：整轮流式 veto，delivered_chunks=0）。
 *
 * 所以分两组各判一次再合并：请求组带 spans（与请求侧判定同一契约），响应组不带
 * （响应坐标系没有「指令区间」可言，按全文判定，与修复前一致）。
 */
export function decideRequestAndResponse(
  requestInputs: readonly PolicyInput[],
  responseInputs: readonly PolicyInput[],
  opts?: Pick<DecideOptions, "acceptedRules"> & { readonly instructionSpans?: readonly Span[] },
): PolicyDecision {
  const requestDecision = decide(requestInputs, {
    ...(opts?.acceptedRules === undefined ? {} : { acceptedRules: opts.acceptedRules }),
    ...(opts?.instructionSpans === undefined ? {} : { instructionSpans: opts.instructionSpans }),
  });
  const responseDecision = decide(
    responseInputs,
    opts?.acceptedRules === undefined ? undefined : { acceptedRules: opts.acceptedRules },
  );
  const [worst] =
    SEVERITY[requestDecision.action] >= SEVERITY[responseDecision.action]
      ? [requestDecision.action, responseDecision.action]
      : [responseDecision.action, requestDecision.action];
  return mergeDecisions(worst, requestDecision, responseDecision);
}

/** 两组判定的合并：action 取更严，degraded 取或，reasons 保序拼接。 */
function mergeDecisions(
  worst: Action,
  a: PolicyDecision,
  b: PolicyDecision,
): PolicyDecision {
  return {
    action: worst,
    degraded: a.degraded || b.degraded,
    reasons: [...a.reasons, ...b.reasons],
  };
}

export function decide(inputs: readonly PolicyInput[], opts?: DecideOptions): PolicyDecision {
  let worst: Action = "allow";
  let degraded = false;
  const accepted = acceptedSetOf(opts);
  const reasons: { checker: string; verdict: CheckerResult["verdict"]; action: Action }[] = [];
  for (const input of inputs) {
    const action = actionFor(input, accepted, opts?.instructionSpans);
    reasons.push({ checker: input.checkerId, verdict: input.result.verdict, action });
    if (SEVERITY[action] > SEVERITY[worst]) worst = action;
    degraded = degraded || isObservationalError(input);
  }
  return { action: worst, degraded, reasons };
}

/**
 * 行为矩阵（REQ §裁决与动作语义 + AC-VETO-006-04）：
 *   场景 1: 请求侧 block → HTTP 502 llmveto:rejected，action_taken=blocked_before_forward
 *   场景 2: 响应侧 block + 非流式 → 502 无响应体，action_taken=blocked_before_deliver
 *   场景 3: 响应侧 block + 流式 + 首 chunk 命中（delivered_chunks=0） → event:error + delivered_chunks=0，action_taken=blocked_before_deliver
 *   场景 4: 响应侧 block + 流式 + 后续 chunk 命中（delivered_chunks=N-1） → event:error + delivered_chunks=N-1，action_taken=terminated_after_delivery
 */
export type BehaviorScenario = "1" | "2" | "3" | "4";

export function pickScenario(params: {
  readonly side: "request" | "response";
  readonly transport: "stream" | "non-stream";
  readonly deliveredChunks: number;
}): BehaviorScenario {
  if (params.side === "request") return "1";
  if (params.transport === "non-stream") return "2";
  return params.deliveredChunks === 0 ? "3" : "4";
}

// D-10 顶层 reason 选择（词表序 + 重放）已抽到 ./reason.ts：该项是独立的"单值裁决"逻辑，
// 与 action 聚合无共享状态。此处转发以保持 core/测试的既有导入面不变。
export {
  CHECKER_ERROR_REASON_ORDER,
  GATEWAY_REASON_PRIORITY,
  pickTopReasonFromErrorFindings,
  pickTopReasonWinner,
  type PickTopReasonParams,
  type ReasonCandidate,
  type ReasonWinner,
} from "./reason.ts";

/**
 * REQ-ESC-001：这条 finding 是否真的会把所在 input 判成 block——与 `decide()` 同一
 * 映射、同一位置分级、同一风险接受降级。用于 502 归因与 `allow-once` 的规则集合推导。
 *
 * 以"只含该 finding 的合成 input"复用 `actionFor`：单条 finding 能独立导致 block 当且仅当
 * 它在同一 checker/safetyClass/区间/风险接受条件下是阻断项。调用方仍需先确认整个 input 的
 * `decision.reasons[i].action === "block"`（多 finding 聚合时，风险接受可能把整组降为 warn）。
 */
export function isBlockingFinding(
  input: Pick<PolicyInput, "checkerId" | "safetyClass">,
  finding: Finding,
  opts?: DecideOptions,
): boolean {
  if (finding.verdict !== "finding") return false;
  const accepted = acceptedSetOf(opts);
  const action = actionFor(
    { checkerId: input.checkerId, safetyClass: input.safetyClass, result: { verdict: "finding", evidence: [finding] } },
    accepted,
    opts?.instructionSpans,
  );
  return action === "block";
}
