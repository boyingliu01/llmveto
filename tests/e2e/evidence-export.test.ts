/**
 * #24 e2e：`llmveto evidence export` 导出 + 独立验证器在无项目源码环境离线运行。
 * 验证验收标准：篡改导出文件任意记录 → 失败并指出位置；验证器零依赖离线可跑。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { runCli } from "../../src/cli/index.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const VERIFIER = join(ROOT, "scripts/verify-evidence-standalone.mjs");

function sample() {
  return {
    session_id: "s", turn_id: "t", request_id: "r",
    client: "opencode", provider_id: "openai", endpoint_host: "api.openai.com",
    model_requested: "gpt-4o", model_responded: "gpt-4o",
    transport: "non-stream" as const,
    request_bytes: 10, response_bytes: 20, chunk_count: 1, latency: 5,
    findings: [],
    action_taken: "allowed" as const,
    response_delivered: { partial: false, delivered_chunks: 1 },
    request_body_sha256: "a".repeat(64),
    response_body_sha256: "b".repeat(64),
    body_capture: "metadata_only" as const,
  };
}

describe("e2e: evidence export + 独立验证器（#24）", () => {
  let stateDir: string;
  let cleanDir: string;
  let exported: string;

  beforeAll(() => {
    stateDir = mkdtempSync(join(tmpdir(), "llmveto-ev-export-"));
    cleanDir = mkdtempSync(join(tmpdir(), "llmveto-ev-clean-"));
    const w = new EvidenceWriter(join(stateDir, "evidence.jsonl"));
    w.append(sample()); w.append(sample()); w.append(sample());
    exported = join(stateDir, "exported.jsonl");
  });
  afterAll(() => {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(cleanDir, { recursive: true, force: true });
  });

  it("evidence export 导出字节一致的证据文件", async () => {
    const r = await runCli("evidence", { stateDir, args: ["export", exported] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("exported evidence chain");
    expect(readFileSync(exported, "utf8")).toBe(readFileSync(join(stateDir, "evidence.jsonl"), "utf8"));
  });

  it("独立验证器在无项目源码的干净目录运行 → OK", () => {
    // 只复制脚本 + 导出文件到干净目录，不含 node_modules / src / package.json
    copyFileSync(VERIFIER, join(cleanDir, "verify.mjs"));
    copyFileSync(exported, join(cleanDir, "chain.jsonl"));
    const out = execFileSync(process.execPath, [join(cleanDir, "verify.mjs"), join(cleanDir, "chain.jsonl")], {
      encoding: "utf8",
    });
    expect(out).toContain("OK: 3 record(s)");
  });

  it("篡改导出文件一条 → 验证失败并指出位置", () => {
    const target = join(cleanDir, "tampered.jsonl");
    copyFileSync(exported, target);
    const lines = readFileSync(target, "utf8").split("\n").filter(Boolean);
    const r2 = JSON.parse(lines[1]!);
    r2.client = "evil";
    lines[1] = JSON.stringify(r2);
    writeFileSync(target, lines.join("\n") + "\n", "utf8");
    let output = "";
    let code = 0;
    try {
      execFileSync(process.execPath, [join(cleanDir, "verify.mjs"), target], { encoding: "utf8" });
    } catch (e) {
      code = (e as { status?: number }).status ?? -1;
      output = (e as { stdout?: string }).stdout ?? "";
    }
    expect(code).toBe(1);
    expect(output).toContain("FAIL");
    expect(output).toContain("record_hash_mismatch");
    expect(output).toContain("line 2");
  });

  it("参数不全 → exit 2", async () => {
    const r = await runCli("evidence", { stateDir, args: ["export"] });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("usage: llmveto evidence export");
  });
});
