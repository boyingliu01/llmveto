import { hitDigestOf } from "../shared/hit-digest.ts";
import type {
  CheckerResult,
  Finding,
  NonStreamChecker,
  ScanUnit,
  ScanWindow,
  StreamChecker,
} from "../shared/types.ts";
import { scanTexts } from "../shared/types.ts";

/**
 * @test REQ-VETO-004
 * @intent 隐形 Unicode 字符扫描（T2c）：U+200B/200C/200D/FEFF/202E/2066-2069；
 *         跨 chunk 滚动窗口 —— window.cursor 承载**全局码点偏移**，findings.offsets 为全局位置。
 *
 * 能力边界（REQ 登记表 T2c 行）：v1 不覆盖 NFKC 归一化后同形变体、自定义 PUA 编码。
 * 关键不变量：纯函数，无配置/时钟/网络/env；ScanWindow.pendingBytes 由网关侧
 * 增量 UTF-8 解码承载（DESIGN §扫描单元定义），checker 只见解码后的文本。
 */

// v1 冻结码点集（9 个），全部落 BMP，无代理对。用连续区间 \u{200B}-\u{200D} 表达零宽三连，
// 语义与逐字枚举完全等价（避开 ZWJ 字面序列触发的启发式误报）。
const INVISIBLE = /[\u{200B}-\u{200D}\u{202E}\u{2066}-\u{2069}\u{FEFF}]/gu;

export const CHECKER_ID = "invisible-unicode-scan";

function hitProp(firstHit: string | undefined): Pick<Finding, "hit"> {
  return firstHit === undefined ? {} : { hit: hitDigestOf(firstHit) };
}

function scanText(text: string, baseCursor: number): Finding[] {
  const offsets: number[] = [];
  let firstHit: string | undefined;
  for (const m of text.matchAll(INVISIBLE)) {
    // 全局码点偏移：由于本 pattern 命中项均为 BMP 单元（非代理对），
    // m.index 是 UTF-16 code unit index；对 BMP 而言 = 码点 index。
    offsets.push(baseCursor + m.index!);
    firstHit ??= m[0];
  }
  if (offsets.length === 0) return [];
  return [{
    checker: CHECKER_ID,
    threat: "T2c",
    verdict: "finding",
    severity: "medium",
    offsets,
    rule_id: "invisible-unicode",
    ...hitProp(firstHit),
  }];
}

/**
 * 多投影扫描（编码层对抗）：扫描单元可能带一份"转义已还原"的文本投影。
 * 两份都扫、命中任一即 finding —— 否则 `"\u200b"` 这种转义写法会整类绕过。
 * `texts[0]` 是原始投影，其 offsets 保持历史语义（全局码点偏移）。
 */
function scanUnitTexts(unit: ScanUnit, baseCursor: number): Finding[] {
  const texts = scanTexts(unit);
  const findings = scanText(texts[0]!, baseCursor);
  if (texts.length > 1) {
    // 第二投影命中：原文本里没有字面该字符，是转义写法。offsets 对还原文本无意义
    // （长度不同），故不报位置，只报"该单元含转义编码的隐形字符"这一事实。
    // 显式剔除 offsets 键（与 egress-secret-scan 的转义分支同一口径）——spread 保留
    // scanText 产出的 offsets 会把"还原文本坐标"冒充"原始文本坐标"写进取证字段（PWR1-B-M1）。
    const esc = scanText(texts[1]!, 0);
    if (esc.length > 0 && findings.length === 0) {
      const { offsets: _dropped, ...rest } = esc[0]!;
      return [{ ...rest, rule_id: "invisible-unicode-escaped" }];
    }
  }
  return findings;
}

export const invisibleUnicodeScanNonStream: NonStreamChecker = (unit: ScanUnit): CheckerResult => {
  const findings = scanUnitTexts(unit, 0);
  return findings.length === 0
    ? { verdict: "clean", evidence: [] }
    : { verdict: "finding", evidence: findings };
};

/**
 * 流式：window.cursor 记录已消费的 UTF-16 code unit 数（对 BMP 等价码点数）。
 * 每 chunk 增量扫描 → 累积 finding → 返回新 cursor。
 */
export const invisibleUnicodeScanStream: StreamChecker = (
  window: ScanWindow,
  chunk: ScanUnit,
): readonly [CheckerResult, ScanWindow] => {
  const findings = scanUnitTexts(chunk, window.cursor);
  // cursor 只推进原始投影的长度：它是"已消费码点数"的共享事实，必须与网关切分口径一致，
  // 不得因多投影扫描而偏移（否则跨 chunk 的 offsets 会失准）。
  const nextCursor = window.cursor + chunk.text.length;
  const next: ScanWindow = {
    pendingBytes: window.pendingBytes, // 由网关侧维护；checker 透传
    cursor: nextCursor,
  };
  const result: CheckerResult = findings.length === 0
    ? { verdict: "clean", evidence: [] }
    : { verdict: "finding", evidence: findings };
  return [result, next] as const;
};

export const INVISIBLE_UNICODE_SCAN_SPEC = {
  id: CHECKER_ID,
  side: "response",
  synchronous: true,
  safetyClass: true,
  threat: "T2c",
  runNonStream: invisibleUnicodeScanNonStream,
  runStream: invisibleUnicodeScanStream,
} as const;
