// @no-test-required: 测试在 tests/e2e/tool-shape-audit.test.ts（audit 各子命令经 tests/e2e/effort-audit-cli.test.ts、tests/unit/cli/cli.test.ts 端到端覆盖）
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { computeCoverage, type CoverageEntry } from "../audit/coverage.ts";
import { exportDshToolShapes } from "../audit/dsh-session-export.ts";
import { probeEffort, type EffortProbeConfig, type EffortQuestion, type EffortSubmission } from "../audit/effort-probe.ts";
import { EFFORT_DEFAULT_ALPHA } from "../audit/effort-audit.ts";
import { evaluateToolShapeBaseline, samplesFromToolCalls, type ToolCallRecord } from "../audit/tool-shape-baseline.ts";
import { loadWatchList } from "../audit/watch-list.ts";
import { evidenceFile, globalWatchListPath } from "./context.ts";
import { readEvidenceSamples } from "./evidence-samples.ts";
import type { CliCtx, CliResult } from "./types.ts";

/**
 * `audit`：配置遗漏可见性。
 *
 * **这不是绕过检测**（delphi 需求评审三席一致否决了那个定位）。
 * 它只回答"你声明在用的 agent 中，哪些在窗口内没有网关流量"，
 * 典型用途是发现"忘了接入"或"升级后配置漂移"。
 * 需要可信遥测源的绕过检测见 issue #3。
 *
 * 退出码（设计 D-06）：0 正常；1 命令本身失败；2 检出 missing。
 */
/**
 * `audit` 子命令分发（抽成独立函数，避免给 cmdAudit 增加 CCN 分支）。
 * `tool-shape` = #21 warn-only 跨请求结构基线观察；无子命令 = 既有配置遗漏可见性。
 */
export function dispatchAudit(ctx: CliCtx, args: readonly string[]): CliResult | Promise<CliResult> {
  if (args[0] === "tool-shape") return cmdAuditToolShape(ctx, args);
  if (args[0] === "effort") return cmdAuditEffort(ctx, args);
  return cmdAudit(ctx);
}

const TOOL_SHAPE_USAGE =
  "usage: llmveto audit tool-shape <记录文件.json> | --from-dsh [--sessions-dir DIR | --dsh-home DIR] [--out FILE]\n" +
  "（JSON 数组：[{route, tool, arguments | fingerprint}, ...]；--from-dsh 离线读本机 DSH 会话，只导出脱敏指纹）\n";

/** 校验记录数组：每条需 route/tool 字符串，且 arguments 或 fingerprint 至少有一个字符串。 */
function parseToolShapeRecords(parsed: unknown): ToolCallRecord[] {
  if (!Array.isArray(parsed)) throw new Error("顶层必须是数组");
  for (const r of parsed) {
    if (typeof r !== "object" || r === null) throw new Error("每条记录必须是对象");
    const rec = r as Record<string, unknown>;
    if (typeof rec.route !== "string" || typeof rec.tool !== "string") throw new Error("route / tool 必须是字符串");
    if (typeof rec.arguments !== "string" && typeof rec.fingerprint !== "string") {
      throw new Error("arguments / fingerprint 至少须有一个字符串");
    }
  }
  return parsed as ToolCallRecord[];
}

/** 从文件读记录；失败抛错给 cmdAuditToolShape 转成 exit 1。 */
function readToolShapeFile(file: string): ToolCallRecord[] {
  return parseToolShapeRecords(JSON.parse(readFileSync(resolve(file), "utf8")) as unknown);
}

/** 组装 warn-only 观察报告（退出码恒 0）；header 用于标注真实语料来源。 */
function formatToolShapeResult(records: readonly ToolCallRecord[], header?: string): CliResult {
  const observations = evaluateToolShapeBaseline(samplesFromToolCalls(records));
  const lines = header === undefined ? [] : [header];
  if (observations.length === 0) {
    lines.push(`结构基线观察：0 条漂移（${records.length} 条工具调用记录）`);
    return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }
  lines.push(`结构基线观察：${observations.length} 条漂移（warn-only，不影响 verdict / action）`, "");
  for (const o of observations) {
    lines.push(`  ${o.route} / ${o.tool}: 基线 ${o.baseline.slice(0, 12)}×${o.baselineCount} → 漂移 ${o.observed.slice(0, 12)}×${o.observedCount}`);
  }
  lines.push("", "统计基线有误报可能；请结合外部证据复核，不要据此自动阻断。");
  return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

/** 按 flag 取参数值；未知 flag 报错由调用方处理。 */
function shapeFlag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** 导出脱敏结构记录（即使输入含明文 arguments，落盘也只保留 fingerprint）。 */
function writeSanitizedRecords(records: readonly ToolCallRecord[], outFile: string): void {
  const sanitized = samplesFromToolCalls(records).map((s) => ({ route: s.route, tool: s.tool, fingerprint: s.fingerprint }));
  writeFileSync(resolve(outFile), `${JSON.stringify(sanitized)}\n`, "utf8");
}

/**
 * #21 / #30：`audit tool-shape` —— 从工具调用记录或本机 DSH 会话离线回放跨请求结构基线。
 * 输入是 `{route, tool, arguments}` 或 `{route, tool, fingerprint}` 数组；
 * `--from-dsh` 从 `$DSH_HOME/sessions` 只读导出脱敏指纹，不触碰流量路径。
 * **只输出观察项**：不改 verdict / action_taken，退出码恒 0（warn 不阻断）——
 * 即使检出漂移也是 0，因为统计基线天然有误报，先积累证据再校准。
 */
function cmdAuditToolShape(ctx: CliCtx, args: readonly string[]): CliResult {
  const fromDsh = args.includes("--from-dsh");
  const out = shapeFlag(args, "--out");
  const sessionsDir = shapeFlag(args, "--sessions-dir");
  const dshHome = shapeFlag(args, "--dsh-home") ?? ctx.env?.DSH_HOME;
  let records: readonly ToolCallRecord[];
  let header: string | undefined;
  try {
    if (fromDsh) {
      const exported = exportDshToolShapes({ sessionsDir, dshHome });
      records = exported.records;
      header = `DSH 会话离线导出：${exported.files.length} 个会话文件，${records.length} 条工具调用（脱敏结构指纹，无明文）`;
    } else {
      const file = args[1];
      if (file === undefined || file.startsWith("--")) return { exitCode: 1, stdout: "", stderr: TOOL_SHAPE_USAGE };
      records = readToolShapeFile(file);
    }
    if (out !== undefined) writeSanitizedRecords(records, out);
  } catch (e) {
    return { exitCode: 1, stdout: "", stderr: `读取工具调用记录失败：${(e as Error).message}\n` };
  }
  return formatToolShapeResult(records, header);
}

/**
 * #22：`llmveto audit effort <baseUrl> --model M --paid P --control C --questions F [--max-pairs N]`
 *
 * opt-in 主动探测：SWAP 成对交换性检验 + 序贯 e-process。默认不运行（用户显式调用才触发）。
 * **探测会暴露网关存在**——可能被自适应规避（AC-1.b）利用，见 KNOWN-ISSUES。
 * 退出码恒 0：这是观察/认证报告，不阻断流量。
 */
interface EffortCliArgs {
  readonly baseUrl: string;
  readonly model: string;
  readonly paidEffort: string;
  readonly controlEffort: string;
  readonly questionsFile: string;
  readonly maxPairs: number;
}

/** 从位置参数 + flag 解析出审计配置；缺任一必填项返回 null（调用方给 usage）。 */
function parseEffortArgs(args: readonly string[]): EffortCliArgs | null {
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const baseUrl = args[1];
  const model = flag("--model");
  const paidEffort = flag("--paid");
  const controlEffort = flag("--control");
  const questionsFile = flag("--questions");
  if (baseUrl === undefined || model === undefined || paidEffort === undefined || controlEffort === undefined || questionsFile === undefined) {
    return null;
  }
  return { baseUrl, model, paidEffort, controlEffort, questionsFile, maxPairs: Number(flag("--max-pairs") ?? "20") };
}

/** 读取探测题文件；失败返回错误消息（调用方转成 exit 1）。 */
function readEffortQuestions(file: string): { questions?: EffortQuestion[]; error?: string } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
    if (!Array.isArray(parsed)) return { error: "顶层必须是数组" };
    return { questions: parsed as EffortQuestion[] };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** 单次真实 HTTP 提交：POST /v1/chat/completions，只看响应全文是否命中答案，不读 usage。 */
async function postEffortCompletion(
  baseUrl: string,
  model: string,
  apiKey: string,
  effort: string,
  question: string,
): Promise<string> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, reasoning_effort: effort, messages: [{ role: "user", content: question }] }),
    });
    return await res.text();
  } catch (err) {
    throw new Error(`effort probe request failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** 真实 HTTP 提交闭包：网络错误经 postEffortCompletion 套上上下文后抛出。 */
function makeEffortSubmit(baseUrl: string, model: string, apiKey: string): (effort: string, question: string) => Promise<EffortSubmission> {
  return async (effort, question) => ({ text: await postEffortCompletion(baseUrl, model, apiKey, effort, question) });
}

/** 审计结果的可读报告；退出码恒 0（观察，不阻断）。 */
function formatEffortResult(result: Awaited<ReturnType<typeof probeEffort>>, maxPairs: number): CliResult {
  const lines = [
    `推理努力审计（SWAP）：${result.verdict}`,
    `  effort 兑现认证：${result.certified ? "是" : "否"}`,
    `  累积 e-value：${result.eValue.toFixed(2)}（阈值 ${(1 / EFFORT_DEFAULT_ALPHA).toFixed(0)}，误认证上界 ${(EFFORT_DEFAULT_ALPHA * 100).toFixed(0)}%）`,
    `  探测对数：${result.pairsUsed} / ${maxPairs}`,
    `  control 正确率：${(result.controlCorrectRate * 100).toFixed(0)}%`,
    "",
    "注意：主动探测会暴露网关存在，可能被自适应规避利用；请结合外部证据复核。",
  ];
  return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

async function cmdAuditEffort(ctx: CliCtx, args: readonly string[]): Promise<CliResult> {
  const parsed = parseEffortArgs(args);
  if (parsed === null) {
    return { exitCode: 1, stdout: "", stderr: "usage: llmveto audit effort <baseUrl> --model M --paid P --control C --questions F.json [--max-pairs N]\n" };
  }
  const { questions, error } = readEffortQuestions(parsed.questionsFile);
  if (questions === undefined) return { exitCode: 1, stdout: "", stderr: `读取探测题失败：${error ?? "(unknown)"}\n` };
  const env = ctx.env ?? (process.env as Record<string, string | undefined>);
  const submit = makeEffortSubmit(parsed.baseUrl, parsed.model, env.OPENAI_API_KEY ?? "");
  const config: EffortProbeConfig = {
    model: parsed.model,
    paidEffort: parsed.paidEffort,
    controlEffort: parsed.controlEffort,
    maxPairs: parsed.maxPairs,
  };
  const result = await probeEffort(config, submit, questions);
  return formatEffortResult(result, parsed.maxPairs);
}

function cmdAudit(ctx: CliCtx): CliResult {
  const list = loadWatchList(globalWatchListPath());
  if (list.status !== "ok") return auditNoDataResult(list);
  return auditReportResult(ctx, list);
}

/** 清单不可用时的三种输出（absent/empty 是 exit 0，invalid 是 exit 1）。 */
function auditNoDataResult(list: { readonly status: string; readonly error?: string }): CliResult {
  const path = globalWatchListPath();
  if (list.status === "absent") {
    return {
      exitCode: 0,
      stdout: `未启用：${path} 不存在\n声明你在这台机器上使用的 agent 即可启用，例如：\n  {"schema_version":1,"agents":["claude-code","codex"]}\n`,
      stderr: "",
    };
  }
  if (list.status === "empty") return { exitCode: 0, stdout: `清单为空：${path} 的 agents 数组没有条目\n`, stderr: "" };
  return { exitCode: 1, stdout: "", stderr: `清单无法解析：${list.error ?? "(unknown)"}\n` };
}

/** 有清单时：对比 evidence 并输出三态报告。 */
function auditReportResult(ctx: CliCtx, list: { readonly agents: readonly string[]; readonly windowDays: number }): CliResult {
  const r = computeCoverage(list.agents, readEvidenceSamples(evidenceFile(ctx)), { now: Date.now(), windowDays: list.windowDays });
  const lines = [`watched: ${list.agents.length} agents, window: ${list.windowDays} days`, ""];
  for (const e of r.entries) lines.push(formatCoverageLine(e));
  lines.push("", `known clients in evidence: ${r.knownClients.length === 0 ? "(none)" : r.knownClients.join(", ")}`);
  // missing 用 2 而不是 1：1 的通用语义是"工具出错"，两者不能混
  return { exitCode: r.hasMissing ? 2 : 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

/** 单行的展示形态；`stale` 附"早于窗口"提示，`missing` 是最需要行动的那类。 */
/** agent 名在覆盖表里的列宽（对齐用；超出则自然撑开，不截断）。 */
const AGENT_COLUMN_WIDTH = 14;

function formatCoverageLine(e: CoverageEntry): string {
  const pad = e.agent.padEnd(AGENT_COLUMN_WIDTH);
  if (e.state === "active") return `  active   ${pad}${e.count} requests, last ${e.lastSeen ?? "?"}`;
  if (e.state === "stale") return `  stale    ${pad}0 requests in window, last ${e.lastSeen ?? "?"}  (older than window)`;
  return `  missing  ${pad}0 requests — declared but never seen`;
}
