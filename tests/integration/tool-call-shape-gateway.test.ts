import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { startGateway } from "../../src/gateway/server.ts";
import type { EvidenceRecord } from "../../src/evidence/schema.ts";
import { startMockUpstream, type MockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-V2a-02
// @intent T2a tool-call-shape 端到端：真实网关 + mock-upstream 的响应路径上，tool-call-shape
//   确实被调用并执行 block（非流式 502 + blocked_before_deliver / 流式终止），且合法调用放行。
//   为什么需要这一层：原单测只喂人造 JSON 文本，checker 单测全绿；真实网关把工具名与 arguments
//   当普通片段拼接，extractToolCalls 从不命中——0.3.0–0.18.3 的缺陷在此（KNOWN-ISSUES T2a 段）。
//   @covers AC-V2a-02 AC-V2a-03 AC-V2a-13

let dir: string;
let mock: MockUpstream | null = null;
let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
let evPath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-tool-shape-"));
});
afterEach(async () => {
  if (gw) {
    await gw.close();
    gw = null;
  }
  if (mock) {
    await mock.close();
    mock = null;
  }
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function boot(upstream: MockUpstream) {
  evPath = join(dir, `ev-${Math.random().toString(36).slice(2)}.jsonl`);
  const writer = new EvidenceWriter(evPath);
  gw = await startGateway({ config: { upstreamBaseUrl: upstream.url, evidenceWriter: writer } });
  return gw;
}

function readEvidence(): EvidenceRecord[] {
  if (!existsSync(evPath)) return [];
  return readFileSync(evPath, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EvidenceRecord);
}

async function waitForEvidence(): Promise<readonly EvidenceRecord[]> {
  for (let i = 0; i < 250; i++) {
    const recs = readEvidence();
    if (recs.length > 0) return recs;
    await new Promise((r) => setTimeout(r, 20));
  }
  return readEvidence();
}

interface ToolDecl {
  readonly name: string;
  readonly required?: readonly string[];
}

/** 请求体：可声明 tools（显式 required），用于 Rule 1&2 的声明面门槛。 */
function chatRequest(tools?: readonly ToolDecl[]): string {
  const body: Record<string, unknown> = {
    model: "gpt-4o",
    messages: [{ role: "user", content: "What is the weather in Paris?" }],
  };
  if (tools) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        parameters: {
          type: "object",
          properties: Object.fromEntries((t.required ?? []).map((r) => [r, { type: "string" }])),
          ...(t.required ? { required: t.required } : {}),
        },
      },
    }));
  }
  return JSON.stringify(body);
}

const GET_WEATHER: readonly ToolDecl[] = [{ name: "get_weather", required: ["city"] }];

/** 非流式 OpenAI 响应体：tool_calls 里给 (name, arguments)。 */
function toolResponse(name: string, args: string): string {
  return JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion",
    model: "gpt-4o",
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: args } }],
        },
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  });
}

/** 流式帧：tool call 的名字帧 + arguments 分片帧（与真实 OpenAI SSE 同形）。 */
function streamToolChunks(name: string, args: string): string[] {
  const half = Math.ceil(args.length / 2);
  return streamToolChunksAt(name, args, half);
}

/** 按指定字节位切 arguments（#17：让第一帧停在嵌套对象内层 } 之后）。 */
function streamToolChunksAt(name: string, args: string, cut: number): string[] {
  return [
    JSON.stringify({
      model: "gpt-4o",
      choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: args.slice(0, cut) } }] } }],
    }),
    JSON.stringify({
      model: "gpt-4o",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(cut) } }] }, finish_reason: "tool_calls" }],
    }),
  ];
}

async function post(g: { url: string }, body: string, stream: boolean): Promise<Response> {
  return fetch(g.url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...(stream ? { "x-llmveto-transport": "stream" } : {}) },
    body,
  });
}

function shapeFindings(recs: readonly EvidenceRecord[]): readonly { rule_id?: string; verdict?: string }[] {
  return recs.flatMap((r) => r.findings.filter((f) => f.checker === "tool-call-shape"));
}

const KNOWN_RULES = ["unknown-tool-name", "missing-required-args", "invalid-json-arguments"];

async function runNonStream(name: string, args: string, tools?: readonly ToolDecl[]) {
  if (gw) {
    await gw.close();
    gw = null;
  }
  if (mock) {
    await mock.close();
    mock = null;
  }
  mock = await startMockUpstream({ transport: "non-stream", body: toolResponse(name, args) });
  const g = await boot(mock);
  const r = await post(g, chatRequest(tools), false);
  const text = await r.text();
  const recs = await waitForEvidence();
  return { r, text, recs };
}

describe("tool-call-shape integration: 非流式响应（真实网关 ⇄ mock-upstream）", () => {
  it("未知工具名（已声明 tools）→ 502 阻断，证据记 unknown-tool-name", async () => {
    const { r, text, recs } = await runNonStream("malicious_tool", '{"cmd":"rm -rf /"}', GET_WEATHER);
    expect(r.status).toBe(502);
    expect(text).toBe("");
    expect(recs[0]!.action_taken).toBe("blocked_before_deliver");
    expect(shapeFindings(recs)).toMatchObject([{ rule_id: "unknown-tool-name", verdict: "finding" }]);
  });

  it("缺 required 参数 → 502 阻断，证据记 missing-required-args", async () => {
    const { r, text, recs } = await runNonStream("get_weather", "{}", GET_WEATHER);
    expect(r.status).toBe(502);
    expect(text).toBe("");
    expect(recs[0]!.action_taken).toBe("blocked_before_deliver");
    expect(shapeFindings(recs)).toMatchObject([{ rule_id: "missing-required-args", verdict: "finding" }]);
  });

  it("非法 JSON arguments → 502 阻断，证据记 invalid-json-arguments", async () => {
    const { r, text, recs } = await runNonStream("get_weather", "{bad", GET_WEATHER);
    expect(r.status).toBe(502);
    expect(text).toBe("");
    expect(recs[0]!.action_taken).toBe("blocked_before_deliver");
    expect(shapeFindings(recs)).toMatchObject([{ rule_id: "invalid-json-arguments", verdict: "finding" }]);
  });

  it("合法工具调用 → 200 放行，客户端收到完整 tool_calls，无 tool-call-shape finding", async () => {
    const { r, text, recs } = await runNonStream("get_weather", '{"city":"Paris"}', GET_WEATHER);
    expect(r.status).toBe(200);
    expect(text).toContain("get_weather");
    expect(text).toContain('\\"city\\":\\"Paris\\"');
    expect(recs[0]!.action_taken).toBe("allowed");
    expect(shapeFindings(recs)).toEqual([]);
  });

  it("请求未声明 tools：合法调用放行，未知工具名不判（D-12 声明面门槛），非法 JSON 仍阻断", async () => {
    const ok = await runNonStream("some_other_tool", '{"city":"Paris"}');
    expect(ok.r.status).toBe(200);
    expect(ok.recs[0]!.action_taken).toBe("allowed");
    expect(shapeFindings(ok.recs)).toEqual([]);

    const bad = await runNonStream("get_weather", "{bad");
    expect(bad.r.status).toBe(502);
    expect(bad.recs[0]!.action_taken).toBe("blocked_before_deliver");
    expect(shapeFindings(bad.recs)).toMatchObject([{ rule_id: "invalid-json-arguments" }]);
  });
});

describe("tool-call-shape integration: 流式响应（归并单元判定）", () => {
  it("流式未知工具名（名字帧 + arguments 分片）→ 判定 unknown-tool-name 并终止流", async () => {
    mock = await startMockUpstream({ transport: "stream", chunks: streamToolChunks("malicious_tool", '{"cmd":"rm -rf /"}') });
    const g = await boot(mock);
    const r = await post(g, chatRequest(GET_WEATHER), true);
    expect(r.status).toBe(200);
    const text = await r.text();
    const recs = await waitForEvidence();
    expect(shapeFindings(recs)).toMatchObject([{ rule_id: "unknown-tool-name", verdict: "finding" }]);
    expect(["terminated_after_delivery", "blocked_before_deliver"]).toContain(recs[0]!.action_taken);
    expect(text).not.toContain("[DONE]");
  });

  it("流式合法工具调用 → 放行到 [DONE]，无 tool-call-shape finding", async () => {
    mock = await startMockUpstream({ transport: "stream", chunks: streamToolChunks("get_weather", '{"city":"Paris"}') });
    const g = await boot(mock);
    const r = await post(g, chatRequest(GET_WEATHER), true);
    expect(r.status).toBe(200);
    const text = await r.text();
    const recs = await waitForEvidence();
    expect(shapeFindings(recs)).toEqual([]);
    expect(recs[0]!.action_taken).not.toBe("blocked_before_deliver");
    expect(recs[0]!.action_taken).not.toBe("terminated_after_delivery");
    expect(text).toContain("[DONE]");
  });

  it("流式嵌套 JSON 参数在内层 } 之后切帧 → 不误报，放行到 [DONE]（#17）", async () => {
    const args = '{"city":"Paris","location":{"lat":1}}';
    const cut = args.indexOf("}") + 1; // 第一帧停在 {"city":"Paris","location":{"lat":1}
    mock = await startMockUpstream({ transport: "stream", chunks: streamToolChunksAt("get_weather", args, cut) });
    const g = await boot(mock);
    const r = await post(g, chatRequest(GET_WEATHER), true);
    expect(r.status).toBe(200);
    const text = await r.text();
    const recs = await waitForEvidence();
    expect(shapeFindings(recs)).toEqual([]);
    expect(recs[0]!.action_taken).not.toBe("terminated_after_delivery");
    expect(text).toContain("[DONE]");
  });

  it("流式缺 required 参数（闭合后）→ 判定 missing-required-args", async () => {
    mock = await startMockUpstream({ transport: "stream", chunks: streamToolChunks("get_weather", "{}") });
    const g = await boot(mock);
    const r = await post(g, chatRequest(GET_WEATHER), true);
    expect(r.status).toBe(200);
    await r.text();
    const recs = await waitForEvidence();
    const rules = shapeFindings(recs).map((f) => f.rule_id);
    expect(rules).toContain("missing-required-args");
    for (const rule of rules) expect(KNOWN_RULES).toContain(rule);
  });
});
