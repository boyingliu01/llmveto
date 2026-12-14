// @no-test-required: 测试在 tests/evidence-archive.test.ts（Gate 5a 仅识别同目录/根 tests/ 五种路径）

/**
 * @test REQ-VETO-007
 * @intent evidence 轮转（2026-12-11，issue #6）：把整条链压缩归档，由调用方重建新链。
 *
 * 为什么不能原地截断：`verify` 要求 `seq === 行号(0-based)` 且链自 0 连续。截断后
 * seq 归零、链断裂，`verify` 判 `chain_broken`，`doctor` 的 evidence-chain 与
 * coverage-counters 同时 DEGRADED——而后者会被健康检查持续读到，形成"长期降级无人察觉"。
 *
 * 为什么归档前必须 verify：归档是取证材料。一个不可校验的链归档下来，等于把
 * "它曾经完整"这件事当一个事实保存了，而实际上没有。
 *
 * 为什么不删原文件：归档成功但重建失败（磁盘满、权限）会造成数据丢失且无人知晓。
 * 顺序是"先归档、再重建"，删原文件由调用方在确认新链可用后决定。
 */

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { verifyEvidenceFile } from "./verify.ts";

/** 建议轮转的阈值（MB）。超过只告警，不阻断——用户没做错什么，只是该归档了。 */
export const ROTATE_WARN_MB = 256;

export type ArchiveResult =
  | { readonly ok: true; readonly archivePath: string; readonly records: number; readonly bytes: number }
  | { readonly ok: false; readonly reason: string };

/**
 * 把 `evidencePath` 整条链压缩归档。
 *
 * 不修改原文件；调用方据 `archivePath` 告知用户，并在合适时机重建。
 *
 * @param now 归档文件名里的时间戳（可注入，便于测试与可复现的运维记录）
 */
export function archiveEvidence(
  evidencePath: string,
  opts: { readonly now?: Date } = {},
): ArchiveResult {
  const gate = archiveGate(evidencePath);
  if ("reason" in gate) return { ok: false, reason: gate.reason };
  const raw = readOrThrow(evidencePath);
  const archivePath = archivePathFor(evidencePath, opts.now ?? new Date(), gate.records);
  // 已存在同名归档时不覆盖：证据文件不可被悄悄替换
  if (existsSync(archivePath)) return { ok: false, reason: `archive already exists: ${archivePath}` };
  writeArchive(archivePath, raw);
  return { ok: true, archivePath, records: gate.records, bytes: raw.length };
}

/** 归档前置条件：文件存在且链可校验。先校验——不可校验的链不进归档。 */
function archiveGate(evidencePath: string): { records: number } | { reason: string } {
  if (!existsSync(evidencePath)) return { reason: `evidence file not found: ${evidencePath}` };
  const verdict = verifyEvidenceFile(evidencePath);
  return verdict.ok
    ? { records: verdict.records }
    : { reason: `chain is not verifiable (${verdict.kind}); refusing to archive` };
}

/** 归档文件名含时间与记录数，便于按时间检索、也便于核对条数。 */
function archivePathFor(evidencePath: string, now: Date, records: number): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  return join(dirname(evidencePath), `evidence-archive-${stamp}_${pad5(records)}.jsonl.gz`);
}

/** 写归档；失败必须明确抛出，静默会让人以为证据已安全留存。 */
function writeArchive(archivePath: string, raw: Buffer): void {
  try {
    writeFileSync(archivePath, gzipSync(raw));
  } catch (err) {
    throw new Error(`archiveEvidence: cannot write ${archivePath}`, { cause: err });
  }
}

/**
 * 文件是否大到该轮转；返回给用户看的建议（`undefined` = 无需提示）。
 *
 * 这是 WARN 级：超过阈值说明历史攒多了，不代表证据有问题，也不该阻断启动或 doctor。
 */
export function evidenceRotateWarning(fileBytes: number, thresholdMb = ROTATE_WARN_MB): string | undefined {
  const sizeMb = fileBytes / (1024 * 1024);
  if (sizeMb < thresholdMb) return undefined;
  return (
    `evidence file is ${sizeMb.toFixed(0)}MB (>= ${thresholdMb}MB) — consider rotating: ` +
    `\`llmveto evidence archive\`, then restart the gateway to start a fresh chain`
  );
}

/** 当前 evidence 文件的字节数；不存在返回 0。 */
export function evidenceFileBytes(path: string): number {
  if (!existsSync(path)) return 0;
  try {
    return statSync(path).size;
  } catch {
    // 读不到大小就当作 0：这只影响"要不要提示轮转"，不该让 doctor 因此失败。
    return 0;
  }
}

function pad5(n: number): string {
  return String(n).padStart(5, "0");
}

/** 读整文件；失败抛带路径的错误（调用方据此拒绝归档，而不是产出空归档）。 */
function readOrThrow(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (err) {
    throw new Error(`archiveEvidence: cannot read ${path}`, { cause: err });
  }
}
