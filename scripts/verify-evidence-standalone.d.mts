/** 独立验证器（scripts/verify-evidence-standalone.mjs）的 TypeScript 声明。
 *  仅供项目内测试 import 使用；第三方离线验证只需 .mjs 本身。 */
export type StandaloneVerifyResult =
  | { readonly ok: true; readonly records: number }
  | { readonly ok: false; readonly line: number; readonly seq: number; readonly reason: string };

export function verifyChain(text: string): StandaloneVerifyResult;
export function canonicalJson(value: unknown): string;
export function recomputeRecordHash(rec: Record<string, unknown>): string;
