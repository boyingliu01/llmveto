import { describe, expect, it } from "vitest";
import {
  checkCanaryReturnScanStream,
  SELF_CANARY_PREFIX,
  STREAM_OVERLAP_CHARS,
} from "../src/checkers/canary-return-scan.ts";
import type { ScanUnit, ScanWindow } from "../src/shared/types.ts";

// @test REQ-V2a-01
// @intent canary 流式检测的**切分无关性**（2026-12-11，issue #4）。
//
// 旧实现用 4096 码元的有界尾部做跨帧拼接。帧边界由上游控制——攻击者改不了 canary 的
// 内容，但**能决定它被切在哪些帧里**。把 canary 切成两半、中间插入超过窗口长度的填充，
// 两半就不在同一个窗口相遇，检测静默漏检。这是可利用的绕过路径，不是理论边界。
//
// 正确的语义是"增量匹配 + 定长重叠"：只需要保留 `canaryLength - 1` 个字符，
// 任意切分都能接上，且成本与内容长度无关。重叠比窗口小，但恰好够，且不可被填充绕过。

const ENTROPY = "0123456789ab"; // 12 hex
const CANARY = `${SELF_CANARY_PREFIX}${ENTROPY}`;

function unit(text: string, meta: Record<string, unknown> = {}): ScanUnit {
  return { direction: "response", transport: "stream", text, meta };
}

const baseMeta = () => ({ canary_self_entropy: ENTROPY });

/** 依次喂若干帧，返回是否命中。 */
function feed(frames: readonly string[]): boolean {
  let window: ScanWindow = { pendingBytes: new Uint8Array(0), cursor: 0 };
  let hit = false;
  for (const f of frames) {
    const [result, next] = checkCanaryReturnScanStream(window, unit(f, baseMeta()));
    if (result.verdict === "finding") hit = true;
    window = next;
  }
  return hit;
}

describe("canary 流式：切分无关", () => {
  it("重叠长度恰好是 canary 长度 - 1（任意切分都能接上，且不多留）", () => {
    expect(STREAM_OVERLAP_CHARS).toBe(CANARY.length - 1);
  });

  it("两半直接相邻 → 命中", () => {
    expect(feed([CANARY.slice(0, 15), CANARY.slice(15)])).toBe(true);
  });

  it("前半在帧尾、后半在下一帧头，后续跟着长填充 → 仍然命中（旧实现的真实绕过路径）", () => {
    // 这是修复前实测失守的形态：旧实现保留 4096 码元的有界尾部，但判定文本是
    // `(prev + chunk).slice(-4096)` —— 帧2 里的长填充把上一帧结尾的 canary 前半挤出窗口，
    // 两半再也不会相遇。实测：旧实现此例返回 clean，修复后 finding。
    expect(feed(["prefix " + CANARY.slice(0, 15), CANARY.slice(15) + "x".repeat(5000)])).toBe(true);
  });

  it("填充极长（50000）→ 仍然命中（重叠长度与填充无关）", () => {
    expect(feed(["prefix " + CANARY.slice(0, 15), CANARY.slice(15) + "y".repeat(50_000)])).toBe(true);
  });

  it("canary 被真正打断（填充插在两半之间）→ 不命中", () => {
    // 这不是漏检：被打断的 canary 已经不是 canary。把它判为命中会制造误报，
    // 而上游若要隐藏 canary，直接不发送即可——打断它对攻击者没有额外收益。
    expect(feed([CANARY.slice(0, 15), "x".repeat(5000) + CANARY.slice(15)])).toBe(false);
  });

  it("逐字符切分（最坏切分）→ 命中", () => {
    expect(feed([...CANARY])).toBe(true);
  });

  it("canary 完整出现在单帧 → 命中（不依赖跨帧）", () => {
    expect(feed([`prefix ${CANARY} suffix`])).toBe(true);
  });

  it("没有 canary 的普通文本 → 不命中（不因重叠而误报）", () => {
    expect(feed(["hello world", "another frame", "llmveto-canary-but-not-this"] )).toBe(false);
  });
});
