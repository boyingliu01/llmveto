/**
 * #25：供应链检查脚本的可执行性测试——用一个最小假仓库驱动子进程，
 * 验证白名单、lockfile、构建产物三项检查及失败诊断。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "scripts/check-supply-chain.mjs");

function pkg(deps: Record<string, string> = { "smol-toml": "1.9.1" }) {
  return { dependencies: deps, bin: { llmveto: "./dist/cli/index.js" } };
}

function lock(packages: Record<string, unknown> = { "smol-toml": ["smol-toml@1.9.1", "url", {}, "sha512-abc"] }) {
  return { lockfileVersion: 1, packages };
}

/** 在当前 tmp 建一个最小仓库并运行脚本，返回 { code, output }。 */
function run(root: string): { code: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [join(root, "scripts/check-supply-chain.mjs")], { encoding: "utf8" });
    return { code: 0, output };
  } catch (e) {
    return { code: (e as { status?: number }).status ?? -1, output: (e as { stdout?: string }).stdout ?? "" };
  }
}

describe("check-supply-chain.mjs（#25）", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llmveto-supply-"));
    mkdirSync(join(tmp, "scripts"));
    mkdirSync(join(tmp, "dist", "cli"), { recursive: true });
    writeFileSync(join(tmp, "dist", "cli", "index.js"), "// built\n");
    copyFileSync(SCRIPT, join(tmp, "scripts/check-supply-chain.mjs"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("合法最小仓库 → PASS（三项 ok）", () => {
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg()));
    writeFileSync(join(tmp, "bun.lock"), JSON.stringify(lock()));
    const r = run(tmp);
    expect(r.code).toBe(0);
    expect(r.output).toContain("PASS: 3 supply-chain checks");
  });

  it("未核验的运行时依赖 → FAIL 并指出名字", () => {
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg({ "smol-toml": "1.9.1", "evil-pkg": "1.0.0" })));
    writeFileSync(join(tmp, "bun.lock"), JSON.stringify(lock({ "smol-toml": ["smol-toml@1.9.1", "url", {}, "sha512-abc"], "evil-pkg": ["evil-pkg@1.0.0", "url", {}, "sha512-def"] })));
    const r = run(tmp);
    expect(r.code).toBe(1);
    expect(r.output).toContain("unverified runtime dependency: evil-pkg@1.0.0");
  });

  it("lockfile 缺失 → FAIL", () => {
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg()));
    const r = run(tmp);
    expect(r.code).toBe(1);
    expect(r.output).toContain("bun.lock missing");
  });

  it("lockfile 缺 sha512 → FAIL", () => {
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg()));
    writeFileSync(join(tmp, "bun.lock"), JSON.stringify(lock({ "smol-toml": ["smol-toml@1.9.1", "url"] })));
    const r = run(tmp);
    expect(r.code).toBe(1);
    expect(r.output).toContain("no sha512 integrity for runtime dep: smol-toml");
  });

  it("构建产物缺失 → FAIL", () => {
    rmSync(join(tmp, "dist"), { recursive: true, force: true });
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg()));
    writeFileSync(join(tmp, "bun.lock"), JSON.stringify(lock()));
    const r = run(tmp);
    expect(r.code).toBe(1);
    expect(r.output).toContain("dist/ empty or missing");
  });
});
