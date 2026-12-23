/**
 * #22 e2e：真实 CLI `audit effort` 对本地 mock 中转站做 SWAP 审计。
 * 验证命令接线（不是只测纯函数）：诚实情形认证、退出码恒 0、usage 缺失也能判。
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/index.ts";

let server: Server;
let port: number;
let dir: string;
let mode: "honest" | "downgraded" | "upgraded" = "honest";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-effort-"));
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as { reasoning_effort?: string };
      const isPaid = (body.reasoning_effort ?? "low") === "high";
      const correct = mode === "honest" ? isPaid : mode === "upgraded";
      res.writeHead(200, { "content-type": "application/json" });
      // 刻意不含 usage 字段——判定不依赖中转站上报
      res.end(JSON.stringify({ choices: [{ message: { content: correct ? "GOLDEN" : "WRONG" } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

function questionsFile(): string {
  const p = join(dir, "questions.json");
  try {
    writeFileSync(p, JSON.stringify([{ question: "q1", answer: "GOLDEN" }]));
  } catch (err) {
    throw new Error(`questions file write failed: ${p}`, { cause: err });
  }
  return p;
}

const args = (q: string) => [
  "effort",
  `http://127.0.0.1:${port}`,
  "--model", "m",
  "--paid", "high",
  "--control", "low",
  "--questions", q,
  "--max-pairs", "12",
];

describe("e2e: llmveto audit effort（#22 SWAP 主动探测）", () => {
  it("诚实中转站 → 认证兑现，exit 0", async () => {
    mode = "honest";
    const r = await runCli("audit", { stateDir: dir, args: args(questionsFile()) });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("推理努力审计（SWAP）");
    expect(r.stdout).toContain("fulfilled");
    expect(r.stdout).toContain("是");
  });

  it("降级中转站 → 不认证，exit 0（观察报告不阻断）", async () => {
    mode = "downgraded";
    const r = await runCli("audit", { stateDir: dir, args: args(questionsFile()) });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("downgraded");
    expect(r.stdout).toContain("否");
  });

  it("升级中转站 → upgraded，exit 0", async () => {
    mode = "upgraded";
    const r = await runCli("audit", { stateDir: dir, args: args(questionsFile()) });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("upgraded");
  });

  it("参数不全 → exit 1 + usage", async () => {
    const r = await runCli("audit", { stateDir: dir, args: ["effort", "http://x"] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("usage: llmveto audit effort");
  });
});
