import { describe, expect, it } from "vitest";
import { createToolCallArgsMerger } from "../../../src/gateway/scan-unit.ts";

// @test REQ-V2a-01 / REQ-V2bA-01 / REQ-V2bA-02 / REQ-V2a-14
// @intent 流式工具参数归并器的线格式分派与写入契约：Anthropic partial_json / Responses
//   delta+done 分别归并；done 封键、桶数硬顶、256KiB 字节顶、非字符串拒绝、UTF-8 代理对切分。
//   为什么需要这一层：#19 之前只有 Chat 路径被归并，另两种线格式的 arguments 逐帧即弃，
//   tool-call-shape 在真实网关上根本看不到它们的载荷。

const anthropicStart = (name: string, index = 0) => ({
  type: "content_block_start",
  index,
  content_block: { type: "tool_use", id: `tu_${index}`, name },
});
const anthropicDelta = (partialJson: string, index = 0) => ({
  type: "content_block_delta",
  index,
  delta: { type: "input_json_delta", partial_json: partialJson },
});
const responsesAdded = (id: string, name: string) => ({
  type: "response.output_item.added",
  output_item: { type: "function_call", id, name },
});
const responsesDelta = (id: string, delta: string) => ({
  type: "response.function_call_arguments.delta",
  item_id: id,
  delta,
});
const responsesDone = (id: string, args: string) => ({
  type: "response.function_call_arguments.done",
  item_id: id,
  arguments: args,
});

describe("createToolCallArgsMerger: Anthropic Messages", () => {
  it("content_block_start 记名 + 多个 partial_json 按到达序拼成一个调用", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    m.feed(anthropicStart("get_weather"));
    m.feed(anthropicDelta('{"city":'));
    m.feed(anthropicDelta('"Paris"}'));
    expect(m.calls()).toEqual([{ name: "get_weather", arguments: '{"city":"Paris"}' }]);
    expect(m.mergedText()).toBe('{"city":"Paris"}');
    expect(m.toolCallCount).toBe(1);
  });

  it("不同 index 分桶，名字独立且以首次到达序输出", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    m.feed(anthropicStart("second", 1));
    m.feed(anthropicDelta("B", 1));
    m.feed(anthropicStart("first", 0));
    m.feed(anthropicDelta("A", 0));
    expect(m.calls()).toEqual([
      { name: "second", arguments: "B" },
      { name: "first", arguments: "A" },
    ]);
  });

  it("非 input_json_delta 帧（text_delta）不进桶", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    m.feed({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } });
    expect(m.toolCallCount).toBe(0);
    expect(m.mergedText()).toBe("");
  });
});

describe("createToolCallArgsMerger: OpenAI Responses", () => {
  it("delta 追加、done 全量替换：done 后 mergedText 等于 done 参数", () => {
    const m = createToolCallArgsMerger("openai-responses");
    m.feed(responsesAdded("fc1", "get_weather"));
    m.feed(responsesDelta("fc1", '{"city":'));
    m.feed(responsesDelta("fc1", '"Paris"}'));
    m.feed(responsesDone("fc1", '{"city":"London"}'));
    expect(m.calls()).toEqual([{ name: "get_weather", arguments: '{"city":"London"}' }]);
  });

  it("done 封键：done 之后到达的迟到 delta 被忽略（不重复拼接）", () => {
    const m = createToolCallArgsMerger("openai-responses");
    m.feed(responsesDelta("fc1", '{"a":1}'));
    m.feed(responsesDone("fc1", '{"a":2}'));
    m.feed(responsesDelta("fc1", '{"a":3}'));
    expect(m.calls()).toEqual([{ arguments: '{"a":2}' }]);
  });

  it("orphan bucket：无 added 名字帧的 delta 也进桶（arguments 有值、name 缺席）", () => {
    const m = createToolCallArgsMerger("openai-responses");
    m.feed(responsesDelta("fcX", "frag"));
    expect(m.calls()).toEqual([{ arguments: "frag" }]);
  });
});

describe("createToolCallArgsMerger: 写入契约", () => {
  it("非字符串字段被拒绝，不产生桶也不置 overflowed", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    m.feed(anthropicDelta(123 as unknown as string));
    m.feed(anthropicDelta({ nested: true } as unknown as string));
    expect(m.toolCallCount).toBe(0);
    expect(m.overflowed).toBe(false);
  });

  it("UTF-8 代理对跨帧切分后归并仍是完整合法 JSON", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    // emoji 😀 的 UTF-16 代理对拆到两帧
    m.feed(anthropicDelta('{"emoji":"\uD83D'));
    m.feed(anthropicDelta('\uDE00"}'));
    const args = m.calls()[0]!.arguments;
    expect(JSON.parse(args)).toEqual({ emoji: "😀" });
  });

  it("第 65 个新桶触发桶数硬顶，overflowed 粘性置位且不再接受写入", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    for (let i = 0; i < 64; i++) m.feed(anthropicDelta("x", i));
    expect(m.toolCallCount).toBe(64);
    expect(m.overflowed).toBe(false);
    m.feed(anthropicDelta("y", 64));
    expect(m.overflowed).toBe(true);
    expect(m.toolCallCount).toBe(64);
    // 溢出后再喂已有桶也不变
    m.feed(anthropicDelta("z", 0));
    expect(m.calls()[0]!.arguments).toBe("x");
  });

  it("字节顶按 UTF-8 计，越顶置 overflowed 且 acc/bytes 不部分写回", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    const chunk = "中".repeat(100); // 每片 300 字节，4 片 = 1200；用大片段逼近顶
    // 直接喂接近 256KiB 的两片
    const half = "a".repeat(256 * 1024 - 1);
    m.feed(anthropicDelta(half));
    expect(m.overflowed).toBe(false);
    m.feed(anthropicDelta(chunk)); // 越顶
    expect(m.overflowed).toBe(true);
    expect(m.calls()[0]!.arguments).toBe(half); // 旧值原样，未拼接越顶片段
    void chunk;
  });
});

describe("createToolCallArgsMerger: frameHadPayload（#20 hold 判定信号）", () => {
  it("chat 工具载荷帧置位，普通文本帧不置位", () => {
    const m = createToolCallArgsMerger("chat");
    m.feed({ choices: [{ index: 0, delta: { content: "hello" } }] });
    expect(m.frameHadPayload).toBe(false);
    m.feed({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "t", arguments: '{"k":' } }] } }] });
    expect(m.frameHadPayload).toBe(true);
  });

  it("anthropic 工具帧置位、text_delta 不置位", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    m.feed({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } });
    expect(m.frameHadPayload).toBe(false);
    m.feed(anthropicStart("get_weather"));
    expect(m.frameHadPayload).toBe(true);
    m.feed(anthropicDelta('{"city":'));
    expect(m.frameHadPayload).toBe(true);
  });

  it("responses 工具帧置位、非工具帧不置位", () => {
    const m = createToolCallArgsMerger("openai-responses");
    m.feed({ type: "response.created", response: {} });
    expect(m.frameHadPayload).toBe(false);
    m.feed(responsesAdded("fc1", "get_weather"));
    expect(m.frameHadPayload).toBe(true);
  });

  it("overflow 写入失败不置位（越顶帧不算有效载荷）", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    const half = "a".repeat(256 * 1024 - 1);
    m.feed(anthropicDelta(half));
    expect(m.frameHadPayload).toBe(true);
    m.feed(anthropicDelta("中".repeat(100))); // 越顶（+300 字节）
    expect(m.frameHadPayload).toBe(false);
  });
});

describe("createToolCallArgsMerger: 线格式分派与回落", () => {
  it("chat / 缺席 / unknown 一律走既有 Chat 投影", () => {
    for (const fmt of ["chat", undefined, "bogus"] as const) {
      const m = createToolCallArgsMerger(fmt as Parameters<typeof createToolCallArgsMerger>[0]);
      m.feed({
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "t", arguments: '{"k":' } }] } }],
      });
      m.feed({
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] } }],
      });
      expect(m.calls()).toEqual([{ name: "t", arguments: '{"k":1}' }]);
    }
  });

  it("一种线格式的帧不会被另一种吸收器误读（键空间隔离）", () => {
    const m = createToolCallArgsMerger("anthropic-messages");
    // Responses 帧喂给 Anthropic 归并器 → 什么都不收
    m.feed(responsesDelta("fc1", '{"a":1}'));
    expect(m.toolCallCount).toBe(0);
  });
});
