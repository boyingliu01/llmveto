import { describe, expect, it } from "vitest";
import { GatewayCore } from "../src/gateway/core.ts";
import { handleStreaming } from "../src/gateway/stream-delivery.ts";
import type { StreamParams } from "../src/gateway/stream-delivery.ts";
import { EvidenceWriter } from "../src/evidence/writer.ts";
import { createDangerousCommandDedup } from "../src/checkers/dangerous-command-scan.ts";
import { CHECKER_THREAT_BY_ID } from "../src/gateway/registry.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @test REQ-V2a-01 / REQ-V2bA-15
// @intent 流式交付（2026-12-04 从 core.ts 拆出的 252 行）独立成模块后，必须仍能只凭注入的
//         窄接口工作——本测试就是"窄接口够不够用"的判据。它不经过 HTTP server，
//         直接喂 SSE 帧，因此能精确断言"哪一帧被交付、哪一帧被 veto"。
//
//         真实 socket 上的端到端行为仍由 tests/integration 覆盖；这里补的是拆分带来的
//         接线风险：若 stream-delivery 实际依赖了 core 的私有状态，这个文件会构造失败。

const dir = mkdtempSync(join(tmpdir(), "llmveto-sd-"));
const core = new GatewayCore({
  upstreamBaseUrl: "http://127.0.0.1:1",
  evidenceWriter: new EvidenceWriter(join(dir, "e.jsonl")),
});

/** 把若干 SSE data 值包成可读流。 */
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

function params(frames: readonly string[] | null, over: Partial<StreamParams> = {}): StreamParams {
  return {
    core,
    helpers: {
      flatten: (inputs) => inputs.flatMap((i) => i.result.evidence.map((f) => f as never)),
      reasonOf: () => undefined,
      withDedupScan: (_m, regular) => regular,
    },
    body: frames === null ? null : sseStream(frames),
    requested: "g-deepseek-flash",
    responseMeta: {},
    requestInputs: [],
    degraded: false,
    reqFindings: [],
    forwardedBody: "{}",
    canaryMeta: null,
    gwReasons: undefined,
    cmdDedup: createDangerousCommandDedup(),
    ...over,
  };
}

async function drain(out: ReturnType<typeof handleStreaming>): Promise<string[]> {
  const chunks: string[] = [];
  if (out.sse === undefined) return chunks;
  for await (const c of out.sse) chunks.push(c);
  return chunks;
}

const benign = (t: string): string =>
  JSON.stringify({ model: "g-deepseek-flash", choices: [{ index: 0, delta: { content: t } }] });

describe("handleStreaming（窄接口注入）", () => {
  it("无响应体 → 零交付、场景 3、不产 finding", () => {
    const out = handleStreaming(params(null), (id) => CHECKER_THREAT_BY_ID[id]);
    expect(out.deliveredChunks).toBe(0);
    expect(out.scenario).toBe("3");
    expect(out.findings).toEqual([]);
    expect(out.modelResponded).toBeNull();
  });

  it("逐帧上报的 model 被记录（流式下 body 恒空，这是唯一来源）", async () => {
    const out = handleStreaming(params([benign("a"), benign("b")]), (id) => CHECKER_THREAT_BY_ID[id]);
    await drain(out);
    expect(out.modelResponded).toBe("g-deepseek-flash");
    expect(out.deliveredChunks).toBe(2);
    expect(out.actionTaken).toBe("allowed");
  });

  it("[DONE] 不计数为交付帧，但会转发", async () => {
    const out = handleStreaming(params([benign("a"), "[DONE]"]), (id) => CHECKER_THREAT_BY_ID[id]);
    const chunks = await drain(out);
    expect(out.deliveredChunks).toBe(1);
    expect(chunks.some((c) => c.includes("[DONE]"))).toBe(true);
  });

  it("命中阻断类 checker → 当前帧起不交付，并置终止", async () => {
    // 隐形字符是阻断类（invisible-unicode-scan）；把它放进第二帧。
    const poisoned = JSON.stringify({
      model: "g-deepseek-flash",
      choices: [{ index: 0, delta: { content: "watermark\u200bprobe" } }],
    });
    const out = handleStreaming(params([benign("ok"), poisoned, benign("after")]), (id) => CHECKER_THREAT_BY_ID[id]);
    const chunks = await drain(out);
    expect(out.actionTaken).toBe("terminated_after_delivery");
    // 命中前的良性帧已交付，命中帧与之后的帧都没有
    expect(out.deliveredChunks).toBe(1);
    expect(chunks.some((c) => c.includes("after"))).toBe(false);
    expect(chunks.join("")).toContain("veto-mid-stream");
  });

  it("上游回整段 JSON（非 SSE 帧）也先扫描再转发", async () => {
    const out = handleStreaming(params([benign("whole-body")]), (id) => CHECKER_THREAT_BY_ID[id]);
    const chunks = await drain(out);
    expect(chunks.join("")).toContain("whole-body");
  });
});
