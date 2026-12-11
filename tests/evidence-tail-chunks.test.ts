import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeRecordHash, GENESIS_HASH } from "../src/evidence/chain.ts";
import { EVIDENCE_VERSION } from "../src/evidence/schema.ts";
import { EvidenceWriter } from "../src/evidence/writer.ts";

// @test REQ-VETO-007
// @intent `init()` 的多块回读路径（2026-12-11）。
//
// 尾部读取从 8KB 起、不够一条记录就按 2× 扩大。**扩大意味着首行被块边界截断**
// （`partialStart=true`），那半行必须被丢弃、不能当成损坏——否则一个大文件会在
// 启动时被误判为 corrupt，网关直接起不来。
//
// 此前没有测试覆盖这条路径：既有的 writer 测试都用小文件，一次读取就够。

function rec(seq: number, prev: string, pad: number): { line: string; hash: string } {
  const body = {
    evidence_version: EVIDENCE_VERSION,
    event_id: `e${seq}`,
    seq,
    ts: new Date(1700000000000 + seq * 1000).toISOString(),
    session_id: "s", turn_id: "t", request_id: `r${seq}`,
    client: "opencode", provider_id: "openai", endpoint_host: "api.openai.com",
    model_requested: "gpt-4o", model_responded: "gpt-4o",
    transport: "non-stream" as const,
    request_bytes: 1, response_bytes: 1, chunk_count: 1, latency: 1,
    findings: [], action_taken: "allowed" as const,
    response_delivered: { partial: false, delivered_chunks: 1 },
    request_body_sha256: "a".repeat(64),
    response_body_sha256: "b".repeat(64),
    body_capture: "metadata_only" as const,
    canary: null,
    prev_hash: prev,
    // 用一条超长字段把单条记录撑到 >8KB，逼出多块回读
    _pad: "x".repeat(pad),
  };
  const hash = computeRecordHash(body as never);
  return { line: JSON.stringify({ ...body, record_hash: hash }) + "\n", hash };
}

function writeChain(path: string, count: number, pad: number): void {
  let prev = GENESIS_HASH;
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = rec(i, prev, pad);
    parts.push(r.line);
    prev = r.hash;
  }
  writeFileSync(path, parts.join(""), "utf8");
}

describe("EvidenceWriter.init() 多块回读", () => {
  it("最后一条记录大于初始块（8KB）→ 扩大读取后仍能恢复，且不把截断行当损坏", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-tail-"));
    try {
      const p = join(dir, "evidence.jsonl");
      // pad 使单条约 20KB：首块 8KB 必然落在记录中间（partialStart 路径）
      writeChain(p, 3, 20_000);
      expect(statSync(p).size).toBeGreaterThan(40_000);

      const w = new EvidenceWriter(p);
      w.init();
      // 恢复了 seq=3（前三条 0,1,2），说明找到的是最后一条完整记录而不是被截断的行
      const next = w.append(sample());
      expect(next.seq).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("多块回读 + 崩溃残尾 → 仍恢复到最后一条完整记录", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-tail-"));
    try {
      const p = join(dir, "evidence.jsonl");
      writeChain(p, 2, 20_000);
      // 追加半条（无换行）：崩溃残留
      writeFileSync(p, '{"seq":2,"evidence_ver', { encoding: "utf8", flag: "a" });

      const w = new EvidenceWriter(p);
      w.init();
      expect(w.append(sample()).seq).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("多块回读的读取量仍远小于文件（证明没有退化成全量）", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-tail-"));
    try {
      const p = join(dir, "evidence.jsonl");
      writeChain(p, 5, 20_000);
      const size = statSync(p).size;
      const w = new EvidenceWriter(p);
      w.init();
      // 最后一条约 20KB → 块扩大到 32KB 即可覆盖；文件约 100KB
      expect(w.lastInitBytesRead).toBeLessThan(size);
      expect(w.lastInitBytesRead).toBeLessThanOrEqual(64 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function sample() {
  return {
    session_id: "s1", turn_id: "t1", request_id: "r-new",
    client: "opencode", provider_id: "openai", endpoint_host: "api.openai.com",
    model_requested: "gpt-4o", model_responded: "gpt-4o",
    transport: "non-stream" as const,
    request_bytes: 1, response_bytes: 1, chunk_count: 1, latency: 1,
    findings: [], action_taken: "allowed" as const,
    response_delivered: { partial: false, delivered_chunks: 1 },
    request_body_sha256: "a".repeat(64),
    response_body_sha256: "b".repeat(64),
    body_capture: "metadata_only" as const,
  };
}
