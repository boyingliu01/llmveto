// @no-test-required: 纯类型声明（无运行时逻辑、无可执行分支），消费方测试即其契约验证（Gate 5a 仅识别同目录/根 tests/ 六种路径）
/**
 * 词表域与 finding 形状（从 `types.ts` 抽出，R11 many-exports 收敛；对外仍经 types.ts 转发）。
 *
 * 这三个枚举与 Finding 是跨层**词表**：checker 只产出 verdict 域，policy 只产出 action 域，
 * evidence 只消费 action_taken / body_capture 域。单列成文件后它们的边界不再与扫描契约混居。
 * 本文件不 import 任何模块 —— 保持叶子层，types.ts 反向依赖它不构成环。
 */

// ── verdict 域（checker 产出） ─────────────────────────────────
export type Verdict = "clean" | "finding" | "error";

// ── action 域（policy 产出） ────────────────────────────────────
// redact 是 v3 枚举位；v1 任何 checker / policy 不得产出。
export type Action = "allow" | "warn" | "redact" | "block";

// ── evidence.action_taken 枚举（TEST 契约 #4 冻结） ─────────────
export type ActionTaken =
  | "allowed"
  | "warned"
  | "blocked_before_forward"
  | "blocked_before_deliver"
  | "terminated_after_delivery"
  | "degraded_observational"; // @v2 起可达；v1 枚举占位，fixture 不覆盖

// ── body_capture ────────────────────────────────────────────────
export type BodyCapture = "metadata_only" | "redacted" | "full";

// ── evidence.reason：内容命中标记（2026-12-02） ──────────────────
/**
 * 顶层 `reason` 的 §4.5 词表是封闭的六个值，语义是"网关/checker 没能覆盖这段流量"。
 * 内容命中（verdict=finding）是**相反**的事实——覆盖了，且判为危险——不能混进同一词表。
 * 但仍须落顶层：否则 `blocked_before_forward` 的记录只有 findings[] 能反推拒因，
 * 自动化消费方（告警/看板/verify 摘要）拿到的是空。故用带前缀的独立形态 `rule_hit:<rule_id>`。
 *
 * 放 shared 的理由：gateway 产出它、evidence 校验它，两者都只依赖 shared，不构成跨层依赖。
 */
export const RULE_HIT_REASON_PREFIX = "rule_hit:" as const;

/**
 * `rule_id` 的合法字符集与长度上界（**格式契约**，2026-12-03 按 Delphi R4 AR-03/FC-03 钉死）。
 *
 * 为什么钉在代码里而不是文档里：下游要靠它做告警分组与去重。如果 `rule_id` 是自由文本，
 * "同一个规则"可能以多种写法出现（大小写、空格、标点），告警分组就会散开。
 * 当前所有 rule_id（`credential-file-read`、`package-install-hook`、`model-label-mismatch` 等）
 * 都落在 `[a-z0-9-]`；把这条约束写进校验，任何越界的将来规则会在写入时失败，
 * 而不是在下游产生静默的重复分组。
 *
 * **稳定性承诺**：`rule_id` 是**稳定的注册表键**，不是人类可读标签。它随规则语义绑定，
 * 规则改名意味着语义变更，应视为新的 `rule_id`；不会因文案润色而变化（这正是
 * AGENTS.md「判据守着措辞」教训的延伸）。
 */
export const RULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
export const RULE_ID_MAX_LENGTH = 64 as const;

/** `rule_id` 是否满足格式契约（非空、字符集、长度）。 */
export function isValidRuleId(ruleId: string): boolean {
  return ruleId.length <= RULE_ID_MAX_LENGTH && RULE_ID_PATTERN.test(ruleId);
}

/**
 * 内容命中标记：`rule_hit:<rule_id>`。
 *
 * 合法条件（与 `schema.ts` 的 `checkReason` 同源，单一真相源）：
 * 前缀正确、`rule_id` 非空、且满足 `RULE_ID_PATTERN`。
 * **空 rule_id（`rule_hit:`）与非法字符一律不合法**——此前只校验"非空"，
 * 那会让 `rule_hit:foo bar` 或多字节标签通过，破坏下游可分组性。
 */
export function isRuleHitReason(reason: string): boolean {
  if (!reason.startsWith(RULE_HIT_REASON_PREFIX)) return false;
  return isValidRuleId(reason.slice(RULE_HIT_REASON_PREFIX.length));
}

/**
 * 由规则 id 构造内容命中的顶层 reason。
 *
 * 越界的 ruleId 会抛错而不是产出非法值：生产路径上 rule_id 来自注册表（已满足契约），
 * 抛错只在"新增规则时忘了遵守字符集"时触发——那正应该在开发期暴露，而不是写进 evidence。
 */
export function ruleHitReason(ruleId: string): string {
  if (!isValidRuleId(ruleId)) {
    throw new Error(`rule_hit reason: invalid rule_id ${JSON.stringify(ruleId)} (must match ${String(RULE_ID_PATTERN)}, max ${RULE_ID_MAX_LENGTH})`);
  }
  return `${RULE_HIT_REASON_PREFIX}${ruleId}`;
}

// ── Finding & CheckerResult ─────────────────────────────────────
export interface Finding {
  readonly checker: string;
  readonly threat: string;
  readonly verdict: Verdict;
  readonly severity?: "low" | "medium" | "high" | "critical";
  readonly offsets?: readonly number[];
  readonly rule_id?: string;
  /**
   * 命中来源的归属标识（P1-2）：目前仅 canary-return-scan 使用，记录**串入的会话键**
   * （canary 所属会话），使证据从「检测到串流」升级为「谁串进了谁」。
   *
   * 为什么是可选位而非新增 evidence_version：它只增加信息、不改变既有字段语义，
   * `validateEvidence` 的必需字段 + 字段验证器模型不会拒绝它，故 v1 链的 verify 语义不变。
   * 值为会话键（sha256 前 16 位或 DSH sessionId），**不是 canary 明文**，不违反 D-05。
   */
  readonly origin?: string;
}
