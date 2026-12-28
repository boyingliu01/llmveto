import type { ActionTaken, BodyCapture } from "../shared/types.ts";
import { isRuleHitReason, RULE_HIT_REASON_PREFIX } from "../shared/vocab.ts";

/**
 * @test REQ-VETO-007
 * @intent evidence 记录字段表 —— 与 TEST 可测试性契约 #4 一一对应，v1 冻结。
 *         `evidence_version: 1` 是消费方（llmveto verify）识别入口。
 */

export const EVIDENCE_VERSION = 1 as const;

/**
 * 顶层 reason 词表（REQ §4.5，SL-03/REQ-V2a-14 冻结）。
 * 语义双层：前两个是 gateway 描述符（找不到对应 checker error 条目），后四个是 checker
 * error 成因（对应 findings[] verdict=error 条目的 rule_id，见 policy/engine.ts 的固定序）。
 * policy 层不得 import evidence 层，故选择常量在 engine.ts 独立声明、由测试钉死两者同源。
 */
export const REASON_VOCAB: readonly string[] = Object.freeze([
  "registry_unavailable",
  "inject_skipped",
  "window_overflow",
  "checker_timeout",
  "scanner_error",
  "input_malformed",
  // v2b-A（REQ-V2bA-14）：协议线格式的两轴判定结果。
  // 三者都是"网关没能覆盖这段流量"的可观测事实，不是 checker 的业务命中——
  // 所以它们落在顶层 reason，而不是 findings[]，与 registry_unavailable 同族。
  "shape_unrecognized",
  "shape_known_empty",
  "shape_partial_coverage",
]);

export interface EvidenceFinding {
  readonly checker: string;
  readonly threat: string;
  readonly verdict: "clean" | "finding" | "error";
  readonly severity?: "low" | "medium" | "high" | "critical";
  readonly offsets?: readonly number[];
  readonly rule_id?: string;
  /**
   * P1-2 归因位（可选）：canary 串入的**来源会话键**，回答「谁串进了谁」而非仅「检测到串流」。
   * 只增加信息、不修改既有字段语义，故 evidence_version 保持 1；旧记录无此键仍 valid。
   */
  readonly origin?: string;
}

export interface ResponseDelivered {
  readonly partial: boolean;
  readonly delivered_chunks: number;
}

/** REQ-ESC-007：单次逃生放行的授权留痕（仅逃生成功的记录携带；缺席 = 无逃生）。 */
export interface EvidenceEscape {
  readonly grant_id: string;
  readonly original_reason: string;
  readonly waived_rules: readonly string[];
  readonly waived_reasons: readonly string[];
  readonly created_at: string;
  readonly expires_at: string;
  readonly source: "cli-allow-once";
}

/** 契约 #4 全部 ✅ 必填字段。 */
export interface EvidenceRecord {
  readonly evidence_version: 1;
  readonly event_id: string;
  readonly seq: number;
  readonly ts: string; // ISO-8601
  readonly session_id: string;
  readonly turn_id: string;
  readonly request_id: string;
  readonly client: string;
  readonly provider_id: string;
  readonly endpoint_host: string;
  readonly model_requested: string | null;
  readonly model_responded: string | null;
  readonly transport: "stream" | "non-stream";
  readonly request_bytes: number;
  readonly response_bytes: number;
  readonly chunk_count: number;
  readonly latency: number; // ms
  readonly findings: readonly EvidenceFinding[];
  readonly action_taken: ActionTaken;
  /**
   * 顶层 reason（D-10 / REQ-V2a-13，v2a 可选位）：本次交互的**单一**异常成因。
   * 无异常时键整体缺席（§14.4-4：不落 null）——键缺席不参与 canonical JSON 之外的
   * 任何旧哈希，v1 旧记录（无 reason 键）verify 语义不变。
   */
  readonly reason?: string;
  readonly response_delivered: ResponseDelivered;
  readonly request_body_sha256: string;
  readonly response_body_sha256: string;
  readonly prev_hash: string; // hex sha256；链首 = "0".repeat(64)
  readonly record_hash: string; // hex sha256
  readonly canary: null;
  readonly body_capture: BodyCapture;
  /** 可选逃生留痕；缺席时键整体不出现（不是 null）。 */
  readonly escape?: EvidenceEscape;
}

/**
 * 必填字段名清单（verify schema 断言用；顺序即 JSON 输出顺序）。
 * TEST 契约 #4 冻结。
 */
export const REQUIRED_FIELDS: readonly (keyof EvidenceRecord)[] = Object.freeze([
  "evidence_version",
  "event_id",
  "seq",
  "ts",
  "session_id",
  "turn_id",
  "request_id",
  "client",
  "provider_id",
  "endpoint_host",
  "model_requested",
  "model_responded",
  "transport",
  "request_bytes",
  "response_bytes",
  "chunk_count",
  "latency",
  "findings",
  "action_taken",
  "response_delivered",
  "request_body_sha256",
  "response_body_sha256",
  "prev_hash",
  "record_hash",
  "canary",
  "body_capture",
]);

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * 单字段校验表：顺序即报错顺序（v1 冻结）；新增受检字段 = 追加一行，不再增长
 * validateEvidence 的圈复杂度（lizard 曾报 CCN 22）。
 */
const FIELD_VALIDATORS: readonly ((
  r: Record<string, unknown>,
  push: (m: string) => void,
) => void)[] = [
  (r, push) => { if (r.evidence_version !== 1) push(`evidence_version must be 1, got ${String(r.evidence_version)}`); },
  (r, push) => { if (typeof r.seq !== "number" || !Number.isInteger(r.seq) || r.seq < 0) push("seq: non-negative integer required"); },
  (r, push) => { if (typeof r.ts !== "string" || Number.isNaN(Date.parse(r.ts))) push("ts: ISO-8601 string required"); },
  ...(["prev_hash", "record_hash", "request_body_sha256", "response_body_sha256"] as const).map((f) =>
    (r: Record<string, unknown>, push: (m: string) => void) => {
      if (typeof r[f] === "string" && !HEX64.test(r[f] as string)) push(`${f}: hex64 required`);
    },
  ),
  (r, push) => { if ("canary" in r && r.canary !== null) push("canary must be null in v1"); },
  (r, push) => { checkEscape(r, push); },
];

function isNonEmptyString(v: unknown): boolean {
  return typeof v === "string" && v.length > 0;
}

function isStringArray(v: unknown): boolean {
  return Array.isArray(v) && v.every((s) => typeof s === "string");
}

function isIsoDate(v: unknown): boolean {
  return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

const ESCAPE_ID_FIELDS = ["grant_id", "original_reason"] as const;
const ESCAPE_ARRAY_FIELDS = ["waived_rules", "waived_reasons"] as const;
const ESCAPE_DATE_FIELDS = ["created_at", "expires_at"] as const;

/** 逐字段收集 escape 的校验错误（在场时调用），前缀统一 escape.。 */
function escapeFieldErrors(x: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of ESCAPE_ID_FIELDS) {
    if (!isNonEmptyString(x[f])) out.push(`escape.${f}: non-empty string required`);
  }
  if (x.source !== "cli-allow-once") out.push("escape.source: must be cli-allow-once");
  for (const f of ESCAPE_ARRAY_FIELDS) {
    if (!isStringArray(x[f])) out.push(`escape.${f}: string array required`);
  }
  for (const f of ESCAPE_DATE_FIELDS) {
    if (!isIsoDate(x[f])) out.push(`escape.${f}: ISO-8601 string required`);
  }
  return out;
}

/** REQ-ESC-007：escape 可选位校验（键缺席合法；在场则逐字段校验，错误前缀 escape:）。 */
function checkEscape(r: Record<string, unknown>, push: (m: string) => void): void {
  if (!("escape" in r)) return;
  const e = r.escape;
  if (typeof e !== "object" || e === null || Array.isArray(e)) {
    push("escape: must be an object when present");
    return;
  }
  for (const err of escapeFieldErrors(e as Record<string, unknown>)) push(err);
}

/** 必填键缺席检查。 */
function collectMissing(r: Record<string, unknown>): string[] {
  return REQUIRED_FIELDS.filter((f) => !(f in r)).map((f) => `missing: ${f}`);
}

/**
 * 顶层 reason（D-10）：可选位 —— 键缺席合法；在场则必须是 §4.5 词表值或内容命中标记。
 * 内容命中标记（`rule_hit:<rule_id>`）的语义与常量定义在 shared/vocab.ts——gateway 产出、
 * 此处校验，单一真相源，避免两处各写一份前缀。
 *
 * **兼容契约（回应 Delphi AR-03 / FC-04）**：`reason` 现在是两族值的并集，消费方按
 * 前缀分流即可，不存在"未知值"：
 *   - §4.5 六值（无前缀）      → 语义"网关/checker 没能覆盖这段流量"（**这是缺失，不是证据**）
 *   - `rule_hit:<rule_id>`     → 语义"覆盖了，且判为危险"（内容命中）
 * 既有消费方若用白名单匹配 §4.5 六值，遇到 `rule_hit:` 会落到"未知"分支——但 `reason`
 * 本来就是可选位（无异常时整键缺席），任何严格按白名单解析的消费方**必须**已经处理
 * "键缺席"这一情形，把 `rule_hit:` 并入同一分支即正确（两者的正确反应都是"看 findings[]"）。
 * 新增前 `reason` 恒为缺席或 §4.5 值，故本次是**纯增量**，不改变任何既有值的含义，
 * `evidence_version` 保持 1（与第 42 行 canary 字段的同类判断一致）。
 */
/** `reason` 的合法域：缺席、§4.5 词表值，或格式合法的 `rule_hit:<rule_id>`。 */
function isAcceptableReason(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return REASON_VOCAB.includes(value) || isRuleHitReason(value);
}

function checkReason(r: Record<string, unknown>, push: (m: string) => void): void {
  if (!("reason" in r) || isAcceptableReason(r.reason)) return;
  push(`reason: must be absent or one of §4.5 values (${REASON_VOCAB.join("|")}) or '${RULE_HIT_REASON_PREFIX}<rule_id>', got ${String(r.reason)}`);
}

/** 运行时 schema 断言：verify 消费入口 + writer 落盘前调用。 */
export function validateEvidence(rec: unknown): { ok: true } | { ok: false; errors: readonly string[] } {
  if (typeof rec !== "object" || rec === null) {
    return { ok: false, errors: ["root: not an object"] };
  }
  const r = rec as Record<string, unknown>;
  const errors: string[] = collectMissing(r);
  for (const check of FIELD_VALIDATORS) check(r, (m) => errors.push(m));
  checkReason(r, (m) => errors.push(m));
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
