import { describe, expect, it } from "vitest";
import { checkToolCallShapeStream } from "../src/checkers/tool-call-shape.ts";
import { STREAM_WINDOW_OVERFLOW_LIMIT } from "../src/shared/types.ts";
import type { ScanUnit, ScanWindow } from "../src/shared/types.ts";

// @test REQ-VETO-014
// @intent 流式 256KiB 硬顶只约束**工具载荷**，且累积语义必须逐帧正确（2026-12-14）。
//
// 重构把"推进窗口"与"判定累积载荷"拆开时，累积写回发生在哪一步、
// 以及 `}` 预检是否在 JSON.parse 之前，都是载荷条件——写错会让：
//   - 字节数重复累加 → 长 arguments 流提前误报 window_overflow
//   - 未闭合片段逐帧全量解析 → O(n²)，12ms/帧预算下自超时（checker_timeout 误阻断）
//
// 这条测试同时钉住"正文不受此顶约束"：content/reasoning 片再长也不该被这条规则挡住。

const PAYLOAD = { has_tool_call_payload: true } as const;

function unit(text: string, meta: Record<string, unknown>): ScanUnit {
  return { direction: "response", transport: "stream", text, meta } as ScanUnit;
}

const emptyWindow = (): ScanWindow => ({ pendingBytes: new Uint8Array(0), cursor: 0 });

describe("checkToolCallShapeStream：256KiB 只约束工具载荷", () => {
  it("普通正文片不累积、不受硬顶约束", () => {
    let w = emptyWindow();
    // 每片 64KiB，共 5 片 = 320KiB，远超硬顶
    for (let i = 0; i < 5; i++) {
      const [r, next] = checkToolCallShapeStream(w, unit("x".repeat(64 * 1024), {}));
      expect(r.verdict).not.toBe("error");
      w = next;
    }
    // 关键：普通正文不写 accumulatedBytes
    expect(w.extra?.accumulatedBytes).toBeUndefined();
  });

  it("工具载荷越过硬顶 → window_overflow", () => {
    let w = emptyWindow();
    const chunkSize = 64 * 1024;
    let sawOverflow = false;
    for (let i = 0; i < 6; i++) {
      const [r, next] = checkToolCallShapeStream(w, unit("y".repeat(chunkSize), PAYLOAD));
      w = next;
      if (r.verdict === "error" && r.reason === "window_overflow") {
        sawOverflow = true;
        break;
      }
    }
    expect(sawOverflow).toBe(true);
  });

  it("累积字节逐帧累加且不重复计数", () => {
    let w = emptyWindow();
    const size = 1000;
    for (let i = 1; i <= 3; i++) {
      const [, next] = checkToolCallShapeStream(w, unit("z".repeat(size), PAYLOAD));
      w = next;
      // 每帧只加一次本帧字节数
      expect(w.extra?.accumulatedBytes).toBe(size * i);
    }
  });

  it("累积字节按 UTF-8 计（CJK 不被低估）", () => {
    const w = emptyWindow();
    const cjk = "中".repeat(100); // UTF-8 下 300 字节
    const [, next] = checkToolCallShapeStream(w, unit(cjk, PAYLOAD));
    expect(next.extra?.accumulatedBytes).toBe(300);
  });

  it("未闭合片段 → clean（不逐帧解析，避免 O(n²)）", () => {
    const w = emptyWindow();
    const open = '{"a":1,';
    const [r, next] = checkToolCallShapeStream(w, unit(open, PAYLOAD));
    expect(r.verdict).toBe("clean");
    // 累积文本仍然留着，供后续闭合时使用
    expect(next.extra?.accumulatedText).toBe(open);
  });

  it("累积文本在窗口里持续拼接", () => {
    let w = emptyWindow();
    for (const t of ['{"a":', "1,", '"b":2']) {
      const [, next] = checkToolCallShapeStream(w, unit(t, PAYLOAD));
      w = next;
    }
    expect(w.extra?.accumulatedText).toBe('{"a":1,"b":2');
  });

  it("硬顶常量的语义是 256KiB", () => {
    expect(STREAM_WINDOW_OVERFLOW_LIMIT).toBe(256 * 1024);
  });
});
