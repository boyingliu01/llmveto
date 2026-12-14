// @no-test-required: var/ 一次性本地采集工具（sprint gate 工具，非 src/ 运行时代码）
// var/canary-split.ts — G-CANARY #E 录制切分与校验：raw-exchanges.jsonl → session-NN.json
//
// 格式契约与字段→判据对应见 .sprint-state/g-canary-recording-spec.md。
// 用法：
//   node var/canary-split.ts                 # 切分 + 写 var/canary-sessions/session-NN.json + 出核对清单
//   node var/canary-split.ts --dry-run       # 只出报告，不写文件
//   node var/canary-split.ts --require 10    # 少于 10 个会话则退出码 1（门关判据）
//   node var/canary-split.ts --check         # 校验已落盘的 session-NN.json 是否符合规格，不回读 jsonl
// 选项：--in <jsonl> --out-dir <dir> --client <opencode|delphi>（强制标注全部会话）

import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flagOf = (f: string) => argv.includes(f);
const argOf = (f: string, def: string) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const IN = argOf("--in", "var/canary-sessions/raw-exchanges.jsonl");
const OUT_DIR = argOf("--out-dir", "var/canary-sessions");
const REQUIRE = Number(argOf("--require", "10"));
const DRY_RUN = flagOf("--dry-run");
const CHECK_ONLY = flagOf("--check");
const FORCE_CLIENT = (() => {
  const v = argOf("--client", "");
  return v === "opencode" || v === "delphi" ? (v as "opencode" | "delphi") : null;
})();

type Raw = {
  capture_seq?: number;
  ts: string;
  method: string;
  path: string;
  request_headers?: Record<string, string>;
  request_body: string;
  response_status: number;
  content_type?: string | null;
  response_body: string;
  truncated?: boolean;
};

type Exchange = {
  request_body: Record<string, unknown>;
  response_status: number;
  response: Record<string, unknown>;
};

type Session = { key: string; model: string; client: string; exchanges: Exchange[] };

// 会话归组：真实 agent 循环的上下文单调增长，故"上一轮的 messages 是本轮的真前缀"即同会话；
// 单轮重复请求（如 delphi 三家各一次）不构成前缀延长，各成一会话。
// 合并另要求 model 与 client 同时一致：client 判定不同的请求不并入既有会话，避免跨客户端误并。
// 两侧先各自 stringify 成串再比较（stringify 是确定性计算，缓存不改变结果）。
function isContinuation(prev: string[], cur: string[]): boolean {
  if (cur.length <= prev.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== cur[i]) return false;
  }
  return true;
}

function looksLikeChat(path: string, method: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  return /\/(chat\/completions|completions|messages)\/?$/.test(path);
}

function detectClient(rec: Raw, body: Record<string, unknown>): string {
  if (FORCE_CLIENT) return FORCE_CLIENT;
  const byPath = clientFromPath(rec.path ?? "");
  if (byPath !== null) return byPath;
  return clientFromUserAgent(rec, body);
}

/** 路径里带 `/opencode/` 即 opencode（最可靠的判据）。 */
function clientFromPath(path: string): string | null {
  return path.includes("/opencode/") ? "opencode" : null;
}

/** 退而看 UA，最后看正文措辞（Delphi 评审的特征词）。 */
function clientFromUserAgent(rec: Raw, body: Record<string, unknown>): string {
  const ua = userAgentOf(rec);
  const byUa = clientFromUa(ua);
  if (byUa !== null) return byUa;
  return clientFromBody(body);
}

function userAgentOf(rec: Raw): string {
  return (rec.request_headers?.["user-agent"] ?? "").toLowerCase();
}

function clientFromUa(ua: string): string | null {
  if (/opencode/.test(ua)) return "opencode";
  return /node|undici|axios/.test(ua) ? "delphi" : null;
}

/** 正文里出现评审特征词 → delphi。 */
function clientFromBody(body: Record<string, unknown>): string {
  const msgs = JSON.stringify(body.messages ?? body.system ?? "");
  return /Delphi|delphi-review|专家|APPROVED/.test(msgs) ? "delphi" : "unknown";
}
type Parsed = { response: Record<string, unknown>; finish: string | null; streamed: boolean };

function sseFrames(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((d) => d.length > 0 && d !== "[DONE]");
}

/** 响应解析入口：SSE / 非流式两路各自成函数（原文的判定与解析混在一处 CCN 超 15）。 */
function parseResponse(rec: Raw): Parsed {
  const text = rec.response_body ?? "";
  return isSse(rec, text) ? parseStreamed(text) : parseNonStreamed(text);
}

function isSse(rec: Raw, text: string): boolean {
  const ct = (rec.content_type ?? "").toLowerCase();
  return ct.includes("text/event-stream") || text.startsWith("data:") || text.includes("\ndata:");
}

function parseStreamed(text: string): Parsed {
  const frames = sseFrames(text);
  let finish: string | null = null;
  for (const f of frames) finish = finishOfFrame(f) ?? finish;
  return { response: { chunks: frames }, finish, streamed: true };
}

/** 单帧 finish_reason（非 JSON 帧忽略——原文仍保留在 chunks 里）。 */
function finishOfFrame(frame: string): string | null {
  try {
    return nonEmptyOrNull(finishReasonOf(JSON.parse(frame) as Record<string, any>));
  } catch {
    return null;
  }
}

/** 各协议线格式里结束原因的位置（chat / delta / 顶层）。 */
function finishReasonOf(o: Record<string, any>): unknown {
  return o?.choices?.[0]?.finish_reason ?? o?.delta?.stop_reason ?? o?.stop_reason ?? null;
}

function nonEmptyOrNull(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}
function parseNonStreamed(text: string): Parsed {
  const o = parseJsonObject(text);
  if (o === null) return { response: { raw: text }, finish: null, streamed: false };
  const choice = o.choices?.[0];
  const finish = choice?.finish_reason ?? o.stop_reason ?? null;
  return { response: responseOf(o, choice, finish), finish: finish ?? null, streamed: false };
}

/** 非流式响应体：只有存在于输入里的可选字段才写出（避免把 undefined 落成键）。 */
function responseOf(o: Record<string, any>, choice: any, finish: unknown): Record<string, unknown> {
  const response: Record<string, unknown> = { finish_reason: finish, content: contentOf(o, choice) };
  applyOptionalFields(response, choice);
  return response;
}

function applyOptionalFields(response: Record<string, unknown>, choice: any): void {
  if (choice?.message?.reasoning_content) response.reasoning_content = choice.message.reasoning_content;
  if (choice?.message?.tool_calls) response.tool_calls = choice.message.tool_calls;
}
function parseJsonObject(text: string): Record<string, any> | null {
  try {
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return null;
  }
}

/** content 提取：message.content 优先，其次顶层 content（字符串或 blocks 数组拼接）。 */
function contentOf(o: Record<string, any>, choice: any): string {
  const content =
    choice?.message?.content ??
    (Array.isArray(o.content) ? o.content.map((b: any) => b?.text ?? "").join("") : o.content) ??
    "";
  return typeof content === "string" ? content : JSON.stringify(content);
}

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

let corruptLines = 0;

// 逐行流式读：录制文件已达数百 MB，readFileSync 整体成串会撞 V8 单字符串 512MB 上限（ERR_STRING_TOO_LONG）
async function loadRaw(): Promise<Raw[]> {
  if (!existsSync(IN)) {
    console.error(`[split] 找不到 ${IN}——capture-proxy 未采集或路径不对`);
    process.exit(1);
  }
  const out: Raw[] = [];
  const rl = createInterface({
    input: createReadStream(IN, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const l of rl) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as Raw);
    } catch {
      // 整机被硬切（WSL panic / 断电）时最后半行会留在文件里；坏行剔除，其余照常成判据
      corruptLines++;
    }
  }
  return out;
}

/** 挑出可参与判据的 chat 请求（按时间排序）；剔除的每一类都写明原因。 */
function selectChatRequests(raws: Raw[], skipped: string[]): Raw[] {
  return raws
    .filter((r) => {
      if (r.truncated) {
        skipped.push(`#${r.capture_seq ?? "?"} ${r.path} -> ${r.response_status}（客户端中断/截断，不计入判据）`);
        return false;
      }
      if (looksLikeChat(r.path, r.method)) return true;
      skipped.push(`#${r.capture_seq ?? "?"} ${r.method} ${r.path} -> ${r.response_status}（非 chat 请求）`);
      return false;
    })
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
}

/** 找这条请求延续的既有会话：同客户端同模型，且末轮 messages 是新 messages 的前缀。 */
function findContinuation(
  sessions: readonly Session[],
  client: string,
  model: string,
  curStrs: readonly string[],
  strsOf: (s: Session) => readonly string[],
): Session | undefined {
  return [...sessions]
    .reverse()
    .find((s) => s.client === client && s.model === model && isContinuation(strsOf(s), curStrs));
}

function buildSessions(raws: Raw[]): { sessions: Session[]; skipped: string[] } {
  const st: BuildState = { sessions: [], skipped: [] };
  // 800+ 条交换 × MB 级 body 下逐次 stringify 是平方级开销；每会话缓存其末轮 messages 的串
  const prevCache: PrevCache = { bySession: new Map(), strsOf };
  for (const rec of selectChatRequests(raws, st.skipped)) classifyRecord(st, prevCache, rec);
  return { sessions: st.sessions, skipped: st.skipped };
}

/** 构建过程中的累加状态。 */
interface BuildState {
  readonly sessions: Session[];
  readonly skipped: string[];
}

/** 每个会话"末轮 messages 的 JSON 串"缓存（首次求值后复用）。 */
interface PrevCache {
  readonly bySession: Map<Session, string[]>;
  readonly strsOf: (s: Session) => string[];
}

/** 缓存访问器：按会话惰性求值，命中即复用。 */
function strsOf(s: Session): string[] {
  return lastMessages(s).map((m) => JSON.stringify(m));
}

/** 一条录制记录：解析得出的话就并进已有会话或开启新会话，否则记入 skipped。 */
function classifyRecord(st: BuildState, cache: PrevCache, rec: Raw): void {
  const parsed = parseChatBody(rec, st.skipped);
  if (parsed === null) return;
  const ex = exchangeOf(rec, parsed.body);
  const cand = findContinuation(st.sessions, parsed.client, parsed.model, parsed.strs, (s) => cachedStrs(cache, s));
  attachOrOpen(st, cache, cand, { model: parsed.model, client: parsed.client, rec, ex });
}

/** 解析 request_body；不可解析时记入 skipped 并返回 null。 */
function parseChatBody(rec: Raw, skipped: string[]): { body: Record<string, unknown>; model: string; client: string; strs: string[] } | null {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rec.request_body) as Record<string, unknown>;
  } catch {
    skipped.push(`#${rec.capture_seq} ${rec.path}：request_body 非 JSON，丢弃`);
    return null;
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return {
    body,
    model: String(body.model ?? "unknown-model"),
    client: detectClient(rec, body),
    strs: messages.map((m) => JSON.stringify(m)),
  };
}

function exchangeOf(rec: Raw, body: Record<string, unknown>): Exchange {
  return { request_body: body, response_status: rec.response_status, response: parseResponse(rec).response };
}

/** 缓存命中即返回，否则求值并存入。 */
function cachedStrs(cache: PrevCache, s: Session): string[] {
  const hit = cache.bySession.get(s);
  if (hit !== undefined) return hit;
  const fresh = cache.strsOf(s);
  cache.bySession.set(s, fresh);
  return fresh;
}

/** 接续到已有会话，或开启一个新会话。 */
function attachOrOpen(
  st: BuildState,
  cache: PrevCache,
  cand: Session | null,
  next: { model: string; client: string; rec: Raw; ex: Exchange },
): void {
  if (cand !== null) {
    cand.exchanges.push(next.ex);
    cache.bySession.delete(cand); // 末轮已变，缓存作废
    return;
  }
  st.sessions.push({
    key: sha(`${next.model}|${st.sessions.length}|${next.rec.ts}`),
    model: next.model,
    client: next.client,
    exchanges: [next.ex],
  });
}

function lastMessages(s: Session): unknown[] {
  const b = s.exchanges[s.exchanges.length - 1]?.request_body as Record<string, unknown> | undefined;
  return Array.isArray(b?.messages) ? (b!.messages as unknown[]) : [];
}

function pick(sessions: Session[], n: number): Session[] {
  return [...sessions]
    .sort((a, b) => b.exchanges.length - a.exchanges.length || (a.client === "unknown" ? 1 : 0) - (b.client === "unknown" ? 1 : 0))
    .slice(0, n);
}

function validate(sessions: Session[]): string[] {
  return sessions.flatMap(problemsInSession);
}

/** 单个会话的全部问题（空数组 = 合规）。 */
function problemsInSession(s: Session): string[] {
  return [...clientProblems(s), ...exchangeProblems(s)];
}

function clientProblems(s: Session): string[] {
  if (s.client === "opencode" || s.client === "delphi") return [];
  return [`${s.key}: client=${s.client}（规格要求 opencode|delphi，用 --client 标注）`];
}

/** 每个 exchange 都要有终止帧与状态码。 */
function exchangeProblems(s: Session): string[] {
  if (s.exchanges.length < 1) return [`${s.key}: exchanges 为空`];
  return s.exchanges.flatMap((ex, i) => problemsInExchange(s, ex, i));
}

function problemsInExchange(s: Session, ex: Exchange, index: number): string[] {
  const label = `${s.key} exchange#${index + 1}`;
  return [...terminationProblems(ex.response, label), ...statusProblems(ex, label)];
}

/** 流式要有含 finish_reason 的终止帧；非流式要有 finish_reason 字段。 */
function terminationProblems(response: unknown, label: string): string[] {
  const r = response as Record<string, any>;
  if (r.chunks) return hasTerminalFrame(r.chunks) ? [] : [`${label}: 流式 chunks 缺含 finish_reason 的终止帧`];
  return "finish_reason" in r ? [] : [`${label}: 非流式响应缺 finish_reason（raw 体？）`];
}

function hasTerminalFrame(chunks: readonly string[]): boolean {
  return chunks.some((c) => /"(finish_reason|stop_reason)"\s*:\s*"[^"]+"/.test(c));
}

function statusProblems(ex: Exchange, label: string): string[] {
  return typeof ex.response_status === "number" ? [] : [`${label}: response_status 缺失`];
}

function report(sessions: Session[], skipped: string[], problems: string[]): void {
  const all = sessions.flatMap((s) => s.exchanges);
  console.log("── G-CANARY #E 录制核对清单 ──");
  console.log(
    `会话数: ${sessions.length}（要求 ≥${REQUIRE}）  交换数: ${all.length}  其中流式: ${countStreamed(all)}`,
  );
  for (const s of sessions) console.log(sessionLine(s));
  console.log(`finish_reason 分布（基线臂）: ${formatDistribution(finishDistribution(all))}`);
  console.log(`provider 拒绝样本（非 2xx，判据②输入）: ${countRejected(all)}/${all.length}`);
  reportNotices(skipped, problems);
}

/** 流式交换数。 */
function countStreamed(exchanges: readonly Exchange[]): number {
  return exchanges.filter((ex) => (ex.response as Record<string, any>).chunks).length;
}

/** 单个会话的一行摘要。 */
function sessionLine(s: Session): string {
  const first = s.exchanges[0]?.response as Record<string, any>;
  const status = s.exchanges.map((e) => e.response_status).join(",");
  return (
    `  ${s.key} client=${s.client} model=${s.model} exchanges=${s.exchanges.length} ` +
    `status=${status} body=${bodySummary(first)}`
  );
}

/** 首个 exchange 的正文摘要：流式给帧数，非流式给内容前缀。 */
function bodySummary(first: Record<string, any> | undefined): string {
  if (first?.chunks) return `chunks:${first.chunks.length}`;
  return JSON.stringify(String(first?.content ?? "")).slice(0, 40);
}

/** 各 finish_reason 的出现次数。 */
function finishDistribution(exchanges: readonly Exchange[]): Map<string, number> {
  const fr = new Map<string, number>();
  for (const ex of exchanges) {
    const label = finishLabelOf(ex.response as Record<string, any>);
    fr.set(label, (fr.get(label) ?? 0) + 1);
  }
  return fr;
}

/** 结束原因：流式取最后一个终止帧里的值，非流式取字段，都没有则打印 `none`。 */
function finishLabelOf(r: Record<string, any>): string {
  const frame = r.chunks ? lastTerminalFrame(r.chunks) : null;
  if (frame !== null) return matchFinish(frame) ?? "?";
  return String(r.finish_reason ?? "none");
}

function lastTerminalFrame(chunks: readonly string[]): string | null {
  const reversed = [...chunks].reverse();
  return reversed.find((c) => /"(finish_reason|stop_reason)"\s*:\s*"[^"]+"/.test(c)) ?? null;
}

function matchFinish(frame: string): string | null {
  const m = frame.match(/"(?:finish_reason|stop_reason)"\s*:\s*"([^"]+)"/);
  return m === null ? null : m[1]!;
}

function formatDistribution(fr: ReadonlyMap<string, number>): string {
  return [...fr.entries()].map(([k, v]) => `${k}=${v}`).join(" ");
}

/** 非 2xx 的交换数。 */
function countRejected(exchanges: readonly Exchange[]): number {
  return exchanges.filter((ex) => ex.response_status < 200 || ex.response_status >= 300).length;
}

/** 坏行、丢弃样本与规格问题的提示（都存在时才输出）。 */
function reportNotices(skipped: readonly string[], problems: readonly string[]): void {
  if (corruptLines) console.log(`坏行剔除: ${corruptLines} 行（JSON 不完整，通常由采集进程被硬切造成）`);
  if (skipped.length) console.log(`丢弃: ${skipped.length} 条\n` + skipped.slice(0, 8).map((s) => `  - ${s}`).join("\n"));
  if (problems.length === 0) return console.log("规格问题: 0");
  console.log(`规格问题: ${problems.length}`);
  for (const p of problems.slice(0, 20)) console.log(`  ! ${p}`);
}

/** CHECK_ONLY：读取已落盘的 session 文件；读/解析失败带出目录，避免只看到裸 JSON 语法错。 */
function loadExistingSessions(): Session[] {
  if (!existsSync(OUT_DIR)) return [];
  try {
    return readdirSync(OUT_DIR)
      .filter((f) => /^session-\d+\.json$/.test(f))
      .sort()
      .map((f) => {
        const o = JSON.parse(readFileSync(`${OUT_DIR}/${f}`, "utf8")) as { session_id: string } & Omit<Session, "key">;
        return { key: o.session_id, client: o.client, model: o.model, exchanges: o.exchanges };
      });
  } catch (err) {
    throw new Error(`读取 ${OUT_DIR}/session-*.json 失败: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** 写盘：目录缺失即建；任一文件写失败抛出带目录上下文的错误（避免半套文件静默留下）。 */
function writeSessions(named: readonly Session[]): void {
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    for (const s of named) {
      const out = {
        session_id: s.key,
        client: s.client,
        model: s.model,
        exchanges: s.exchanges,
      };
      writeFileSync(`${OUT_DIR}/${s.key}.json`, JSON.stringify(out, null, 2) + "\n", "utf8");
    }
  } catch (err) {
    throw new Error(`写入 ${OUT_DIR}/session-*.json 失败: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

async function main(): Promise<void> {
  if (CHECK_ONLY) return checkExisting();
  return await buildAndWrite();
}

/** `--check-only`：只核对已有 session 文件，不重新切分。 */
function checkExisting(): void {
  const sessions = loadExistingSessions();
  console.log(`已有 session 文件: ${sessions.length}（${sessions.map((s) => `${s.key}.json`).join(", ") || "无"}）`);
  report(sessions, [], validate(sessions));
  if (sessions.length < REQUIRE) failShort(sessions.length);
}

/** 正常路径：切分 → 取名 → 核对 → 落盘。 */
async function buildAndWrite(): Promise<void> {
  const { sessions: all, skipped } = buildSessions(await loadRaw());
  const chosen = pick(all, REQUIRE);
  const named = renameSequential(chosen);
  report(named, skipped, validate(named));
  noteDropped(all.length, chosen.length);
  if (DRY_RUN) return console.log("\n--dry-run：未写文件");
  writeAndConfirm(named);
  if (named.length < REQUIRE) failShort(named.length);
}

/** 按取用顺序重命名为 `session-01`、`session-02`…… */
function renameSequential(chosen: readonly Session[]): Session[] {
  return chosen.map((s, i) => ({ ...s, key: `session-${String(i + 1).padStart(2, "0")}` }));
}

/** 有会话因超出配额未被写盘时提示一句（避免"切出来却少了几个"的困惑）。 */
function noteDropped(total: number, kept: number): void {
  if (total <= kept) return;
  console.log(`注：共识别 ${total} 个会话，取 exchanges 最多的 ${kept} 个（多余 ${total - kept} 个未写盘）`);
}

function writeAndConfirm(named: readonly Session[]): void {
  writeSessions(named);
  console.log(`\n已写 ${named.length} 个文件到 ${OUT_DIR}/session-*.json（var/ 已 gitignore，不入 git）`);
}

/** 会话数不足：给出当前值与下一步提示，退出码 1。 */
function failShort(have: number): never {
  console.error(`G-CANARY #E 未达标：${have}/${REQUIRE} —— 继续经 capture-proxy 聊真实会话`);
  process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
