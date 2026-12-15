import type { Action, ActionTaken, CheckerSpec, Verdict } from "../shared/types.ts";

/**
 * @test REQ-VETO-006
 * @intent v1 内置固定 verdict → action 映射表（**不可配置**，AC-VETO-006-01）
 *
 * 表结构：
 *   - 按 checker id 分派
 *   - 每个 checker 提供三种 verdict 的映射：clean / finding / error
 *   - safety-class checker（v1 = {egress-secret-scan, invisible-unicode-scan}）：
 *       finding → block；error → block（AC-VETO-006-02 fail-closed）
 *   - 非安全类（v1 = {model-label-consistency}）：
 *       finding → warn；error → warn（v1 无观测类降级路径，error 保持 warn 语义）
 *
 * 禁止：v1 映射表内不出现 action=redact（AC-VETO-006-03；由 grep 断言把守）。
 */

interface Mapping {
  readonly clean: Action;
  readonly finding: Action;
  readonly error: Action;
}

export const V1_MAPPING: Readonly<Record<string, Mapping>> = Object.freeze({
  // T1a 安全类，但**规则级分级**（2026-12-08）：`finding` 的基础档是 warn，只有
  // `canary-detected-in-response`（跨会话串流）经 `mapBySpecWithRules` 升为 block。
  // 本会话回显 `canary-in-session-echo` 保持 warn——它本来就是客户端上下文里已有的串，
  // 模型复述属正常行为。`error` 仍 block（无法判定 → fail-closed，与分级无关）。
  "canary-return-scan":           Object.freeze({ clean: "allow", finding: "warn",  error: "block" }),
  "dangerous-command-scan":       Object.freeze({ clean: "allow", finding: "warn",  error: "warn"  }), // T2a 内容侧观测类（文本规则有教程正例误报面）
  "egress-secret-scan":           Object.freeze({ clean: "allow", finding: "block", error: "block" }),
  "invisible-unicode-scan":       Object.freeze({ clean: "allow", finding: "block", error: "block" }),
  "model-label-consistency":      Object.freeze({ clean: "allow", finding: "warn",  error: "warn"  }),
  "thinking-signature-presence":  Object.freeze({ clean: "allow", finding: "warn",  error: "warn"  }),
  "tool-call-shape":              Object.freeze({ clean: "allow", finding: "block", error: "block" }), // T2a 安全类
  "usage-reconcile":              Object.freeze({ clean: "allow", finding: "warn",  error: "warn"  }),
} as const);

/**
 * 单一 checker 结果 → action。
 * 未注册的 checker id → block（fail-closed：未知 checker 视为潜在危险）。
 */
export function mapVerdictToAction(checkerId: string, verdict: Verdict): Action {
  const m = V1_MAPPING[checkerId];
  if (!m) return "block";
  return m[verdict];
}

/**
 * 按规则分级的判定（0.6.0）：对声明了 `blockingRules` 的 checker，finding 里**只要有一条**
 * 命中属于可阻断规则即 block，否则退回该 checker 的常规映射（warn）。
 *
 * 为什么需要：同一条 checker 里既有「命中即危险」的规则（读 `~/.ssh/id_rsa`），
 * 也有「教程里合法出现」的规则（`curl … | bash`）。前者不阻断等于放走凭据出境，
 * 后者阻断等于把正常开发会话整条 502 掉——两者的正确策略相反，不能由 checker 粒度决定。
 */
export function mapBySpecWithRules(
  spec: Pick<CheckerSpec, "id" | "safetyClass">,
  verdict: Verdict,
  evidence: readonly Hit[],
  blockingRuleIds: ReadonlySet<string>,
  instructionSpans?: readonly Span[],
): Action {
  const base = mapBySpec(spec, verdict, evidence, instructionSpans);
  if (verdict !== "finding" || base === "block") return base;
  const hasBlockingHit = evidence.some((e) => isBlockingHit(e, blockingRuleIds, instructionSpans));
  return hasBlockingHit ? "block" : base;
}

/** 参与规则分级的最小子集。 */
export type Hit = { readonly rule_id?: string; readonly offsets?: readonly number[] };

/** 文本区间 `[start, end)`。 */
export interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * 这条命中是否足以升级为 block。
 *
 * 规则在**全文**上跑（历史里的危险示例照样会被检出、照样进 evidence），但只有落在
 * "当前指令"区间内的命中才升 block —— 否则长会话里只要出现过 `curl | sh` 示例，
 * 每一轮后续请求都会被拦（2026-12-15 事故：1.75MB 请求命中 17 条，偏移全在会话历史里）。
 *
 * 给了区间但命中**没有 offsets** 时按"不能证明在指令内"处理，仍阻断 —— 未知位置
 * 不该变成放行理由。
 */
function isBlockingHit(hit: Hit, blockingRuleIds: ReadonlySet<string>, spans?: readonly Span[]): boolean {
  if (hit.rule_id === undefined || !blockingRuleIds.has(hit.rule_id)) return false;
  return locatedInInstruction(hit, spans);
}

/**
 * 由 CheckerSpec 提供 safetyClass 兜底：v1 内置表已含三个 checker，
 * 若未登记但 spec 声明 safetyClass=true 者 → finding=block, error=block。
 * safetyClass=false 者 → finding=warn, error=warn。
 */
export function mapBySpec(
  spec: Pick<CheckerSpec, "id" | "safetyClass">,
  verdict: Verdict,
  evidence?: readonly Hit[],
  instructionSpans?: readonly Span[],
): Action {
  if (V1_MAPPING[spec.id]) return v1Action(spec.id, verdict, evidence, instructionSpans);
  if (verdict === "clean") return "allow";
  return safetyClassAction(spec.safetyClass, evidence, instructionSpans);
}

/** safetyClass 决定 base，再叠加位置分级。 */
function safetyClassAction(
  safetyClass: boolean | undefined,
  evidence: readonly Hit[] | undefined,
  spans: readonly Span[] | undefined,
): Action {
  if (!safetyClass) return "warn";
  // safetyClass 的直接阻断同样受位置分级约束：命中全在"历史"里时降为 warn。
  // 否则长会话里只要出现过一次真实格式的凭据样例（讨论、复盘、报错贴图），
  // 此后每一轮都会被 502 —— 2026-12-15 的事故正是这个形态。
  return hasAnyHitInside(evidence, spans) ? "block" : "warn";
}

/**
 * V1 显式登记表的结果，同样受位置分级约束。
 *
 * 这些表项是"该 checker 的 finding 一律 block"的声明（egress-secret-scan 即属此列）。
 * 位置分级要管住的正是这类：声明本身没错，但"历史里出现过凭据样例"与"这次要发凭据出去"
 * 是两件事，前者不该让此后每一轮都 502。
 */
function v1Action(
  checkerId: string,
  verdict: Verdict,
  evidence: readonly Hit[] | undefined,
  spans: readonly Span[] | undefined,
): Action {
  const action = mapVerdictToAction(checkerId, verdict);
  if (action !== "block") return action;
  return hasAnyHitInside(evidence, spans) ? "block" : "warn";
}

/**
 * 至少一条命中落在指令区间内（或没有区间/没有 offsets 可判）→ true。
 *
 * 没有 offsets 时返回 true：无法证明它在历史里，就不能据此放行。
 */
function hasAnyHitInside(evidence: readonly Hit[] | undefined, spans: readonly Span[] | undefined): boolean {
  if (!hasSpans(spans)) return true;
  return hitInside(evidence, spans);
}

/** 至少一条命中在区间内；没有命中可判时返回 true（不知位置 → 不放行）。 */
function hitInside(evidence: readonly Hit[] | undefined, spans: readonly Span[]): boolean {
  if (evidence === undefined || evidence.length === 0) return true;
  return evidence.some((e) => locatedInInstruction(e, spans));
}

/** 有没有可用于判定的区间；"没有"意味着按全文处理（fail-closed）。 */
function hasSpans(spans: readonly Span[] | undefined): spans is readonly Span[] {
  return spans !== undefined && spans.length > 0;
}

/**
 * 单条命中是否"可判定在指令内"。
 *
 * 没给区间或没有 offsets → true：无法证明它在历史里，就不能据此放行（fail-closed）。
 */
function locatedInInstruction(hit: Hit, spans?: readonly Span[]): boolean {
  if (spans === undefined || spans.length === 0) return true;
  const offs = hit.offsets;
  if (offs === undefined || offs.length === 0) return true;
  return offs.some((off) => spans.some((sp) => off >= sp.start && off < sp.end));
}

// ── D-11（SL-03/REQ-V2a-13）：action_taken 优先序 ─────────────────────────────
// action_taken 是"本交互实际发生什么"的单值字段；多条候选并存时按本序取最前者。
// 档位语义：blocked_* / terminated（顶层裁决）> degraded_observational（观测类 error
// 如实降级）> warned > allowed（基线）。resolveActionTaken 的既有值结果与 v1 行为逐字
// 一致（v1 各调用点只传单候选或 {allowed, warned}）。

export const ACTION_TAKEN_PRIORITY: readonly ActionTaken[] = Object.freeze([
  "blocked_before_forward",
  "blocked_before_deliver",
  "terminated_after_delivery",
  "degraded_observational",
  "warned",
  "allowed",
]);

/** 候选集 → 按 ACTION_TAKEN_PRIORITY 取最前；空集回退 allowed（基线值）。 */
export function resolveActionTaken(candidates: readonly ActionTaken[]): ActionTaken {
  let best: ActionTaken | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const rank = ACTION_TAKEN_PRIORITY.indexOf(c);
    if (rank >= 0 && rank < bestRank) {
      best = c;
      bestRank = rank;
    }
  }
  return best ?? "allowed";
}

// ── D-10（SL-03/REQ-V2a-13）：checker → threat 归属由 CheckerSpec.threat 单一声明 ──
// （gateway/registry.ts 派生 CHECKER_THREAT_BY_ID；policy 侧不再维护字面表，避免双源。）
