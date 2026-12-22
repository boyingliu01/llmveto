/**
 * #24 独立验证器：与项目内 verify 同源算法，篡改检测 + 指出位置，零依赖离线运行。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../../src/evidence/writer.ts";
import { verifyEvidenceFile } from "../../../src/evidence/verify.ts";

// 动态 import 零依赖独立脚本（.mjs），验证其导出的纯函数与项目算法一致。
const standalone = await import("../../../scripts/verify-evidence-standalone.mjs");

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

describe("独立验证器 verifyChain（#24）", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "llmveto-standalone-")); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it("合法链 → ok，记录数正确", () => {
    const p = join(dir, "ok.jsonl");
    const w = new EvidenceWriter(p);
    w.append(sample()); w.append(sample()); w.append(sample());
    const r = standalone.verifyChain(readFileSync(p, "utf8"));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.records).toBe(3);
  });

  it("与项目内 verify 一致：合法链两方都 ok", () => {
    const p = join(dir, "agree.jsonl");
    const w = new EvidenceWriter(p);
    w.append(sample()); w.append(sample());
    expect(standalone.verifyChain(readFileSync(p, "utf8")).ok).toBe(true);
    expect(verifyEvidenceFile(p).ok).toBe(true);
  });

  it("篡改中间一条 → record_hash_mismatch，指出 line/seq", () => {
    const p = join(dir, "tampered.jsonl");
    const w = new EvidenceWriter(p);
    w.append(sample()); w.append(sample()); w.append(sample());
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    const r2 = JSON.parse(lines[1]!);
    r2.client = "evil";
    lines[1] = JSON.stringify(r2);
    const r = standalone.verifyChain(lines.join("\n") + "\n");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.line).toBe(2);
    expect(r.seq).toBe(1);
    expect(r.reason).toBe("record_hash_mismatch");
  });

  it("篡改 prev_hash → prev_hash_mismatch", () => {
    const p = join(dir, "prev.jsonl");
    const w = new EvidenceWriter(p);
    w.append(sample()); w.append(sample());
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    const r1 = JSON.parse(lines[1]!);
    r1.prev_hash = "f".repeat(64);
    lines[1] = JSON.stringify(r1);
    const r = standalone.verifyChain(lines.join("\n") + "\n");
    expect(r).toMatchObject({ ok: false, line: 2, seq: 1, reason: "prev_hash_mismatch" });
  });

  it("删中间一条 → 断链指出位置", () => {
    const p = join(dir, "deleted.jsonl");
    const w = new EvidenceWriter(p);
    w.append(sample()); w.append(sample()); w.append(sample());
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    lines.splice(1, 1); // 删第 2 条
    const r = standalone.verifyChain(lines.join("\n") + "\n");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.line).toBe(2);
  });

  it("重新编号 → seq_position_mismatch", () => {
    const p = join(dir, "renumber.jsonl");
    const w = new EvidenceWriter(p);
    w.append(sample()); w.append(sample());
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    const r1 = JSON.parse(lines[1]!);
    r1.seq = 99;
    lines[1] = JSON.stringify(r1);
    const r = standalone.verifyChain(lines.join("\n") + "\n");
    if (r.ok) throw new Error("expected failure");
    expect(r.reason).toBe("seq_position_mismatch");
  });

  it("坏 JSON → malformed_json", () => {
    const r = standalone.verifyChain("{bad json\n");
    if (r.ok) throw new Error("expected failure");
    expect(r.reason).toBe("malformed_json");
    expect(r.line).toBe(1);
  });

  it("空链 → empty_chain", () => {
    const r = standalone.verifyChain("\n\n");
    if (r.ok) throw new Error("expected failure");
    expect(r.reason).toBe("empty_chain");
  });

  it("canonicalJson 与项目 chain.ts 一致（同输入同输出）", async () => {
    const projectChain = await import("../../../src/evidence/chain.ts");
    const obj = { b: 1, a: { z: "x", y: [3, 2, 1] }, c: null, d: true };
    expect(standalone.canonicalJson(obj)).toBe(projectChain.canonicalJson(obj));
  });
});
