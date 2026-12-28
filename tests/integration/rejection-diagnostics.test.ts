import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { sha256Hex } from "../../src/evidence/chain.ts";
import { startGateway } from "../../src/gateway/server.ts";
import { startMockUpstream } from "../utils/mock-upstream.ts";

let dir: string;
let path: string;
let upstream: Awaited<ReturnType<typeof startMockUpstream>>;
const cleanup: Array<() => Promise<void>> = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-diagnosis-"));
  path = join(dir, "evidence.jsonl");
  upstream = await startMockUpstream({ transport: "non-stream", body: '{"ok":true}' });
  cleanup.push(() => upstream.close());
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  rmSync(dir, { recursive: true, force: true });
});

async function gatewayUrl() {
  const gateway = await startGateway({ config: { upstreamBaseUrl: upstream.url, evidenceWriter: new EvidenceWriter(path) } });
  cleanup.push(() => gateway.close());
  return gateway.url;
}

it("explains a coverage gap without exposing the hidden value", async () => {
  const url = await gatewayUrl();
  const secret = ["sk-ant-api03-", "REALKEY", "abcdefghijklmnop"].join("");
  const response = await fetch(`${url}/claude/anthropic/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }], metadata: { note: secret } }),
  });
  const text = await response.text();
  expect(response.status).toBe(502);
  expect(JSON.parse(text).error).toMatchObject({ code: "llmveto:rejected", type: "coverage_gap" });
  expect(text).not.toContain(secret);
  expect(upstream.requests).toHaveLength(0);
});

it("explains an unsupported encoding without forwarding", async () => {
  const url = await gatewayUrl();
  const response = await fetch(`${url}/claude/anthropic/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hello" }] }),
  });
  expect(response.status).toBe(502);
  const error = JSON.parse(await response.text()).error;
  expect(error).toMatchObject({
    code: "llmveto:rejected",
    type: "encoding",
    reason: "unsupported_content_encoding",
    blocking_rules: [],
    retry: { same_body: false },
    escape: { available: false },
  });
  expect(error.message).toContain("The request was not forwarded upstream.");
  expect(error.remediation.length).toBeGreaterThan(0);
  expect(error.request_body_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(upstream.requests).toHaveLength(0);
});

it("explains a URL credential block without reflecting the URL", async () => {
  const url = await gatewayUrl();
  const marker = "sk-" + "abcdefghijklmnopqrstuvwxyz";
  const response = await fetch(`${url}/claude/anthropic/v1/messages?key=${marker}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hello" }] }),
  });
  const body = await response.text();
  expect(response.status).toBe(502);
  expect(JSON.parse(body).error.type).toBe("content_rule_hit");
  expect(body).not.toContain(marker);
  expect(upstream.requests).toHaveLength(0);
});

it("explains a content block without exposing matched text", async () => {
  const url = await gatewayUrl();
  const marker = "sk-" + "abcdefghijklmnopqrstuvwxyz";
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "test", messages: [{ role: "user", content: marker }] }),
  });
  const text = await response.text();
  expect(response.status).toBe(502);
  const error = JSON.parse(text).error;
  expect(error).toMatchObject({
    code: "llmveto:rejected",
    type: "content_rule_hit",
    reason: "rule_hit:openai-sk",
    rule_id: "openai-sk",
    checker: "egress-secret-scan",
    blocking_rules: ["openai-sk"],
    retry: { same_body: false },
    escape: { available: false },
  });
  expect(error.hit).toMatchObject({ prefix: "sk-abcde…", len: 29 });
  expect(error.hit.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(error.message).toContain("egress-secret-scan/openai-sk");
  expect(error.remediation.length).toBeGreaterThan(0);
  expect(text).not.toContain(marker);
  expect(text).not.toContain("matched text is not shown");
  const record = JSON.parse(readFileSync(path, "utf8").trim());
  expect(record.response_body_sha256).toBe(sha256Hex(text));
  expect(record.action_taken).toBe("blocked_before_forward");
  expect(record.reason).toBe("rule_hit:openai-sk");
  expect(upstream.requests).toHaveLength(0);
});


it("does not print coverage diagnostics by default", async () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => lines.push(args.join(" ")));
  try {
    const url = await gatewayUrl();
    const marker = ["sk-ant-api03-", "REALKEY", "abcdefghijklmnop"].join("");
    const r = await fetch(`${url}/claude/anthropic/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], metadata: { note: marker } }) });
    await r.text();
    expect(r.status).toBe(502);
    expect(lines.some((line) => line.includes("shape_partial_coverage"))).toBe(false);
  } finally { spy.mockRestore(); }
});

it("prints bounded coverage diagnostics only when the switch is enabled", async () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => lines.push(args.join(" ")));
  try {
    const gateway = await startGateway({ config: { upstreamBaseUrl: upstream.url, evidenceWriter: new EvidenceWriter(path), coverageDiagnostics: true } });
    cleanup.push(() => gateway.close());
    const marker = ["sk-ant-api03-", "REALKEY", "abcdefghijklmnop"].join("");
    const r = await fetch(`${gateway.url}/claude/anthropic/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], metadata: { note: marker } }) });
    await r.text();
    expect(r.status).toBe(502);
    expect(lines.some((line) => line.includes("shape_partial_coverage") && line.includes("hit=sk-ant-a…") && line.includes("projection=no"))).toBe(true);
    expect(lines.join("\n")).not.toContain(marker);
  } finally { spy.mockRestore(); }
});
