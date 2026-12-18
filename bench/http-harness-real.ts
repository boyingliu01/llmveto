// @no-test-required: 手动运行的真实上游 bench（不进 CI）。决策逻辑（percentile / isRegression）由
// bench/regression-formula.test.ts 覆盖；测量骨架（sampleDelta/ttftMs）由 bench/http-harness.ts 提供，
// 它已在 tests 的 loopback G1/G2 链路里被真实执行。本文件只把 http-harness 的 mock 上游换成可配置的
// 真实 baseURL，属于"对着真实网络跑一次"的手动工具——网络不稳定，故不作 CI 门。
import { request as tlsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvidenceWriter } from "../src/evidence/writer.ts";
import { startGateway } from "../src/gateway/server.ts";
import { sampleDelta, GW_PATH, type Delta } from "./http-harness.ts";

/**
 * @test REQ-VETO-013
 * @intent 真实网络下的 G1 TTFT 增量基准（issue #14）。
 *
 * 为什么另开一个文件：`bench/http-harness.ts` 的上游是 `startMockUpstream()`——127.0.0.1 的进程内
 * HTTP 服务器。它能回答「网关自己不慢」，回答不了用户真正关心的问题：「在 50ms 往返的真实中转站
 * 前加 1.5ms 与在 5ms 的 loopback mock 前加 1.5ms，是不是不同量级的问题」。
 * 后者要的是**真实 RTT + TLS 建连 + DNS** 下的「经网关 vs 直连」配对增量。
 *
 * 不进 CI：真实网络抖动大、需要凭据、单次跑数百个真实请求要花钱。手动跑：
 *
 *   LLMVETO_BENCH_REAL_UPSTREAM=https://api.openai.com \
 *   LLMVETO_BENCH_REAL_KEY=sk-… \
 *   LLMVETO_BENCH_REAL_MODEL=gpt-4o-mini \
 *   bun run bench/http-harness-real.ts
 *
 * 输出是「逐请求配对 delta」的分位数，口径与 loopback 版一致（见 http-harness.sampleDelta 的注释）。
 */

const WARMUP = 3;
const N = 20;

/** 真实上游的一跳请求：走 TLS（`https:`），带鉴权头；对照 loopback 版用的 `http.request`。 */
function postReal(url: string, body: string, headers: Record<string, string>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const u = new URL(url);
    const t0 = performance.now();
    const payload = Buffer.from(body, "utf8");
    const req = tlsRequest(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(payload.byteLength), ...headers },
      },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => resolve(performance.now() - t0));
      },
    );
    req.on("error", reject);
    req.setTimeout(30_000, () => req.destroy(new Error("real-upstream request timed out")));
    req.end(payload);
  });
}

async function main(): Promise<void> {
  const upstream = process.env.LLMVETO_BENCH_REAL_UPSTREAM;
  const key = process.env.LLMVETO_BENCH_REAL_KEY;
  if (!upstream || !key) {
    console.error(
      "usage: LLMVETO_BENCH_REAL_UPSTREAM=https://api.openai.com LLMVETO_BENCH_REAL_KEY=sk-… " +
        "bun run bench/http-harness-real.ts\n" +
        "\n需要真实上游（baseURL + key）：这就是本基准与 loopback 版的唯一区别。",
    );
    process.exitCode = 1;
    return;
  }
  const model = process.env.LLMVETO_BENCH_REAL_MODEL ?? "gpt-4o-mini";
  const dir = mkdtempSync(join(tmpdir(), "llmveto-bench-real-"));
  const writer = new EvidenceWriter(join(dir, "bench.jsonl"));
  const gw = await startGateway({ config: { upstreamBaseUrl: upstream, evidenceWriter: writer } });
  const headers = { authorization: `Bearer ${key}` };

  try {
    const body = JSON.stringify({ model, messages: [{ role: "user", content: "ping" }] });
    console.log(`real upstream: ${upstream} (model=${model}) — warmup ${WARMUP}, n ${N}`);
    console.log("经网关 = 客户端 → 网关 → 真实上游 → 网关 → 客户端；直连 = 客户端 → 真实上游 → 客户端。");
    const r: Delta = await sampleDelta(
      (url, b) => postReal(url, b, headers),
      gw.url,
      upstream,
      body,
      GW_PATH,
      { warmup: WARMUP, n: N },
    );
    console.log(`真实网络 G1 TTFT delta → p50=${r.p50.toFixed(1)}ms p95=${r.p95.toFixed(1)}ms p99=${r.p99.toFixed(1)}ms`);
    console.log("（对照：loopback mock 上游下的 G1 p95 见 bench/baseline.json；两者不可混谈。）");
  } finally {
    await gw.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1]?.includes("http-harness-real")) await main();
