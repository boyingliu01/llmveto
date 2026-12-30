import { syntheticOpenAiKey } from "../utils/synthetic-secrets.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startMockUpstream, type MockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-ESC-005 / REQ-ESC-006
// @intent 黑盒 CLI：真实入口在非 TTY 下拒绝 allow-once 且不建 grant；真实 `start` 守护进程
//         接线了 escapeGrantDir（502 的 escape.available=true）。

const ROOT = process.cwd();
const SRC_ENTRY = join(ROOT, "src", "cli", "index.ts");

function canBun(): boolean {
  try {
    const r = spawnSync("bun", ["--version"], { encoding: "utf8" });
    return r.status === 0 && !r.error;
  } catch {
    return false;
  }
}

const suite = canBun() ? describe : describe.skip;

function cli(args: string[], env: Record<string, string>) {
  return spawnSync("bun", ["run", SRC_ENTRY, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function evidenceLine(): string {
  return JSON.stringify({
    seq: 1,
    ts: "2026-12-24T00:00:00.000Z",
    action_taken: "blocked_before_forward",
    reason: "rule_hit:openai-sk",
    request_body_sha256: "a".repeat(64),
    findings: [{ checker: "egress-secret-scan", threat: "T1b", verdict: "finding", rule_id: "openai-sk" }],
  });
}

suite("allow-once 黑盒 CLI", () => {
  let dir: string | null = null;
  let mock: MockUpstream | null = null;

  afterEach(async () => {
    if (dir !== null && existsSync(join(dir, "gateway.pid"))) {
      try {
        cli(["stop"], { LLMVETO_STATE_DIR: dir });
      } catch { /* best-effort */ }
    }
    if (mock) {
      await mock.close();
      mock = null;
    }
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it("非 TTY 真实进程：exit 1、说明需要交互终端、不创建 escape-grants", () => {
    dir = mkdtempSync(join(tmpdir(), "llmveto-allow-once-e2e-"));
    writeFileSync(join(dir, "evidence.jsonl"), `${evidenceLine()}\n`);
    const r = cli(["allow-once"], { LLMVETO_STATE_DIR: dir!, CI: "" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("interactive terminal");
    expect(existsSync(join(dir!, "escape-grants"))).toBe(false);
    // 证据未被改写
    expect(readFileSync(join(dir!, "evidence.jsonl"), "utf8")).toBe(`${evidenceLine()}\n`);
  });

  it("真实 start 守护进程接线 escapeGrantDir：内容阻断 502 的 escape.available=true 且给出命令", async () => {
    dir = mkdtempSync(join(tmpdir(), "llmveto-allow-once-e2e-"));
    mock = await startMockUpstream({ transport: "non-stream", body: '{"model":"m","choices":[{"message":{"content":"ok"}}]}' });
    const s = cli(["start"], {
      LLMVETO_STATE_DIR: dir!,
      LLMVETO_PORT: "0",
      LLMVETO_UPSTREAM_BASE_URL: mock.url,
      CI: "",
    });
    expect(s.status).toBe(0);
    const url = readFileSync(join(dir!, "gateway.url"), "utf8").trim();
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: `${syntheticOpenAiKey(29)}` }] }),
    });
    expect(res.status).toBe(502);
    const err = ((await res.json()) as { error: Record<string, unknown> }).error;
    expect(err.escape).toMatchObject({ available: true, command: "llmveto allow-once", requires_tty: true });
    expect(err.reason).toBe("rule_hit:openai-sk");
    expect(err.retry).toStrictEqual({ same_body: false });
    expect(existsSync(join(dir!, "escape-grants"))).toBe(false); // 网关不创建 grant 目录
  });
});
