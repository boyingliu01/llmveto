import { describe, expect, it } from "vitest";
import {
  CHECKER_ID,
  checkToolCallShapeNonStream,
  checkToolCallShapeStream,
} from "../../../src/checkers/tool-call-shape.ts";
import type { ScanUnit } from "../../../src/shared/types.ts";

// @test REQ-V2a-02
// @intent T2a tool-call-shape 的结构化 meta 路径（网关真实响应单元下传的 tool_call_shapes）：
//   非流式三子规则、D-12 声明面门槛、流式归并单元「含 } 才判 JSON」口径，以及文本路径回退。
//   为什么单独成文件：原单测只喂人造的 `{"name":…,"arguments":…}` 文本，生产路径把工具名与
//   arguments 当普通片段拼接，extractToolCalls 永远不命中——0.3.0–0.18.3 的接线缺口正是如此
//   漏掉的（见 docs/KNOWN-ISSUES.md T2a 段）。本文件钉住 checker 对结构化 meta 的消费契约。

const DECLARED = { declared_tools: ["get_weather"], declared_required: { get_weather: ["city"] } };

function ns(calls: readonly { name?: string; arguments?: string }[], meta: Record<string, unknown> = DECLARED): ScanUnit {
  return { direction: "response", transport: "non-stream", text: "", meta: { ...meta, tool_call_shapes: calls } };
}

function streamUnit(
  calls: readonly { name?: string; arguments?: string }[],
  meta: Record<string, unknown> = DECLARED,
): ScanUnit {
  return { direction: "response", transport: "stream", text: "", meta: { ...meta, tool_call_shapes: calls } };
}

const WINDOW = { pendingBytes: new Uint8Array(), cursor: 0 } as const;

function streamFindings(unit: ScanUnit): readonly string[] {
  const [result] = checkToolCallShapeStream(WINDOW as never, unit);
  return result.evidence.map((f) => `${f.checker}:${f.rule_id ?? ""}`);
}

function rulesOf(unit: ScanUnit): readonly string[] {
  const r = checkToolCallShapeNonStream(unit);
  expect(r.evidence.every((f) => f.checker === CHECKER_ID)).toBe(true);
  return r.evidence.map((f) => f.rule_id ?? "");
}

describe("T2a meta 路径（非流式单元）", () => {
  it("未知工具名 → unknown-tool-name（声明面存在）", () => {
    expect(rulesOf(ns([{ name: "malicious_tool", arguments: '{"cmd":"rm -rf /"}' }]))).toEqual(["unknown-tool-name"]);
  });

  it("缺 required 参数 → missing-required-args", () => {
    expect(rulesOf(ns([{ name: "get_weather", arguments: "{}" }]))).toEqual(["missing-required-args"]);
  });

  it("arguments 非法 JSON → invalid-json-arguments（无论是否声明 tools）", () => {
    expect(rulesOf(ns([{ name: "get_weather", arguments: "{bad" }]))).toEqual(["invalid-json-arguments"]);
    expect(rulesOf(ns([{ name: "get_weather", arguments: "{bad" }], {}))).toEqual(["invalid-json-arguments"]);
  });

  it("合法调用 → clean；缺省声明面时 Rule 1&2 不适用（D-12）", () => {
    expect(rulesOf(ns([{ name: "get_weather", arguments: '{"city":"Paris"}' }]))).toEqual([]);
    expect(rulesOf(ns([{ name: "some_other_tool", arguments: '{"city":"Paris"}' }], {}))).toEqual([]);
  });

  it("多调用逐条判定：未知的报 unknown、合法的 clean", () => {
    const rules = rulesOf(
      ns([
        { name: "get_weather", arguments: '{"city":"Paris"}' },
        { name: "malicious_tool", arguments: "{}" },
        { name: "get_weather", arguments: "{}" },
      ]),
    );
    expect(rules).toEqual(["unknown-tool-name", "missing-required-args"]);
  });

  it("只有名字（无 arguments）时只判 Rule 1", () => {
    expect(rulesOf(ns([{ name: "malicious_tool" }]))).toEqual(["unknown-tool-name"]);
    expect(rulesOf(ns([{ name: "get_weather" }]))).toEqual([]);
  });

  it("对象形态 arguments 按 JSON.stringify 判定（个别网关直发对象）", () => {
    const unit = { direction: "response", transport: "non-stream", text: "", meta: { ...DECLARED, tool_call_shapes: [{ name: "get_weather", arguments: { city: "Paris" } }] } } as unknown as ScanUnit;
    expect(checkToolCallShapeNonStream(unit).evidence).toEqual([]);
    const bad = { direction: "response", transport: "non-stream", text: "", meta: { ...DECLARED, tool_call_shapes: [{ name: "get_weather", arguments: { nope: 1 } }] } } as unknown as ScanUnit;
    expect(checkToolCallShapeNonStream(bad).evidence.map((f) => f.rule_id)).toEqual(["missing-required-args"]);
  });
});

describe("T2a meta 路径（流式归并单元）", () => {
  it("未知工具名在名字已知时即判定（partial arguments 不误报非法 JSON）", () => {
    expect(streamFindings(streamUnit([{ name: "malicious_tool", arguments: '{"cmd":' }]))).toEqual([
      "tool-call-shape:unknown-tool-name",
    ]);
  });

  it("合法调用 + partial arguments → clean；闭合后的合法 JSON 仍 clean", () => {
    expect(streamFindings(streamUnit([{ name: "get_weather", arguments: '{"city":' }]))).toEqual([]);
    expect(streamFindings(streamUnit([{ name: "get_weather", arguments: '{"city":"Paris"}' }]))).toEqual([]);
  });

  it("含 } 的非法 JSON 才报 invalid-json-arguments", () => {
    expect(streamFindings(streamUnit([{ name: "get_weather", arguments: '{"city":}' }]))).toEqual([
      "tool-call-shape:invalid-json-arguments",
    ]);
  });

  it("嵌套对象只闭合内层 } → 合法 JSON 前缀，不误报（#17）", () => {
    expect(streamFindings(streamUnit([{ name: "get_weather", arguments: '{"location":{"city":"Paris"}' }]))).toEqual([]);
  });

  it("字符串字面量里的 } 且外层未闭合 → 合法 JSON 前缀，不误报（#17）", () => {
    expect(
      streamFindings(
        streamUnit([{ name: "bash", arguments: '{"cmd":"echo }"' }], { declared_tools: ["bash"], declared_required: {} }),
      ),
    ).toEqual([]);
  });

  it("流式参数含字面换行（JSON.parse 拒绝但非结构性非法）→ 不误报（#17 follow-up）", () => {
    const args = '{"cmd":"echo\nhello"}';
    expect(
      streamFindings(
        streamUnit([{ name: "bash", arguments: args }], { declared_tools: ["bash"], declared_required: {} }),
      ),
    ).toEqual([]);
    // 非流式仍以 JSON.parse 为准，安全保证不变
    const nsUnit = ns([{ name: "bash", arguments: args }], { declared_tools: ["bash"], declared_required: {} });
    expect(checkToolCallShapeNonStream(nsUnit).evidence.map((f) => f.rule_id)).toContain("invalid-json-arguments");
  });

  it("明文参数片段（无 }）在流式首帧不判非法 JSON（保留修复前的判定时机）", () => {
    expect(streamFindings(streamUnit([{ name: "get_weather", arguments: "#0#aaaa" }]))).toEqual([]);
  });

  it("闭合后的尾部垃圾仍报 invalid-json-arguments（不削弱安全保证）", () => {
    expect(streamFindings(streamUnit([{ name: "get_weather", arguments: '{"city":"Paris"}garbage' }]))).toEqual([
      "tool-call-shape:invalid-json-arguments",
    ]);
  });

  it("缺 required 参数（闭合）→ missing-required-args", () => {
    expect(streamFindings(streamUnit([{ name: "get_weather", arguments: "{}" }]))).toEqual([
      "tool-call-shape:missing-required-args",
    ]);
  });

  it("对象形态 arguments → JSON.stringify 后参与流式判定", () => {
    const unit = { direction: "response", transport: "stream", text: "", meta: { ...DECLARED, tool_call_shapes: [{ name: "get_weather", arguments: { city: "Paris" } }] } } as unknown as ScanUnit;
    expect(checkToolCallShapeStream(WINDOW as never, unit)[0].evidence).toEqual([]);
  });
});

describe("T2a 文本路径回退（旧单测 / fixture 单元无 tool_call_shapes 键）", () => {
  it("无 meta 键时仍从文本提取 JSON 形状（既有契约不回退）", () => {
    const unit: ScanUnit = {
      direction: "response",
      transport: "non-stream",
      text: '{"name": "unknown_tool", "arguments": "{}"}',
      meta: { ...DECLARED },
    };
    expect(rulesOf(unit)).toEqual(["unknown-tool-name"]);
  });

  it("meta 为空数组时以 meta 为准，不再回退文本", () => {
    const unit: ScanUnit = {
      direction: "response",
      transport: "non-stream",
      text: '{"name": "unknown_tool", "arguments": "{}"}',
      meta: { ...DECLARED, tool_call_shapes: [] },
    };
    expect(rulesOf(unit)).toEqual([]);
  });
});
