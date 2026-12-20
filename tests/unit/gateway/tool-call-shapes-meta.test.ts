import { describe, expect, it } from "vitest";
import {
  buildMergedToolCallScanUnit,
  buildResponseScanUnit,
  createToolCallArgsMerger,
} from "../../../src/gateway/scan-unit.ts";

// @test REQ-V2a-02
// @intent T2a 接线面：非流式响应单元（协议投影与 Chat 展平两条路径、Anthropic/Responses 形态）
//   把 wire 层工具调用对象写进 meta.tool_call_shapes；流式逐帧单元不写；归并器记录名字与参数，
//   归并单元带 calls() 下传。扫描文本必须逐字节不变（其它 checker 的文本快照不受影响）。

const DECLARED = { declared_tools: ["get_weather"], declared_required: { get_weather: ["city"] } };

function chatToolResponse(name: string, args: string, model = "gpt-4o"): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    model,
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: args } }],
        },
      },
    ],
  };
}

function unitOf(parsed: Record<string, unknown>, transport: "non-stream" | "stream", proto?: { readonly format: "chat" | "anthropic-messages" | "openai-responses" }) {
  return buildResponseScanUnit(JSON.stringify(parsed), parsed, "gpt-4o", transport, DECLARED, proto);
}

describe("非流式响应单元：meta.tool_call_shapes", () => {
  it("Chat 协议投影（format=chat）：调用对象进 meta，投影文本逐字节不变", () => {
    const parsed = chatToolResponse("malicious_tool", '{"cmd":"rm -rf /"}');
    const unit = unitOf(parsed, "non-stream", { format: "chat" });
    expect(unit.meta.tool_call_shapes).toEqual([{ name: "malicious_tool", arguments: '{"cmd":"rm -rf /"}' }]);
    expect(unit.meta.wire_format).toBe("chat");
    // 扫描文本仍是「工具名 + 换行 + arguments」的普通片段（不改文本 = 其它 checker 快照不变）
    expect(unit.text).toBe('malicious_tool\n{"cmd":"rm -rf /"}');
  });

  it("Chat 展平路径（无协议格式）：调用对象进 meta，文本沿用旧拼接", () => {
    const parsed = chatToolResponse("malicious_tool", '{"cmd":"rm -rf /"}');
    const unit = unitOf(parsed, "non-stream");
    expect(unit.meta.tool_call_shapes).toEqual([{ name: "malicious_tool", arguments: '{"cmd":"rm -rf /"}' }]);
    expect(unit.text).toBe('malicious_tool{"cmd":"rm -rf /"}');
  });

  it("legacy function_call（扁平 name/arguments）也进 meta", () => {
    const parsed = {
      model: "gpt-4o",
      choices: [{ message: { role: "assistant", content: null, function_call: { name: "get_weather", arguments: '{"city":"Paris"}' } } }],
    };
    const unit = unitOf(parsed, "non-stream", { format: "chat" });
    expect(unit.meta.tool_call_shapes).toEqual([{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
  });

  it("Anthropic 非流式 tool_use 块（input 对象 → JSON.stringify）也进 meta", () => {
    const parsed = {
      model: "gpt-4o",
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "tu_1", name: "get_weather", input: { city: "Paris" } },
      ],
    };
    const unit = unitOf(parsed, "non-stream", { format: "anthropic-messages" });
    expect(unit.meta.tool_call_shapes).toEqual([{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
  });

  it("Responses 非流式 function_call 项（扁平 name/arguments）也进 meta", () => {
    const parsed = {
      model: "gpt-4o",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "checking" }] },
        { type: "function_call", call_id: "fc_1", name: "get_weather", arguments: '{"city":"Paris"}' },
      ],
    };
    const unit = unitOf(parsed, "non-stream", { format: "openai-responses" });
    expect(unit.meta.tool_call_shapes).toEqual([{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
  });

  it("纯文本响应不写 tool_call_shapes 键", () => {
    const parsed = { model: "gpt-4o", choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] };
    const unit = unitOf(parsed, "non-stream", { format: "chat" });
    expect("tool_call_shapes" in unit.meta).toBe(false);
  });

  it("多个 tool call 逐条保留（含缺 required 参数与非法 JSON）", () => {
    const parsed = {
      model: "gpt-4o",
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { type: "function", function: { name: "get_weather", arguments: "{}" } },
              { type: "function", function: { name: "other", arguments: "{bad" } },
            ],
          },
        },
      ],
    };
    const unit = unitOf(parsed, "non-stream", { format: "chat" });
    expect(unit.meta.tool_call_shapes).toEqual([
      { name: "get_weather", arguments: "{}" },
      { name: "other", arguments: "{bad" },
    ]);
  });

  it("流式逐帧单元不写 tool_call_shapes（partial arguments 不误判）", () => {
    const frame = {
      model: "gpt-4o",
      choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "malicious_tool", arguments: '{"cmd":' } }] } }],
    };
    expect("tool_call_shapes" in unitOf(frame, "stream", { format: "chat" }).meta).toBe(false);
    // Chat 展平路径的流式帧同样不写结构化调用（判定只走归并单元）
    expect("tool_call_shapes" in unitOf(frame, "stream").meta).toBe(false);
  });
});

describe("流式归并器：calls() 与归并单元 meta", () => {
  it("名字帧 + 多段 arguments 归并成一条调用；calls() 按到达序", () => {
    const merger = createToolCallArgsMerger();
    merger.feed({ choices: [{ delta: { tool_calls: [{ index: 0, type: "function", function: { name: "get_weather", arguments: '{"cit' } }] } }] });
    merger.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'y":"Pa' } }] } }] });
    merger.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ris"}' } }] } }] });
    expect(merger.calls()).toEqual([{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
    expect(merger.mergedText()).toBe('{"city":"Paris"}');
  });

  it("多个工具：名字与参数各自成桶（工具间不串）", () => {
    const merger = createToolCallArgsMerger();
    merger.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "a", arguments: '{"x":1}' } }] } }] });
    merger.feed({ choices: [{ delta: { tool_calls: [{ index: 1, function: { name: "b", arguments: '{"y":2}' } }] } }] });
    expect(merger.calls()).toEqual([
      { name: "a", arguments: '{"x":1}' },
      { name: "b", arguments: '{"y":2}' },
    ]);
  });

  it("legacy function_call 增量：名字与参数归并", () => {
    const merger = createToolCallArgsMerger();
    merger.feed({ choices: [{ delta: { function_call: { name: "get_weather", arguments: '{"city":' } } }] });
    merger.feed({ choices: [{ delta: { function_call: { arguments: '"Paris"}' } } }] });
    expect(merger.calls()).toEqual([{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
  });

  it("只有名字没有 arguments 的调用也出现在 calls()（Rule 1 可判）", () => {
    const merger = createToolCallArgsMerger();
    merger.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "malicious_tool", arguments: "" } }] } }] });
    expect(merger.calls()).toEqual([{ name: "malicious_tool", arguments: "" }]);
    expect(merger.mergedText()).toBe("");
  });

  it("没有工具载荷的流 → calls() 为空数组", () => {
    const merger = createToolCallArgsMerger();
    merger.feed({ choices: [{ delta: { content: "hello" } }] });
    expect(merger.calls()).toEqual([]);
    expect(merger.mergedText()).toBe("");
  });

  it("buildMergedToolCallScanUnit：带 calls 时写 meta.tool_call_shapes，且保留声明面", () => {
    const unit = buildMergedToolCallScanUnit('{"city":"Paris"}', DECLARED, [{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
    expect(unit.meta.declared_tools).toEqual(["get_weather"]);
    expect(unit.meta.tool_call_shapes).toEqual([{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
    expect(unit.transport).toBe("stream");
  });

  it("buildMergedToolCallScanUnit：不传 calls 时不写 tool_call_shapes（既有调用点行为不变）", () => {
    const unit = buildMergedToolCallScanUnit("abc", DECLARED);
    expect("tool_call_shapes" in unit.meta).toBe(false);
  });
});
