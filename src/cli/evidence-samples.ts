// @no-test-required: 由 tests/unit/cli 的 doctor/audit 用例经 CLI 间接覆盖（纯投影，无独立行为）

/**
 * 把 evidence.jsonl 投影成 `client`/`ts` 采样（2026-12-11 从 cli/index.ts 抽出）。
 *
 * 抽出的理由：它是"读盘 + 解析 + 投影"的完整闭环，与命令分发无关；留在 index.ts
 * 里既撑大那个文件，也让这段本可独立阅读的逻辑夹在 CLI 参数处理中间。
 */
import { existsSync, readFileSync } from "node:fs";
import type { EvidenceSample } from "../audit/coverage.ts";

/** 从 evidence 文件读采样；文件不存在时为空（不是错误——还没跑过流量）。 */
export function readEvidenceSamples(path: string): EvidenceSample[] {
  if (!existsSync(path)) return [];
  const out: EvidenceSample[] = [];
  for (const line of readEvidenceText(path).split("\n")) {
    const sample = sampleOfLine(line);
    if (sample !== null) out.push(sample);
  }
  return out;
}

/** 读 evidence 原文；读不到就当作"没有采样"（调用方据此 SKIP，不该因此崩）。 */
function readEvidenceText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** 一行 evidence → 采样；空白行/崩溃残行/字段不全一律 null（跳过，不影响其余）。 */
function sampleOfLine(line: string): EvidenceSample | null {
  if (line.trim() === "") return null;
  try {
    const r = JSON.parse(line) as { client?: unknown; ts?: unknown };
    return typeof r.client === "string" && typeof r.ts === "string" ? { client: r.client, ts: r.ts } : null;
  } catch {
    // 崩溃残留：跳过这一行，保留其余（与 evidence 读取的既有约定一致）
    return null;
  }
}
