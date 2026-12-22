import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// @test REQ-DIAG-006
// @covers AC-DIAG-006a AC-DIAG-006b
// @intent 交付同批文档：中英 README 结构对等、VERSION 与 package.json 一致、能力边界落在用户文档（REQ-DIAG-006）。
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string): string => readFileSync(`${ROOT}${rel}`, "utf8");

describe("release docs", () => {
  it("keeps the Chinese and English READMEs structurally in parity (AC-DIAG-006a)", () => {
    expect(() => execFileSync(process.execPath, [`${ROOT}scripts/check-readme-parity.mjs`], { stdio: "pipe" })).not.toThrow();
  });

  it("keeps VERSION and package.json in agreement and documents the diagnostics capability (AC-DIAG-006b)", () => {
    const version = read("VERSION").trim();
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(JSON.parse(read("package.json")).version).toBe(version);
    expect(read("docs/KNOWN-ISSUES.md")).toContain("LLMVETO_COVERAGE_DIAGNOSTICS");
    expect(read("docs/QUICKSTART.md")).toContain("LLMVETO_COVERAGE_DIAGNOSTICS");
  });
});
