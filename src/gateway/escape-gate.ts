// @no-test-required: 集成测试 tests/integration/escape-flow.test.ts 与单测 tests/unit/gateway/escape-gate.test.ts
/**
 * REQ-ESC-006：网关侧的逃生查询与消费。
 *
 * 只有配置了 `escapeGrantDir` 且 reason 可逃生时才查目录；查询无副作用，消费才 burn。
 * 结果分两种：`escape`（grant 被原子消费，请求继续转发）或 `note`（仍阻断；封闭集合，
 * 优先级 claim_failed > insufficient > expired）。
 */
import {
  ESCAPE_NOTE_TEXT,
  consumeGrant,
  isEscapableReason,
  pickGrant,
  rulesForReason,
  scanGrants,
  type EscapeGrant,
  type EscapeNote,
  type GrantTarget,
} from "./escape-grants.ts";

export interface EscapeApplication {
  readonly grant: EscapeGrant;
  readonly original_reason: string;
  readonly waived_rules: readonly string[];
  readonly waived_reasons: readonly string[];
}

export interface EscapeAttempt {
  readonly escape?: EscapeApplication;
  readonly note?: EscapeNote;
}

/**
 * @param dir `escapeGrantDir`；undefined 表示逃生未启用（不读目录、无 note）。
 * @param target 本次阻断的 reason 与阻断规则集合。
 * @returns escape 与 note 互斥；都没有表示无匹配且无 note（或未启用/不可逃生）。
 */
export function attemptEscape(dir: string | undefined, target: GrantTarget, nowMs: number = Date.now()): EscapeAttempt {
  if (dir === undefined || !isEscapableReason(target.reason)) return {};
  const scan = scanGrants(dir, nowMs);
  const grant = pickGrant(scan.candidates, target);
  if (grant === undefined) {
    if (scan.candidates.length > 0) return { note: "insufficient" };
    return scan.hasExpired ? { note: "expired" } : {};
  }
  const consumed = consumeGrant(dir, grant, nowMs);
  if (consumed.kind === "consumed") {
    return {
      escape: {
        grant,
        original_reason: target.reason,
        waived_rules: target.reason === "shape_partial_coverage" ? [] : rulesForReason(target.reason, target.blockingRules),
        waived_reasons: [target.reason],
      },
    };
  }
  if (consumed.kind === "claim_failed") {
    // 固定一行 stderr 告警：含错误码，不含路径或密钥。claim_failed 在正常情况下罕见，不限流。
    console.error(`[llmveto] escape grant could not be consumed (${consumed.code}); request remains blocked`);
    return { note: "claim_failed" };
  }
  // ENOENT/EEXIST：并发消费或消失。按未匹配处理，不留 note（可能另一覆盖 grant 存在，但本次不重试）。
  return {};
}

/** 封闭集合 note 的固定文案（供 502 detail 使用）。 */
export function escapeNoteText(note: EscapeNote): string {
  return ESCAPE_NOTE_TEXT[note];
}
