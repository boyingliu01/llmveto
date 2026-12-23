/**
 * #22 验收：本地受控 mock 中转站覆盖诚实 / 降级 / 升级三情形。
 * 用真实 HTTP server + 真实 fetch（CLI 同款提交路径），不依赖中转站上报的 usage。
 */
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { probeEffort, type EffortQuestion, type EffortSubmission } from "../../src/audit/effort-probe.ts";

type Mode = "honest" | "downgraded" | "upgraded";

let server: Server;
let port: number;
let mode: Mode;

const QUESTIONS: readonly EffortQuestion[] = [
  { question: "q1", answer: "GOLDEN" },
  { question: "q2", answer: "GOLDEN" },
];

beforeEach(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as { reasoning_effort?: string; messages?: { content: string }[] };
      const effort = body.reasoning_effort ?? "low";
      const isPaid = effort === "high";
      // 三情形：诚实=仅 paid 给正确答案；降级=都低（都错）；升级=都高（都对）
      const correct = mode === "honest" ? isPaid : mode === "upgraded";
      const answer = correct ? "GOLDEN" : "WRONG";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** 真实 HTTP 提交（CLI 同款：POST /v1/chat/completions，带 reasoning_effort）。 */
const submit = async (effort: string, question: string): Promise<EffortSubmission> => {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", reasoning_effort: effort, messages: [{ role: "user", content: question }] }),
    });
  } catch (err) {
    throw new Error(`effort audit submit failed for ${effort}`, { cause: err });
  }
  const body = (await res.json()) as { choices: { message: { content: string } }[] };
  return { text: body.choices[0]!.message.content };
};

const config = { model: "m", paidEffort: "high", controlEffort: "low", maxPairs: 12 };

describe("effort audit 三情形（真实 mock 中转站）", () => {
  it("诚实：paid 系统性优于 control → fulfilled，序贯提前停止", async () => {
    mode = "honest";
    const r = await probeEffort(config, submit, QUESTIONS, () => 0.3);
    expect(r.verdict).toBe("fulfilled");
    expect(r.certified).toBe(true);
    expect(r.pairsUsed).toBeLessThanOrEqual(config.maxPairs);
  });

  it("降级：paid 与 control 同错 → downgraded，不认证", async () => {
    mode = "downgraded";
    const r = await probeEffort(config, submit, QUESTIONS, () => 0.3);
    expect(r.verdict).toBe("downgraded");
    expect(r.certified).toBe(false);
    expect(r.pairs.length).toBe(config.maxPairs); // 跑满仍未认证
  });

  it("升级：低 effort 的 control 也全对 → upgraded，不认证", async () => {
    mode = "upgraded";
    const r = await probeEffort(config, submit, QUESTIONS, () => 0.3);
    expect(r.verdict).toBe("upgraded");
    expect(r.certified).toBe(false);
  });

  it("不依赖中转站上报的 usage：响应体没有 usage 字段也能判定", async () => {
    mode = "honest";
    const r = await probeEffort(config, submit, QUESTIONS, () => 0.3);
    // mock 从未返回 usage；判定只来自响应文本
    expect(r.certified).toBe(true);
  });
});
