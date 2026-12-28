import type { Direction } from "../shared/types.ts";
import type { JsonPath } from "./diagnostic-path.ts";
import { hitDigestOf, hitPrefixOf } from "../shared/hit-digest.ts";
import type { HitDigest } from "../shared/hit-digest.ts";

export type CoverageDiagnosticSink = (line: string) => void;

/** 发射一条诊断所需的请求上下文（sink 缺席 = 仅 stderr，库调用方默认）。 */
export interface CoverageDiagnosticContext {
  readonly sink: CoverageDiagnosticSink | undefined;
  readonly requestId: string;
  readonly sessionId: string;
  readonly route: string;
  /** 延迟求值并记忆：仅在真正落一条记录或构造 shape 阻断 outcome 时调用（不开诊断/非命中零 hash）。 */
  readonly getRequestBodySha256: () => string;
}

/** 记录构造入参：纯数据，ts 由调用方注入（本模块不读时钟/文件）。 */
export interface DiagnosticRecordInput {
  readonly ts: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly route: string;
  readonly ruleId: string;
  readonly hit: string;
  /** 已由 checker/coverage 计算的摘要（REQ-ESC-002）；提供时直接复用，避免重复 hash。 */
  readonly hitDigest?: HitDigest;
  readonly offset: number;
  readonly scanIndex: number;
  readonly jsonPath: JsonPath;
  readonly projectionStatus: "no" | "literal" | "escaped" | "stripped";
  readonly projectionChars: number;
  readonly requestBodySha256: string;
}

/** REQ-DIAG-002 的 15 字段记录（键集合与顺序即唯一定义）。 */
export interface CoverageDiagnosticRecord {
  readonly ts: string;
  readonly request_id: string;
  readonly session_id: string;
  readonly route: string;
  readonly reason: "shape_partial_coverage";
  readonly rule_id: string;
  readonly hit_prefix: string;
  readonly hit_sha256: string;
  readonly hit_len: number;
  readonly scan_index: number;
  readonly offset: number;
  readonly json_path: JsonPath;
  readonly projection_status: "no" | "literal" | "escaped" | "stripped";
  readonly projection_chars: number;
  readonly request_body_sha256: string;
}

/** Opt-in local diagnostics: only explicit 1/true enables; inactive by default. */
export function coverageDiagnosticsEnabledFromEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.LLMVETO_COVERAGE_DIAGNOSTICS?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** Render one bounded, redacted shape-coverage diagnostic line. */
export function renderCoverageDiagnostic(p: {
  readonly direction: Direction;
  readonly scanIndex: number;
  readonly offset: number;
  readonly hit: string;
  readonly found: string;
  readonly projectionChars: number;
}): string {
  return `[llmveto] shape_partial_coverage ${p.direction}/scan#${p.scanIndex}@${p.offset} hit=${hitPrefixOf(p.hit)} projection=${p.found} projectionChars=${p.projectionChars}`;
}

/** 构造一条脱敏记录（开启且 sink 注入时才调用；关闭态不构造、不 hash）。 */
export function buildDiagnosticRecord(p: DiagnosticRecordInput): CoverageDiagnosticRecord {
  const digest = p.hitDigest ?? hitDigestOf(p.hit);
  return {
    ts: p.ts,
    request_id: p.requestId,
    session_id: p.sessionId,
    route: p.route,
    reason: "shape_partial_coverage",
    rule_id: p.ruleId,
    hit_prefix: hitPrefixOf(p.hit),
    hit_sha256: digest.sha256,
    hit_len: digest.len,
    scan_index: p.scanIndex,
    offset: p.offset,
    json_path: p.jsonPath,
    projection_status: p.projectionStatus,
    projection_chars: p.projectionChars,
    request_body_sha256: p.requestBodySha256,
  };
}

/** 一条 JSONL 记录（无尾随换行；写入器负责换行）。 */
export function renderDiagnosticJsonLine(record: CoverageDiagnosticRecord): string {
  return JSON.stringify(record);
}
