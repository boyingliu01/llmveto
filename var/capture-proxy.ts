// @no-test-required: var/ 一次性本地采集工具（sprint gate 工具，非 src/ 运行时代码），链路已人工烟测
// var/capture-proxy.ts — G-CANARY #E 录制采集代理（sprint-2026-09-27-01）
//
// 链路：opencode/delphi → 本代理(默认 127.0.0.1:8790) → v1 网关(默认 127.0.0.1:8787) → provider
// 每次请求-响应对写一行 JSONL 到 var/canary-sessions/raw-exchanges.jsonl（var/ 已 gitignore，不入仓库）。
// 凭据类头仅在"写入的记录"里打码为 [STRIPPED]，转发给上游时不做任何改动。
// 真实性优先：请求/响应原文原样落盘，SSE 流按收到的字节累积，解析与分session由后续脚本做。
//
// 用法：
//   node var/capture-proxy.ts [--port 8790] [--upstream http://127.0.0.1:8787] \
//        [--out var/canary-sessions/raw-exchanges.jsonl]
// 停止：Ctrl-C。10 条真实会话聊完后，由 orchestrator 分割成 session-NN.json（规格见
// .sprint-state/g-canary-recording-spec.md）。

import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
function argOf(flag: string, def: string): string {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const PORT = Number(argOf("--port", "8790"));
const UPSTREAM = argOf("--upstream", "http://127.0.0.1:8787");
const OUT = argOf("--out", "var/canary-sessions/raw-exchanges.jsonl");
mkdirSync(dirname(OUT), { recursive: true });

const AUTH_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "proxy-authorization",
  "cookie",
]);

const upstream = new URL(UPSTREAM);

function filterHeaders(h: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    out[k] = AUTH_HEADERS.has(k.toLowerCase())
      ? "[STRIPPED]"
      : Array.isArray(v)
        ? v.join(", ")
        : String(v);
  }
  return out;
}

let seq = 0;

process.on("uncaughtException", (err) => {
  // 录制代理是多小时采集的单点：一次未捕获异常会让后续所有会话静默不再落盘，
  // 故记录后继续服务，不退出。
  console.error("[capture] 未捕获异常（已忽略，继续服务）:", err);
});
process.on("unhandledRejection", (err) => {
  console.error("[capture] 未处理 rejection（已忽略，继续服务）:", err);
});

createServer(handleCapture).listen(PORT, "127.0.0.1", () => {
  console.log(`capture-proxy listening on http://127.0.0.1:${PORT} -> ${UPSTREAM}`);
  console.log(`recording to ${OUT}`);
  console.log("(只进 var/ 不入 git；凭据头在记录中打码；正文保持原样供重放验证)");
});

/** 录制一个请求：整体缓冲请求体 → 转发 → 缓冲响应体 → 落盘。 */
function handleCapture(req: IncomingMessage, res: ServerResponse): void {
  res.on("error", (err) => console.error("[capture] 客户端写出错:", err.message));
  const reqChunks: Buffer[] = [];
  req.on("data", (c: Buffer) => reqChunks.push(c));
  req.on("error", (err) => console.error("[capture] 请求流错误:", err.message));
  req.on("end", () => forwardCaptured(req, res, Buffer.concat(reqChunks)));
}

/** 转发已缓冲的请求，并把上游响应边转发边录制。 */
function forwardCaptured(req: IncomingMessage, res: ServerResponse, reqBody: Buffer): void {
  const transport = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  const upReq = transport(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers: forwardHeadersOf(req.headers, reqBody.length),
    },
    (upRes) => relayResponse(req, res, reqBody, upRes),
  );
  upReq.on("error", (err) => onUpstreamError(res, err));
  upReq.end(reqBody);
}

/**
 * 需要转发的请求头。
 *
 * 正文已整体缓冲、content-length 重算；客户端原 transfer-encoding 与重算 framing 冲突，不透传。
 */
function forwardHeadersOf(headers: IncomingHttpHeaders, bodyLength: number): Record<string, string> {
  const fwd: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (isFramingHeader(k)) continue;
    fwd[k] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  if (bodyLength > 0) fwd["content-length"] = String(bodyLength);
  return fwd;
}

function isFramingHeader(name: string): boolean {
  const lk = name.toLowerCase();
  return lk === "host" || lk === "content-length" || lk === "transfer-encoding";
}

/** 把上游响应边转发给客户端边缓冲；任一端提前结束都落盘并标 truncated。 */
function relayResponse(
  req: IncomingMessage,
  res: ServerResponse,
  reqBody: Buffer,
  upRes: IncomingMessage,
): void {
  const st: RelayState = { chunks: [], recorded: false };
  // 客户端中途断开（opencode Esc/超时/整终端被硬切）时 res.write 会抛错，
  // 未处理即拖垮整个代理；故这里只向已断开的连接丢弃写失败，落盘照常。
  const forward = (c: Buffer) => {
    st.chunks.push(c);
    writeQuietly(res, c);
  };
  const finalize = (truncated: boolean) => finishOnce(st, req, reqBody, upRes, res, truncated);
  upRes.on("data", forward);
  upRes.on("end", () => finalize(false));
  upRes.on("error", (err) => {
    console.error("[capture] 上游响应流中断:", err.message);
    finalize(true);
  });
  // 客户端断开：仍把已收到的部分落盘并标 truncated，供切分脚本剔除
  res.on("close", () => {
    if (st.recorded) return;
    upRes.destroy();
    finalize(true);
  });
  res.writeHead(upRes.statusCode ?? 502, upRes.headers);
}

interface RelayState {
  readonly chunks: Buffer[];
  recorded: boolean;
}

/** 只落盘一次；重复调用（end 与 close 竞争）直接忽略。 */
function finishOnce(
  st: RelayState,
  req: IncomingMessage,
  reqBody: Buffer,
  upRes: IncomingMessage,
  res: ServerResponse,
  truncated: boolean,
): void {
  if (st.recorded) return;
  st.recorded = true;
  endQuietly(res);
  writeRecord(recordOf(req, reqBody, upRes, Buffer.concat(st.chunks), truncated));
}

/** 向客户端写一块；连接已断时忽略错误（录制继续）。 */
function writeQuietly(res: ServerResponse, chunk: Buffer): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(chunk);
  } catch {
    // 连接已断，记录继续
  }
}

/** 上游请求失败：回 502（客户端已断则跳过）。 */
function onUpstreamError(res: ServerResponse, err: unknown): void {
  console.error(`[capture] upstream error: ${String(err)}`);
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "capture_proxy_upstream_error", message: String(err) } }));
  } catch (writeErr) {
    console.error("[capture] 错误响应写出失败（客户端已断）:", writeErr);
  }
}

/** 一条录制记录（字段与原实现一致：切分脚本按这些键读）。 */
function recordOf(
  req: IncomingMessage,
  reqBody: Buffer,
  upRes: IncomingMessage,
  respBody: Buffer,
  truncated: boolean,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    capture_seq: ++seq,
    ts: new Date().toISOString(),
    method: req.method,
    path: req.url,
    request_headers: filterHeaders(req.headers),
    request_body: reqBody.toString("utf8"),
    response_status: upRes.statusCode ?? 0,
    content_type: upRes.headers["content-type"] ?? null,
    response_body: respBody.toString("utf8"),
  };
  if (truncated) record.truncated = true;
  return record;
}

/** 落盘并打印一行摘要。落盘失败只告警——录制工具不该影响被录的流量。 */
function writeRecord(record: Record<string, unknown>): void {
  try {
    appendFileSync(OUT, JSON.stringify(record) + "\n", "utf8");
  } catch (err) {
    console.error("[capture] 落盘失败（不影响转发）:", err);
  }
  console.log(summaryOf(record));
}

/** 控制台摘要（只给人工扫一眼用，不参与切分）。 */
function summaryOf(record: Record<string, unknown>): string {
  const mark = record.truncated === true ? " [TRUNCATED]" : "";
  return (
    `[capture #${String(record.capture_seq)}] ${String(record.ts)} ` +
    `${String(record.method)} ${String(record.path)} -> ${String(record.response_status)}${mark}`
  );
}
