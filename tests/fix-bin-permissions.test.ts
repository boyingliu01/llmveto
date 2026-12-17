import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error -- .mjs 构建脚本无类型声明，测试按运行时契约断言
import { fixBinPermissions } from "../scripts/fix-bin-permissions.mjs";

// @test REQ-VETO-002
// @intent 构建后给 dist/cli/index.js 补可执行位（2026-12-10）。
//
// 这不是"锦上添花"：npm 全局安装后 `~/.npm-global/bin/llmveto` 是指向该文件的
// **符号链接**，不是 npm 生成的 shim，因此执行依赖文件自身的 x 位。tsc 一律产出
// 0644，于是装完 CLI 报 Permission denied —— 而网关本身正常（systemd 用
// `node <path>` 启动，不经 shell）。用来确认部署的工具恰恰是坏掉的那个。

describe("fixBinPermissions", () => {
  /**
   * Windows 上 chmod 是 no-op（`statSync().mode` 无 POSIX 语义），这条断言在该平台
   * 测不到东西——`fixBinPermissions(p, "win32")` 本身就走跳过分支（下一条用例）。
   * 跳过的是不可测量的平台，linux 上照常执行。
   */
  it.skipIf(process.platform === "win32")("给 0644 的入口补上可执行位", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-binperm-"));
    const p = join(dir, "index.js");
    writeFileSync(p, "#!/usr/bin/env node\n", "utf8");
    chmodSync(p, 0o644);
    expect(statSync(p).mode & 0o111).toBe(0);

    fixBinPermissions(p, "linux");

    // 断言的是"所有者/组/其他都可执行"，不是原始 mode 的某个比特
    expect(statSync(p).mode & 0o111).toBe(0o111);
  });

  it("Windows 上跳过（无 POSIX 权限位）", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-binperm-"));
    const p = join(dir, "index.js");
    writeFileSync(p, "#!/usr/bin/env node\n", "utf8");
    chmodSync(p, 0o644);
    const msg = fixBinPermissions(p, "win32");
    expect(msg).toContain("skipped");
    // 跳过时不改权限（NTFS 上 chmod 语义不同，硬改没有意义）
    expect(statSync(p).mode & 0o111).toBe(0);
  });

  it("文件不存在时报告而不是抛出（构建未跑的调用方会看到原因）", () => {
    const msg = fixBinPermissions(join(tmpdir(), "definitely-not-here-" + Date.now()), "linux");
    expect(msg).toContain("missing");
  });
});
