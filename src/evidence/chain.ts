import { createHash } from "node:crypto";
import type { EvidenceRecord } from "./schema.ts";

/**
 * @test REQ-VETO-007
 * @intent SHA-256 链式哈希：record_hash = H(prev_hash ‖ canonical_json(record_minus_hashes))
 *
 * canonical_json：递归对象键按 Unicode code unit 升序排序，数组保持顺序，
 *   数字使用 JSON.stringify 输出（v1 记录内数值字段全部为整数或标准 double）。
 *
 * record_minus_hashes：排除 `record_hash` 与 `prev_hash` 两个字段（`prev_hash` 已作为
 *   哈希输入前缀参与计算，避免重复计入）。
 */

/** 链首 hash：64 个 0（= SHA-256 的十六进制长度，且不可能是任何真实摘要）。 */
/** SHA-256 摘要的十六进制长度。 */
const HASH_HEX_LENGTH = 64;

export const GENESIS_HASH = "0".repeat(HASH_HEX_LENGTH);

/** 对象分支：键排序后逐个序列化（排序是"规范"二字的全部含义）。 */
function canonicalObject(obj: Record<string, unknown>): string {
  const parts = Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(",")}}`;
}

/**
 * 规范化 JSON：键排序、无空白、undefined 归 null。
 *
 * 标量分支用 `switch` 归并而不是并列的 `typeof` 判断——它们本来就只回答
 * "这是哪一种标量"，写成四个 if 会让读者以为每个判断还带着别的条件。
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") return canonicalObject(value as Record<string, unknown>);
  return canonicalScalar(value);
}

/**
 * 标量序列化。
 *
 * 数字、布尔、字符串用 JSON 形态；其余（undefined、函数、symbol）在"规范化后要能比字节"
 * 的语境下没有合法表示，统一落成 `null`——与 JSON.stringify 对这些值在数组里的处理一致。
 */
function canonicalScalar(value: unknown): string {
  return isJsonScalar(value) ? JSON.stringify(value) : "null";
}

function isJsonScalar(v: unknown): v is number | boolean | string {
  return typeof v === "number" || typeof v === "boolean" || typeof v === "string";
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 返回 record_hash（不修改入参）。 */
export function computeRecordHash(rec: Omit<EvidenceRecord, "record_hash">): string {
  const { prev_hash, ...minus } = rec as Omit<EvidenceRecord, "record_hash"> & { prev_hash: string };
  const payload = prev_hash + canonicalJson(minus);
  return sha256Hex(payload);
}

export interface ChainInput {
  readonly prev_hash: string;
  readonly record: Omit<EvidenceRecord, "record_hash" | "prev_hash"> & { readonly prev_hash?: string };
}

/** 生成完整链上的记录（含 prev_hash + record_hash）。 */
export function sealRecord(input: ChainInput): EvidenceRecord {
  const withPrev: Omit<EvidenceRecord, "record_hash"> = {
    ...(input.record as Omit<EvidenceRecord, "record_hash">),
    prev_hash: input.prev_hash,
  };
  const record_hash = computeRecordHash(withPrev);
  return { ...withPrev, record_hash } as EvidenceRecord;
}

/**
 * verify 用：重算 record_hash，判定与文件内是否一致。
 * 同时校验 prev_hash 与上一条 record_hash 相等。
 */
export function verifyRecord(rec: EvidenceRecord, prev: EvidenceRecord | null): { ok: boolean; reason?: string } {
  const expectedPrev = prev ? prev.record_hash : GENESIS_HASH;
  if (rec.prev_hash !== expectedPrev) return { ok: false, reason: "prev_hash_mismatch" };
  const { record_hash: _drop, ...minus } = rec;
  const recomputed = computeRecordHash(minus as Omit<EvidenceRecord, "record_hash">);
  if (recomputed !== rec.record_hash) return { ok: false, reason: "record_hash_mismatch" };
  return { ok: true };
}
