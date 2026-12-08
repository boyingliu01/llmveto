// @no-test-required: 测试在 tests/unit/tls/tunnel.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { createServer as createHttpsServer } from "node:https";
import { type GatewayCore, type ChatOutcome, handleChatCompletions } from "../gateway/core.ts";
import { HTTP_STATUS } from "../shared/http-status.ts";
import { signForHost } from "./cert-cache.ts";
import { buildUpstreamTlsOptions } from "./tunnel.ts";

/**
 * TLS 拦截的核心：终止客户端 TLS，把解密后的请求交给**唯一的**扫描路径。
 *
 * ## 这个文件最重要的一条约束
 *
 * 扫描必须走 `handleChatCompletions`。不能在这里直接调 checker 或自己判 policy——
 * 那会形成第二条判定路径，两条逻辑会慢慢漂移，而 TLS 这条没人测。
 *
 * 这条约束不是靠约定，是靠架构边界强制：`src/tls/` 只能 import `shared` 与 `gateway`，
 * 物理上拿不到 `checkers/` 或 `policy/`。见 tests/unit/architecture-boundaries.test.ts。
 *
 * ## 流程
 *
 *   客户端 ──TLS(我们的证书)──> 网关 ──解密──> handleChatCompletions ──> 判定
 *                                    │
 *                                    └─ allow 时 ──TLS(真证书)──> 上游
 *
 * 注意：当前实现只完成"解密 → 扫描 → 拒绝/交由上游"的前半段。
 * 真正的上游转发走 core 已有的 fetch 路径（core 内部负责），本层不重复实现。
 */

/** 单个 CONNECT 隧道的参数。 */
export interface MitmOptions {
  readonly host: string;
  readonly caDir: string;
  readonly hostDir: string;
  readonly core: GatewayCore;
  /** 请求标识来源（复用 server 的派生规则）。 */
  readonly identify: () => { readonly requestId: string; readonly sessionId: string; readonly turnId: string };
}

/** 把 `ChatOutcome` 写成 HTTP 响应。 */
function writeOutcome(res: import("node:http").ServerResponse, outcome: ChatOutcome): void {
  res.writeHead(outcome.status, { "content-type": outcome.sse !== undefined ? "text/event-stream" : "application/json" });
  res.end(outcome.body);
}

/**
 * 在已建立的客户端 TLS 连接上跑一个 HTTPS 服务器。
 *
 * 用 `https.createServer` 而不是手写 TLS 握手：HTTP 解析（chunked、
 * keep-alive、body 边界）的坑太多，而它已经处理好了。
 */
export function createMitmServer(opts: MitmOptions): ReturnType<typeof createHttpsServer> {
  const signed = signForHost(opts.host, { caDir: opts.caDir, hostDir: opts.hostDir });
  if (signed.status !== "ok" || signed.cert === undefined || signed.key === undefined) {
    throw new Error(`无法为 ${opts.host} 签发证书：${signed.status} ${signed.detail ?? ""}`);
  }

  const server = createHttpsServer({ cert: signed.cert, key: signed.key }, (req, res) => {
    void handleRequest(opts, req, res);
  });
  return server;
}

/** 读完整请求体（带大小上限，防止被打爆内存）。 */
function readBody(req: import("node:http").IncomingMessage, limitBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > limitBytes) {
        reject(new Error(`请求体超过上限 ${limitBytes} 字节`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** 请求体上限（与网关既有行为一致；超限直接拒）。 */
/** 单个 MITM 请求体的硬顶：超过即拒绝，不缓冲进内存。 */
const MAX_BODY_MIB = 8;
const BYTES_PER_MIB = 1024 * 1024;

const MAX_BODY_BYTES = MAX_BODY_MIB * BYTES_PER_MIB;

/**
 * 处理一条解密后的请求。
 *
 * 调用 `handleChatCompletions` 后只做结果转换——判定逻辑一行都不在这里。
 */
async function handleRequest(
  opts: MitmOptions,
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
): Promise<void> {
  try {
    const body = await readBody(req, MAX_BODY_BYTES);
    const id = opts.identify();
    const outcome = await handleChatCompletions(opts.core, {
      body,
      headers: req.headers as Record<string, string>,
      // 上游地址由核心按受管路由解析；TLS 层不参与路由决策
      upstreamUrl: "",
      requestId: id.requestId,
      sessionId: id.sessionId,
      turnId: id.turnId,
      client: "tls-intercept",
      providerId: opts.host,
      endpointHost: opts.host,
      transport: "non-stream",
    });
    writeOutcome(res, outcome);
  } catch (err) {
    // 失败必须收敛成这一个请求的错误，不能冒泡杀死网关
    res.writeHead(HTTP_STATUS.BAD_GATEWAY, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "llmveto:tls-tunnel-failed", message: err instanceof Error ? err.message : String(err) } }));
  }
}

/** 认证上游：返回已建立的上游 TLS 连接（供真实转发使用）。 */
export { buildUpstreamTlsOptions };
