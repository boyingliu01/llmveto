import { describe, expect, it } from "vitest";
import { GatewayCore } from "../src/gateway/core.ts";
import { handleStreaming } from "../src/gateway/stream-delivery.ts";
import type { StreamParams } from "../src/gateway/stream-delivery.ts";
import { STREAM_BUDGET } from "../src/gateway/budget.ts";
import { EvidenceWriter } from "../src/evidence/writer.ts";
import { createDangerousCommandDedup } from "../src/checkers/dangerous-command-scan.ts";
import { CHECKER_THREAT_BY_ID } from "../src/gateway/registry.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @test REQ-V2a-12
// @intent 流式请求级扫描预算（2026-12-09）。
//
// 已有的是**每帧**预算（G1/G3 分档）；缺的是**一条流**的累计上限。攻击面不是
// "单帧耗爆预算"，而是"帧数无界"：单帧耗时被约束，累计耗时 = 帧数 × 单帧耗时。
//
// 超限语义**必须是终止而不是降级**：降级（耗尽后跳过扫描仅转发）会把攻击者可控的
// 终止点变成确定性的未扫描区间——先耗尽预算，之后任意夹带。
//
// 这不是内容判定：达到阈值只说明"网关为这条流花了多少时间"，不能推断该流可疑。
// 因此 reason 用中性的 scan_budget_exhausted，不写成任何暗示危险的词。

const dir = mkdtempSync(join(tmpdir(), "llmveto-sbud-"));
const core = new GatewayCore({
  upstreamBaseUrl: "http://127.0.0.1:1",
  evidenceWriter: new EvidenceWriter(join(dir, "e.jsonl")),
});

function sseStream(frames: readonly string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const payload = frames.map((f) => `data: ${f}\n\n`).join("");
  return new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(payload));
      c.close();
    },
  });
}

function params(frames: readonly string[]): StreamParams {
  return {
    core,
    helpers: {
      flatten: (inputs) => inputs.flatMap((i) => i.result.evidence.map((f) => f as never)),
      reasonOf: () => undefined,
      withDedupScan: (_m, regular) => regular,
    },
    body: sseStream(frames),
    requested: "m",
    responseMeta: {},
    requestInputs: [],
    degraded: false,
    reqFindings: [],
    forwardedBody: "{}",
    canaryMeta: null,
    gwReasons: undefined,
    cmdDedup: createDangerousCommandDedup(),
  };
}

const frame = (t: string): string => JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: t } }] });

describe("流式请求级扫描预算", () => {
  it("正常长度的流不受影响（阈值必须远高于真实分布）", async () => {
    // 实测本机 p99.9 = 2772 帧；这里取远低于阈值但高于 p50 的长度。
    const frames = Array.from({ length: 500 }, (_, i) => frame(`t${i}`));
    const out = handleStreaming(params(frames), (id) => CHECKER_THREAT_BY_ID[id]);
    const chunks: string[] = [];
    for await (const c of out.sse!) chunks.push(c);
    expect(out.actionTaken).toBe("allowed");
    expect(out.reason).toBeUndefined();
    expect(out.deliveredChunks).toBe(500);
  });

  it("超过帧数兜底 → 终止交付，且 reason 是资源成因而非内容命中", async () => {
    // 构造超过帧数阈值（不实际跑那么多帧的真实扫描，用极小阈值注入）。
    const frames = Array.from({ length: STREAM_BUDGET.maxFrames + 10 }, (_, i) => frame(`t${i}`));
    const out = handleStreaming(params(frames), (id) => CHECKER_THREAT_BY_ID[id]);
    const chunks: string[] = [];
    for await (const c of out.sse!) chunks.push(c);
    expect(out.actionTaken).toBe("terminated_after_delivery");
    // 关键：reason 必须能区分"资源终止"与"内容命中"
    expect(out.reason).toBe("scan_budget_exhausted");
    // 未交付全部帧
    expect(out.deliveredChunks).toBeLessThan(frames.length);
  }, 120_000);

  it("预算耗尽不产生任何 finding（它不是内容判定）", async () => {
    const frames = Array.from({ length: STREAM_BUDGET.maxFrames + 10 }, (_, i) => frame(`t${i}`));
    const out = handleStreaming(params(frames), (id) => CHECKER_THREAT_BY_ID[id]);
    for await (const _c of out.sse!);
    // 预算终止不是规则命中，不应伪造一条 finding
    expect(out.findings.filter((f) => f.rule_id === "scan_budget_exhausted")).toEqual([]);
  }, 120_000);

  it("veto 事件里的 reason 让客户端能区分资源耗尽与内容命中", async () => {
    const frames = Array.from({ length: STREAM_BUDGET.maxFrames + 5 }, (_, i) => frame(`t${i}`));
    const out = handleStreaming(params(frames), (id) => CHECKER_THREAT_BY_ID[id]);
    const chunks: string[] = [];
    for await (const c of out.sse!) chunks.push(c);
    const veto = chunks.find((c) => c.includes("veto-mid-stream"));
    expect(veto).toBeDefined();
    // 客户端据此决定"重新请求/缩短上下文"还是"撤回已收到内容"——两者不可互换
    expect(veto).toContain('"reason":"scan_budget_exhausted"');
  }, 120_000);

  it("内容命中触发的中断仍然标 rule_hit（两个信号不可混）", async () => {
    // 隐形字符是阻断类；它必须表现为 rule_hit 而不是被预算信号吞掉。
    const poisoned = JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: "wm\u200bprobe" } }] });
    const out = handleStreaming(params([frame("ok"), poisoned]), (id) => CHECKER_THREAT_BY_ID[id]);
    const chunks: string[] = [];
    for await (const c of out.sse!) chunks.push(c);
    const veto = chunks.find((c) => c.includes("veto-mid-stream"));
    expect(veto).toContain('"reason":"rule_hit"');
    expect(out.reason).not.toBe("scan_budget_exhausted");
  });

  it("STREAM_BUDGET 的取值有明确依据（不是拍数）", () => {
    // 实测：本机 evidence 1296 条样本 chunk_count p99.9=2772、max=2777
    // 阈值必须显著高于观测最大值，否则正常长响应会被截断。
    expect(STREAM_BUDGET.maxFrames).toBeGreaterThan(2777 * 5);
    expect(STREAM_BUDGET.maxScanMs).toBeGreaterThan(0);
  });
});
