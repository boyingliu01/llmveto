// @test REQ-V2a-12
import { describe, expect, it } from "vitest";
import { GatewayCore } from "../../../src/gateway/core.ts";
import { G1_PER_CHUNK, G3_TIER_512KB, G3_TIER_64KB, G3_TIER_8KB } from "../../../src/gateway/budget.ts";
import { RULE_ID_MAX_LENGTH, isRuleHitReason, isValidRuleId, ruleHitReason } from "../../../src/shared/vocab.ts";
import { validateEvidence } from "../../../src/evidence/schema.ts";
import type { ScanUnit } from "../../../src/shared/types.ts";
import { EvidenceWriter } from "../../../src/evidence/writer.ts";

// @test REQ-V2a-12
// @intent 2026-12-02 修正：流式路径的单帧预算不再写死 G1_PER_CHUNK(12ms)。
//
// 事故背景（whale-sql-audit，2026-12-02 07:45–07:52Z）：1.9MB 请求在 mvn test 占满 CPU 时，
// canary-return-scan 偶发超出 12ms/帧的 G1 门 → verdict=error(checker_timeout) →
// safetyClass=true 映射 block → `llmveto:veto-mid-stream` 中止流。内容完全无害；
// 同尺寸 42 条请求里 9 条被中止（21.4%），另 33 条正常放行——分布随负载抖动，
// 说明触发者是运行时抖动，不是判定结论。
//
// 12ms 是延迟目标（G1 p99 的 TTFT 增量），不是"这一帧的判定成本上限"。拿它当
// fail-closed 的触发器，等于让 GC/系统负载决定"是否判定为危险"。
// 修正后：预算 = max(G1_PER_CHUNK, G3 按帧字节分档)；小帧口径不变，大帧按其实际规模取预算。

const LB_PER_KB = 1024;
const FRAME_SMALL = 1 * LB_PER_KB;
const FRAME_64KB = 64 * LB_PER_KB;
const FRAME_200KB = 200 * LB_PER_KB;
const FRAME_600KB = 600 * LB_PER_KB;
const INJECTED_BUDGET_MS = 7;
const MIN_BUDGET_RATIO = 5;

function core(): GatewayCore {
  return new GatewayCore({ upstreamBaseUrl: "http://127.0.0.1:1", evidenceWriter: new EvidenceWriter("/tmp/llmveto-stream-budget-ev.jsonl") });
}

/** 内部预算选择器：它决定单帧的判定上限，正是本次修正的对象。 */
type BudgetProbe = { streamBudgetFor(id: string, unit: ScanUnit): number };

function budgetFor(core: GatewayCore, id: string, textBytes: number): number {
  const unit: ScanUnit = { direction: "response", transport: "stream", text: "x".repeat(textBytes), meta: {} };
  return (core as unknown as BudgetProbe).streamBudgetFor(id, unit);
}

describe("2026-12-02: 流式单帧预算按帧字节分档（不再写死 12ms）", () => {
  it("小帧（1KB）取 G1 门与 G3 首档的较大者：12ms 延迟门不再单独决定判定上限", () => {
    // 1KB 落在 G3 的 ≤8KB 档（20ms）。MAX(12, 20) = 20——小帧的预算不再被 12ms 压住。
    const budget = budgetFor(core(), "canary-return-scan", FRAME_SMALL);
    expect(budget).toBe(G3_TIER_8KB);
    expect(budget).toBeGreaterThanOrEqual(G1_PER_CHUNK);
  });

  it("大帧（600KB）按 G3 顶档取预算，远高于 12ms——负载抖动不再被当成安全判定", () => {
    const budget = budgetFor(core(), "canary-return-scan", FRAME_600KB);
    expect(budget).toBe(G3_TIER_512KB);
    expect(budget).toBeGreaterThan(G1_PER_CHUNK * MIN_BUDGET_RATIO);
  });

  it("中档帧按 G3 归档，且不低于 G1 门", () => {
    const g = core();
    expect(budgetFor(g, "canary-return-scan", FRAME_64KB)).toBe(G3_TIER_64KB);
    expect(budgetFor(g, "canary-return-scan", FRAME_200KB)).toBe(G3_TIER_512KB);
  });

  it("注入的 checkerBudgetMs 仍优先（D-09 ③ 覆盖语义不变）", () => {
    const g = new GatewayCore({
      upstreamBaseUrl: "http://127.0.0.1:1",
      evidenceWriter: new EvidenceWriter("/tmp/llmveto-stream-budget-ev.jsonl"),
      checkerBudgetMs: new Map([["canary-return-scan", INJECTED_BUDGET_MS]]),
    });
    expect(budgetFor(g, "canary-return-scan", FRAME_600KB)).toBe(INJECTED_BUDGET_MS);
  });
});

describe("2026-12-02: 内容命中阻断的顶层 reason（此前 33 条 blocked_before_forward 整键缺席）", () => {
  it("rule_hit 标记与 §4.5 词表分开：前缀 + 非空 rule_id 才合法", () => {
    expect(isRuleHitReason(ruleHitReason("credential-file-read"))).toBe(true);
    expect(isRuleHitReason("checker_timeout")).toBe(false);
    expect(isRuleHitReason("rule_hit:")).toBe(false);
  });

  it("**rule_id 字符集契约**（R4 AR-03/FC-03）：只接受 [a-z0-9-]，空/大写/空格/超长一律非法", () => {
    expect(isValidRuleId("credential-file-read")).toBe(true);
    expect(isValidRuleId("canary-in-session-echo")).toBe(true);
    expect(isValidRuleId("rule2")).toBe(true);
    expect(isValidRuleId("")).toBe(false);
    expect(isValidRuleId("Credential-File-Read")).toBe(false); // 大写：同一规则可能被分成两组
    expect(isValidRuleId("has space")).toBe(false);
    expect(isValidRuleId("has_underscore")).toBe(false);
    expect(isValidRuleId("-leading-dash")).toBe(false);
    expect(isValidRuleId("x".repeat(RULE_ID_MAX_LENGTH + 1))).toBe(false);
    expect(isRuleHitReason("rule_hit:has space")).toBe(false);
  });

  it("非法 rule_id 构造时抛错（开发期暴露，而不是写进 evidence）", () => {
    expect(() => ruleHitReason("Bad Rule")).toThrow(/invalid rule_id/u);
    expect(() => ruleHitReason("")).toThrow(/invalid rule_id/u);
  });

  it("evidence schema 接受 rule_hit:<rule_id>，拒绝空 rule_id", () => {
    const base = {
      evidence_version: 1,
      event_id: "e1",
      seq: 1,
      ts: new Date().toISOString(),
      session_id: "s",
      turn_id: "t",
      request_id: "r",
      client: "dsh",
      provider_id: "p",
      endpoint_host: "h",
      model_requested: "m",
      model_responded: null,
      transport: "stream",
      request_bytes: 1,
      response_bytes: 0,
      chunk_count: 0,
      latency: 1,
      findings: [],
      action_taken: "blocked_before_forward",
      response_delivered: { partial: false, delivered_chunks: 0 },
      request_body_sha256: "0".repeat(64),
      response_body_sha256: "0".repeat(64),
      canary: null,
      body_capture: "metadata_only",
      prev_hash: "0".repeat(64),
      record_hash: "0".repeat(64),
    };
    expect(validateEvidence({ ...base, reason: ruleHitReason("credential-file-read") }).ok).toBe(true);
    expect(validateEvidence({ ...base, reason: "rule_hit:" }).ok).toBe(false);
    // **调用侧强制**（R5 FC-03）：契约不只在构造 helper 里生效，validateEvidence 会拒绝
    // 任何绕过 helper 直接写入的非法值。它在 writer 落盘前运行，是真正的把关点。
    expect(validateEvidence({ ...base, reason: "rule_hit:Bad Rule" }).ok).toBe(false);
    expect(validateEvidence({ ...base, reason: "rule_hit:has_underscore" }).ok).toBe(false);
    expect(validateEvidence({ ...base, reason: "rule_hit:" + "x".repeat(100) }).ok).toBe(false);
  });

  it("端到端：tool_call 内的凭据读取经 scanRequest 真命中 blocking 规则（阻断路径的非空输入）", () => {
    const g = core();
    const body = JSON.stringify({
      model: "m",
      stream: true,
      messages: [{
        role: "assistant",
        tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "cat .env" }) } }],
      }],
    });
    const { inputs } = g.scanRequest(body, { "content-type": "application/json" }, "stream");
    const hit = inputs.find((i) => i.checkerId === "dangerous-command-scan");
    expect(hit?.result.verdict).toBe("finding");
    expect((hit?.result.evidence ?? []).map((e) => e.rule_id)).toContain("credential-file-read");
  });
});
