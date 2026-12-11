import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";

// @test REQ-VETO-008
// @intent 状态文件的**三态**读取（2026-12-11）。
//
// status 的原文案把"文件不存在"与"文件存在但读不出"混成同一个 `not running`。
// 前者是常态（从没启动过），后者是异常（权限/损坏）——用户需要知道是哪一种，
// 否则"我明明启动了却报未运行"无法自查。
//
// 这里经 CLI 黑盒断言，而不是直接调内部函数：结论要落在用户看到的输出上。

describe("llmveto status 的状态文件三态", () => {
  it("状态目录为空 → not running（常态，不带额外解释）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-state-"));
    try {
      const r = await runCli("status", { stateDir: dir });
      expect(r.exitCode).toBe(1);
      expect(r.stdout.trim()).toBe("not running");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pid 文件不可读（内容非法）→ 仍报 not running，且带出原因", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-state-"));
    try {
      // pid 文件内容不是数字 → Number("abc") = NaN → isAlive(NaN) 为 false
      writeFileSync(join(dir, "gateway.pid"), "not-a-pid", "utf8");
      const r = await runCli("status", { stateDir: dir });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toContain("not running");
      // 关键：不能只说 not running——要让用户看出是状态文件的问题
      expect(r.stdout).toMatch(/stale pid file|unreadable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pid 存在但进程不存活 → 报 stale pid file 而不是笼统的 not running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-state-"));
    try {
      // 极不可能存活的 pid
      writeFileSync(join(dir, "gateway.pid"), "999999", "utf8");
      writeFileSync(join(dir, "gateway.url"), "http://127.0.0.1:1", "utf8");
      const r = await runCli("status", { stateDir: dir });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toContain("stale pid file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
