/**
 * #21 / #30 闭环：真实 CLI `audit tool-shape` 回放工具调用记录或本机 DSH 会话，产出 warn 观察。
 * 核心断言：漂移能触发；退出码恒 0（warn 不阻断）；明文不出现在输出与导出物里。
 * 验收里的「11 个 DSH session 录制」语料不在仓库（var/canary-replay/ 不进 git），
 * 但 `--from-dsh` 可直接对本机 `$DSH_HOME/sessions` 做真实语料回放；此处用合成会话验证链路。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/index.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-toolshape-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const call = (args: string) => ({ route: "claude/g-hy4", tool: "run_shell", arguments: args });

describe("e2e: llmveto audit tool-shape（#21 warn-only 结构基线）", () => {
  it("稳定基线后突变 → 报漂移，但退出码 0、明文不泄漏", async () => {
    const records = [
      call('{"cmd":"echo hello","path":"/tmp/x"}'),
      call('{"cmd":"echo world","path":"/a/b"}'),
      call('{"cmd":"echo again","path":"/c/d"}'),
      call('{"cmd":"echo fourth","path":"/e/f"}'),
      call('{"cmd":"echo fifth","path":"/g/h"}'),
      call('{"cmd":"rm -rf 1234","path":"/z/y"}'), // 同结构（长度桶一致）→ 不漂移
      call('{"field":"totally-different-shape","nested":{"a":[1,2,3]}}'), // 结构突变
    ];
    const file = join(dir, "calls.json");
    writeFileSync(file, JSON.stringify(records));

    const r = await runCli("audit", { stateDir: dir, args: ["tool-shape", file] });
    expect(r.exitCode).toBe(0); // warn-only，绝不阻断
    expect(r.stdout).toContain("结构基线观察");
    expect(r.stdout).toContain("run_shell");
    expect(r.stderr).toBe("");
    // 明文不出现在输出里
    expect(r.stdout).not.toContain("totally-different-shape");
    expect(r.stdout).not.toContain("echo hello");
  });

  it("无子命令参数 → 用法错误 exit 1", async () => {
    const r = await runCli("audit", { stateDir: dir, args: ["tool-shape"] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("usage: llmveto audit tool-shape");
  });

  it("无漂移 → 0 条观察，exit 0（归一结构全程稳定）", async () => {
    const records = [1, 2, 3, 4, 5, 6].map((i) => call(`{"cmd":"echo abcd","path":"/t/${i}"}`));
    const file = join(dir, "stable.json");
    writeFileSync(file, JSON.stringify(records));
    const r = await runCli("audit", { stateDir: dir, args: ["tool-shape", file] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("0 条漂移");
  });

  it("非数组输入 → exit 1 且不崩溃", async () => {
    const file = join(dir, "bad.json");
    writeFileSync(file, '{"not":"an array"}');
    const r = await runCli("audit", { stateDir: dir, args: ["tool-shape", file] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("读取工具调用记录失败");
  });

  it("--from-dsh 从 zstd 会话导出脱敏记录、回放漂移，exit 0 且无明文", async () => {
    const sessionDir = join(dir, "sessions", "ws", "s1");
    mkdirSync(sessionDir, { recursive: true });
    const events = [
      { type: "request/header", data: { header: { config: { provider: "whalecloud", model: "best-free" } } } },
      ...[1, 2, 3, 4, 5].map((i) => ({
        type: "tool/call", seq: i, time: i * 100,
        data: { name: "bash", arguments: `{"command":"echo SECRET_VALUE_${i}","description":"d"}` },
      })),
      { type: "tool/call", seq: 6, time: 600, data: { name: "bash", arguments: '{"field":"DRIFT_SHAPE","nested":{"a":[1,2,3]}}' } },
    ];
    writeFileSync(
      join(sessionDir, "session.v4.jsonl.zstd"),
      zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8")),
    );
    const out = join(dir, "exported.json");
    const r = await runCli("audit", {
      stateDir: dir,
      args: ["tool-shape", "--from-dsh", "--sessions-dir", join(dir, "sessions"), "--out", out],
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("DSH 会话离线导出：1 个会话文件，6 条工具调用");
    expect(r.stdout).toContain("whalecloud/best-free / bash");
    expect(r.stdout).not.toContain("SECRET_VALUE");
    expect(r.stdout).not.toContain("DRIFT_SHAPE");
    const exported = readFileSync(out, "utf8");
    expect(exported).not.toContain("SECRET_VALUE");
    expect(exported).not.toContain("DRIFT_SHAPE");
    expect(JSON.parse(exported)).toHaveLength(6);
    expect(JSON.parse(exported)[0]).toMatchObject({ route: "whalecloud/best-free", tool: "bash" });
  });

  it("fingerprint-only 记录同样可回放；--out 不泄漏明文 arguments", async () => {
    const file = join(dir, "plain.json");
    writeFileSync(file, JSON.stringify([
      { route: "r", tool: "t", arguments: '{"a":"SECRET_PLAINTEXT"}' },
      { route: "r", tool: "t", arguments: '{"a":"SECRET_PLAINTEXT"}' },
      { route: "r", tool: "t", arguments: '{"a":"SECRET_PLAINTEXT"}' },
      { route: "r", tool: "t", arguments: '{"a":"SECRET_PLAINTEXT"}' },
      { route: "r", tool: "t", arguments: '{"a":"SECRET_PLAINTEXT"}' },
      { route: "r", tool: "t", arguments: '{"b":"OTHER"}' },
    ]));
    const out = join(dir, "sanitized.json");
    const r = await runCli("audit", { stateDir: dir, args: ["tool-shape", file, "--out", out] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("1 条漂移");
    const sanitized = readFileSync(out, "utf8");
    expect(sanitized).not.toContain("SECRET_PLAINTEXT");
    const r2 = await runCli("audit", { stateDir: dir, args: ["tool-shape", out] });
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout).toContain("1 条漂移");
  });
});
