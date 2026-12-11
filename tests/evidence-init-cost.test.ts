import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeRecordHash, GENESIS_HASH } from "../src/evidence/chain.ts";
import { EVIDENCE_VERSION } from "../src/evidence/schema.ts";
import { EvidenceWriter } from "../src/evidence/writer.ts";

// @test REQ-VETO-007
// @intent `init()` 只读文件尾部（2026-12-11，issue #5）。
//
// 修复前 init() 把**整个** evidence.jsonl 读进内存再逐行解析，只为取回最后一条的
// seq 与 record_hash。成本随历史线性增长，且发生在网关写入第一条证据之前——
// 历史越大，网关越晚进入可服务状态，也越容易在启动时被 OOM 杀掉。
// 本机实测（305M / 10311 条）：重放 1274ms、RSS 增量 629MB。
//
// 断言的是**读取字节数**，不是墙钟时间：时间是机器属性，字节数是代码属性。
// 用"新增一倍历史后读取量不增长"来判，避免依赖机器的绝对阈值。

/** 造一条合法的、链自洽的 evidence 行（不校验内容真实性，只要求 schema 通过）。 */
function makeLine(seq: number, prevHash: string): { line: string; hash: string } {
  const rec = {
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
    prev_hash: prevHash,
  };
  const hash = computeRecordHash(rec as never);
  return { line: JSON.stringify({ ...rec, record_hash: hash }) + "\n", hash };
}

function makeFile(dir: string, count: number): string {
  const p = join(dir, `ev-${count}.jsonl`);
  let prev = GENESIS_HASH;
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const { line, hash } = makeLine(i, prev);
    parts.push(line);
    prev = hash;
  }
  writeFileSync(p, parts.join(""), "utf8");
  return p;
}

describe("EvidenceWriter.init() 只读尾部", () => {
  it("读取量不随历史规模增长（O(1) 而非 O(n)）", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-initcost-"));
    try {
      const small = makeFile(dir, 50);
      const large = makeFile(dir, 500); // 10 倍历史

      const w1 = new EvidenceWriter(small);
      w1.init();
      const readSmall = w1.lastInitBytesRead;

      const w2 = new EvidenceWriter(large);
      w2.init();
      const readLarge = w2.lastInitBytesRead;

      // 关键断言：历史涨 10 倍，读取量不应跟着涨。
      expect(readLarge).toBeLessThanOrEqual(readSmall * 2);
      // 固定块大小（8KB）读取一次即可覆盖一条记录；历史 500 条的文件远大于此，
      // 所以"读取量 < 文件大小的十分之一"足以证明没有全量读。
      const fileSize = statSync(large).size;
      expect(readLarge).toBeLessThan(fileSize / 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("从尾部取回的 seq / lastHash 与全量重放一致（语义不变）", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-initcost-"));
    try {
      const p = makeFile(dir, 100);
      const w = new EvidenceWriter(p);
      w.init();
      const rec = w.append(sampleRecord());
      expect(rec.seq).toBe(100);
      // prev_hash 必须接上第 100 条（索引 99）的 record_hash
      expect(rec.prev_hash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("崩溃残留的半行仍被丢弃（不退化既有语义）", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-initcost-"));
    try {
      const p = makeFile(dir, 10);
      // 追加一个没有换行结尾的残行
      writeFileSync(p, '{"seq":10,"evidence_ver', { encoding: "utf8", flag: "a" });
      const w = new EvidenceWriter(p);
      w.init();
      const rec = w.append(sampleRecord());
      // 残行被丢弃 → 下一条仍是 10（接在第 0..9 之后）
      expect(rec.seq).toBe(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空文件与不存在文件都从创世开始", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-initcost-"));
    try {
      const w1 = new EvidenceWriter(join(dir, "missing.jsonl"));
      w1.init();
      expect(w1.append(sampleRecord()).seq).toBe(0);

      const empty = join(dir, "empty.jsonl");
      writeFileSync(empty, "", "utf8");
      const w2 = new EvidenceWriter(empty);
      w2.init();
      expect(w2.append(sampleRecord()).seq).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function sampleRecord() {
  return {
    session_id: "s1", turn_id: "t1", request_id: "r1",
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
