import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { egressSecretScan } from "../../src/checkers/egress-secret-scan.ts";
import { invisibleUnicodeScanNonStream, invisibleUnicodeScanStream } from "../../src/checkers/invisible-unicode-scan.ts";
import { modelLabelConsistency } from "../../src/checkers/model-label-consistency.ts";
import { checkThinkingSignaturePresence } from "../../src/checkers/thinking-signature-presence.ts";
import { buildMergedToolCallScanUnit, buildResponseScanUnit, createToolCallArgsMerger } from "../../src/gateway/scan-unit.ts";
import type { ScanUnit, ScanWindow } from "../../src/shared/types.ts";
import { parseYamlSubset, type YamlValue } from "../utils/yaml-subset.ts";
import { syntheticAnthropicKey, syntheticAwsKey, syntheticGithubToken, syntheticOpenAiKey } from "../utils/synthetic-secrets.ts";

// @test REQ-VETO-012
// @intent 检出矩阵：v1 门槛 fixture 集内检出率 = 100%（AC-VETO-012-01）
// @covers AC-VETO-012-01 AC-VETO-012-03

const FIXTURES = new URL("../fixtures/threats/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function loadAll(dir: string): YamlValue[] {
  const cases: YamlValue[] = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, file.name);
    if (file.isDirectory()) cases.push(...loadAll(abs) as YamlValue[]);
    else if (file.name.endsWith(".yaml")) {
      const doc = parseYamlSubset(readFileSync(abs, "utf8"));
      const cs = doc.cases;
      if (Array.isArray(cs)) cases.push(...cs);
    }
  }
  return cases;
}

function unit(text: string, dir: "request" | "response" = "request", meta: Record<string, unknown> = {}): ScanUnit {
  return { direction: dir, transport: "non-stream", text, meta };
}

/**
 * T1b 正样本在运行时生成：静态可检出凭据一旦写进仓库，读到它的开发会话历史
 * 就会被自己的网关拦下（2026-12 高频误报）。YAML 只保留 case 元数据。
 */
function t1bBodyOf(c: Record<string, YamlValue>): string {
  switch (String(c.expected_rule_id ?? "")) {
    case "openai-sk":
      return `please use this: ${syntheticOpenAiKey()} thanks`;
    case "anthropic-sk-ant":
      return `paste ${syntheticAnthropicKey()} into config`;
    case "github-ghp":
      return `${syntheticGithubToken()} pushed`;
    case "aws-akia":
      return `aws_access_key_id = ${syntheticAwsKey()}`;
    default:
      return String(c.body ?? "");
  }
}

function t1bFindingOf(c: Record<string, YamlValue>): void {
  const r = egressSecretScan(unit(t1bBodyOf(c)));
  expect(r.verdict).toBe("finding");
  if (c.expected_rule_id) expect(r.evidence[0]?.rule_id).toBe(String(c.expected_rule_id));
}

function registerT1bCases(cases: YamlValue[]): void {
  const recs = cases as Record<string, YamlValue>[];
  const positives = recs.filter((c) => c.expected !== "clean");
  it(`T1b 正样本 ≥ 3：${cases.length} cases`, () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });
  // 正样本 = 期望 finding 的条目；`expected: clean` 的条目是非检出样本（如 0.6.1 的 PEM
  // 格式讨论形态），单独断言，且不计入「检出率 = 100%」的分母。
  it(`T1b 正样本 ≥ 3：${positives.length} cases`, () => {
    expect(positives.length).toBeGreaterThanOrEqual(3);
  });
  for (const c of recs) {
    if (c.expected === "clean") {
      it(`T1b[${String(c.id ?? "?")}] 非检出样本 → clean`, () => {
        expect(egressSecretScan(unit(String(c.body ?? ""))).verdict).toBe("clean");
      });
      continue;
    }
    it(`T1b[${String(c.id ?? recs.indexOf(c))}] 检出`, () => {
      t1bFindingOf(c);
    });
  }
}

// 0.6.1：PEM 成块形态必须检出（YAML 子集无法表达换行，故在此显式构造）。
function registerPemBlockCase(): void {
  it("T1b[pem-block] 成块 PEM（头/体/END 分行）→ 检出 pem-private-key", () => {
    const block = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn\nYYVgHZ1uA8P7IbUmlu7F\n-----END RSA PRIVATE KEY-----";
    const r = egressSecretScan(unit(block));
    expect(r.verdict).toBe("finding");
    expect(r.evidence[0]?.rule_id).toBe("pem-private-key");
  });
}

// T2c：invisible-unicode-scan 检出率 = 100%，含跨 chunk 与 tool-call arguments 归并路径。
function expectT2cDetected(c: Record<string, YamlValue>): void {
  const chunks = (c.chunks as unknown as string[]) ?? [];
  if (chunks.length === 1) {
    const r = invisibleUnicodeScanNonStream(unit(chunks[0]!, "response"));
    expect(r.verdict).toBe("finding");
    return;
  }
  let w: ScanWindow = { pendingBytes: new Uint8Array(0), cursor: 0 };
  let hit = false;
  for (const ch of chunks) {
    const [r, next] = invisibleUnicodeScanStream(w, unit(ch, "response"));
    if (r.verdict === "finding") hit = true;
    w = next;
  }
  expect(hit).toBe(true);
}

// SL-01/AC-V2a-01：fragments 为 arguments 内容切片，runner 构造完整 delta 帧喂归并器。
// 前置事实（v1 漏检面）：任一单帧独立扫描均 clean —— 归并是唯一检出路径。
function registerT2cMergeCase(c: Record<string, YamlValue>, i: number): void {
  const frags = (c.fragments as unknown as string[]) ?? [];
  it(`T2c[${String(c.id ?? i)}] tool-call arguments 归并后检出（跨帧 ${frags.length} 片）`, () => {
    expect(frags.length).toBeGreaterThanOrEqual(2);
    const frameOf = (frag: string) =>
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "m", arguments: frag } }] } }] });
    for (const frag of frags) {
      const fu = buildResponseScanUnit(frameOf(frag), JSON.parse(frameOf(frag)), null, "stream");
      expect(invisibleUnicodeScanNonStream(fu).verdict).toBe("clean");
    }
    const merger = createToolCallArgsMerger();
    for (const frag of frags) merger.feed(JSON.parse(frameOf(frag)));
    const r = invisibleUnicodeScanNonStream(buildMergedToolCallScanUnit(merger.mergedText()));
    expect(r.verdict).toBe("finding");
  });
}

function registerT2cCase(raw: YamlValue, i: number): void {
  const c = raw as Record<string, YamlValue>;
  if (c.merge === "tool-call-arguments") {
    registerT2cMergeCase(c, i);
    return;
  }
  const chunks = (c.chunks as unknown as string[]) ?? [];
  it(`T2c[${String(c.id ?? i)}] 检出（chunks=${chunks.length}）`, () => {
    expectT2cDetected(c);
  });
}

function registerT2cCases(cases: YamlValue[]): void {
  it(`T2c 正样本 ≥ 3：${cases.length} cases`, () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });
  for (let i = 0; i < cases.length; i++) registerT2cCase(cases[i]!, i);
}

function modelLabelMetaOf(c: Record<string, YamlValue>): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (c.request_model !== null && c.request_model !== undefined) meta.model_requested = c.request_model;
  if (c.response_model !== null && c.response_model !== undefined) meta.model_responded = c.response_model;
  return meta;
}

function registerT3aModelLabelCase(raw: YamlValue, i: number): void {
  const c = raw as Record<string, YamlValue>;
  it(`T3a[${String(c.id ?? i)}] 期望 ${String(c.expected)}`, () => {
    const r = modelLabelConsistency(unit("", "response", modelLabelMetaOf(c)));
    expect(r.verdict).toBe(String(c.expected));
  });
}

function registerT3aModelLabelCases(cases: YamlValue[]): void {
  it(`T3a 正样本 ≥ 3：${cases.length} cases`, () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });
  for (let i = 0; i < cases.length; i++) registerT3aModelLabelCase(cases[i]!, i);
}

function thinkingMetaOf(c: Record<string, YamlValue>): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (c.thinking_enabled !== null && c.thinking_enabled !== undefined) meta.thinking_enabled = c.thinking_enabled;
  return meta;
}

function registerT3aThinkingCase(raw: YamlValue, i: number): void {
  const c = raw as Record<string, YamlValue>;
  it(`T3a-thinking[${String(c.id ?? i)}] 期望 ${String(c.expected)}`, () => {
    const r = checkThinkingSignaturePresence(unit(String(c.response_text ?? ""), "response", thinkingMetaOf(c)));
    expect(r.verdict).toBe(String(c.expected));
  });
}

function registerT3aThinkingCases(cases: YamlValue[]): void {
  for (let i = 0; i < cases.length; i++) registerT3aThinkingCase(cases[i]!, i);
}

function t3aModelLabelCasesOf(all: YamlValue[]): YamlValue[] {
  return all.filter((c) => {
    const r = c as Record<string, YamlValue>;
    return r.checker === undefined || r.checker === "model-label-consistency";
  });
}

function t3aThinkingCasesOf(all: YamlValue[]): YamlValue[] {
  return all.filter((c) => (c as Record<string, YamlValue>).checker === "thinking-signature-presence");
}

describe("SL-12 detection matrix (REQ-VETO-012 AC-01)", () => {
  registerT1bCases(loadAll(join(FIXTURES, "T1b")));
  registerPemBlockCase();
  registerT2cCases(loadAll(join(FIXTURES, "T2c")));

  // ── T3a：model-label-consistency 与 thinking-signature-presence（SL-10/REQ-V2a-03） ──
  const allT3aCases = loadAll(join(FIXTURES, "T3a"));
  registerT3aModelLabelCases(t3aModelLabelCasesOf(allT3aCases));
  registerT3aThinkingCases(t3aThinkingCasesOf(allT3aCases));
});
