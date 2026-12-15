#!/usr/bin/env bun
// @no-test-required: 开发者手工运行的探针脚本，不进 dist、不在 package.json files 白名单内，无可自动断言的契约
/**
 * provider-probe — 多 provider 差分探针（dev 工具，不进 dist / 不进测试门）。
 *
 * 用途：用固定 prompt 集打同一批目标（经网关的 OpenAI 兼容 provider、或 trae/codebuddy 这类
 * ACP agent），横向比较 回答正确性 / prompt_tokens 指纹 / 上下文召回 / 时延，用于发现
 * 「挂羊头卖狗肉」「静默降级小模型」「砍上下文」「改写输出」这类供应商侧异常。
 *
 * 用法：
 *   bun run scripts/provider-probe.ts --config var/provider-probe.json [--out var/provider-probe-result.json]
 *     [--only gemini,codebuddy] [--prompts arith-1,echo-tag] [--repeat 1] [--max-tokens 1024] [--timeout 120000]
 *
 * 判定口径：
 *   - expectContains / expectNotContains 命中 → pass/fail；未配置 → 仅记录（人工复核）。
 *   - finish_reason=length 且带 reasoning_content 时，正文被推理 token 挤占 → 用 --max-tokens 放大重测，
 *     不得据此判模型不可用。
 *   - prompt_tokens 同一 prompt 在同一模型家族内应一致；跨家族不同属正常（tokenizer 差异），
 *     但同一 target 两次运行出现漂移 = 可疑（供应商换模型/改 tokenizer）。
 *   - 本工具只做统计检测，不能证明供应商未投毒。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

interface PromptSpec {
  readonly id: string;
  readonly text: string;
  readonly maxTokens?: number;
  readonly expectContains?: string;
  readonly expectNotContains?: string;
}

interface OpenAiTarget {
  readonly kind: "openai";
  readonly name: string;
  readonly baseURL: string;
  readonly model: string;
  readonly apiKeyEnv?: string;
  readonly apiKeyFile?: string;
  /** apiKeyFile 是 JSON 时的取值路径，如 "keys.0.key"。 */
  readonly apiKeyJsonPath?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

interface AcpTarget {
  readonly kind: "acp";
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly model: string;
  readonly cwd?: string;
}

type Target = OpenAiTarget | AcpTarget;

interface ProbeConfig {
  readonly prompts: readonly PromptSpec[];
  readonly targets: readonly Target[];
  readonly timeoutMs?: number;
}

interface ProbeResult {
  readonly target: string;
  readonly prompt: string;
  readonly ok: boolean;
  readonly pass?: boolean;
  readonly ms: number;
  readonly text?: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly modelField?: string | null;
  readonly finishReason?: string;
  readonly reasoningChars?: number;
  readonly error?: string;
}

const RECALL_MARKER = "MID-7F3A";
const RECALL_FILLER_CHARS = 4000;

/** 把 {{LONG_RECALL}} 展开成 4k 字符中英混排文本，标记埋在正中间。 */
function expandPrompt(p: PromptSpec): string {
  if (!p.text.includes("{{LONG_RECALL}}")) return p.text;
  const half = Math.floor(RECALL_FILLER_CHARS / 2);
  const unit = "The quick brown fox jumps over the lazy dog. 网关金丝雀回落测试。";
  const filler = (n: number): string => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  return `以下是一段长文本，读完只回答文本正中间的标记（形如 MID-XXXX），不要解释：\n${filler(half)}${RECALL_MARKER}${filler(half)}`;
}

function envKey(name: string): string {
  const v = process.env[name];
  if (v === undefined || v.length === 0) throw new Error(`env ${name} is empty`);
  return v;
}

function jsonAtPath(raw: string, path: string): string {
  let cur: unknown = JSON.parse(raw);
  for (const seg of path.split(".")) {
    if (!isRecord(cur)) throw new Error(`apiKeyJsonPath ${path} not found`);
    cur = cur[seg];
  }
  if (typeof cur !== "string" || cur.length === 0) throw new Error(`apiKeyJsonPath ${path} not a string`);
  return cur;
}

function readKeyFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`cannot read apiKeyFile ${path}: ${String(e instanceof Error ? e.message : e)}`);
  }
}

function readKey(t: OpenAiTarget): string {
  if (t.apiKeyEnv !== undefined) return envKey(t.apiKeyEnv);
  if (t.apiKeyFile === undefined) return "";
  const raw = readKeyFile(t.apiKeyFile);
  return t.apiKeyJsonPath === undefined ? raw.trim() : jsonAtPath(raw, t.apiKeyJsonPath);
}

function judge(p: PromptSpec, text: string): boolean | undefined {
  if (p.expectContains !== undefined) return text.includes(p.expectContains);
  if (p.expectNotContains !== undefined) return !text.includes(p.expectNotContains);
  return undefined;
}

function requestHeaders(t: OpenAiTarget): Record<string, string> {
  const key = readKey(t);
  return {
    "content-type": "application/json",
    ...(key === "" ? {} : { authorization: "Bearer " + key }),
    ...(t.headers ?? {}),
  };
}

function requestBody(t: OpenAiTarget, p: PromptSpec, maxTokensOverride?: number): string {
  return JSON.stringify({
    model: t.model,
    messages: [{ role: "user", content: expandPrompt(p) }],
    max_tokens: maxTokensOverride ?? p.maxTokens ?? 96,
    temperature: 0,
    stream: false,
  });
}

interface ChatParse {
  readonly text: string;
  readonly pass?: boolean;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly finishReason?: string;
  readonly reasoningChars?: number;
  readonly modelField: string | null;
}

/** 值存在时展开成 `{ key: value }`，否则展开成空对象（可选字段的统一写法）。 */
function optional<T>(key: string, value: T | undefined): Record<string, T> {
  return value === undefined ? {} : { [key]: value };
}

/** 数字型 usage 字段；非数字时视为缺失。 */
function numericUsage(usage: Record<string, unknown> | undefined, key: string): number | undefined {
  const v = usage?.[key];
  return typeof v === "number" ? v : undefined;
}

/** 字符串型 model 字段；缺失或非字符串时为 null。 */
function modelFieldOf(parsed: Record<string, unknown> | null): string | null {
  const v = parsed?.["model"];
  return typeof v === "string" ? v : null;
}

function parseChat(raw: string, p: PromptSpec): ChatParse {
  const parsed = safeJson(raw);
  const choice = parsed === null ? undefined : firstChoice(parsed);
  const content = choice?.message?.content;
  const reasoning = choice?.message?.reasoning_content;
  const usage = parsed?.["usage"] as Record<string, unknown> | undefined;
  const text = typeof content === "string" ? content : "";
  return {
    text,
    ...optional("pass", judge(p, text)),
    ...optional("promptTokens", numericUsage(usage, "prompt_tokens")),
    ...optional("completionTokens", numericUsage(usage, "completion_tokens")),
    ...optional("finishReason", choice?.finishReason),
    ...optional("reasoningChars", typeof reasoning === "string" ? reasoning.length : undefined),
    modelField: modelFieldOf(parsed),
  };
}

function chatResult(t: OpenAiTarget, p: PromptSpec, ms: number, raw: string): ProbeResult {
  const parsed = parseChat(raw, p);
  const empty = parsed.text.length === 0;
  return {
    target: t.name, prompt: p.id, ms,
    ...parsed,
    ok: !empty,
    text: clip(parsed.text, 400),
    ...(empty ? { error: "empty content: " + clip(raw, 160) } : {}),
  };
}

async function probeOpenAi(t: OpenAiTarget, p: PromptSpec, timeoutMs: number, maxTokensOverride?: number): Promise<ProbeResult> {
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(t.baseURL.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: requestHeaders(t),
      body: requestBody(t, p, maxTokensOverride),
      signal: ctl.signal,
    });
    const raw = await r.text();
    const ms = Date.now() - t0;
    if (!r.ok) return { target: t.name, prompt: p.id, ok: false, ms, error: `HTTP ${r.status}: ${clip(raw, 200)}` };
    return chatResult(t, p, ms, raw);
  } catch (e) {
    const aborted = e instanceof Error && e.name === "AbortError";
    return { target: t.name, prompt: p.id, ok: false, ms: Date.now() - t0, error: aborted ? `timeout ${timeoutMs}ms` : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

/** 取 choices[0] 记录；不是对象时 undefined。 */
function firstChoiceRecord(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const choices = body["choices"];
  const first = Array.isArray(choices) ? choices[0] : undefined;
  return first !== null && typeof first === "object" ? (first as Record<string, unknown>) : undefined;
}

function firstChoice(body: Record<string, unknown>): { message?: { content?: unknown; reasoning_content?: unknown }; finishReason?: string } | undefined {
  const rec = firstChoiceRecord(body);
  if (rec === undefined) return undefined;
  const msg = rec["message"];
  const message = msg !== null && typeof msg === "object" ? (msg as { content?: unknown; reasoning_content?: unknown }) : undefined;
  return {
    ...optional("message", message),
    ...optional("finishReason", typeof rec["finish_reason"] === "string" ? rec["finish_reason"] : undefined),
  };
}

function clip(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + "…";
}

function startProcess(t: AcpTarget): ReturnType<typeof spawn> {
  try {
    // t 来自本脚本读取的 var/provider-probe.json（开发者自填本机 ACP 命令），无网络输入汇入。
    return spawn(t.command, [...(t.args ?? [])], { stdio: ["pipe", "pipe", "pipe"], cwd: t.cwd ?? "/tmp" }); // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process
  } catch (e) {
    throw new Error(`cannot start ${t.command}: ${String(e instanceof Error ? e.message : e)}`);
  }
}

/** JSON-RPC error 对象 → Error；`message` 字段优先，否则把整个对象序列化（不吞结构）。 */
function jsonRpcError(err: unknown): Error {
  const message = err !== null && typeof err === "object" ? (err as Record<string, unknown>)["message"] : undefined;
  return new Error(typeof message === "string" ? message : JSON.stringify(err));
}

/** 极简 ACP 客户端：spawn 一次，逐 prompt 新建会话并选模型（避免历史污染）。 */
class AcpClient {
  private readonly child: ReturnType<typeof spawn>;
  private readonly stdin: NonNullable<ReturnType<typeof spawn>["stdin"]>;
  private readonly t: AcpTarget;
  private buf = "";
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private updates: Array<Record<string, unknown>> = [];
  private readonly stderrTail: string[] = [];

  constructor(t: AcpTarget) {
    this.t = t;
    const child = startProcess(t);
    if (child.stdout === null || child.stderr === null || child.stdin === null) {
      throw new Error("acp child stdio unavailable");
    }
    this.child = child;
    this.stdin = child.stdin;
    child.stdout.on("data", (d: Buffer) => this.onData(d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => {
      this.stderrTail.push(d.toString("utf8"));
      if (this.stderrTail.length > 40) this.stderrTail.shift();
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let line = this.takeLine();
    while (line !== null) {
      this.dispatch(line);
      line = this.takeLine();
    }
  }

  /** 取出一行（去掉换行并 trim）；缓冲里还没有完整行时返回 null。 */
  private takeLine(): string | null {
    const idx = this.buf.indexOf("\n");
    if (idx < 0) return null;
    const line = this.buf.slice(0, idx).trim();
    this.buf = this.buf.slice(idx + 1);
    return line;
  }

  /** 一行 JSON-RPC：空行与坏 JSON 静默跳过；能 settle 的就不当作请求。 */
  private dispatch(line: string): void {
    if (line === "") return;
    const msg = safeJson(line);
    if (msg === null) return;
    if (!this.settle(msg)) this.handleServerRequest(msg);
  }

  /** 是否是某个待决请求的响应；是则结算并返回 true。 */
  private settle(msg: Record<string, unknown>): boolean {
    const id = msg["id"];
    if (typeof id !== "number") return false;
    const p = this.pending.get(id);
    if (p === undefined) return false;
    if (!isResponse(msg)) return false;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const err = msg["error"];
    if (err === undefined) p.resolve(msg["result"]);
    else p.reject(jsonRpcError(err));
    return true;
  }

  /** 从权限选项里取第一个可用的 `optionId`；没有则 undefined（应答为 cancelled）。 */
  /** 应答 `session/request_permission`：能选就选第一个，否则明确取消（不静默卡住）。 */
  private handleServerRequest(msg: Record<string, unknown>): void {
    const method = msg["method"];
    if (method === "session/update") {
      recordUpdate(this.updates, msg["params"]);
      return;
    }
    const id = msg["id"];
    if (typeof id !== "number") return;
    if (method === "session/request_permission") {
      // 能选就选第一个选项，否则明确取消（不静默卡住对端）
      this.answer(id, { result: permissionOutcome(firstOptionId(msg["params"])) });
      return;
    }
    this.answer(id, { error: unsupportedMethodError() });
  }

  /** 回一条 JSON-RPC 应答（成功带 result，失败带 error）。 */
  private answer(id: number, payload: { readonly result: unknown } | { readonly error: JsonRpcError }): void {
    writeMessage(this.stdin, { id, ...payload });
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error(`timeout ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: res, reject: rej, timer });
      writeMessage(this.stdin, { id, method, params });
    });
  }

  async start(): Promise<void> {
    await new Promise((r) => setTimeout(r, 1200));
    await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 60_000);
  }

  /**
   * 建会话并选定模型。
   *
   * 拆出来是因为"建会话失败"要带着明确的错误串返回而**不抛**：调用方把
   * 失败当作该 prompt 的一次失败结果记录，而不是中断整轮探测。
   */
  private async openSession(): Promise<{ readonly sessionId: string; readonly info: ReturnType<typeof sessionInfo> } | { readonly error: string }> {
    const info = sessionInfo(await this.request("session/new", { cwd: this.t.cwd ?? "/tmp", mcpServers: [] }, 60_000));
    if (info.sessionId === undefined) return { error: "session/new returned no sessionId" };
    return { sessionId: info.sessionId, info };
  }

  /**
   * 给会话选定模型。ACP 有两种协议形态，按服务端是否声明 config 二选一。
   *
   * 拆出来的理由：这段是两次 RPC 的二选一，混在 `promptOnce` 里时整条路径
   * （建会话 → 选模型 → 提问 → 判分 → 组装）的失败面糊在一屏。
   */
  private async selectModel(sessionId: string, info: { configId?: string; hasConfig: boolean }): Promise<void> {
    if (info.hasConfig && info.configId !== undefined) {
      await this.request("session/set_config_option", { sessionId, configId: info.configId, value: this.t.model }, 20_000);
      return;
    }
    await this.request("session/set_model", { sessionId, modelId: this.t.model }, 20_000);
  }

  /** 空应答的错误串：带上 stopReason 与 stderr 尾巴，否则排障时无从下手。 */
  async promptOnce(p: PromptSpec, timeoutMs: number): Promise<ProbeResult> {
    const t0 = Date.now();
    try {
      const conversation = await this.startConversation(p, timeoutMs);
      return conversation.ok ? conversation.result : failureOf(this.t.name, p.id, t0, conversation.error!);
    } catch (e) {
      return failureOf(this.t.name, p.id, t0, String(e instanceof Error ? e.message : e));
    }
  }

  /** 建会话 → 选模型 → 提问 → 判分；任一前置失败即返回错误。 */
  private async startConversation(p: PromptSpec, timeoutMs: number): Promise<ConversationOutcome> {
    const opened = await this.openSession();
    if ("error" in opened) return { ok: false, error: opened.error };
    await this.selectModel(opened.sessionId, opened.info);
    return await this.askAndJudge(opened.sessionId, p, timeoutMs);
  }

  /**
   * 提问并按新到的 update 判分。
   *
   * 只取 `mark` 之后的新 update：同一会话里上一次提问的正文不能被算进这一次的回答。
   */
  private async askAndJudge(sessionId: string, p: PromptSpec, timeoutMs: number): Promise<ConversationOutcome> {
    const t0 = Date.now();
    const mark = this.updates.length;
    const r = await this.request(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: expandPrompt(p) }] },
      timeoutMs,
    );
    const text = textOf(this.updates.slice(mark));
    return { ok: true, result: resultOf(this.t.name, p, text, stopReasonOf(r), t0, this.stderrTail) };
  }



  close(): void { this.child.kill("SIGKILL"); }
}

/** 一次提问的结果：成功带结果，失败带错误串。 */
type ConversationOutcome = { readonly ok: true; readonly result: ProbeResult } | { readonly ok: false; readonly error: string };

/** 统一的失败结果形状。 */
function failureOf(target: string, prompt: string, t0: number, error: string): ProbeResult {
  return { target, prompt, ok: false, ms: Date.now() - t0, error };
}

/** 响应里的 stopReason；非对象时为 undefined。 */
function stopReasonOf(r: unknown): unknown {
  return r !== null && typeof r === "object" ? (r as Record<string, unknown>)["stopReason"] : undefined;
}

/**
 * 空应答的错误串：带上 stopReason 与 stderr 尾巴，否则排障时无从下手。
 *
 * @param stderrTail 子进程 stderr 的累积行（由调用方持有）
 */
function emptyTextError(stop: unknown, stderrTail: readonly string[]): string {
  const stderr = clip(stderrTail.join("").replace(/\s+/g, " "), 200);
  return `empty agent text (stopReason=${String(stop)}); stderr=${stderr}`;
}

/** 累积 `session/update` 的通知参数（不回复）。 */
function recordUpdate(updates: Record<string, unknown>[], params: unknown): void {
  if (params !== null && typeof params === "object") updates.push(params as Record<string, unknown>);
}

/** 组装一次提问的结果；空应答附 stopReason 与 stderr 尾巴（否则排障无从下手）。 */
function resultOf(
  target: string,
  p: PromptSpec,
  text: string,
  stop: unknown,
  t0: number,
  stderrTail: readonly string[],
): ProbeResult {
  return {
    target,
    prompt: p.id,
    ok: text.length > 0,
    ms: Date.now() - t0,
    text: clip(text, 400),
    ...optional("pass", judge(p, text)),
    ...(text.length > 0 ? {} : { error: emptyTextError(stop, stderrTail) }),
  };
}

/** 写一条 JSON-RPC 消息到子进程的 stdin（自动补 `jsonrpc` 字段与换行）。 */
function writeMessage(stdin: { write(s: string): unknown }, payload: Record<string, unknown>): void {
  stdin.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
}

/** JSON-RPC 错误对象。 */
interface JsonRpcError {
  readonly code: number;
  readonly message: string;
}

/** 未实现的方法：按 JSON-RPC 约定回 -32601，而不是让对端一直等。 */
function unsupportedMethodError(): JsonRpcError {
  return { code: -32601, message: "not supported by probe" };
}

/** 权限应答：能选就选第一个，否则明确取消（不静默卡住）。 */
function permissionOutcome(optionId: string | undefined): Record<string, unknown> {
  return optionId === undefined
    ? { outcome: { outcome: "cancelled" } }
    : { outcome: { outcome: "selected", optionId } };
}

/** `request_permission` 参数里的第一个可选项 id；没有则 undefined。 */
function firstOptionId(params: unknown): string | undefined {
  if (params === null || typeof params !== "object") return undefined;
  const options = (params as Record<string, unknown>)["options"];
  if (!Array.isArray(options)) return undefined;
  return options.map(optionIdOf).find((id) => id !== undefined);
}

/** 选项的 `optionId`；不是字符串时为 undefined。 */
function optionIdOf(o: unknown): string | undefined {
  if (o === null || typeof o !== "object") return undefined;
  const id = (o as Record<string, unknown>)["optionId"];
  return typeof id === "string" ? id : undefined;
}

/** 该 configOption 是否描述"模型"选项（ACP 用 category 或 id 两种写法标记）。 */
function isModelOption(o: unknown): boolean {
  if (o === null || typeof o !== "object") return false;
  const rec = o as Record<string, unknown>;
  return rec["category"] === "model" || rec["id"] === "model";
}

function sessionInfo(session: unknown): { sessionId?: string; configId?: string; hasConfig: boolean } {
  if (!isRecord(session)) return { hasConfig: false };
  const modelOpt = modelOptionOf(session);
  return {
    ...optional("sessionId", typeof session["sessionId"] === "string" ? session["sessionId"] : undefined),
    hasConfig: modelOpt !== undefined,
    ...optional("configId", configIdOf(modelOpt)),
  };
}

/** 会话声明的模型选项（configOptions 里 isModelOption 命中的那条）。 */
function modelOptionOf(session: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Array.isArray(session["configOptions"])) return undefined;
  const found = session["configOptions"].find(isModelOption);
  return isRecord(found) ? found : undefined;
}

function configIdOf(modelOpt: Record<string, unknown> | undefined): string | undefined {
  if (modelOpt === undefined) return undefined;
  const id = modelOpt["id"];
  return typeof id === "string" ? id : undefined;
}

function textOf(updates: readonly Record<string, unknown>[]): string {
  const parts: string[] = [];
  for (const u of updates) {
    const t = textIn(u);
    if (t !== null) parts.push(t);
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** 从一条 update 里取 content.text；外层可能包了一层 `update` 信封。 */
function textIn(u: Record<string, unknown>): string | null {
  const body = isRecord(u["update"]) ? u["update"] : u;
  const content = body["content"];
  if (!isRecord(content)) return null;
  const text = content["text"];
  return typeof text === "string" ? text : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

function argOf(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

function setOf(raw: string | undefined): Set<string> | null {
  return raw === undefined ? null : new Set(raw.split(",").map((s) => s.trim()));
}

function loadConfig(): ProbeConfig {
  const cfgPath = resolve(argOf("--config", "var/provider-probe.json")!);
  if (!existsSync(cfgPath)) {
    console.error(`config not found: ${cfgPath}`);
    process.exit(2);
  }
  try {
    return JSON.parse(readFileSync(cfgPath, "utf8")) as ProbeConfig;
  } catch (e) {
    console.error(`config unreadable: ${cfgPath}: ${String(e instanceof Error ? e.message : e)}`);
    process.exit(2);
  }
}

async function probeOpenAiTarget(t: OpenAiTarget, prompts: readonly PromptSpec[], repeat: number, timeoutMs: number, maxTokens?: number): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  for (let i = 0; i < repeat; i++) for (const p of prompts) out.push(await probeOpenAi(t, p, timeoutMs, maxTokens));
  return out;
}

async function probeAcpTarget(t: AcpTarget, prompts: readonly PromptSpec[], repeat: number, timeoutMs: number): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  let client: AcpClient | null = null;
  try {
    client = new AcpClient(t);
    await client.start();
    for (let i = 0; i < repeat; i++) for (const p of prompts) out.push(await client.promptOnce(p, timeoutMs));
  } catch (e) {
    out.push({ target: t.name, prompt: "-", ok: false, ms: 0, error: `startup failed: ${String(e instanceof Error ? e.message : e)}` });
  } finally {
    client?.close();
  }
  return out;
}

async function probeTarget(t: Target, prompts: readonly PromptSpec[], repeat: number, timeoutMs: number, maxTokens?: number): Promise<ProbeResult[]> {
  return t.kind === "openai"
    ? probeOpenAiTarget(t, prompts, repeat, timeoutMs, maxTokens)
    : probeAcpTarget(t, prompts, repeat, timeoutMs);
}

function writeResults(outPath: string, results: readonly ProbeResult[]): void {
  const payload = JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2) + "\n";
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, payload, "utf8");
  } catch (e) {
    console.error(`cannot write ${outPath}: ${String(e instanceof Error ? e.message : e)}`);
    process.exit(2);
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const promptFilter = setOf(argOf("--prompts"));
  const only = setOf(argOf("--only"));
  const prompts = cfg.prompts.filter((p) => promptFilter === null || promptFilter.has(p.id));
  const targets = cfg.targets.filter((t) => only === null || only.has(t.name));
  const repeat = Number(argOf("--repeat", "1"));
  const timeoutMs = Number(argOf("--timeout", String(cfg.timeoutMs ?? 120_000)));
  const maxTokensRaw = argOf("--max-tokens");
  const maxTokens = maxTokensRaw === undefined ? undefined : Number(maxTokensRaw);

  const results: ProbeResult[] = [];
  for (const t of targets) results.push(...(await probeTarget(t, prompts, repeat, timeoutMs, maxTokens)));

  const outPath = resolve(argOf("--out", "var/provider-probe-result.json")!);
  writeResults(outPath, results);
  printSummary(results);
  console.log(`\nresult: ${outPath}`);
}

function groupByTarget(results: readonly ProbeResult[]): Map<string, ProbeResult[]> {
  const byTarget = new Map<string, ProbeResult[]>();
  for (const r of results) {
    const arr = byTarget.get(r.target) ?? [];
    arr.push(r);
    byTarget.set(r.target, arr);
  }
  return byTarget;
}

function median(rows: readonly ProbeResult[]): number {
  const lat = rows.map((r) => r.ms).sort((a, b) => a - b);
  return lat.length === 0 ? 0 : lat[Math.floor(lat.length / 2)]!;
}

function statusFlags(r: ProbeResult): string {
  const okFlag = r.ok ? "ok" : "FAIL";
  return r.pass === undefined ? okFlag : `${okFlag} ${r.pass ? "pass" : "MISMATCH"}`;
}

function formatRow(r: ProbeResult): string {
  const tokens = r.promptTokens === undefined ? "" : ` pt=${r.promptTokens}`;
  const detail = r.error !== undefined ? ` ${r.error}` : ` ${clip(r.text ?? "", 70)}`;
  return `  ${r.prompt.padEnd(14)} ${statusFlags(r).padEnd(14)} ${String(r.ms).padStart(6)}ms${tokens}${detail}`;
}

function printTarget(target: string, rows: readonly ProbeResult[]): void {
  const ok = rows.filter((r) => r.ok).length;
  const pass = rows.filter((r) => r.pass === true).length;
  const judged = rows.filter((r) => r.pass !== undefined).length;
  console.log(`\n== ${target}  ok ${ok}/${rows.length}  pass ${pass}/${judged}  p50 ${median(rows)}ms`);
  for (const r of rows) console.log(formatRow(r));
}

function printTokenDrift(results: readonly ProbeResult[]): void {
  const drift = [...groupTokensByPrompt(results).entries()].filter(([, s]) => s.size > 1);
  if (drift.length === 0) return;
  console.log("\n[norm] prompt_tokens 跨 target 不一致（tokenizer 差异属正常，同家族漂移才可疑）:");
  for (const [prompt, s] of drift) console.log(`  ${prompt}: ${[...s].join(", ")}`);
}

/** JSON-RPC 响应必须带 result 或 error 之一（两者皆无的是畸形消息，不该结算待决请求）。 */
function isResponse(msg: Record<string, unknown>): boolean {
  return "result" in msg || "error" in msg;
}

/** prompt → 各 target 报的 prompt_tokens 集合。 */
function groupTokensByPrompt(results: readonly ProbeResult[]): Map<string, Set<number>> {
  const fp = new Map<string, Set<number>>();
  for (const r of results) {
    if (r.promptTokens === undefined) continue;
    const set = fp.get(r.prompt) ?? new Set<number>();
    set.add(r.promptTokens);
    fp.set(r.prompt, set);
  }
  return fp;
}

function printSummary(results: readonly ProbeResult[]): void {
  for (const [target, rows] of groupByTarget(results)) printTarget(target, rows);
  printTokenDrift(results);
}

await main();
