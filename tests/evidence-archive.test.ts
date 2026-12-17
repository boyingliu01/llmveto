import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { archiveEvidence, evidenceRotateWarning } from "../src/evidence/archive.ts";
import { EvidenceWriter } from "../src/evidence/writer.ts";

// @test REQ-VETO-007
// @intent evidence 轮转（2026-12-11，issue #6）。
//
// 约束来自 verify 的契约：它要求 `seq === 行号(0-based)` 且链自 0 连续。所以
// **不能原地截断或裁剪**——截断后 seq 归零、链断裂，`verify` 判 chain_broken，
// `doctor` 的 evidence-chain 与 coverage-counters 同时 DEGRADED。
//
// 归档是"整条链搬走 + 重建新链"，不是"删掉旧记录"：
//   1. 先 verify 当前链（归档一个不可校验的链没有意义）；
//   2. 原文件压缩移入归档（取证材料，默认永不自动删除）；
//   3. 由调用方重启重建新链——本模块不删原文件，避免"归档了但重建失败"造成数据丢失。

function sampleInput(n: number) {
  return {
    session_id: "s1", turn_id: "t1", request_id: `r${n}`,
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

function makeChain(dir: string, n: number): string {
  const p = join(dir, "evidence.jsonl");
  const w = new EvidenceWriter(p);
  for (let i = 0; i < n; i++) w.append(sampleInput(i));
  return p;
}

describe("archiveEvidence", () => {
  it("链合法 → 生成 gz 归档，内容可与原文件逐字节比对", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-arch-"));
    try {
      const p = makeChain(dir, 5);
      const before = readFileSync(p);
      const r = archiveEvidence(p, { now: new Date("2026-12-11T00:00:00Z") });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(existsSync(r.archivePath)).toBe(true);
      // 归档是取证材料：解压后必须与原文件逐字节相同
      expect(gunzipSync(readFileSync(r.archivePath))).toEqual(before);
      expect(r.records).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("归档后原文件保持不变（由调用方决定何时重建，本模块不删数据）", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-arch-"));
    try {
      const p = makeChain(dir, 3);
      const before = readFileSync(p);
      archiveEvidence(p, { now: new Date("2026-12-11T00:00:00Z") });
      expect(readFileSync(p)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("链损坏 → 拒绝归档（归档一个不可校验的链没有意义）", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-arch-"));
    try {
      const p = join(dir, "evidence.jsonl");
      writeFileSync(p, "{ not json }\n", "utf8");
      const r = archiveEvidence(p, { now: new Date("2026-12-11T00:00:00Z") });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toContain("chain");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("文件不存在 → 明确报告，不创建空归档", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-arch-"));
    try {
      const r = archiveEvidence(join(dir, "nope.jsonl"), { now: new Date("2026-12-11T00:00:00Z") });
      expect(r.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("归档文件名含时间范围，便于按时间检索", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmveto-arch-"));
    try {
      const p = makeChain(dir, 2);
      const r = archiveEvidence(p, { now: new Date("2026-12-11T00:00:00Z") });
      if (!r.ok) throw new Error("expected ok");
      const name = basename(r.archivePath);
      expect(name).toMatch(/^evidence-archive-.+_\d{5}\.jsonl\.gz$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("evidenceRotateWarning", () => {
  it("低于阈值不告警", () => {
    expect(evidenceRotateWarning(1024, 256)).toBeUndefined();
  });

  it("超过阈值给出可操作的提示（是 WARN 不是 FAIL：用户没做错什么）", () => {
    const w = evidenceRotateWarning(300 * 1024 * 1024, 256);
    expect(w).toBeDefined();
    expect(w).toContain("evidence archive");
  });
});
