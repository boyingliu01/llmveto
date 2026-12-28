import { describe, expect, it } from "vitest";
import { blockingCauseOf } from "../../../src/gateway/blocking-cause.ts";
import { decide, type PolicyDecision, type PolicyInput } from "../../../src/policy/engine.ts";

// @test REQ-ESC-001
// @intent 真实阻断归因：沿 policy 输入顺序 + finding 顺序，只收 action=block 输入里的
//         阻断 finding；warn-only 规则不再抢占主因；错位/风险接受时不误报、不抛错。

const hit = { prefix: "sk-abcde…", len: 36, sha256: "a".repeat(64) };

function egressFinding(): PolicyInput["result"]["evidence"][number] {
  return { checker: "egress-secret-scan", threat: "T1b", verdict: "finding", rule_id: "openai-sk", offsets: [10], hit };
}

function input(checkerId: string, evidence: PolicyInput["result"]["evidence"]): PolicyInput {
  return {
    checkerId,
    safetyClass: checkerId === "egress-secret-scan",
    result: evidence.length === 0
      ? { verdict: "clean", evidence: [] }
      : { verdict: "finding", evidence },
  };
}

function decisionOf(inputs: readonly PolicyInput[], actions: readonly ("allow" | "warn" | "block")[]): PolicyDecision {
  return {
    action: actions.includes("block") ? "block" : actions.includes("warn") ? "warn" : "allow",
    degraded: false,
    reasons: inputs.map((i, idx) => ({ checker: i.checkerId, verdict: i.result.verdict, action: actions[idx]! })),
  };
}

describe("blockingCauseOf", () => {
  it("跳过先声明的 warn-only finding，主因是真正阻断的规则", () => {
    const inputs = [
      input("dangerous-command-scan", [{ checker: "dangerous-command-scan", threat: "T1a", verdict: "finding", rule_id: "remote-pipe-exec" }]),
      input("egress-secret-scan", [egressFinding()]),
    ];
    const cause = blockingCauseOf(inputs, decisionOf(inputs, ["warn", "block"]));
    expect(cause.primary).toStrictEqual({ ruleId: "openai-sk", checker: "egress-secret-scan", offsets: [10], hit });
    expect(cause.blockingRules).toStrictEqual(["openai-sk"]);
  });

  it("多个阻断 input 的规则按输入顺序去重保序", () => {
    const inputs = [
      input("egress-secret-scan", [egressFinding()]),
      input("invisible-unicode-scan", [{ checker: "invisible-unicode-scan", threat: "T1c", verdict: "finding", rule_id: "invisible-unicode", offsets: [3] }]),
      input("egress-secret-scan", [egressFinding()]),
    ];
    const cause = blockingCauseOf(inputs, decisionOf(inputs, ["block", "block", "block"]));
    expect(cause.blockingRules).toStrictEqual(["openai-sk", "invisible-unicode"]);
    expect(cause.primary?.checker).toBe("egress-secret-scan");
  });

  it("reasons 长度与输入不一致 → 空 cause，不抛错", () => {
    const inputs = [input("egress-secret-scan", [egressFinding()])];
    const mismatch: PolicyDecision = { action: "block", degraded: false, reasons: [] };
    expect(blockingCauseOf(inputs, mismatch)).toStrictEqual({ blockingRules: [] });
  });

  it("reasons 与输入 checker 错位 → 空 cause，不抛错", () => {
    const inputs = [input("egress-secret-scan", [egressFinding()])];
    const mismatch: PolicyDecision = {
      action: "block", degraded: false,
      reasons: [{ checker: "tool-call-shape", verdict: "finding", action: "block" }],
    };
    expect(blockingCauseOf(inputs, mismatch)).toStrictEqual({ blockingRules: [] });
  });

  it("真实 decide：warn-only 规则 input 不进入归因集合，只有阻断 finding 被收录", () => {
    const inputs = [
      input("dangerous-command-scan", [{ checker: "dangerous-command-scan", threat: "T1a", verdict: "finding", rule_id: "remote-pipe-exec" }]),
      input("egress-secret-scan", [egressFinding()]),
    ];
    const decision = decide(inputs);
    const cause = blockingCauseOf(inputs, decision);
    expect(decision.action).toBe("block");
    expect(decision.reasons[0]?.action).toBe("warn");
    expect(cause.blockingRules).toStrictEqual(["openai-sk"]);
    expect(cause.primary?.ruleId).toBe("openai-sk");
  });

  it("风险接受把 block 降为 warn 后归因集合为空（与动作一致）", () => {
    const inputs = [
      input("dangerous-command-scan", [{ checker: "dangerous-command-scan", threat: "T1a", verdict: "finding", rule_id: "credential-file-read", offsets: [2] }]),
    ];
    const accepted = decide(inputs, { acceptedRules: ["credential-file-read"] });
    expect(accepted.action).toBe("warn");
    expect(blockingCauseOf(inputs, accepted, { acceptedRules: ["credential-file-read"] })).toStrictEqual({ blockingRules: [] });
  });

  it("dangerous-command-scan 的 credential-file-read 仍是阻断规则", () => {
    const inputs = [
      input("dangerous-command-scan", [{ checker: "dangerous-command-scan", threat: "T1a", verdict: "finding", rule_id: "credential-file-read", offsets: [2] }]),
    ];
    const cause = blockingCauseOf(inputs, decide(inputs));
    expect(cause.blockingRules).toStrictEqual(["credential-file-read"]);
    expect(cause.primary?.checker).toBe("dangerous-command-scan");
  });
});
