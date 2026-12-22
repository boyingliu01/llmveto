/**
 * #21 闭环：真实 CLI `audit tool-shape` 回放工具调用记录，产出 warn 观察。
 * 核心断言：漂移能触发；退出码恒 0（warn 不阻断）；明文不出现在输出里。
 * 验收里的"11 个 DSH session 录制"语料不在仓库（var/canary-replay/ 不进 git），
 * 故这里用合成记录验证机制；真实语料回放留待用户提供语料后执行。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
