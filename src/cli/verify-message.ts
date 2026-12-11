// @no-test-required: 由 tests/unit/cli 的 verify 用例经 CLI 间接覆盖（纯措辞映射）

/**
 * verify 失败的**诊断措辞**（2026-12-11 从 cli/index.ts 抽出）。
 *
 * 用表而不是 switch：失败形态有五种且各自需要**不同**的下一步提示；表让"新增一种失败"
 * 变成必须补一行（类型会强制），而 switch 漏写一个 case 只会静默落到 undefined。
 */
import type { VerifyResult } from "../evidence/verify.ts";

export type VerifyFailure = Extract<VerifyResult, { ok: false }>;

const VERIFY_MESSAGE: {
  [K in VerifyFailure["kind"]]: (r: Extract<VerifyFailure, { kind: K }>) => string;
} = {
  no_file: (r) => `no file: ${r.message}`,
  io_error: (r) => `unreadable: ${r.message}`,
  unsupported_version: (r) => `unsupported evidence_version: ${String(r.evidence_version)}`,
  schema_violation: (r) => `schema violation at seq=${r.seq}: ${r.errors.join("; ")}`,
  chain_broken: (r) => `first_bad_seq=${r.first_bad_seq} (${r.reason})`,
};

/** 失败 → 一行人类可读诊断。 */
export function verifyMessage(r: VerifyFailure): string {
  return (VERIFY_MESSAGE[r.kind] as (x: VerifyFailure) => string)(r);
}
