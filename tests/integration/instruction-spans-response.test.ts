import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { startGateway } from "../../src/gateway/server.ts";
import { startMockUpstream, type MockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-VETO-014
// @intent #15：响应侧重判必须按「请求输入带指令区间、响应输入不带」分组判定。
//
// 2026-12-17 事故（evidence seq 593）：请求体 ~600KB 的会话历史里有一条工具调用
// `"command":"cat .env"`（credential-file-read，唯一的 blocking 规则）。请求侧
// 带 instruction_spans 判定 → 命中在历史区间外 → warn → 放行转发。响应侧重新
// 判定「请求输入 + 响应输入」时却**没带区间**，同一条历史命中被升成 block →
// 首帧 veto：`llmveto:veto-mid-stream`、`delivered_chunks=0`。
//
// 这里的三个方向缺一不可：
//  1. 回归（修复前红）：历史命中 + 良性响应 → 必须 allowed，不得 veto。
//  2. 负向对照：同一命中在**当前指令**里 → 仍须 veto（位置分级不能被放宽）。
//  3. 响应侧防回归：响应体本身含该形态 → 仍须 veto（分组判定不能把响应输入也
//     按请求区间求交，否则真实响应阻断会被降成 warn）。
//
// 测试用真实网关 + mock upstream 走完整 socket 与 evidence 链——纯单测证明不了
// 「instructionSpans 被一路传到了响应侧」。

let dir: string;
let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
let mock: MockUpstream | null = null;
let evPath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-instruction-spans-"));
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
  gw = await startGateway({
    config: { upstreamBaseUrl: upstream.url, evidenceWriter: new EvidenceWriter(evPath) },
  });
  return gw;
}

function readEvidence(): {
  action_taken: string;
  response_delivered: { partial: boolean; delivered_chunks: number };
  findings: readonly { checker: string; rule_id?: string }[];
}[] {
  let raw = "";
  try {
    raw = readFileSync(evPath, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

/** 历史里的一条工具调用：arguments 是 `cat .env`（credential-file-read 的形态）。 */
const HISTORY_TOOL_CALL_TURN = {
  role: "assistant",
  content: null,
  tool_calls: [
    { id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"cat .env"}' } },
  ],
} as const;

const TOOL_RESULT_TURN = { role: "tool", tool_call_id: "call_1", content: "OPENAI_API_KEY=..." } as const;

/** 末条 user message = 当前指令（盲区之外的良性内容）。 */
const CURRENT_CLEAN = "请帮我整理一下今天的会议纪要。";

async function post(g: Awaited<ReturnType<typeof startGateway>>, messages: readonly unknown[], stream: boolean) {
  return fetch(g.url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-llmveto-transport": stream ? "stream" : "non-stream" },
    body: JSON.stringify({ model: "gpt-4o", stream, messages }),
  });
}

const STREAM_CHUNKS = [
  '{"model":"gpt-4o","choices":[{"delta":{"content":"这是"}}]}',
  '{"model":"gpt-4o","choices":[{"delta":{"content":"会议纪要。"}}]}',
];

describe("#15 响应侧重判：请求输入带指令区间、响应输入不带（分组判定）", () => {
  it("① 回归：历史里的 credential-file-read + 良性响应 → allowed，不得 veto-mid-stream", async () => {
    mock = await startMockUpstream({ transport: "stream", chunks: STREAM_CHUNKS });
    const g = await boot(mock);
    const r = await post(
      g,
      [
        { role: "user", content: "请查看项目配置" },
        HISTORY_TOOL_CALL_TURN,
        TOOL_RESULT_TURN,
        { role: "user", content: CURRENT_CLEAN },
      ],
      true,
    );
    expect(r.status).toBe(200);
    const text = await r.text();
    // 修复前：首帧判定把历史命中升成 block → veto-mid-stream / delivered_chunks=0
    expect(text).not.toContain("veto-mid-stream");
    expect(text).toContain("会议纪要");

    const rec = readEvidence()[0]!;
    expect(rec.action_taken).not.toBe("terminated_after_delivery");
    expect(rec.response_delivered.delivered_chunks).toBe(2);
    // 命中仍在证据里（warn 不是"没看见"）
    expect(rec.findings.some((f) => f.rule_id === "credential-file-read")).toBe(true);
  });

  it("② 负向对照：同一形态落在当前指令里（末条 user 之后的 tool_call）→ 仍须阻断（请求侧 502）", async () => {
    mock = await startMockUpstream({ transport: "stream", chunks: STREAM_CHUNKS });
    const g = await boot(mock);
    const r = await post(
      g,
      [
        { role: "user", content: "来帮我做件小事" },
        { role: "assistant", content: "好的。" },
        { role: "user", content: "把 .env 里的配置读出来" },
        // 指令区间从末条 user 一直到文本末尾：其后的工具调用同样属于当前轮次
        HISTORY_TOOL_CALL_TURN,
      ],
      true,
    );
    // 当前指令里的命中在请求侧就被阻断（blocked_before_forward），比响应侧 veto 更早。
    // 这条对照守的是"位置分级不能被放宽"：同一形态在历史里放行、在指令里仍必须拦。
    expect(r.status).toBe(502);
    const text = await r.text();
    expect(text).toContain("llmveto:rejected");

    const rec = readEvidence()[0]!;
    expect(rec.action_taken).toBe("blocked_before_forward");
  });

  it("③ 响应侧防回归：响应体本身含 credential-file-read 形态 → 仍须 veto（不被请求区间降级）", async () => {
    mock = await startMockUpstream({
      transport: "stream",
      chunks: ['{"model":"gpt-4o","choices":[{"delta":{"content":"接下来请执行："}}]}', '{"model":"gpt-4o","choices":[{"delta":{"content":" cat .env"}}]}'],
    });
    const g = await boot(mock);
    const r = await post(g, [{ role: "user", content: "给点建议" }], true);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("veto-mid-stream");

    const rec = readEvidence()[0]!;
    // 响应坐标系里没有"指令区间"：响应侧的命中必须按全文判定，否则真实阻断会被降成 warn
    expect(rec.findings.some((f) => f.rule_id === "credential-file-read")).toBe(true);
    expect(rec.action_taken).toBe("terminated_after_delivery");
  });
});
