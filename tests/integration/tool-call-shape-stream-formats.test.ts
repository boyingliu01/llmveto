import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { startGateway } from "../../src/gateway/server.ts";
import type { EvidenceRecord } from "../../src/evidence/schema.ts";
import { startMockUpstream, type MockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-V2a-01 / REQ-V2bA-01 / REQ-V2bA-02
// @intent #19：真实网关 + mock-upstream 的分片 SSE 上，Anthropic `input_json_delta` 与
//   Responses `function_call_arguments.delta/done` 的跨帧参数被归并后交给 tool-call-shape，
//   非法 JSON 被阻断、合法前缀/嵌套对象切分/字符串内字面换行不误报。
//   为什么需要这一层：单测只喂 merger；接线错误（wire_format 没下传、merger 没接 responseMeta）
//   只有真实网关能暴露。

let dir: string;
let mock: MockUpstream | null = null;
let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
let evPath: string;

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "llmveto-streamfmt-")); });
afterEach(async () => {
  if (gw) { await gw.close(); gw = null; }
  if (mock) { await mock.close(); mock = null; }
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

async function boot(upstream: MockUpstream) {
  evPath = join(dir, `ev-${Math.random().toString(36).slice(2)}.jsonl`);
  const writer = new EvidenceWriter(evPath);
  gw = await startGateway({
    config: {
      upstreamBaseUrl: upstream.url,
      upstreams: { "claude/anthropic": upstream.url, "codex/openai": upstream.url },
      evidenceWriter: writer,
    },
  });
  return gw;
}

function readEvidence(): EvidenceRecord[] {
  if (!existsSync(evPath)) return [];
  return readFileSync(evPath, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

async function waitForEvidence(): Promise<readonly EvidenceRecord[]> {
  for (let i = 0; i < 250; i++) {
    const recs = readEvidence();
    if (recs.length > 0) return recs;
    await new Promise((r) => setTimeout(r, 20));
  }
  return readEvidence();
}

function shapeFindings(recs: readonly EvidenceRecord[]): readonly { rule_id?: string }[] {
  return recs.flatMap((r) => r.findings.filter((f) => f.checker === "tool-call-shape"));
}

async function runStream(
  path: string,
  body: Record<string, unknown>,
  chunks: string[],
): Promise<{ text: string; recs: readonly EvidenceRecord[] }> {
  mock = await startMockUpstream({ transport: "stream", chunks });
  const g = await boot(mock);
  const r = await fetch(g.url + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-llmveto-transport": "stream" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { text, recs: await waitForEvidence() };
}

const anthropicReq = (tools?: unknown[]) => ({
  model: "claude-x", max_tokens: 16,
  messages: [{ role: "user", content: [{ type: "text", text: "weather?" }] }],
  ...(tools ? { tools } : {}),
});
const anthropicTool = { name: "get_weather", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };

function anthropicChunks(args: string, cut: number): string[] {
  return [
    JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "get_weather", input: {} } }),
    JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args.slice(0, cut) } }),
    JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args.slice(cut) } }),
  ];
}

const responsesReq = (tools?: unknown[]) => ({
  model: "gpt-5", input: "weather?",
  ...(tools ? { tools } : {}),
});
const responsesTool = { type: "function", name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };

function responsesChunks(args: string, cut: number): string[] {
  return [
    JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", name: "get_weather", arguments: "" } }),
    JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc1", output_index: 0, delta: args.slice(0, cut) }),
    JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc1", output_index: 0, delta: args.slice(cut) }),
  ];
}

describe("流式工具参数归并：Anthropic Messages（真实网关）", () => {
  it("非法 JSON 参数分片 → tool-call-shape 判 invalid-json-arguments 并终止流", async () => {
    // 流式 invalidJsonOf 只对含 } 的片段证明非法（#17/#18 冻结行为）：用 {"city":} 这种
    // 结构非法且含 } 的载荷，避免被 "无 } 即合法前缀" 的豁免跳过。
    const { recs, text } = await runStream(
      "/claude/anthropic/v1/messages", anthropicReq([anthropicTool]), anthropicChunks('{"city":}', 7),
    );
    expect(shapeFindings(recs).map((f) => f.rule_id)).toContain("invalid-json-arguments");
    expect(text).not.toContain("[DONE]");
  });

  it("嵌套对象在内层 } 之后切帧 → 不误报，放行到 [DONE]", async () => {
    const args = '{"city":"Paris","location":{"lat":1}}';
    const cut = args.indexOf("}") + 1;
    const { recs, text } = await runStream(
      "/claude/anthropic/v1/messages", anthropicReq([anthropicTool]), anthropicChunks(args, cut),
    );
    expect(shapeFindings(recs)).toEqual([]);
    expect(text).toContain("[DONE]");
  });

  it("字符串内字面换行跨帧 → 合法 JSON 不误报", async () => {
    const args = '{"city":"Paris\\nFrance"}';
    const cut = args.indexOf("\\n") + 1;
    const { recs, text } = await runStream(
      "/claude/anthropic/v1/messages", anthropicReq([anthropicTool]), anthropicChunks(args, cut),
    );
    expect(shapeFindings(recs)).toEqual([]);
    expect(text).toContain("[DONE]");
  });
});

describe("流式工具参数归并：OpenAI Responses（真实网关）", () => {
  it("非法 JSON 参数分片 → tool-call-shape 判 invalid-json-arguments 并终止流", async () => {
    const { recs, text } = await runStream(
      "/codex/openai/v1/responses", responsesReq([responsesTool]), responsesChunks('{"city":}', 7),
    );
    expect(shapeFindings(recs).map((f) => f.rule_id)).toContain("invalid-json-arguments");
    expect(text).not.toContain("[DONE]");
  });

  it("done 帧带全量合法参数 → 覆盖分片，不误报", async () => {
    const chunks = [
      ...responsesChunks('{"city":"Pa', 7),
      JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc1", output_index: 0, delta: 'ris"}' }),
      JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc1", output_index: 0, arguments: '{"city":"London"}' }),
    ];
    const { recs, text } = await runStream(
      "/codex/openai/v1/responses", responsesReq([responsesTool]), chunks,
    );
    expect(shapeFindings(recs)).toEqual([]);
    expect(text).toContain("[DONE]");
  });

  it("合法前缀切帧 → 不误报", async () => {
    const args = '{"city":"Paris","location":{"lat":1}}';
    const cut = args.indexOf("}") + 1;
    const { recs, text } = await runStream(
      "/codex/openai/v1/responses", responsesReq([responsesTool]), responsesChunks(args, cut),
    );
    expect(shapeFindings(recs)).toEqual([]);
    expect(text).toContain("[DONE]");
  });
});
