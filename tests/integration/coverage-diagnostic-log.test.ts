import { syntheticAnthropicKey } from "../utils/synthetic-secrets.ts";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { sha256Hex } from "../../src/evidence/chain.ts";
import { createDiagnosticLog } from "../../src/gateway/diagnostic-log.ts";
import { startGateway } from "../../src/gateway/server.ts";
import { startMockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-DIAG-001 / REQ-DIAG-002 / REQ-DIAG-005
// @covers AC-DIAG-001a AC-DIAG-001b AC-DIAG-002e AC-DIAG-002f AC-DIAG-002g AC-DIAG-004f AC-DIAG-004h AC-DIAG-005a AC-DIAG-005c AC-DIAG-005e
// @intent 开启态真实网关路径：每命中一条 JSONL 记录、字段与 evidence 一致、不落完整凭据；
//         无命中不写记录；关闭态零文件零 stderr；502 响应不泄露 rule_id。

let dir: string;
let evidencePath: string;
let diagDir: string;
let upstream: Awaited<ReturnType<typeof startMockUpstream>>;
const cleanup: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-diag-jsonl-"));
  evidencePath = join(dir, "evidence.jsonl");
  diagDir = join(dir, "diag");
  mkdirSync(diagDir);
  upstream = await startMockUpstream({ transport: "non-stream", body: '{"ok":true}' });
  cleanup.push(() => upstream.close());
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  rmSync(dir, { recursive: true, force: true });
});

function ruleHit(): string {
  return syntheticAnthropicKey();
}

function gapBody(secret: string): string {
  return JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }], metadata: { note: secret } });
}

it("writes one redacted JSONL record per coverage gap and shares the body hash with evidence", async () => {
  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => errors.push(args.join(" ")));
  try {
    const pid = 550001;
    const log = createDiagnosticLog({ dir: diagDir, pid, stderr: (line) => errors.push(line) });
    const gateway = await startGateway({
      config: {
        upstreamBaseUrl: upstream.url,
        evidenceWriter: new EvidenceWriter(evidencePath),
        coverageDiagnostics: true,
        coverageDiagnosticSink: (line) => log.append(line),
      },
    });
    cleanup.push(() => gateway.close());
    const secret = ruleHit();
    const body = gapBody(secret);
    for (let i = 0; i < 2; i += 1) {
      const response = await fetch(`${gateway.url}/claude/anthropic/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-llmveto-session-id": "sess-diag" },
        body,
      });
      const text = await response.text();
      expect(response.status).toBe(502);
      expect(text).not.toContain(secret);
      const err = JSON.parse(text).error;
      expect(err).toMatchObject({ code: "llmveto:rejected", type: "coverage_gap", rule_id: "anthropic-sk-ant", checker: "egress-secret-scan", blocking_rules: [] });
      expect(err.hit.prefix).toBe("sk-ant-a…");
      expect(err.hit.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(text).not.toContain("hit_sha256");
    }
    const raw = readFileSync(join(diagDir, `gateway.diagnostics.${pid}.jsonl`), "utf8");
    expect(raw).not.toContain(secret);
    const lines = raw.split("\n").filter((line) => line.length > 0);
    expect(lines[0]).toBe(`#pid=${pid}`);
    const records = lines.slice(1).map((line) => JSON.parse(line));
    expect(records).toHaveLength(2);
    const evidence = readFileSync(evidencePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(evidence).toHaveLength(2);
    for (let i = 0; i < 2; i += 1) {
      const record = records[i];
      const entry = evidence[i];
      expect(Object.keys(record)).toHaveLength(15);
      expect(record.reason).toBe("shape_partial_coverage");
      expect(record.rule_id).toBe("anthropic-sk-ant");
      expect(record.hit_prefix).toBe("sk-ant-a…");
      expect(record.hit_len).toBe(36);
      expect(record.projection_status).toBe("no");
      expect(record.route).toBe("claude/anthropic");
      expect(record.json_path).toBe("metadata.note");
      expect(record.scan_index).toBe(0);
      expect(record.offset).toBe(body.indexOf(secret));
      expect(record.request_id).toBe(entry.request_id);
      expect(record.session_id).toBe("sess-diag");
      expect(record.session_id).toBe(entry.session_id);
      expect(record.request_body_sha256).toBe(sha256Hex(body));
      expect(record.request_body_sha256).toBe(entry.request_body_sha256);
      expect(record.hit_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.reason).toBe("shape_partial_coverage");
      expect(entry.action_taken).toBe("blocked_before_forward");
      expect(entry.findings).toStrictEqual([]);
    }
    expect(errors.filter((line) => line.startsWith("[llmveto] shape_partial_coverage"))).toHaveLength(2);
    expect(errors.join("\n")).not.toContain(secret);
  } finally {
    spy.mockRestore();
  }
});

it("does not write records for a request that passes shape coverage", async () => {
  const goodUpstream = await startMockUpstream({
    transport: "non-stream",
    body: JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "hi" }], model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
  });
  cleanup.push(() => goodUpstream.close());
  const pid = 660002;
  const diagFile = join(diagDir, `gateway.diagnostics.${pid}.jsonl`);
  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => errors.push(args.map((arg) => String(arg)).join(" ")));
  try {
    const log = createDiagnosticLog({ dir: diagDir, pid, stderr: (line) => errors.push(line) });
    log.append('{"old":true}');
    const before = statSync(diagFile);
    const beforeText = readFileSync(diagFile, "utf8");
    const gateway = await startGateway({
      config: { upstreamBaseUrl: goodUpstream.url, evidenceWriter: new EvidenceWriter(evidencePath), coverageDiagnostics: true, coverageDiagnosticSink: (line) => log.append(line) },
    });
    cleanup.push(() => gateway.close());
    const response = await fetch(`${gateway.url}/claude/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(goodUpstream.requests).toHaveLength(1);
    const after = statSync(diagFile);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(diagFile, "utf8")).toBe(beforeText);
    expect(readdirSync(diagDir)).toHaveLength(1);
    expect(errors.filter((line) => line.includes("[llmveto]"))).toStrictEqual([]);
  } finally {
    spy.mockRestore();
  }
});

it("stays silent and writes no files when the switch is off", async () => {
  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => errors.push(args.join(" ")));
  const sink = vi.fn();
  try {
    const existing = join(diagDir, "gateway.diagnostics.600001.jsonl");
    writeFileSync(existing, '#pid=600001\n{"old":true}\n', "utf8");
    const before = statSync(existing);
    const gateway = await startGateway({
      config: { upstreamBaseUrl: upstream.url, evidenceWriter: new EvidenceWriter(evidencePath), coverageDiagnostics: false, coverageDiagnosticSink: sink },
    });
    cleanup.push(() => gateway.close());
    const secret = ruleHit();
    const response = await fetch(`${gateway.url}/claude/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: gapBody(secret),
    });
    await response.text();
    expect(response.status).toBe(502);
    expect(sink).not.toHaveBeenCalled();
    expect(errors.filter((line) => line.includes("shape_partial_coverage"))).toStrictEqual([]);
    const after = statSync(existing);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(readdirSync(diagDir)).toHaveLength(1);
    const entry = JSON.parse(readFileSync(evidencePath, "utf8").trim());
    expect(entry.request_body_sha256).toBe(sha256Hex(gapBody(secret)));
  } finally {
    spy.mockRestore();
  }
});

it("keeps the 502 response unchanged when the diagnostic writer fails", async () => {
  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => errors.push(args.join(" ")));
  try {
    const log = createDiagnosticLog({ dir: join(dir, "missing-state"), pid: 660001, stderr: (line) => errors.push(line) });
    const gateway = await startGateway({
      config: { upstreamBaseUrl: upstream.url, evidenceWriter: new EvidenceWriter(evidencePath), coverageDiagnostics: true, coverageDiagnosticSink: (line) => log.append(line) },
    });
    cleanup.push(() => gateway.close());
    const secret = ruleHit();
    const response = await fetch(`${gateway.url}/claude/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: gapBody(secret),
    });
    const text = await response.text();
    expect(response.status).toBe(502);
    expect(JSON.parse(text).error).toMatchObject({ code: "llmveto:rejected", type: "coverage_gap" });
    expect(text).not.toContain(secret);
    expect(errors.some((line) => line.includes("[llmveto] diagnostics_jsonl_write_failed append ENOENT"))).toBe(true);
  } finally {
    spy.mockRestore();
  }
});
