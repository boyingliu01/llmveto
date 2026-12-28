// @no-test-required: tests/unit/cli/allow-once.test.ts 与 tests/e2e/allow-once.test.ts
/**
 * REQ-ESC-005：`llmveto allow-once` —— 人在本机终端确认后签发一次性逃生授权。
 *
 * 安全约束（不要为了"方便"放宽）：
 *   - 只能在交互式终端（stdin/stdout 都是 TTY）且 CI != 1/true 时运行；
 *   - 必须精确输入 `yes`；
 *   - 只读当前 evidence.jsonl，只针对一条 blocked_before_forward 记录；
 *   - 不提供 HTTP/header/环境变量/配置文件的创建通道。
 */
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createInterface as createPromptInterface } from "node:readline/promises";
import { isBlockingFinding } from "../policy/engine.ts";
import { REGISTRY } from "../gateway/registry.ts";
import { createGrant, GRANT_DIR_NAME, isEscapableReason, type EscapeGrant } from "../gateway/escape-grants.ts";
import { evidenceFile, stateDir } from "./context.ts";
import type { CliCtx, CliResult } from "./types.ts";

const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 1800;
const RULE_HIT_PREFIX = "rule_hit:";

interface AllowOnceArgs {
  readonly ttlSeconds: number;
  readonly seq?: number;
}

interface EvidenceLine {
  readonly seq: number;
  readonly ts: string;
  readonly action_taken: string;
  readonly reason?: string;
  readonly request_body_sha256: string;
  readonly findings: readonly { readonly checker: string; readonly threat: string; readonly verdict: string; readonly rule_id?: string }[];
}

function fail(message: string): CliResult {
  return { exitCode: 1, stdout: "", stderr: `${message}\n` };
}

const ALLOW_ONCE_FLAGS = ["--ttl", "--seq"] as const;
type AllowOnceFlag = (typeof ALLOW_ONCE_FLAGS)[number];

/** 解析 `--ttl <1..1800>`（默认 300）与 `--seq <n>`；支持 `--flag value` 与 `--flag=value`。 */
export function parseAllowOnceArgs(args: readonly string[]): AllowOnceArgs | { readonly error: string } {
  const raws: Partial<Record<AllowOnceFlag, string>> = {};
  for (let i = 0; i < args.length;) {
    const got = readFlagArg(args, i);
    if (got === null) return { error: `unknown argument: ${args[i]}` };
    if ("error" in got) return got;
    raws[got.flag] = got.value;
    i += got.step;
  }
  return finishAllowOnceArgs(raws["--ttl"], raws["--seq"]);
}

type FlagRead = { readonly flag: AllowOnceFlag; readonly value: string; readonly step: number } | { readonly error: string };

function readFlagArg(args: readonly string[], index: number): FlagRead | null {
  const arg = args[index]!;
  for (const flag of ALLOW_ONCE_FLAGS) {
    if (arg === flag) {
      const next = args[index + 1];
      return next === undefined ? { error: `${flag} requires a value` } : { flag, value: next, step: 2 };
    }
    if (arg.startsWith(`${flag}=`)) return { flag, value: arg.slice(flag.length + 1), step: 1 };
  }
  return null;
}

function finishAllowOnceArgs(ttlRaw: string | undefined, seqRaw: string | undefined): AllowOnceArgs | { readonly error: string } {
  const ttl = parseBoundedInt(ttlRaw, DEFAULT_TTL_SECONDS, 1, MAX_TTL_SECONDS, "--ttl");
  if (typeof ttl === "object") return ttl;
  if (seqRaw === undefined) return { ttlSeconds: ttl };
  const seq = parseBoundedInt(seqRaw, 0, 1, Number.MAX_SAFE_INTEGER, "--seq");
  return typeof seq === "object" ? seq : { ttlSeconds: ttl, seq };
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number, flag: string): number | { readonly error: string } {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    return { error: `${flag} must be an integer in ${min}..${max}` };
  }
  return n;
}

function parseEvidenceLine(line: string): EvidenceLine | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  if (typeof r.seq !== "number" || typeof r.ts !== "string" || typeof r.action_taken !== "string" || typeof r.request_body_sha256 !== "string") return null;
  if (!Array.isArray(r.findings)) return null;
  return v as EvidenceLine;
}

/**
 * 逐行流式读取当前 evidence.jsonl（损坏行跳过）：`--seq` 精确定位，否则取最后一条
 * blocked_before_forward。返回的候选仍可能是不可逃生 reason，由调用方拒绝。
 */
export async function findBlockedRecord(path: string, seq: number | undefined): Promise<EvidenceLine | null> {
  if (!existsSync(path)) return null;
  const input = createReadStream(path, { encoding: "utf8" });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let lastBlocked: EvidenceLine | null = null;
  let matched: EvidenceLine | null = null;
  try {
    for await (const line of rl) {
      if (line.length === 0) continue;
      const record = parseEvidenceLine(line);
      if (record === null) continue;
      if (seq !== undefined) {
        if (record.seq === seq) { matched = record; break; }
        continue;
      }
      if (record.action_taken === "blocked_before_forward") lastBlocked = record;
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return seq === undefined ? lastBlocked : matched;
}

/** 该阻断记录里全部阻断 findings（排除 warn-only 规则），顺序与 findings 一致。 */
function blockingFindingsOf(record: EvidenceLine): readonly { readonly checker: string; readonly ruleId: string }[] {
  const out: { readonly checker: string; readonly ruleId: string }[] = [];
  for (const f of record.findings) {
    if (f.verdict !== "finding" || typeof f.rule_id !== "string") continue;
    const spec = REGISTRY.find((c) => c.id === f.checker);
    const blocks = isBlockingFinding(
      { checkerId: f.checker, safetyClass: spec?.safetyClass ?? false },
      { checker: f.checker, threat: f.threat, verdict: "finding", rule_id: f.rule_id },
      { acceptedRules: [] },
    );
    if (blocks) out.push({ checker: f.checker, ruleId: f.rule_id });
  }
  return out;
}

/** 从该阻断记录的 findings 推导"全部阻断规则"（去重保序，排除 warn-only 规则）。 */
export function blockingRulesOf(record: EvidenceLine): readonly string[] {
  const rules: string[] = [];
  for (const f of blockingFindingsOf(record)) {
    if (!rules.includes(f.ruleId)) rules.push(f.ruleId);
  }
  return rules;
}

/** 供用户核对的证据摘要：seq/ts/reason/request_body_sha256/rules/findings。 */
function summaryOf(record: EvidenceLine, reason: string, rules: readonly string[]): string {
  const findings = blockingFindingsOf(record);
  const reasons = reason === "shape_partial_coverage" ? ["shape_partial_coverage"] : [];
  return [
    `seq: ${record.seq}`,
    `ts: ${record.ts}`,
    `reason: ${reason}`,
    `request_body_sha256: ${record.request_body_sha256}`,
    `rules: ${rules.length === 0 ? "(none)" : rules.join(", ")}`,
    `reasons: ${reasons.length === 0 ? "(none)" : reasons.join(", ")}`,
    `findings: ${findings.length === 0 ? "(none)" : findings.map((f) => `${f.checker}/${f.ruleId}`).join(", ")}`,
  ].join("\n") + "\n";
}

function grantRulesFor(reason: string, record: EvidenceLine): readonly string[] {
  if (reason === "shape_partial_coverage") return [];
  const rules = blockingRulesOf(record);
  if (rules.length > 0) return rules;
  // 证据里没有可推导的阻断规则（例如旧记录/无 findings）：兜底取 reason 自带的 rule_id。
  return reason.startsWith(RULE_HIT_PREFIX) ? [reason.slice(RULE_HIT_PREFIX.length)] : [];
}

function promptText(p: { readonly reason: string; readonly seq: number; readonly rules: readonly string[]; readonly ttlSeconds: number; readonly summary: string }): string {
  const rules = p.rules.length === 0 ? "none" : p.rules.join(", ");
  return `${p.summary}Allow ONE request matching ${p.reason} (evidence seq=${p.seq}, rules: ${rules}) for ${p.ttlSeconds}s? Type yes to confirm: `;
}

async function promptOnTty(prompt: string): Promise<boolean> {
  const rl = createPromptInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(prompt)) === "yes";
  } finally {
    rl.close();
  }
}

function isTty(ctx: CliCtx): boolean {
  return ctx.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
}

function isCi(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.CI === "1" || env.CI === "true";
}

function grantReport(grant: EscapeGrant): string {
  return [
    `grant_id: ${grant.grant_id}`,
    `expires_at: ${grant.expires_at}`,
    `rules: ${grant.rules.length === 0 ? "none" : grant.rules.join(", ")}`,
    `reasons: ${grant.reasons.join(", ")}`,
  ].join("\n") + "\n";
}

type EscapeCandidate =
  | { readonly ok: true; readonly record: EvidenceLine; readonly reason: string }
  | { readonly ok: false; readonly error: string };

function candidateOf(record: EvidenceLine | null, seq: number | undefined): EscapeCandidate {
  if (record === null) {
    return {
      ok: false,
      error: seq === undefined
        ? "no blocked_before_forward record found in the current evidence file"
        : `no evidence record with seq=${seq} in the current evidence file`,
    };
  }
  if (record.action_taken !== "blocked_before_forward") {
    return { ok: false, error: `evidence seq=${record.seq} is not a blocked_before_forward record (action_taken=${record.action_taken})` };
  }
  const reason = record.reason;
  if (reason === undefined || !isEscapableReason(reason)) {
    return { ok: false, error: `evidence seq=${record.seq} is not escapable (reason=${reason ?? "none"})` };
  }
  return { ok: true, record, reason };
}

export async function cmdAllowOnce(ctx: CliCtx, args: readonly string[]): Promise<CliResult> {
  const parsed = parseAllowOnceArgs(args);
  if ("error" in parsed) return fail(parsed.error);
  const env = ctx.env ?? process.env;
  if (!isTty(ctx)) return fail("allow-once requires an interactive terminal (stdin and stdout must be TTYs)");
  if (isCi(env)) return fail("allow-once is disabled when CI=1 or CI=true");
  const record = await findBlockedRecord(evidenceFile(ctx), parsed.seq);
  const candidate = candidateOf(record, parsed.seq);
  if (!candidate.ok) return fail(candidate.error);
  const { record: blocked, reason } = candidate;
  const rules = grantRulesFor(reason, blocked);
  const summary = summaryOf(blocked, reason, rules);
  const prompt = promptText({ reason, seq: blocked.seq, rules, ttlSeconds: parsed.ttlSeconds, summary });
  const confirm = ctx.confirm ?? promptOnTty;
  if (!(await confirm(prompt))) return fail("confirmation was not exactly 'yes'; no grant created");
  const grant = createGrant(join(stateDir(ctx), GRANT_DIR_NAME), {
    rules,
    reasons: reason === "shape_partial_coverage" ? ["shape_partial_coverage"] : [],
    originalReason: reason,
    evidenceSeq: blocked.seq,
    requestBodySha256: blocked.request_body_sha256,
    ttlSeconds: parsed.ttlSeconds,
  });
  return { exitCode: 0, stdout: `${summary}${grantReport(grant)}next matching request will be allowed once\n`, stderr: "" };
}
