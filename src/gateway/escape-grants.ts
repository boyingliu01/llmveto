// @no-test-required: 单元测试在 tests/unit/gateway/escape-grants.test.ts 与 tests/unit/cli/allow-once.test.ts
/**
 * REQ-ESC-005/006：单次、短 TTL、burn-on-attempt 的逃生授权存储。
 *
 * grant 是本地状态目录中的一次性授权文件（<grant_id>.json）；网关消费时把它原子地
 * rename 成唯一目标名（<grant_id>.used.<pid>.<hex>.<ms>.json），rename 的成功/失败是
 * 唯一裁决——不做存在性预检，避免 TOCTOU。任何非 ENOENT/EEXIST 的 rename 失败都
 * 报告为 claim_failed（仍阻断 + 502 note + stderr 告警），不能静默当作"没有 grant"。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRuleHitReason } from "../shared/rule-hit-reason.ts";

export const GRANT_DIR_NAME = "escape-grants";

export type EscapeNote = "insufficient" | "expired" | "claim_failed";

export const ESCAPE_NOTE_TEXT: Readonly<Record<EscapeNote, string>> = Object.freeze({
  insufficient: "existing grant does not cover this block; run: llmveto allow-once",
  expired: "existing grant has expired; run: llmveto allow-once",
  claim_failed: "existing grant could not be consumed; run: llmveto allow-once",
});

export interface EscapeGrant {
  readonly grant_id: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly rules: readonly string[];
  readonly reasons: readonly string[];
  readonly original_reason: string;
  readonly evidence_seq: number;
  readonly request_body_sha256: string;
  readonly source: "cli-allow-once";
  readonly confirmed: true;
}

export interface GrantScan {
  /** 未过期且形状合法的 grant，按文件名排序。 */
  readonly candidates: readonly EscapeGrant[];
  /** 目录中存在已过期（含刚过期）的合法 grant。 */
  readonly hasExpired: boolean;
}

export interface GrantTarget {
  readonly reason: string;
  readonly blockingRules: readonly string[];
}

export interface CreateGrantParams {
  readonly rules: readonly string[];
  readonly reasons: readonly string[];
  readonly originalReason: string;
  readonly evidenceSeq: number;
  readonly requestBodySha256: string;
  readonly ttlSeconds: number;
  readonly nowMs?: number;
}

/** 可逃生 reason：rule_hit:* 与 shape_partial_coverage（覆盖缺口命中）。 */
export function isEscapableReason(reason: string | undefined): boolean {
  if (reason === undefined) return false;
  return reason === "shape_partial_coverage" || isRuleHitReason(reason);
}

/** 由 reason 推导规则集合（规则集为空时用 rule_hit 的 rule_id 兜底）。 */
export function rulesForReason(reason: string, blockingRules: readonly string[]): readonly string[] {
  if (blockingRules.length > 0) return blockingRules;
  if (isRuleHitReason(reason)) return [reason.slice("rule_hit:".length)];
  return [];
}

/** 创建 grant：目录 0700、临时文件命名 <grant_id>.json.tmp（0600）→ rename 落成 <grant_id>.json。 */
export function createGrant(dir: string, p: CreateGrantParams): EscapeGrant {
  const nowMs = p.nowMs ?? Date.now();
  const grant: EscapeGrant = {
    grant_id: `esc-${randomUUID()}`,
    created_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + p.ttlSeconds * 1000).toISOString(),
    rules: [...p.rules],
    reasons: [...p.reasons],
    original_reason: p.originalReason,
    evidence_seq: p.evidenceSeq,
    request_body_sha256: p.requestBodySha256,
    source: "cli-allow-once",
    confirmed: true,
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* Windows / 非属主：mode 不强制（KNOWN-ISSUES） */ }
  const target = join(dir, `${grant.grant_id}.json`);
  const tmp = join(dir, `${grant.grant_id}.json.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(grant)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try { if (existsSync(tmp)) rmSync(tmp, { force: true }); } catch { /* best-effort 清理 */ }
    throw err;
  }
  return grant;
}

function isStringArray(v: unknown): v is readonly string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

const GRANT_STRING_FIELDS = ["grant_id", "created_at", "expires_at", "original_reason", "request_body_sha256"] as const;

function grantFieldsOk(g: Record<string, unknown>): boolean {
  return GRANT_STRING_FIELDS.every((key) => typeof g[key] === "string")
    && isStringArray(g.rules)
    && isStringArray(g.reasons)
    && typeof g.evidence_seq === "number"
    && g.source === "cli-allow-once"
    && g.confirmed === true;
}

function grantDatesOk(g: Record<string, unknown>): boolean {
  return !Number.isNaN(Date.parse(g.created_at as string)) && !Number.isNaN(Date.parse(g.expires_at as string));
}

function parseGrant(raw: string): EscapeGrant | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (typeof v !== "object" || v === null) return null;
  const g = v as Record<string, unknown>;
  if (!grantFieldsOk(g) || !grantDatesOk(g)) return null;
  return v as EscapeGrant;
}

function isGrantFile(name: string): boolean {
  return name.endsWith(".json") && !name.includes(".used.");
}

/** 扫描目录：只读 *.json（忽略 *.used*.json 与 *.tmp），损坏/非法文件静默跳过。 */
export function scanGrants(dir: string, nowMs: number): GrantScan {
  let names: string[];
  try { names = readdirSync(dir); } catch { return { candidates: [], hasExpired: false }; }
  const candidates: EscapeGrant[] = [];
  let hasExpired = false;
  for (const name of names.filter(isGrantFile).sort()) {
    let raw: string;
    try { raw = readFileSync(join(dir, name), "utf8"); } catch { continue; }
    const grant = parseGrant(raw);
    if (grant === null) continue;
    if (Date.parse(grant.expires_at) > nowMs) candidates.push(grant);
    else hasExpired = true;
  }
  return { candidates, hasExpired };
}

/** grant 是否覆盖本次阻断：rule_hit 覆盖全部阻断规则；shape 覆盖 reasons。 */
export function grantCovers(grant: EscapeGrant, target: GrantTarget): boolean {
  if (target.reason === "shape_partial_coverage") return grant.reasons.includes("shape_partial_coverage");
  if (!isRuleHitReason(target.reason)) return false;
  const needed = rulesForReason(target.reason, target.blockingRules);
  return needed.length > 0 && needed.every((rule) => grant.rules.includes(rule));
}

/** 选出覆盖本次阻断的 grant：expires_at 最小者，再按 grant_id 字典序。 */
export function pickGrant(candidates: readonly EscapeGrant[], target: GrantTarget): EscapeGrant | undefined {
  return candidates
    .filter((g) => grantCovers(g, target))
    .sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at) || a.grant_id.localeCompare(b.grant_id))[0];
}

export type ConsumeResult =
  | { readonly kind: "consumed"; readonly usedTarget: string }
  | { readonly kind: "no-match" }
  | { readonly kind: "claim_failed"; readonly code: string };

/**
 * 原子消费：rename 到每次尝试唯一的 `.used.*` 目标名；rename 是唯一裁决。
 * `ENOENT`（已被消费/消失）与 `EEXIST`（目标已存在，实际几乎不可能）→ 未匹配；
 * 其它错误（EPERM/EACCES/ENOSPC/EROFS/EIO/EXDEV 等）→ claim_failed。
 */
export function consumeGrant(dir: string, grant: EscapeGrant, nowMs: number): ConsumeResult {
  const src = join(dir, `${grant.grant_id}.json`);
  const usedTarget = join(dir, `${grant.grant_id}.used.${process.pid}.${randomBytes(6).toString("hex")}.${nowMs}.json`);
  try {
    renameSync(src, usedTarget);
    return { kind: "consumed", usedTarget };
  } catch (err) {
    const code = errorCodeOf(err);
    if (code === "ENOENT" || code === "EEXIST") return { kind: "no-match" };
    return { kind: "claim_failed", code };
  }
}

function errorCodeOf(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "UNKNOWN";
}
