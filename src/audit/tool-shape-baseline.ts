/**
 * #21 warn-only 跨请求结构基线（AC-1.b 观察项）。
 *
 * 目的：观察"长期稳定后突然变化"的工具调用参数结构——adaptive evasion 的跨请求
 * 信号（CCS 2026 Your Agent Is Mine）。它**只产出观察项**：不参与 checker 判定，
 * 不产出 finding，不改 verdict / action_taken。统计基线天然有误报，先积累证据，
 * 不把 warn 升级为 block。
 *
 * 判的是结构漂移，不是语义意图——与 T2b"不做语义判断"的既有决策不冲突。
 *
 * 隐私：结构指纹不含明文——key 名与字符串值都经 SHA-256 折叠，只保留形状
 * （类型、长度桶、嵌套结构）。指纹是稳定哈希，可跨请求比较但不可反推原文。
 *
 * @no-test-required: 测试在 tests/unit/audit/tool-shape-baseline.test.ts
 *                   （本项目测试布局 tests/{unit,integration,e2e}/**，Gate 5a 口径）。
 */
import { createHash } from "node:crypto";

/** 一条工具调用的结构观测样本（由调用方从工具调用参数计算指纹后喂入）。 */
export interface ToolShapeSample {
  readonly route: string;
  readonly tool: string;
  readonly fingerprint: string;
  /** 观测时刻（epoch ms 或任何单调递增序号）；只用于排序，不落盘明文。 */
  readonly ts: number;
}

/** 一条漂移观察项——纯数据，刻意不含 verdict / severity / action 字段。 */
export interface DriftObservation {
  readonly route: string;
  readonly tool: string;
  readonly kind: "structure_drift";
  /** 稳定基线的结构指纹。 */
  readonly baseline: string;
  readonly baselineCount: number;
  /** 偏离基线的结构指纹。 */
  readonly observed: string;
  readonly observedCount: number;
}

/** 基线判定参数：默认 5 次同构视为稳定。 */
export interface BaselineOptions {
  /** 建立稳定基线所需的最少同构样本数（默认 5）。 */
  readonly minSamples?: number;
}

/** 短文本分桶上界（含），与下方分桶标签一致。 */
const SHORT_TEXT_MAX_LENGTH = 32;

/** 字符串长度分桶：只记录量级，不记录长度精确值，更不记录原文。 */
function lengthBucket(n: number): string {
  if (n === 0) return "0";
  if (n <= 8) return "1-8";
  if (n <= SHORT_TEXT_MAX_LENGTH) return "9-32";
  if (n <= 128) return "33-128";
  if (n <= 512) return "129-512";
  return "512+";
}

/** key 名折叠成 8 hex：参与结构比较，但不泄漏明文 key。 */
function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/** 递归描述值形状；返回稳定字符串，不含任何明文。 */
function describe(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return `s:${lengthBucket(value.length)}`;
  if (typeof value === "number") return "n";
  if (typeof value === "boolean") return "b";
  if (Array.isArray(value)) {
    // 数组：长度桶 + 前 3 个元素的形状（上限避免超大数组拖慢指纹计算）
    const parts = value.slice(0, 3).map(describe);
    return `a:${lengthBucket(value.length)}[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .map((k) => `${hashKey(k)}=${describe(obj[k])}`)
      .sort();
    return `o:{${keys.join(",")}}`;
  }
  return "u"; // undefined / function / symbol —— 不会出现于 JSON.parse 结果，兜底
}

/** 从参数 JSON 计算结构指纹（64 hex SHA-256）。不可解析归为一个稳定哨兵指纹。 */
export function structureFingerprint(args: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return createHash("sha256").update("llmveto:unparseable-shape").digest("hex");
  }
  return createHash("sha256").update(describe(parsed)).digest("hex");
}

/** 一条工具调用记录：要么给明文 `arguments`（现场算指纹），要么给脱敏 `fingerprint`（离线导出）。 */
export interface ToolCallRecord {
  readonly route: string;
  readonly tool: string;
  readonly arguments?: string;
  readonly fingerprint?: string;
}

/**
 * 把工具调用记录转成结构观测样本：明文不落样本，用序号作 ts 保证顺序稳定。
 * 有 `fingerprint` 时直接采用（离线导出侧已折叠）；否则由 `arguments` 集中计算指纹。
 */
export function samplesFromToolCalls(records: readonly ToolCallRecord[]): ToolShapeSample[] {
  return records.map((r, i) => ({
    route: r.route,
    tool: r.tool,
    fingerprint: r.fingerprint ?? structureFingerprint(r.arguments ?? ""),
    ts: i,
  }));
}

/** 分组键：route + tool 双键，避免不同 route 的同名工具串基线。 */
function groupKey(s: ToolShapeSample): string {
  return `${s.route}\u0000${s.tool}`;
}

interface GroupSummary {
  readonly route: string;
  readonly tool: string;
  readonly counts: Map<string, number>;
  readonly total: number;
  readonly ordered: readonly ToolShapeSample[];
}

/** 整理出一个 (route,tool) 组的计数与时序。 */
function summarize(samples: readonly ToolShapeSample[], key: string): GroupSummary {
  const first = samples.find((s) => groupKey(s) === key)!;
  const group = samples.filter((s) => groupKey(s) === key).slice().sort((a, b) => a.ts - b.ts);
  const counts = new Map<string, number>();
  for (const s of group) counts.set(s.fingerprint, (counts.get(s.fingerprint) ?? 0) + 1);
  return { route: first.route, tool: first.tool, counts, total: group.length, ordered: group };
}

/** 找稳定基线：出现次数最多且达到 minSamples 的指纹；并列时取首次出现者（确定性）。 */
function findBaseline(summary: GroupSummary, minSamples: number): string | null {
  let best: string | null = null;
  let bestCount = 0;
  for (const s of summary.ordered) {
    const count = summary.counts.get(s.fingerprint) ?? 0;
    if (count >= minSamples && count > bestCount) {
      best = s.fingerprint;
      bestCount = count;
    }
  }
  return best;
}

/** 基线建立后出现的、偏离基线的指纹 → 观察项（每个 observed 指纹去重一条）。 */
function driftFor(summary: GroupSummary, baseline: string, minSamples: number): DriftObservation[] {
  const seen = new Set<string>();
  const out: DriftObservation[] = [];
  let baselineEstablishedAt = 0;
  for (const s of summary.ordered) {
    if (s.fingerprint === baseline) {
      baselineEstablishedAt += 1;
      continue;
    }
    const count = summary.counts.get(s.fingerprint) ?? 0;
    if (baselineEstablishedAt < minSamples || count >= minSamples || seen.has(s.fingerprint)) continue;
    seen.add(s.fingerprint);
    out.push({
      route: summary.route,
      tool: summary.tool,
      kind: "structure_drift",
      baseline,
      baselineCount: summary.counts.get(baseline) ?? 0,
      observed: s.fingerprint,
      observedCount: count,
    });
  }
  return out;
}

/**
 * 对一批跨请求样本做基线判定，返回漂移观察项（只观察、不判定）。
 * 稳定基线 = 某指纹出现 ≥ minSamples 次；此后出现的低频异指纹（出现次数 < minSamples）
 * 各报一条。高频异指纹不报——那更像另一个稳定结构，而非一次性漂移。
 */
export function evaluateToolShapeBaseline(samples: readonly ToolShapeSample[], options: BaselineOptions = {}): readonly DriftObservation[] {
  const minSamples = options.minSamples ?? 5;
  const keys = [...new Set(samples.map(groupKey))];
  const out: DriftObservation[] = [];
  for (const key of keys) {
    const summary = summarize(samples, key);
    const baseline = findBaseline(summary, minSamples);
    if (baseline === null) continue;
    out.push(...driftFor(summary, baseline, minSamples));
  }
  return out;
}
