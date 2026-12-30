import { describe, expect, it } from "vitest";
import { egressSecretScan } from "../../src/checkers/egress-secret-scan.ts";
import {
  syntheticAnthropicKey,
  syntheticAwsKey,
  syntheticGithubToken,
  syntheticOpenAiKey,
} from "./synthetic-secrets.ts";

// @test REQ-VETO-012
// @intent 运行时探针必须稳定生成“格式合法、可被检出、但不在历史摘要白名单里”的假凭据，
//         否则矩阵/回归测试要么随机抖动，要么重新退化成静态夹具误报的来源。

function scan(text: string) {
  return egressSecretScan({ direction: "request", transport: "non-stream", text, meta: {} });
}

describe("synthetic credential probes", () => {
  const probes = [
    { name: "openai", make: () => syntheticOpenAiKey(), length: 29, prefix: "sk-abcde", rule: "openai-sk" },
    { name: "anthropic", make: () => syntheticAnthropicKey(), length: 36, prefix: "sk-ant-a", rule: "anthropic-sk-ant" },
    { name: "github", make: () => syntheticGithubToken(), length: 40, prefix: "ghp_a1B2", rule: "github-ghp" },
    { name: "aws", make: () => syntheticAwsKey(), length: 20, prefix: "AKIAQ7", rule: "aws-akia" },
  ] as const;

  it.each(probes)("$name 默认长度与前缀稳定", ({ make, length, prefix }) => {
    const value = make();
    expect(value).toHaveLength(length);
    expect(value.startsWith(prefix)).toBe(true);
  });

  it.each(probes)("$name 探针仍被对应规则检出（不是白名单占位）", ({ make, rule }) => {
    const result = scan(make());
    expect(result.verdict).toBe("finding");
    expect(result.evidence.some((ev) => ev.rule_id === rule)).toBe(true);
  });

  it("相同种子生成相同值，不同种子生成不同值", () => {
    expect(syntheticOpenAiKey()).toBe(syntheticOpenAiKey());
    expect(syntheticOpenAiKey(29, "other-seed")).not.toBe(syntheticOpenAiKey());
    expect(syntheticAnthropicKey(36, "other-seed")).not.toBe(syntheticAnthropicKey());
  });

  it("自定义长度只改变载荷部分，且仍可被检出", () => {
    const short = syntheticGithubToken(44);
    expect(short).toHaveLength(44);
    expect(short.startsWith("ghp_a1B2")).toBe(true);
    expect(scan(short).verdict).toBe("finding");
  });
});
