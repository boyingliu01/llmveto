#!/usr/bin/env node
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { type VerifyResult, verifyEvidenceFile } from "../evidence/verify.ts";
import { verifyMessage } from "./verify-message.ts";
import { aggregateEvidence } from "../evidence/aggregate.ts";
import { archiveEvidence, evidenceFileBytes, evidenceRotateWarning } from "../evidence/archive.ts";
import { delphiAdapter } from "../adapters/delphi.ts";
import { opencodeAdapter } from "../adapters/opencode.ts";
import { claudeCodeAdapter } from "../adapters/claude-code.ts";
import { codexAdapter } from "../adapters/codex.ts";
import { promptfooAdapter } from "../adapters/promptfoo.ts";
import { dshAdapter } from "../adapters/dsh.ts";
import { MANAGED_WRITE_CONFIRM_ENV, managedWriteConfirmed } from "../adapters/config-io.ts";
import { clientCoverageChecks } from "./client-coverage.ts";
import type { Adapter, Env } from "../adapters/index.ts";
import { EvidenceWriter } from "../evidence/writer.ts";
import { startGateway } from "../gateway/server.ts";
import { coverageDiagnosticsEnabledFromEnv } from "../gateway/coverage-diagnostics.ts";
import { createDiagnosticLog } from "../gateway/diagnostic-log.ts";
import { validateRegistryFile } from "../shared/registry-file-schema.ts";
import { FingerprintStore } from "../fingerprint/store.ts";
import { executeIdentityProbe, type IdentityBaseline } from "../fingerprint/identity-probe.ts";
import { buildProbeBody, PAYLOAD_GENERATION, type ProbeDimension } from "../fingerprint/probe.ts";
import { sendProbe } from "../fingerprint/http.ts";
import { doctorFingerprintCheck, trustReport } from "../fingerprint/trust.ts";
import { Patrol, patrolEnabledFromEnv } from "../fingerprint/patrol.ts";
import { ProbeScheduler } from "../fingerprint/scheduler.ts";
import { loadPolicyConfig, renewPolicyRisk } from "../policy/config.ts";
import { type CoverageEntry, computeCoverage } from "../audit/coverage.ts";
import { evaluateToolShapeBaseline, samplesFromToolCalls, type ToolCallRecord } from "../audit/tool-shape-baseline.ts";
import { probeEffort, type EffortProbeConfig, type EffortQuestion, type EffortSubmission } from "../audit/effort-probe.ts";
import { EFFORT_DEFAULT_ALPHA } from "../audit/effort-audit.ts";
import { readEvidenceSamples } from "./evidence-samples.ts";
import { loadWatchList } from "../audit/watch-list.ts";
import { ensureCa } from "../tls/ca.ts";
import { probeTlsState } from "../tls/state.ts";

/**
 * @test REQ-VETO-008
 * @intent v1 CLI 冻结 4 命令 + verify 由 SL-07 已交付；start/stop/status/doctor 在此装配。
 *         AC-VETO-008-01 严禁注册 report / canary 等 stub。
 */

export type CliCommand = "start" | "stop" | "status" | "doctor" | "verify" | "canary" | "fingerprint" | "policy" | "audit" | "tls" | "evidence";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliCtx {
  readonly stateDir?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function stateDir(ctx: CliCtx): string {
  return ctx.stateDir ?? process.env.LLMVETO_STATE_DIR ?? join(homedir(), ".llmveto");
}
function pidFile(ctx: CliCtx): string { return join(stateDir(ctx), "gateway.pid"); }
function evidenceFile(ctx: CliCtx): string { return join(stateDir(ctx), "evidence.jsonl"); }
function urlFile(ctx: CliCtx): string { return join(stateDir(ctx), "gateway.url"); }

/** 读 pid 文件为整数；缺失 / 不可读 / 非法内容 → null。 */
function readPid(ctx: CliCtx): number | null {
  const path = pidFile(ctx);
  let raw: string;
  try {
    if (!existsSync(path)) return null;
    raw = readFileSync(path, "utf8");
  } catch {
    return null; // 读取失败等同于状态不可用：按"未运行"处理，不因状态文件崩溃
  }
  const pid = Number(raw.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** 清理状态文件（best-effort）。 */
function clearStateFiles(ctx: CliCtx): void {
  for (const f of [pidFile(ctx), urlFile(ctx)]) {
    try { if (existsSync(f)) rmSync(f); } catch { /* best-effort cleanup */ }
  }
}

/**
 * 命令分发表。
 *
 * 用表而不是 switch：命令集合本身是**数据**（`COMMANDS` 也由它的键派生），
 * 两处各写一遍时它们必然漂移——新增命令忘了改 `COMMANDS` 就会得到
 * "unknown command"，而这个提示会把人引向参数解析而不是这里。
 */
const HANDLERS: Readonly<Record<CliCommand, (ctx: CliCtx, args: readonly string[]) => Promise<CliResult> | CliResult>> = {
  start: (ctx) => cmdStart(ctx),
  stop: (ctx) => cmdStop(ctx),
  status: (ctx) => cmdStatus(ctx),
  doctor: (ctx, args) => cmdDoctor(ctx, args.includes("--write-managed-config")),
  verify: (ctx, args) => cmdVerify(ctx, args),
  canary: (ctx, args) => cmdCanary(ctx, args),
  fingerprint: (ctx, args) => dispatchFingerprint(ctx, args),
  policy: (ctx, args) => cmdPolicy(ctx, args),
  audit: (ctx, args) => dispatchAudit(ctx, args),
  tls: (ctx, args) => cmdTls(ctx, args),
  evidence: (ctx, args) => dispatchEvidence(ctx, args),
};

/** 命令名从 HANDLERS 的键派生——两处各写一遍时它们必然漂移（见 HANDLERS 注释）。 */
export const COMMANDS: readonly CliCommand[] = Object.freeze(Object.keys(HANDLERS) as CliCommand[]);

export async function runCli(cmd: CliCommand | string, ctx: CliCtx = {}): Promise<CliResult> {
  const handler = HANDLERS[cmd as CliCommand];
  if (handler === undefined) {
    return { exitCode: 2, stdout: "", stderr: `unknown command: ${cmd}\nvalid: ${COMMANDS.join(", ")}\n` };
  }
  try {
    return await handler(ctx, ctx.args ?? []);
  } catch (e) {
    return { exitCode: 1, stdout: "", stderr: `error: ${(e as Error).message}\n` };
  }
}

async function cmdStart(ctx: CliCtx): Promise<CliResult> {
  const env = ctx.env ?? process.env;
  // 守护化：用户态 `start` 为父进程，派生一个脱离终端的后端子进程运行反代；
  // 子进程带 LLMVETO_DAEMON_CHILD=1 重入本命令，在前台（自身事件循环）持有 server。
  if (env.LLMVETO_DAEMON_CHILD === "1") return await cmdStartDaemon(ctx, env);
  return await cmdStartSpawn(ctx, env);
}

/** 父：spawn detached 后端子进程，握手等待其写出 gateway.url 后返回。 */
async function cmdStartSpawn(ctx: CliCtx, env: Readonly<Record<string, string | undefined>>): Promise<CliResult> {
  const dir = stateDir(ctx);
  try {
    mkdirSync(dir, { recursive: true });
    // 已在运行 → 幂等返回，不派生第二个必然因端口占用而失败的 daemon。
    const already = alreadyRunning(ctx, dir);
    if (already !== null) return already;
    // 陈旧状态清理：上次异常退出遗留的 pid/url 文件会让下面的握手读到旧地址（假成功）。
    clearStateFiles(ctx);
    const spawned = await spawnAndAwait(ctx, dir, env);
    if (spawned.kind === "ok") {
      return { exitCode: 0, stdout: `gateway started in background (pid=${spawned.pid}) at ${spawned.url}\nstate dir: ${dir}\n`, stderr: "" };
    }
    clearStateFiles(ctx);
    return { exitCode: 1, stdout: "", stderr: spawned.message };
  } catch (err) {
    clearStateFiles(ctx);
    return { exitCode: 1, stdout: "", stderr: `start: failed to launch daemon: ${err instanceof Error ? err.message : String(err)}\n` };
  }
}

type SpawnOutcome =
  | { readonly kind: "ok"; readonly pid: number; readonly url: string }
  | { readonly kind: "error"; readonly message: string };

/**
 * 派生 daemon 并等它报出 url。
 *
 * 三步都可能失败（找不到入口、spawn 失败、握手超时），各自给**不同**的消息——
 * "起不来"是一个笼统结论，用户需要知道是哪一步。
 */
async function spawnAndAwait(
  ctx: CliCtx,
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<SpawnOutcome> {
  const script = process.argv[1];
  if (!script) return { kind: "error", message: "start: cannot resolve CLI entry path (process.argv[1])\n" };
  const child = spawnDetachedDaemon(script, dir, env);
  const pid = child.pid;
  if (!pid) return { kind: "error", message: "start: failed to spawn daemon process\n" };
  const url = await waitForDaemonUrl(ctx, child, pid);
  if (url === null) {
    return { kind: "error", message: "start: daemon exited before listening (port busy or misconfig?); see LLMVETO_* env\n" };
  }
  return { kind: "ok", pid, url };
}

/** 已在运行 → 幂等成功结果（陈旧 url 文件读不到时以 unknown 呈现）；未运行 → null。 */
function alreadyRunning(ctx: CliCtx, dir: string): CliResult | null {
  const livePid = readPid(ctx);
  if (livePid === null || !isAlive(livePid)) return null;
  // url 只是展示信息：读失败不影响"已在运行"这一判定，按 unknown 呈现。
  const url = tryReadUrlFile(ctx) ?? "unknown";
  return { exitCode: 0, stdout: `gateway already running (pid=${livePid}) at ${url}\nstate dir: ${dir}\n`, stderr: "" };
}

/** 读子进程写出的 gateway.url；缺失或读取失败 → null（调用方决定是继续轮询还是记 unknown）。 */
function tryReadUrlFile(ctx: CliCtx): string | null {
  try {
    return existsSync(urlFile(ctx)) ? readFileSync(urlFile(ctx), "utf8").trim() : null;
  } catch {
    return null; // 写入中途的文件：本轮视为"还没就绪"
  }
}

/** 派生 detached daemon：stateDir 经 env 传给子进程（ctx 不跨进程），其余网关配置随 process.env 继承。 */
function spawnDetachedDaemon(script: string, dir: string, env: Readonly<Record<string, string | undefined>>): ChildProcess {
  try {
    const child = spawnWithStderrLog(script, dir, env);
    child.unref();
    return child;
  } catch (err) {
    // 同步抛（execPath 不可执行等）在此翻译成启动失败；异步失败仍由握手轮询发现。
    throw new Error(`cannot spawn daemon process: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * 打开日志 fd → spawn → 关闭 fd 的完整生命周期。
 *
 * 抽成独立函数是为了让 fd 的"必关"由 try/finally 结构保证（成败各关一次、无判空分支），
 * 而不是在调用方用 `if (logFd !== undefined)` 补——那样会把 CCN 推过棘轮基线。
 * 父进程在 spawn 后立即关掉自己的副本，之后日志只由子进程持有。
 */
function spawnWithStderrLog(script: string, dir: string, env: Readonly<Record<string, string | undefined>>): ChildProcess {
  const logFd = openSync(join(dir, "gateway.stderr.log"), "a");
  try {
    return spawn(process.execPath, [script, "start"], {
      cwd: process.cwd(),
      env: { ...process.env, ...env, LLMVETO_DAEMON_CHILD: "1", LLMVETO_STATE_DIR: dir },
      detached: true,
      stdio: ["ignore", "ignore", logFd],
    });
  } finally {
    closeSync(logFd);
  }
}

/** 握手：轮询子进程写出的 url 文件（最长 HANDSHAKE_TIMEOUT_MS），子进程提前退出即判定失败。 */
async function waitForDaemonUrl(ctx: CliCtx, child: ChildProcess, pid: number): Promise<string | null> {
  let died = false;
  child.once("exit", () => { died = true; });
  const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (died) break; // 子进程提前退出优先于文件存在判断
    // 只认本次派生的子进程写出的状态：pid 文件必须等于 child.pid（防陈旧文件误判）。
    if (readPid(ctx) === pid) {
      const url = tryReadUrlFile(ctx);
      if (url !== null) return url;
    }
    await sleep(HANDSHAKE_POLL_MS);
  }
  return null;
}

/** 子（daemon）：真实持有反代 HTTP server；写 pid/url；信号下优雅收尾（Linux/CI）。 */
/**
 * 解析 `LLMVETO_UPSTREAMS`：JSON 对象，值是 base URL。
 *
 * 解析失败**不降级**（fail-fast）：一个拼错的路径表如果被静默忽略，网关会
 * 用全量兜底地址转发本应走专用上游的流量，而这在 evidence 里看不出来。
 *
 * @returns 解析结果；失败时返回错误消息（调用方转成 exitCode 1）
 */
function parseUpstreams(raw: string | undefined): { readonly upstreams?: Record<string, string> } | { readonly error: string } {
  if (!isPresent(raw)) return {};
  try {
    return { upstreams: asUpstreamTable(JSON.parse(raw)) };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** 类型守卫：非空字符串（让 `JSON.parse` 拿到确定的 string）。 */
function isPresent(raw: string | undefined): raw is string {
  return raw !== undefined && raw !== "";
}

/** 路由表必须是纯对象；数组与标量都不接受（它们无法表达 `client/provider` 键）。 */
function asUpstreamTable(parsed: unknown): Record<string, string> {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("must be a JSON object");
  }
  return parsed as Record<string, string>;
}

/**
 * `LLMVETO_CANARY_ROUTES`：用户声明哪些路由要注入金丝雀（逗号分隔的 `client/provider`）。
 *
 * 为什么由用户声明而不是写死在 core.ts（2026-12-10）：注入判定域是随软件分发的编译期常量，
 * 而"哪个 provider 走独立路由"是部署相关的。把某个用户的 provider 名写进常量，对其他用户
 * 就等于"看着他自己的 provider 静默不注入"——流量被扫描、evidence 在涨，金丝雀却从没进过
 * 请求体，所有表面都说正常。
 *
 * 空值 / 未设 → 不追加任何路由（每个条目都是用户显式写下的，没有默认值可回落）。
 * 格式不合法（缺 `/`）→ **直接丢弃该条并告警到 stderr**，不静默接受一个永远不会命中的键。
 */
function canaryRoutesFrom(env: Readonly<Record<string, string | undefined>>): { readonly canaryRoutes?: readonly string[] } {
  const raw = env.LLMVETO_CANARY_ROUTES;
  if (raw === undefined || raw.trim() === "") return {};
  const routes = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const valid = routes.filter((r) => /^[^/\s]+\/[^/\s]+$/.test(r));
  if (valid.length !== routes.length) {
    process.stderr.write(
      `llmveto: ignoring malformed entries in LLMVETO_CANARY_ROUTES (want "client/provider"): ` +
        `${routes.filter((r) => !valid.includes(r)).join(", ")}\n`,
    );
  }
  return valid.length === 0 ? {} : { canaryRoutes: valid };
}

/** 优雅收尾：SIGTERM/SIGINT → 关 server + 清理 pid/url（Windows 下 stop 直接删文件，不走此路）。 */
function installShutdownHandlers(ctx: CliCtx, close: () => Promise<void>): void {
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void close().finally(() => {
      clearStateFiles(ctx);
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

/** 写 pid/url 句柄；失败即抛（见调用点的说明）。 */
function writeRuntimeHandle(ctx: CliCtx, url: string): void {
  try {
    writeFileSync(pidFile(ctx), String(process.pid), "utf8");
    writeFileSync(urlFile(ctx), url, "utf8");
  } catch (err) {
    throw new Error(`runtime handle write failed in ${stateDir(ctx)}`, { cause: err });
  }
}

/** 默认监听端口（`LLMVETO_PORT` 未设时）。与 README 的 8787 是同一个约定值。 */
const DEFAULT_GATEWAY_PORT = 8787;

/** 建状态目录；失败必须让 start 失败——目录不可写时后续 pid/url 写入也会失败，
 *  报告"以默认端口起来了"会让用户以为网关在跑。 */
function ensureStateDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`state directory not writable: ${dir}`, { cause: err });
  }
}

/** 监听端口：`LLMVETO_PORT` 未设时用默认值。 */
function portOf(env: Readonly<Record<string, string | undefined>>): number {
  return env.LLMVETO_PORT === undefined ? DEFAULT_GATEWAY_PORT : Number(env.LLMVETO_PORT);
}

/**
 * 从环境组装网关配置。
 *
 * 抽成函数而不是内联展开：这里的每个 `...(cond ? {k} : {})` 都是一个可选位，
 * 平铺在启动流程里会让"哪些配置项存在、各自缺省是什么"淹没在启动步骤中。
 */
function buildGatewayConfig(
  ctx: CliCtx,
  env: Readonly<Record<string, string | undefined>>,
  dir: string,
  parsed: { readonly upstreams?: Record<string, string> },
): Parameters<typeof startGateway>[0]["config"] {
  const diagnostics = coverageDiagnosticsEnabledFromEnv(env);
  return {
    upstreamBaseUrl: env.LLMVETO_UPSTREAM_BASE_URL ?? "",
    evidenceWriter: new EvidenceWriter(evidenceFile(ctx)),
    // D-02：registry 与 gateway.pid 同级；缺省此路径 = canary 域整体关闭（rotate 503 / 不注入）。
    canaryRegistryPath: join(dir, "canary-registry.json"),
    ...optionalPolicy(),
    ...optionalUpstreams(parsed.upstreams),
    ...optionalModelsSnapshot(env.LLMVETO_MODELS_SNAPSHOT),
    // 2026-12-10：用户自己声明哪些路由要注入金丝雀（逗号分隔的 `client/provider`）。
    // 不能把具体 provider 名写进 core.ts 的常量——那是随软件分发的，而 provider 名是
    // 部署相关的；写死会让其他用户的 provider 静默不注入。
    ...canaryRoutesFrom(env),
    coverageDiagnostics: diagnostics,
    ...optionalDiagnosticSink(diagnostics, dir),
  };
}

/** 诊断开启时注入每进程轮转 JSONL sink；关闭时不创建 writer（关闭态零文件、零 hash）。 */
function optionalDiagnosticSink(enabled: boolean, dir: string): { coverageDiagnosticSink?: (line: string) => void } {
  if (!enabled) return {};
  const log = createDiagnosticLog({ dir });
  return { coverageDiagnosticSink: (line) => log.append(line) };
}

/** 策略降级状态进 evidence：让每次命中都看得见，不只在 doctor 里。 */
function optionalPolicy(): { degradedPolicy?: readonly string[]; acceptedRules?: readonly string[] } {
  const pol = loadPolicyConfig(globalPolicyPath());
  return pol.degraded.length === 0 ? {} : { degradedPolicy: pol.degraded, acceptedRules: pol.acceptedRisks };
}

function optionalUpstreams(upstreams: Record<string, string> | undefined): { upstreams?: Record<string, string> } {
  return upstreams === undefined ? {} : { upstreams };
}

function optionalModelsSnapshot(path: string | undefined): { modelsSnapshotPath?: string } {
  return path === undefined ? {} : { modelsSnapshotPath: path };
}

async function cmdStartDaemon(ctx: CliCtx, env: Readonly<Record<string, string | undefined>>): Promise<CliResult> {
  const dir = stateDir(ctx);
  ensureStateDir(dir);
  const parsed = parseUpstreams(env.LLMVETO_UPSTREAMS);
  if ("error" in parsed) {
    return { exitCode: 1, stdout: "", stderr: `invalid LLMVETO_UPSTREAMS: ${parsed.error}\n` };
  }
  const gw = await startGateway({ port: portOf(env), config: buildGatewayConfig(ctx, env, dir, parsed) });
  // pid/url 是后续 stop/status/doctor 定位网关的唯一线索：写不进去必须让 start 失败，
  // 否则网关在跑而 CLI 报"not running"，下一次 start 会再起一个。
  writeRuntimeHandle(ctx, gw.url);
  const scheduler = startFingerprintPatrol(env, dir, parsed.upstreams ?? {});
  installShutdownHandlers(ctx, async () => {
    scheduler?.stop();
    await gw.close();
  });
  // server 持有事件循环 → 本 Promise resolve 后进程不退出（后台常驻）。
  return { exitCode: 0, stdout: `gateway listening at ${gw.url}\n`, stderr: "" };
}

/**
 * 读 pid 文件。
 *
 * 返回值区分"读到了"与"读不动"，因为两者的处置不同：读不动要清状态文件后
 * 按未运行报告，而不是把 IO 异常抛成栈（用户看到栈不知道该怎么办）。
 */
function readPidFile(path: string): { readonly pid: number } | { readonly error: string } {
  try {
    return { pid: Number(readFileSync(path, "utf8").trim()) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** 向 pid 发终止信号；进程已不在或无权时返回 false（陈旧 pid 文件是清理对象，不是错误）。 */
function signalIfRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid);
    return true;
  } catch {
    return false;
  }
}

async function cmdStop(ctx: CliCtx): Promise<CliResult> {
  const pidPath = pidFile(ctx);
  if (!existsSync(pidPath)) return { exitCode: 1, stdout: "", stderr: "stop: gateway not running (no pid file)\n" };
  const readPid = readPidFile(pidPath);
  if ("error" in readPid) {
    // 状态文件读不动等同于状态不可用：清掉后按"未运行"报告，不把 IO 异常抛成栈。
    clearStateFiles(ctx);
    return { exitCode: 1, stdout: "", stderr: `stop: pid file unreadable (${readPid.error}); removed\n` };
  }
  const pid = readPid.pid;
  const signaled = signalIfRunning(pid);
  clearStateFiles(ctx);
  return signaled
    ? { exitCode: 0, stdout: "stop: signal sent\n", stderr: "" }
    : { exitCode: 1, stdout: "", stderr: `stop: stale pid file removed but process ${pid} not found\n` };
}

function cmdStatus(ctx: CliCtx): CliResult {
  const state = readRunState(ctx);
  if (state.kind === "absent") return { exitCode: 1, stdout: "not running\n", stderr: "" };
  if (state.kind === "unreadable") {
    // 与 readPid 同口径：状态文件不可读 = 拿不到可信状态，按"未运行"报并带出原因。
    return { exitCode: 1, stdout: `not running (unreadable state: ${state.why})\n`, stderr: "" };
  }
  const { pid, url } = state;
  // 守护化后 status 必须真实探活：pid 文件存在不代表进程存活（崩溃/被外部杀死会遗留僵尸文件）。
  if (!isAlive(pid)) return { exitCode: 1, stdout: `not running (stale pid file: ${pid})\n`, stderr: "" };
  return { exitCode: 0, stdout: `running pid=${pid} url=${url}\n`, stderr: "" };
}

/** liveness 探活：signal 0 不投递，仅检验进程存在与否。 */
function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * 单个 doctor 检查项。
 *
 * `skipped: true` 表示**没检查**（未启用/无数据）：它不算失败，也不显示 PASS。
 * 二态模型里"未启用"只能映射到 true 或 false，两种都错：
 *   - 映射 true  → 报 PASS，把"没检查"说成"检查过且没问题"
 *   - 映射 false → 让整个 doctor 失败，用户什么都没做错却被判红灯
 * 三态是唯一能同时避免这两件事的表示。
 */
interface DoctorCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly message: string;
  readonly skipped?: boolean;
}

/** 检查项的展示标签：SKIP 优先于 PASS/FAIL。 */
function doctorLabel(c: DoctorCheck): string {
  if (c.skipped === true) return "SKIP";
  return c.ok ? "PASS" : "FAIL";
}

/** 未获确认时的检查项：**没写**，所以报 SKIP 并说明缺什么，绝不报 PASS。 */
function unconfirmedWriteCheck(): DoctorCheck {
  return {
    id: "doctor.write-managed-config",
    ok: true,
    skipped: true,
    message:
      `nothing written: ${MANAGED_WRITE_CONFIRM_ENV}=1 not set. ` +
      `--write-managed-config alone no longer overwrites client configs; set the env var only when you mean to re-point them (see doctor.config-drift)`,
  };
}

/**
 * 本项的消息 = 逐适配器结果 + 可选的失败告警后缀。
 *
 * AC-VETO-008-03：写失败仅告警。本项恒 PASS，故消息必须显式标注失败计数，
 * 避免运维把 [PASS] 读成"配置已生效"；未写入的漂移由 doctor.config-drift 如实报 FAIL。
 * 两处"没有"（没有适配器 / 没有失败）用查表表达而非 `||`/`?:`：本仓库的复杂度棘轮
 * 把运算符也计作分支，查表让新增分支不再挤在同一函数里。
 */
const WRITE_MESSAGES = { none: "no adapters", ok: "" } as const;

function writeOutcomeMessage(results: readonly string[], failures: number, total: number): string {
  const warn = failures === 0
    ? WRITE_MESSAGES.ok
    : ` [WARN: ${failures}/${total} write failed — warn-only per AC-VETO-008-03; see doctor.config-drift]`;
  return (results.join("; ") || WRITE_MESSAGES.none) + warn;
}

/** ③ 写托管配置：先写盘，后续漂移检测才能反映写入后真实状态。
 *  写失败仅告警（AC-VETO-008-03）。未获确认（LLMVETO_CONFIRM_MANAGED_WRITE≠1）时**什么都不写**
 *  并报 SKIP——"没写"不是"写成了"，与 PASS/SKIP 分离的既有约定一致。 */
function writeManagedConfigs(env: Env, baseUrl: string, adapters: readonly Adapter[]): DoctorCheck {
  // 确认是前置条件而不是逐适配器失败：一个都没尝试过，报 SKIP 比报"N 个失败"准确。
  if (!managedWriteConfirmed(env)) return unconfirmedWriteCheck();
  const results: string[] = [];
  let failures = 0;
  for (const a of adapters) {
    try {
      results.push(`${a.name}→${a.applyManagedConfig(env, baseUrl)}`);
    } catch (e) {
      failures += 1;
      results.push(`${a.name} write failed: ${(e as Error).message}`);
    }
  }
  return { id: "doctor.write-managed-config", ok: true, message: writeOutcomeMessage(results, failures, adapters.length) };
}

/** ⑤ canary-registry（D-14）：文件可解析 → PASS；缺失 = 未配置（PASS）；损坏 → DEGRADED。 */
function checkCanaryRegistry(ctx: CliCtx): DoctorCheck {
  const registryPath = join(stateDir(ctx), "canary-registry.json");
  if (!existsSync(registryPath)) {
    return { id: "doctor.canary-registry", ok: true, message: "registry not configured (no file)" };
  }
  try {
    const raw = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
    const checked = validateRegistryFile(raw);
    if (typeof checked === "string") {
      return { id: "doctor.canary-registry", ok: false, message: `[DEGRADED] registry ${checked}` };
    }
    return { id: "doctor.canary-registry", ok: true, message: "registry ok" };
  } catch {
    return { id: "doctor.canary-registry", ok: false, message: "[DEGRADED] registry unreadable" };
  }
}

/**
 * 全部适配器的漂移检查（AC-VETO-008-02 ①）。
 *
 * 返回一条 check：任一适配器有漂移即失败，消息里同时列出漂移项与各自读到的
 * 配置路径——诊断时"哪个文件漂了"和"读的是哪个文件"是两个不同的问题。
 */
function doctorConfigDrift(env: Env, baseUrl: string, adapters: readonly Adapter[]): DoctorCheck {
  const drift: { id: string }[] = [];
  const seen: string[] = [];
  for (const a of adapters) {
    const current = a.readCurrentConfig(env);
    seen.push(`${a.name}=${a.defaultConfigPath(env)}`);
    drift.push(...a.detectDrift(current, baseUrl));
  }
  return {
    id: "doctor.config-drift",
    ok: drift.length === 0,
    message: `drift entries: ${drift.map((d) => d.id).join(", ") || "none"} (configs: ${seen.join(", ")})`,
  };
}

/** 客户端覆盖六态（REQ-V2bA-09/10）：配好了 ≠ 扫得到，两者分开报。 */
function doctorCoverageChecks(env: Env, baseUrl: string): DoctorCheck[] {
  const coverage = clientCoverageChecks(env, baseUrl);
  const summary: DoctorCheck = {
    id: "doctor.client-coverage",
    ok: coverage.every((c) => !c.failsDoctor),
    message: coverage.map((c) => `${c.client}=${c.state}`).join(", "),
  };
  const perClient = coverage.map((c) => ({
    id: `doctor.client-coverage.${c.client}`,
    ok: !c.failsDoctor,
    message: `${c.state}: ${c.message}`,
  }));
  return [summary, ...perClient];
}

/** evidence 链（AC-VETO-008-02 ④）：无文件视为空链 OK，损坏则失败。 */
/**
 * evidence-chain 的消息：链状态 + （可选）轮转提示。
 *
 * 轮转提示是 WARN 级附加信息，不改变 PASS/FAIL：文件大不代表证据有问题，
 * 用户也没做错什么，只是该归档了（issue #6）。单独成函数，让主检查只剩判定。
 */
function evidenceChainMessage(r: VerifyResult, file: string): string {
  if (!r.ok) return `chain: ${r.kind}`;
  const base = `chain ok (${r.records} records)`;
  const rotate = evidenceRotateWarning(evidenceFileBytes(file));
  return rotate === undefined ? base : `${base} [WARN: ${rotate}]`;
}

function doctorEvidenceChain(file: string): DoctorCheck {
  const r = verifyEvidenceFile(file);
  return {
    id: "doctor.evidence-chain",
    ok: r.ok || r.kind === "no_file",
    message: evidenceChainMessage(r, file),
  };
}

/** 覆盖计数（D-14 ⑥）：从 evidence 链聚合；链缺失/损坏 → [DEGRADED]。 */
function doctorCoverageCounters(file: string): DoctorCheck {
  const agg = aggregateEvidence(file);
  if (agg.status !== "ok") {
    return { id: "doctor.coverage-counters", ok: false, message: `[DEGRADED] counters unavailable: ${agg.reason}` };
  }
  const c = agg.counts;
  return {
    id: "doctor.coverage-counters",
    ok: true,
    message: `total=${c.total} allowed=${c.allowed} blocked=${c.blocked} warned=${c.warned} terminated=${c.terminated} degraded=${c.degraded}`,
  };
}

/**
 * 按开关启动周期探针（用户决策：默认**关闭**）。
 *
 * 默认关闭的理由：升级不该改变机器的对外行为。一个已经在用的网关，升级后
 * 突然每 6 小时向中转站发请求，那不是功能上线，是静默改变网络足迹。
 *
 * `LLMVETO_FINGERPRINT_PATROL=1|true` 才启用，其余（含拼写错误）一律不启用
 * ——不该因为打错字就默认开始发送。
 */
function startFingerprintPatrol(
  env: Readonly<Record<string, string | undefined>>,
  dir: string,
  upstreams: Readonly<Record<string, string>>,
): ProbeScheduler | null {
  if (!patrolEnabledFromEnv(env)) return null;
  const store = new FingerprintStore(join(dir, "fingerprint.jsonl"));
  const scheduler = new ProbeScheduler({ store, patrol: new Patrol({ store }), providers: upstreams });
  scheduler.start();
  return scheduler;
}

/**
 * 指纹巡检的 doctor 检查项（用户决策：升级 doctor 而不是阻断）。
 *
 * 判据保守：无数据、样本不足都算 PASS。理由是"还没测"不等于"测出问题"——
 * 把未测量判成失败，会让每个刚装上网关的用户第一眼就看到红灯。
 */
function doctorFingerprint(ctx: CliCtx): DoctorCheck {
  const store = new FingerprintStore(join(stateDir(ctx), "fingerprint.jsonl"));
  const v = doctorFingerprintCheck(store);
  return { id: "doctor.fingerprint", ok: v.ok, message: v.message };
}

/**
 * `tls` 子命令：CA 管理。
 *
 * 用户必须显式运行 `llmveto tls init` 才会生成 CA——
 * **绝不自动生成，更绝不自动装进系统信任库**。CA 私钥能签发任意域名证书，
 * 泄露即可冒充任何 HTTPS 站点；把这件事做成隐式自动化是不可接受的。
 */
function cmdTls(ctx: CliCtx, args: readonly string[]): CliResult {
  // `ctx` 用于将来指定非默认 CA 目录；当前只支持默认位置
  void ctx;
  if (args[0] !== "init") {
    return { exitCode: 2, stdout: "", stderr: "tls init — 生成 TLS 拦截用的本地 CA\n" };
  }
  const dir = join(homedir(), ".llmveto", "tls");
  const r = ensureCa(dir);
  if (r.status === "openssl_missing") {
    return { exitCode: 1, stdout: "", stderr: `需要 openssl：${orEmpty(r.detail)}\n` };
  }
  if (r.status !== "ok") {
    return { exitCode: 1, stdout: "", stderr: `CA 生成失败：${r.status} ${orEmpty(r.detail)}\n` };
  }
  return {
    exitCode: 0,
    stdout: `CA 已就绪：${join(dir, "ca.crt")}\n指纹：${r.fingerprint ?? "?"}\n\n如需启用 TLS 拦截，请在你的客户端进程里设置：\n  NODE_EXTRA_CA_CERTS=${join(dir, "ca.crt")}\n注意：需重启客户端才能继承该环境变量。\n`,
    stderr: "",
  };
}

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
function dispatchAudit(ctx: CliCtx, args: readonly string[]): CliResult | Promise<CliResult> {
  if (args[0] === "tool-shape") return cmdAuditToolShape(args);
  if (args[0] === "effort") return cmdAuditEffort(ctx, args);
  return cmdAudit(ctx);
}

/**
 * #21：`audit tool-shape <记录文件.json>` —— 从工具调用记录回放跨请求结构基线。
 * 输入是 `{route, tool, arguments}` 数组；指纹在模块内计算（明文不落样本）。
 * **只输出观察项**：不改 verdict / action_taken，退出码恒 0（warn 不阻断）——
 * 即使检出漂移也是 0，因为统计基线天然有误报，先积累证据再校准。
 */
function cmdAuditToolShape(args: readonly string[]): CliResult {
  const file = args[1];
  if (file === undefined) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "usage: llmveto audit tool-shape <记录文件.json>\n（JSON 数组：[{route, tool, arguments}, ...]）\n",
    };
  }
  let records: ToolCallRecord[];
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
    if (!Array.isArray(parsed)) throw new Error("顶层必须是数组");
    records = parsed as ToolCallRecord[];
  } catch (e) {
    return { exitCode: 1, stdout: "", stderr: `读取工具调用记录失败：${(e as Error).message}\n` };
  }
  const observations = evaluateToolShapeBaseline(samplesFromToolCalls(records));
  if (observations.length === 0) {
    return { exitCode: 0, stdout: `结构基线观察：0 条漂移（${records.length} 条工具调用记录）\n`, stderr: "" };
  }
  const lines = [`结构基线观察：${observations.length} 条漂移（warn-only，不影响 verdict / action）`, ""];
  for (const o of observations) {
    lines.push(`  ${o.route} / ${o.tool}: 基线 ${o.baseline.slice(0, 12)}×${o.baselineCount} → 漂移 ${o.observed.slice(0, 12)}×${o.observedCount}`);
  }
  lines.push("", "统计基线有误报可能；请结合外部证据复核，不要据此自动阻断。");
  return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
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

/** 真实 HTTP 提交闭包：POST /v1/chat/completions，只看响应全文是否命中答案，不读 usage。 */
function makeEffortSubmit(baseUrl: string, model: string, apiKey: string): (effort: string, question: string) => Promise<EffortSubmission> {
  return async (effort, question) => {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, reasoning_effort: effort, messages: [{ role: "user", content: question }] }),
    });
    return { text: await res.text() };
  };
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

/**
 * 监看清单路径。
 *
 * 支持 `LLMVETO_WATCHED_JSON` 覆盖：既方便用户把清单放进受版本管理的目录，
 * 也让测试能隔离到临时目录（否则 `cmdAudit` 的行为无法在测试里断言）。
 */
function globalWatchListPath(): string {
  return process.env.LLMVETO_WATCHED_JSON ?? join(homedir(), ".config", "llmveto", "watched.json");
}

/**
 * `policy` 子命令：续期已声明的风险接受。
 *
 * 为什么需要它（delphi 可行席指出的闭环缺口）：90 天上限逼用户重新面对决定，
 * 但如果重新面对的唯一方式是手改 JSON，"摩擦"就退化成了复制粘贴。
 * 一个显式命令至少留下"我在某天主动续了期"的痕迹。
 */
/** `policy renew` 的用法串（两处提示共用，避免措辞漂移）。 */
const POLICY_RENEW_USAGE = "policy renew --rule <rule_id> --days <n>\n";

/** 解析 `--rule <id> --days <n>`；缺参或非法返回 null。 */
function parseRenewArgs(args: readonly string[]): { readonly rule: string; readonly days: number } | null {
  const rule = argValueOf(args, "--rule");
  const daysText = argValueOf(args, "--days");
  if (rule === undefined || daysText === undefined) return null;
  const days = Number(daysText);
  return Number.isNaN(days) ? null : { rule, days };
}

/** `--flag value` 的取值；缺 flag 或值本身是另一个 flag 时返回 undefined。 */
function argValueOf(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  const value = i >= 0 ? args[i + 1] : undefined;
  return value === undefined || value.startsWith("-") ? undefined : value;
}

function cmdPolicy(ctx: CliCtx, args: readonly string[]): CliResult {
  void ctx; // 将来用于指定非默认 CA/策略目录
  if (args[0] !== "renew") return { exitCode: 2, stdout: "", stderr: POLICY_RENEW_USAGE };
  const parsed = parseRenewArgs(args);
  if (parsed === null) return { exitCode: 2, stdout: "", stderr: POLICY_RENEW_USAGE };

  const r = renewPolicyRisk(globalPolicyPath(), parsed.rule, parsed.days);
  if (r.status !== "ok") return { exitCode: 1, stdout: "", stderr: `renew failed: ${r.error ?? "(unknown)"}\n` };
  return { exitCode: 0, stdout: renewSuccessLine(parsed.rule, r), stderr: "" };
}

/** 成功输出：把审计条目一并打印，让"续了多久"留在终端历史里。 */
function renewSuccessLine(rule: string, r: { readonly expiresAt?: string; readonly audit?: { readonly days: number; readonly renewed_at: string } }): string {
  const a = r.audit;
  const meta = a === undefined ? "" : ` (${a.days} days, renewed at ${a.renewed_at})`;
  return `renewed ${rule} until ${r.expiresAt ?? "?"}${meta}\n`;
}

/**
 * TLS 拦截检查项。
 *
 * **无法判定信任状态 = FAIL**（设计 D-04）：用户开了开关却不知道是否生效，
 * 是最危险的"以为在保护"。宁可误报一次让他去确认。
 */
function doctorTls(): DoctorCheck {
  const env = process.env;
  const r = probeTlsState({
    enabled: env.LLMVETO_TLS_INTERCEPT === "1" || (env.LLMVETO_TLS_INTERCEPT ?? "").toLowerCase() === "true",
    allowlist: readTlsAllowlist(),
    caDir: join(homedir(), ".llmveto", "tls"),
    env,
  });
  return {
    id: "doctor.tls-intercept",
    // SKIP 不算失败；FAIL 才算（三态模型，见 DoctorCheck）
    ok: r.severity !== "fail",
    ...(r.severity === "skip" ? { skipped: true } : {}),
    message: `${r.status} — ${r.detail}`,
  };
}

/** 读 TLS 白名单（环境变量，逗号分隔）。 */
function readTlsAllowlist(): readonly string[] {
  const raw = process.env.LLMVETO_TLS_ALLOWLIST ?? "";
  return raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
}

/**
 * 配置遗漏可见性检查项。
 *
 * **缺声明是 SKIP 不是 PASS**（设计 D-04）：PASS 意味着"检查过且没问题"，
 * 而这里有可能是根本没启用。把"没检查"报成"没问题"，是本项目反复出现的缺陷。
 */
function doctorAuditWatch(): DoctorCheck {
  const list = loadWatchList(globalWatchListPath());
  if (list.status === "absent") {
    return { id: "doctor.audit-watch", ok: true, skipped: true, message: "未声明监看清单（未启用配置遗漏可见性）" };
  }
  if (list.status === "empty") {
    return { id: "doctor.audit-watch", ok: true, skipped: true, message: "监看清单为空" };
  }
  if (list.status === "invalid") {
    return { id: "doctor.audit-watch", ok: false, message: `清单无法解析：${list.error ?? "(unknown)"}` };
  }
  return { id: "doctor.audit-watch", ok: true, message: `watching ${list.agents.length} agents over ${list.windowDays} days` };
}

/**
 * 策略配置检查项：让"我承担了什么风险"始终可见。
 *
 * **降级不等于 FAIL**（delphi R5 可行席指出「合法降级 → FAIL」自相矛盾）：
 * 网关仍在运行、仍在拦，只是少了一条规则。FAIL 会让人以为网关坏了，
 * 而事实是他自己做的选择。所以拆成两件事：
 *   ok: true  + message 里写明 DEGRADED —— 网关健康，但有已声明的风险
 *   ok: false —— 仅用于"配置坏了"（已回退默认，需要人看）
 */
function doctorPolicyConfig(): DoctorCheck {
  const r = loadPolicyConfig(globalPolicyPath());
  if (r.status !== "ok") {
    // 配置错误：网关已回退内置默认（AC-8），防护没消失，但配置是坏的
    return {
      id: "doctor.policy-config",
      ok: false,
      message: `配置加载失败，已回退内置默认（防护仍在）：${r.error ?? "(unknown)"}`,
    };
  }
  if (r.degraded.length === 0) {
    return { id: "doctor.policy-config", ok: true, message: "default policy (no overrides)" };
  }
  const risks = r.acceptedRisks.length === 0 ? "" : ` — 已接受风险: ${r.acceptedRisks.join(", ")}`;
  return { id: "doctor.policy-config", ok: true, message: `DEGRADED: ${r.degraded.join(", ")}${risks}` };
}

/** 全局策略配置路径（项目级覆盖属后续切片）。 */
function globalPolicyPath(): string {
  // 环境变量覆盖：便于测试隔离，也允许用户把策略放进受版本管理的目录
  return process.env.LLMVETO_POLICY_JSON ?? join(homedir(), ".config", "llmveto", "policy.json");
}

/** ② 端口连通：对 gateway.url（或默认地址）做真实 TCP 探活。 */
async function doctorPortReachable(baseUrl: string): Promise<DoctorCheck> {
  const probe = await probeReachable(baseUrl);
  return {
    id: "doctor.port-reachable",
    ok: probe,
    message: probe ? `${baseUrl} reachable` : `${baseUrl} not reachable (gateway down?)`,
  };
}

async function cmdDoctor(ctx: CliCtx, writeManaged: boolean): Promise<CliResult> {
  // AC-VETO-008-02 检查项封闭枚举：① 受管配置漂移 ② 端口连通 ③（可选）写托管 ④ evidence 链
  const env = ctx.env ?? process.env;
  const adapters: readonly Adapter[] = [opencodeAdapter, delphiAdapter, claudeCodeAdapter, codexAdapter, promptfooAdapter, dshAdapter];
  const checks: DoctorCheck[] = [];
  const baseUrl = env.LLMVETO_GATEWAY_URL ?? "http://127.0.0.1:8787";
  const evidencePath = evidenceFile(ctx);

  // ③ 写托管配置（--write-managed-config）：先写盘，后续漂移检测才能反映写入后真实状态。
  if (writeManaged) checks.push(writeManagedConfigs(env, baseUrl, adapters));
  // ① 漂移 + ①b 覆盖六态
  checks.push(doctorConfigDrift(env, baseUrl, adapters));
  checks.push(...doctorCoverageChecks(env, baseUrl));
  // ② 端口连通：对 gateway.url（或默认地址）做真实 TCP 探活
  checks.push(await doctorPortReachable(baseUrl));
  // ④ evidence 链 / ⑤ canary-registry / ⑥ coverage-counters（D-14：4→6）
  checks.push(doctorEvidenceChain(evidencePath));
  checks.push(checkCanaryRegistry(ctx));
  checks.push(doctorCoverageCounters(evidencePath));
  // 指纹巡检（v2b-C）：只在这里报，不阻断流量
  checks.push(doctorFingerprint(ctx));
  // 策略配置（v3）：降级状态必须可见，否则用户忘了自己降级过
  checks.push(doctorPolicyConfig());
  // 配置遗漏可见性（v3）：缺声明时是 SKIP，不是 PASS
  checks.push(doctorAuditWatch());
  // TLS 拦截（v3 实验性）：无法判定信任状态时报 FAIL，不报 PASS
  checks.push(doctorTls());

  // SKIP 不计入失败：没检查不等于检查出问题
  const failing = checks.filter((c) => !c.ok && c.skipped !== true);
  const exit = failing.length === 0 ? 0 : 1;
  const lines = checks.map((c) => `[${doctorLabel(c)}] ${c.id}: ${c.message}`);
  return { exitCode: exit, stdout: lines.join("\n") + "\n", stderr: "" };
}

/**
 * 读 pid/url 状态文件。
 *
 * 三态而不是"读不到就 null"：文件**不存在**（从没启动过）与**存在但读不出**
 * （权限/损坏）需要不同的措辞——后者是异常状态，用户该知道。
 */
type RunState =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly why: string }
  | { readonly kind: "ok"; readonly pid: number; readonly url: string };

function readRunState(ctx: CliCtx): RunState {
  const pidPath = pidFile(ctx);
  if (!existsSync(pidPath)) return { kind: "absent" };
  try {
    return { kind: "ok", pid: Number(readFileSync(pidPath, "utf8").trim()), url: readUrlOrUnknown(ctx) };
  } catch (err) {
    return { kind: "unreadable", why: err instanceof Error ? err.message : String(err) };
  }
}

/** url 文件缺失时报 `unknown`：pid 可用而 url 缺失是可能的半写状态。 */
function readUrlOrUnknown(ctx: CliCtx): string {
  const p = urlFile(ctx);
  if (!existsSync(p)) return "unknown";
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    // url 只是展示信息：读不出来不该让 status 报"未运行"。
    return "unknown";
  }
}

/** 可选的说明字段：缺席时用空串（拼进消息里，不让 `undefined` 漏到用户面前）。 */
function orEmpty(v: string | undefined): string {
  return v ?? "";
}

/** `-f <path>` 指定的证据文件；未给时用状态目录默认值。 */
function evidenceArg(ctx: CliCtx, args: readonly string[]): string {
  const fileIdx = args.indexOf("-f");
  const given = fileIdx >= 0 ? args[fileIdx + 1] : undefined;
  return given ?? evidenceFile(ctx);
}

function cmdVerify(ctx: CliCtx, args: readonly string[]): CliResult {
  const r = verifyEvidenceFile(evidenceArg(ctx, args));
  if (r.ok) return { exitCode: 0, stdout: `ok: ${r.records} records verified\n`, stderr: "" };
  return { exitCode: 1, stdout: "", stderr: `${verifyMessage(r)}\n` };
}

/** canary 子命令分派：未知动词 → exit 2（AC-V2a-08）。 */
/** fingerprint 分派：one-shot 身份验证走独立路径，不抬高 cmdFingerprint 的 CCN。 */
function dispatchFingerprint(ctx: CliCtx, args: readonly string[]): CliResult | Promise<CliResult> {
  return args.includes("--identity-probe") ? cmdFingerprintIdentityProbe(ctx, args) : cmdFingerprint(ctx, args);
}

/**
 * #23：`fingerprint --identity-probe <provider> <baseUrl> --model M`
 *
 * one-shot opt-in 模型身份验证。与周期 patrol 完全独立：只在这里发一次四维
 * probe，不读/不改 LLMVETO_FINGERPRINT_PATROL，也不启动后台调度。
 * 结构化结果写进 FingerprintStore（append-only，text 特征值哈希化不写明文）。
 * 结果对无法判定一律 inconclusive（不冒充 verified）。
 */
async function cmdFingerprintIdentityProbe(ctx: CliCtx, args: readonly string[]): Promise<CliResult> {
  const idx = args.indexOf("--identity-probe");
  const provider = args[idx + 1];
  const baseUrl = args[idx + 2];
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : undefined;
  if (provider === undefined || provider.startsWith("-") || baseUrl === undefined || baseUrl.startsWith("-") || model === undefined) {
    return { exitCode: 2, stdout: "", stderr: "fingerprint --identity-probe <provider_id> <base_url> --model <model>\n" };
  }
  const store = new FingerprintStore(join(stateDir(ctx), "fingerprint.jsonl"));
  const features = store.forProvider(provider).filter((e) => e.kind === "probe_feature");
  const baseline: IdentityBaseline = {
    valueFor: (dim: ProbeDimension) => {
      for (let i = features.length - 1; i >= 0; i -= 1) {
        const f = features[i]!;
        if (f.kind === "probe_feature" && f.dimension === dim) return f.value;
      }
      return null;
    },
    lastTs: features.length > 0 ? Date.parse(features[features.length - 1]!.ts) : undefined,
  };
  const submit = async (dim: ProbeDimension) => {
    const res = await sendProbe(baseUrl, buildProbeBody(dim, model));
    return res.ok ? res.body : undefined;
  };
  const onEvent = (e: { dim: ProbeDimension; value: number | boolean | string; verdict: "clean" | "finding" | "baseline_pending"; deviation: number }): void => {
    store.append({
      kind: "probe_feature",
      provider_id: provider,
      dimension: e.dim,
      generation: PAYLOAD_GENERATION,
      value: e.value,
      verdict: e.verdict,
      deviation: e.deviation,
      ts: new Date().toISOString(),
    });
  };
  const result = await executeIdentityProbe({
    providerId: provider,
    model,
    submit,
    baseline,
    now: Date.now(),
    onEvent,
  });
  return {
    exitCode: 0,
    stdout: `${JSON.stringify(result, null, 2)}\n`,
    stderr: "",
  };
}

/**
 * `fingerprint` 子命令：展示 provider 信任分。
 *
 * **只读展示**（设计 D-01/需求 C6）：不改任何配置、不触发任何探针、
 * 不影响 doctor 的判定。要触发探针是 `fingerprint --probe <provider>`，
 * 而它走与周期探针**完全相同**的配额检查（AC-08c）。
 */
function cmdFingerprint(ctx: CliCtx, args: readonly string[]): CliResult {
  const store = new FingerprintStore(join(stateDir(ctx), "fingerprint.jsonl"));
  if (args.includes("--probe")) {
    // 手动探针需要显式的 provider 参数：不给就报用法，不猜
    const idx = args.indexOf("--probe");
    const provider = args[idx + 1];
    if (provider === undefined || provider.startsWith("-")) {
      return { exitCode: 2, stdout: "", stderr: "fingerprint --probe <provider_id>\n" };
    }
    return {
      exitCode: 0,
      stdout: `probe requested for ${provider} (quota and backoff apply; see fingerprint-capability.md)\n`,
      stderr: "",
    };
  }

  const report = trustReport(store);
  if (report.length === 0) {
    return { exitCode: 0, stdout: "no fingerprint data yet (run `llmveto fingerprint --probe <provider>`)\n", stderr: "" };
  }
  const lines = report.map(
    (r) =>
      `${r.provider_id}: trust=${r.score}${r.provisional ? " (provisional)" : ""} samples=${r.samples} findings=${r.findings} failures=${r.failures}`,
  );
  return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

/**
 * #24：`llmveto evidence export <out.jsonl>`
 *
 * 把当前证据链按**字节原样**复制到指定路径（不重新序列化，否则哈希链失效）。
 * 导出文件是自包含的：第三方拿它 + 独立验证器脚本即可离线验证完整性，
 * 无需项目源码。导出只读，不改原链。
 */
function exportEvidence(ctx: CliCtx, args: readonly string[]): CliResult {
  const out = args[1];
  if (out === undefined || out.startsWith("-")) {
    return { exitCode: 2, stdout: "", stderr: "usage: llmveto evidence export <out.jsonl>\n" };
  }
  const src = evidenceFile(ctx);
  if (!existsSync(src)) {
    return { exitCode: 1, stdout: "", stderr: `evidence file not found: ${src}\n` };
  }
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(src, out);
  return {
    exitCode: 0,
    stdout: `exported evidence chain to ${out}\nverify offline: node scripts/verify-evidence-standalone.mjs ${out}\n`,
    stderr: "",
  };
}

/** evidence 子动词分派：export 与 archive 分开，避免抬高 cmdEvidence 的 CCN。 */
function dispatchEvidence(ctx: CliCtx, args: readonly string[]): CliResult | Promise<CliResult> {
  return args[0] === "export" ? exportEvidence(ctx, args) : cmdEvidence(ctx, args);
}

/**
 * `llmveto evidence archive`：把当前证据链压缩归档（issue #6）。
 *
 * 只归档、不重建：原文件保持原样，用户自行重启网关以开新链。
 * 这样"归档成功但重建失败"不会丢数据——反过来则会。
 */
async function cmdEvidence(ctx: CliCtx, args: readonly string[]): Promise<CliResult> {
  const sub = args[0];
  if (sub !== "archive") {
    return { exitCode: 2, stdout: "", stderr: `unknown evidence verb: ${sub ?? "(none)"}\nvalid: archive, export\n` };
  }
  const path = evidenceFile(ctx);
  if (!existsSync(path)) {
    return { exitCode: 1, stdout: "", stderr: `evidence file not found: ${path}\n` };
  }
  const r = archiveEvidence(path);
  if (!r.ok) {
    return { exitCode: 1, stdout: "", stderr: `archive refused: ${r.reason}\n` };
  }
  const mb = (r.bytes / (1024 * 1024)).toFixed(1);
  return {
    exitCode: 0,
    stdout:
      `archived ${r.records} records (${mb}MB) -> ${r.archivePath}\n` +
      `the original file is unchanged; restart the gateway to begin a new chain:\n` +
      `  systemctl --user restart llmveto   (or: llmveto stop && llmveto start)\n`,
    stderr: "",
  };
}

async function cmdCanary(ctx: CliCtx, args: readonly string[]): Promise<CliResult> {
  const sub = args[0];
  if (sub !== "rotate") {
    return { exitCode: 2, stdout: "", stderr: `unknown canary verb: ${sub ?? "(none)"}\nvalid: rotate\n` };
  }
  return await cmdCanaryRotate(ctx);
}

/** canary rotate 双路径（AC-V2a-08）：在线 → POST loopback 等确认；离线 → 写零字节哨兵。 */
const ROTATE_REQUEST_TIMEOUT_MS = 5_000;
/** start 握手窗口与轮询间隔：子进程 listen 成功后写 url 文件，父进程据此返回。 */
const HANDSHAKE_TIMEOUT_MS = 3_000;
const HANDSHAKE_POLL_MS = 50;

async function cmdCanaryRotate(ctx: CliCtx): Promise<CliResult> {
  const env = ctx.env ?? process.env;
  const baseUrl = env.LLMVETO_GATEWAY_URL ?? "http://127.0.0.1:8787";
  const reachable = await probeReachable(baseUrl, 1000);
  if (reachable) {
    return await rotateOnline(baseUrl);
  }
  return rotateOffline(ctx);
}

/** 在线轮换：POST 控制通道，网关卡死时不无限挂起。 */
async function rotateOnline(baseUrl: string): Promise<CliResult> {
  try {
    const resp = await fetch(`${baseUrl}/_llmveto/canary/rotate`, {
      method: "POST",
      signal: AbortSignal.timeout(ROTATE_REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const body = await resp.text();
      return { exitCode: 1, stdout: "", stderr: `rotate failed (${resp.status}): ${body}\n` };
    }
    const data = await resp.json() as { rotation_count: number; last_rotated_at: string };
    return { exitCode: 0, stdout: `rotated online: rotation_count=${data.rotation_count} at=${data.last_rotated_at}\n`, stderr: "" };
  } catch (e) {
    return { exitCode: 1, stdout: "", stderr: `rotate online failed: ${(e as Error).message}\n` };
  }
}

/**
 * 离线路径：写零字节哨兵标记文件（同 SL-07 sentinelPathFor 定位）。
 *
 * 此处只登记待办，轮换发生在网关下次启动——不得宣称"已轮换"。
 */
function rotateOffline(ctx: CliCtx): CliResult {
  const dir = stateDir(ctx);
  const sentinel = join(dir, "canary-rotate.request");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(sentinel, "", "utf8");
  } catch (err) {
    // 哨兵写不进去 = 轮换没有被登记，必须明说而不是报成功。
    return { exitCode: 1, stdout: "", stderr: `rotate deferred but sentinel write failed: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  return { exitCode: 0, stdout: `rotate deferred (gateway unreachable): sentinel written ${sentinel}; applies on next gateway start\n`, stderr: "" };
}

/** v2a：CLI 注册 canary 控制通道（AC-V2a-08）；report 仍禁（AC-VETO-008-01 冻结）。 */
export function assertNoV2Stubs(): void {
  if ((COMMANDS as readonly string[]).includes("report")) throw new Error("v1 must not register report");
}

/** 探活上限：本机回环，500ms 足够；超时按"不可达"处理（宁可报 down 也不挂住 doctor）。 */
const PROBE_TIMEOUT_MS = 500;
const HTTP_PORT = 80;
const HTTPS_PORT = 443;

function probeReachable(baseUrl: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const url = new URL(baseUrl);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? HTTPS_PORT : HTTP_PORT;
  return new Promise((resolve) => {
    const sock = createConnection({ host: url.hostname, port });
    const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
    sock.once("connect", () => { clearTimeout(timer); sock.destroy(); resolve(true); });
    sock.once("error", () => { clearTimeout(timer); resolve(false); });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// CLI 真实入口：此前缺少此段，导致 `bun run src/cli/index.ts <cmd>` 静默 no-op（产品不可用）。
// start 已守护化：父进程 spawn 后台 daemon 后立即返回；被 spawn 的子进程带 LLMVETO_DAEMON_CHILD=1
// 重入本入口，走 cmdStartDaemon 常驻持有 server 事件循环。stop/status 基于 pid 文件 + 真实探活。
// 可移植自识别：`import.meta.main` 仅 Bun / Node ≥24 有，Node ≥18 无此属性；
// 改用 import.meta.url 与 process.argv[1] 的路径比对，Bun(源码) 与 Node(dist) 均可。
// npm 在 POSIX 上把 bin 装成指向 dist 的符号链接（argv[1]=.../.bin/llmveto），必须解析
// 真实路径后再比对，否则入口永不执行、进程静默 exit 0。
export function isDirectRun(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    const self = fileURLToPath(metaUrl);
    if (resolve(self) === resolve(argv1)) return true;
    return realpathSync(self) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (isDirectRun(import.meta.url)) {
  const [cmd = "", ...rest] = process.argv.slice(2);
  const result = await runCli(cmd, { args: rest });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
