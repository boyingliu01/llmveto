#!/usr/bin/env node
/**
 * 独立证据链验证器（issue #24）——零依赖、可离线运行。
 *
 * 用法：node verify-evidence-standalone.mjs <evidence.jsonl>
 *
 * 第三方只需这个脚本 + 导出的 evidence.jsonl（哈希链自包含），无需 llmveto
 * 项目源码、无需 npm install、无需任何运行时依赖。
 *
 * 算法与项目内 `llmveto verify` 同源：
 *   record_hash = sha256(prev_hash + canonical_json(record_minus_both_hashes))
 *   canonical_json：对象键按 Unicode code unit 升序、无空白、数组保序，
 *                   标量用 JSON 形态（undefined/函数/symbol → null）。
 *   链首 prev_hash = 64 个 0；writer 从 seq=0 起每条 +1，故 seq === 行号。
 *
 * 保证边界（与项目内 verify 一致，不假装更强）：
 *   ✅ 单条记录被改写（record_hash 不符）；中间记录被删除（prev_hash 断链）；
 *      记录被重新编号（seq 与行号不符）；坏 JSON / 残半行；整体清空。
 *   ❌ 尾部截断 / 整链删除或重置：剩余前缀本身是一条自洽短链，纯本地校验
 *      无法区分"本来就短"与"被截掉尾部"——需要外部锚定（witness / RFC3161），
 *      本脚本不假装能检测这一方向。
 *   ❌ 同权限对手可读写磁盘时整链重算重签——本验证器只防"意外损坏与廉价篡改"。
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const GENESIS_HASH = "0".repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;

function canonicalObject(obj) {
  const parts = Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(",")}}`;
}

/** 规范化 JSON：键排序、无空白、非 JSON 标量落 null。与项目 chain.ts 逐字节一致。 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") return canonicalObject(value);
  return typeof value === "number" || typeof value === "boolean" || typeof value === "string"
    ? JSON.stringify(value)
    : "null";
}

/** 重算一条记录的 record_hash（排除 record_hash 与 prev_hash 两字段）。 */
export function recomputeRecordHash(rec) {
  const { prev_hash, ...rest } = rec;
  return createHash("sha256").update(prev_hash + canonicalJson(rest)).digest("hex");
}

/**
 * 单条记录校验：版本 → 位置 → prev_hash 格式/链 → record_hash 格式/重算。
 * 返回 { ok:true, hash } 或 { ok:false, reason, seq }（不含 line，由调用方补）。
 */
function checkRecord(rec, index, prev) {
  const seq = rec.seq;
  if (rec.evidence_version !== 1) return { ok: false, reason: "unsupported_version", seq };
  if (seq !== index) return { ok: false, reason: "seq_position_mismatch", seq };
  if (typeof rec.prev_hash !== "string" || !HEX64.test(rec.prev_hash)) {
    return { ok: false, reason: "prev_hash_malformed", seq };
  }
  if (rec.prev_hash !== prev) return { ok: false, reason: "prev_hash_mismatch", seq };
  const { record_hash, ...minus } = rec;
  if (typeof record_hash !== "string" || !HEX64.test(record_hash)) {
    return { ok: false, reason: "record_hash_malformed", seq };
  }
  if (recomputeRecordHash(minus) !== record_hash) return { ok: false, reason: "record_hash_mismatch", seq };
  return { ok: true, hash: record_hash };
}

/**
 * 校验全部记录。返回 { ok, records } 或 { ok:false, line, seq, reason }。
 * line 为 1-based 行号，seq 为记录里的 seq（坏 JSON 时取预期值）。
 */
export function verifyChain(text) {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) return { ok: false, line: 0, seq: -1, reason: "empty_chain" };

  let prev = GENESIS_HASH;
  for (let i = 0; i < lines.length; i += 1) {
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      return { ok: false, line: i + 1, seq: i, reason: "malformed_json" };
    }
    const checked = checkRecord(rec, i, prev);
    if (!checked.ok) return { ok: false, line: i + 1, seq: checked.seq, reason: checked.reason };
    prev = checked.hash;
  }
  return { ok: true, records: lines.length };
}

function main() {
  const file = process.argv[2];
  if (file === undefined) {
    process.stderr.write("usage: node verify-evidence-standalone.mjs <evidence.jsonl>\n");
    process.exit(2);
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    process.stderr.write(`cannot read ${file}: ${err.message}\n`);
    process.exit(1);
  }
  const result = verifyChain(text);
  if (result.ok) {
    process.stdout.write(`OK: ${result.records} record(s) verified intact\n`);
    process.exit(0);
  }
  process.stdout.write(
    `FAIL: ${result.reason} at line ${result.line} (seq ${result.seq})\n`,
  );
  process.exit(1);
}

// 仅作为 CLI 使用时执行；被 import 做单元验证时不自动跑。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
