import type {
  CheckerResult,
  NonStreamChecker,
  ScanUnit,
} from "../shared/types.ts";

/**
 * @test REQ-VETO-005
 * @intent 模型标签一致性（T3a label-mismatch 子集）：
 *         对比 ScanUnit.meta.model_responded 与 ScanUnit.meta.model_requested；
 *         不一致 → finding；由 policy 层映射为 warn（非阻断）。
 *
 * 能力边界（REQ-VETO-005 / AC-VETO-005-03 显式声明）：
 *   v1 仅覆盖"字段一致性"，对"定向替换模型但回写一致字段"的对手**无效**；
 *   后者属 v2 fingerprint-probe 覆盖范围。README/文档描述本 checker 时必须复制本段声明。
 *
 * 关键不变量：
 *   1. 纯函数：不 import gateway/evidence/policy；不读配置/时钟/网络/env。
 *   2. checker 不解析 JSON —— 网关在扫描单元组装阶段已把 model 字段解出并放入 meta。
 *   3. 响应 model 缺失 → v1 定为 finding（不阻断，仅告警），语义见 edge_case。
 */

export const CHECKER_ID = "model-label-consistency";

function readString(meta: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const v = meta[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export const modelLabelConsistency: NonStreamChecker = (unit: ScanUnit): CheckerResult => {
  const requested = readString(unit.meta, "model_requested");
  const responded = readString(unit.meta, "model_responded");
  // 双侧都缺失 → 无从判定，视为 clean（不产生噪声）
  if (requested === undefined && responded === undefined) return CLEAN;
  // 任一侧缺失或两侧不等 → finding（AC-VETO-005-01 + edge_case：响应字段缺失→finding）
  return labelsAgree(requested, responded) ? CLEAN : MISMATCH_FINDING;
};

/**
 * 两侧是否一致。
 *
 * 缺失算不一致而不是"无从判定"：只有一侧有值说明上游没回报另一侧，
 * 那恰恰是模型标签可能被替换的场景，不能当作干净。
 */
function labelsAgree(requested: string | undefined, responded: string | undefined): boolean {
  if (requested === undefined || responded === undefined) return false;
  return requested === responded;
}

const CLEAN: CheckerResult = { verdict: "clean", evidence: [] };

const MISMATCH_FINDING: CheckerResult = {
  verdict: "finding",
  evidence: [{
    checker: CHECKER_ID,
    threat: "T3a",
    verdict: "finding",
    severity: "low",
    rule_id: "model-label-mismatch",
  }],
};

export const MODEL_LABEL_CONSISTENCY_SPEC = {
  id: CHECKER_ID,
  side: "response",
  synchronous: true,
  safetyClass: false, // → policy 层 finding=warn（观测/告警类）
  // 本判定与帧内容无关：它回答"本响应的 model 是否等于请求的 model"，同一响应里每帧的
  // 答案都一样。逐帧留痕会把它放大成 N 条（实测一条 556 帧的响应 = 556 条 finding），
  // 于是"每次都有告警"= 没有告警。观测类去重，判定语义不变。
  dedupeStreamFindings: "per-request",
  threat: "T3a",
  runNonStream: modelLabelConsistency,
} as const;
