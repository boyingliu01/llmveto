import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { startGateway } from "../../src/gateway/server.ts";
import { startMockUpstream, type MockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-VETO-005
// @intent 2026-12-03 实测缺陷：流式响应的模型标签一致性判定与留痕**同时失效**。
//
// 两件事一起坏，且互补掩盖：
//   ① evidence 的 model_responded 取自 `outcome.body`，而流式路径的 body 只有 chunked
//      编码的 "0"（每条 SSE 帧直接转发给客户端，不累积）。于是**每一条**流式记录都是
//      `model_requested: X -> model_responded: null`，99% 的真实交付面无从核对。
//   ② 逐帧扫描每次都会重跑 model-label-consistency，每帧产一条 finding，一条 500 帧的
//      响应就有 500 条 `model-label-mismatch`。最近 688 条记录里它占全部 finding 的 96.6%。
// 结果是 T3a 的告警线恒响 = 没有告警线，而 evidence 里 96.6% 的内容是这一个噪声。

let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
let mock: MockUpstream | null = null;
const dir = mkdtempSync(join(tmpdir(), "llmveto-mlabel-"));

afterEach(async () => {
  if (gw) await gw.close();
  if (mock) await mock.close();
  gw = null;
  mock = null;
});

/** 逐帧都带 model 字段的 OpenAI 兼容 SSE（真实中转站的标准形态）。 */
const frame = (model: string, delta: Record<string, unknown>, finish?: string): string =>
  JSON.stringify({ id: "c1", model, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] });

async function boot(chunks: readonly string[]): Promise<{ url: string; evidence: () => Record<string, unknown>[] }> {
  mock = await startMockUpstream({ transport: "stream", chunks });
  const upstream = mock;
  const writerPath = join(dir, `ev-${Math.random().toString(36).slice(2)}.jsonl`);
  gw = await startGateway({
    config: {
      upstreamBaseUrl: upstream.url,
      evidenceWriter: new EvidenceWriter(writerPath),
      upstreams: { "dsh/ailb": upstream.url },
    },
  });
  return {
    url: gw!.url,
    evidence: () => {
      if (!existsSync(writerPath)) return [];
      return readFileSync(writerPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) as Record<string, unknown>[];
    },
  };
}

async function send(url: string, model: string): Promise<Response> {
  return await fetch(`${url}/dsh/ailb/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
}

const mismatches = (rec: Record<string, unknown>): number =>
  ((rec.findings as { rule_id?: string }[]) ?? []).filter((f) => f.rule_id === "model-label-mismatch").length;

describe("流式响应的模型标签（REQ-VETO-005，2026-12-03 缺陷）", () => {
  it("上游逐帧报同一模型 → evidence 记录 responded=requested，且不产 finding（缺陷①）", async () => {
    const g = await boot([
      frame("g-deepseek-flash", { role: "assistant", content: "he" }),
      frame("g-deepseek-flash", { content: "llo" }),
      frame("g-deepseek-flash", {}, "stop"),
    ]);
    const r = await send(g.url, "g-deepseek-flash");
    await r.text(); // 消费完流，确保 generator 收束、evidence 落链

    const recs = g.evidence();
    expect(recs).toHaveLength(1);
    const rec = recs[0]!;
    expect(rec.model_requested).toBe("g-deepseek-flash");
    // 缺陷①：修复前恒为 null（body 是 chunked 编码的 "0"）
    expect(rec.model_responded).toBe("g-deepseek-flash");
    // 缺陷②：修复前 3 帧 → 3 条重复 finding
    expect(mismatches(rec)).toBe(0);
    expect(rec.action_taken).toBe("allowed");
  });

  it("上游逐帧报的是另一个模型 → 仍然检出（且按请求只记一条，缺陷②）", async () => {
    // 反向守卫：把 T3a 修成"永远不报"会让上一条测试通过而告警线彻底消失。
    const g = await boot([
      frame("cheap-model", { role: "assistant", content: "a" }),
      frame("cheap-model", { content: "b" }),
      frame("cheap-model", { content: "c" }),
      frame("cheap-model", {}, "stop"),
    ]);
    const r = await send(g.url, "g-deepseek-flash");
    await r.text();

    const rec = g.evidence()[0]!;
    expect(rec.model_responded).toBe("cheap-model");
    expect(mismatches(rec)).toBe(1); // 4 帧同一事实 → 1 条，而不是 4 条
    expect(rec.action_taken).toBe("allowed"); // 观测类，不阻断
  });

  it("上游完全不报 model → 仍记为 null 并告警（缺失不等于一致）", async () => {
    const noModel = JSON.stringify({ choices: [{ index: 0, delta: { content: "x" } }] });
    const g = await boot([noModel, noModel]);
    const r = await send(g.url, "g-deepseek-flash");
    await r.text();

    const rec = g.evidence()[0]!;
    expect(rec.model_responded).toBeNull();
    expect(mismatches(rec)).toBe(1);
  });
});
