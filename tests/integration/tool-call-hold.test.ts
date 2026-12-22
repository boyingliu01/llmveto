import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { startGateway } from "../../src/gateway/server.ts";
import { startMockUpstream, type MockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-V2a-01 / REQ-V2a-14
// @intent #20：含工具调用载荷的帧在归并判定完成前不得交付给客户端——判定一旦落空，
//   agent 可能已按部分参数执行。普通文本帧照常转发；违规时 held 帧不交付，delivered_chunks
//   只反映真正交付的字节。判定标记用 SSE 里稳定的 `tool_calls` 字段名（arguments 值被 JSON 转义，
//   直接比对原始字符串会假阳性）。

let dir: string;
let mock: MockUpstream | null = null;
let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
let evPath: string;

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "llmveto-hold-")); });
afterEach(async () => {
  if (gw) { await gw.close(); gw = null; }
  if (mock) { await mock.close(); mock = null; }
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

async function runStream(chunks: string[], declaredTools?: unknown[]): Promise<string> {
  evPath = join(dir, `ev-${Math.random().toString(36).slice(2)}.jsonl`);
  mock = await startMockUpstream({ transport: "stream", chunks });
  gw = await startGateway({
    config: {
      upstreamBaseUrl: mock.url,
      evidenceWriter: new EvidenceWriter(evPath),
    },
  });
  const r = await fetch(gw.url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-llmveto-transport": "stream" },
    body: JSON.stringify({
      model: "g-test",
      messages: [{ role: "user", content: "run" }],
      ...(declaredTools ? { tools: declaredTools } : {}),
    }),
  });
  return r.text();
}

const toolFrame = (args: string, name?: string): string => {
  const fn: Record<string, unknown> = { arguments: args };
  if (name !== undefined) fn.name = name;
  return JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: fn }] } }] });
};
const textFrame = (t: string): string => JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] });
const declared = [{ type: "function", function: { name: "run", parameters: { type: "object", properties: { cmd: { type: "string" } } } } }];

describe("有界 hold：工具调用载荷帧判定前不交付", () => {
  it("非法 JSON 跨帧归并 → 工具参数帧不交付，只发 veto", async () => {
    const text = await runStream([
      textFrame("before"),
      toolFrame('{"cmd":', "run"),
      toolFrame("}"),
      textFrame("after"),
    ], declared);
    expect(text).toContain("before");
    expect(text).not.toContain("tool_calls"); // 工具参数帧被 hold，违规后丢弃
    expect(text).toContain("veto-mid-stream");
    expect(text).not.toContain("after");
  });

  it("合法工具调用参数在 [DONE] 之前完整交付，不误报", async () => {
    const text = await runStream([
      textFrame("before"),
      toolFrame('{"cmd":"echo', "run"),
      toolFrame('hi"}'),
    ], declared);
    expect(text).toContain("before");
    expect(text).toContain("tool_calls"); // 判定完成后放行
    expect(text).toContain("[DONE]");
    expect(text).not.toContain("veto-mid-stream");
  });

  it("普通文本帧照常交付，不受 hold 影响", async () => {
    const text = await runStream([textFrame("alpha"), textFrame("beta")]);
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
    expect(text).toContain("[DONE]");
  });

  it("有界：工具参数超 256KiB 归并顶 → fail-closed（veto，工具帧不交付）", async () => {
    const big = "x".repeat(150 * 1024);
    const frames = [
      textFrame("before"),
      toolFrame(`{"blob":"${big}`, "run"),
      toolFrame(`${big}"}`),
    ];
    const text = await runStream(frames, declared);
    expect(text).toContain("before");
    expect(text).not.toContain("tool_calls"); // 越顶 → window_overflow → veto，held 丢弃
    expect(text).toContain("veto-mid-stream");
  });
});
