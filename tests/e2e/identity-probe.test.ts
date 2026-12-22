/**
 * #23 e2e：真实 CLI `fingerprint --identity-probe` 对本地 mock 中转站做一次
 * one-shot 身份验证。验证：结构化结果、证据链落盘、不写明文、命令分派。
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/index.ts";

let server: Server;
let port: number;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-identity-"));
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      // 四维统一响应：D0 需要 usage.prompt_tokens，D2 需要冷门知识答案
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        usage: { prompt_tokens: 12 },
        choices: [{ message: { content: "雷克雅未克" } }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

const args = () => [
  "--identity-probe", "provider-a",
  `http://127.0.0.1:${port}`,
  "--model", "m1",
];

describe("e2e: llmveto fingerprint --identity-probe（#23 one-shot）", () => {
  it("输出结构化结果：四维、三类、含 baseline_stale / overall", async () => {
    const r = await runCli("fingerprint", { stateDir: dir, args: args() });
    expect(r.exitCode).toBe(0);
    const result = JSON.parse(r.stdout) as {
      dimensions: { dim: string; category: string }[];
      baseline_stale: boolean;
      overall: string;
    };
    expect(result.dimensions).toHaveLength(4);
    expect(result.dimensions.map((d) => d.dim)).toEqual(["D0", "D1", "D2", "D3"]);
    expect(result.dimensions.map((d) => d.category)).toEqual(["fingerprint", "utility", "utility", "safety"]);
    expect(typeof result.baseline_stale).toBe("boolean");
    expect(["verified", "unverified", "inconclusive"]).toContain(result.overall);
  });

  it("无基线 → inconclusive（不拿没测到冒充通过）", async () => {
    const r = await runCli("fingerprint", { stateDir: dir, args: args() });
    const result = JSON.parse(r.stdout) as { baseline_stale: boolean; overall: string };
    expect(result.baseline_stale).toBe(true);
    expect(result.overall).toBe("inconclusive");
  });

  it("落链到 FingerprintStore，且不含响应明文", async () => {
    await runCli("fingerprint", { stateDir: dir, args: args() });
    const raw = readFileSync(join(dir, "fingerprint.jsonl"), "utf8");
    expect(raw).toContain("probe_feature");
    expect(raw).not.toContain("雷克雅未克"); // 响应明文不入链
  });

  it("参数不全 → exit 2（不默认发探针）", async () => {
    const r = await runCli("fingerprint", { stateDir: dir, args: ["--identity-probe", "p"] });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("fingerprint --identity-probe");
  });
});
