import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// @test REQ-ESC-008
// @intent 逃生与结构化 502 的文档同批交付：用户能找到 allow-once 用法、502 字段契约，
//         并在 KNOWN-ISSUES 读到全部能力边界（TTY 非安全边界、预转发限定、hash/轮转等 caveat）。

const root = new URL("../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

describe("REQ-ESC-008 文档与已知边界", () => {
  it("VERSION 与 package.json 一致且 CHANGELOG 有对应节", () => {
    const version = read("VERSION").trim();
    const pkg = JSON.parse(read("package.json")) as { version: string };
    expect(pkg.version).toBe(version);
    expect(read("CHANGELOG.md")).toContain(`## [${version}]`);
  });

  it("两份 README 都含 allow-once、命令数 12 与 502 契约入口", () => {
    const en = read("README.md");
    const zh = read("README.zh-CN.md");
    for (const text of [en, zh]) {
      expect(text).toContain("allow-once");
      expect(text).toContain("docs/plans/2026-12-24-502-contract.md");
    }
    expect(en).toContain("Twelve commands");
    expect(zh).toContain("命令集共 12 个");
  });

  it("502 契约文档与 QUICKSTART 给出可跟随的字段与处置流程", () => {
    const contract = read("docs/plans/2026-12-24-502-contract.md");
    for (const key of [
      "request_body_sha256", "blocking_rules", "retry", "remediation", "escape",
      "shape_partial_coverage", "json_path", "projection_status", "allow-once",
      "D1", "no escape path",
    ]) {
      expect(contract).toContain(key);
    }
    expect(read("docs/QUICKSTART.md")).toContain("llmveto allow-once");
  });

  it("KNOWN-ISSUES 登记全部逃生边界（不是只有 happy path）", () => {
    const known = read("docs/KNOWN-ISSUES.md");
    for (const phrase of [
      "Pre-forward only",
      "no escape path",
      "TTY is a UX guard, not a security boundary",
      "--seq",
      "Invalid UTF-8 normalization",
      "Crash window between claim and evidence",
      "hit.sha256",
      "Retry memory is in-process only",
      "DSH rendering is a follow-up",
      "claim_failed",
    ]) {
      expect(known).toContain(phrase);
    }
    expect(existsSync(new URL("docs/adr/0007-single-use-escape-grants.md", root))).toBe(true);
  });
});
