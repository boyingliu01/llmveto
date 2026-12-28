import { describe, expect, it } from "vitest";
import { BlockHistory } from "../../../src/gateway/block-history.ts";

// @test REQ-ESC-003
// @intent 进程内 LRU：首见 false、窗口内再见 true 并刷新 TTL；上限 1024 淘汰最久未出现者；
//         TTL 600_000ms；重启（新实例）清空。

describe("BlockHistory", () => {
  it("首见 false、重复 true，窗口内重复会刷新 TTL 起点", () => {
    let now = 1000;
    const h = new BlockHistory({ now: () => now });
    expect(h.seen("a")).toBe(false);
    expect(h.seen("a")).toBe(true);
    now += 500_000;
    expect(h.seen("a")).toBe(true); // 刷新为 now
    now += 500_000;
    expect(h.seen("a")).toBe(true); // 距上次 500s < 600s
  });

  it("TTL 600_000ms 后过期，同 sha 再次视为首见", () => {
    let now = 0;
    const h = new BlockHistory({ now: () => now });
    expect(h.seen("a")).toBe(false);
    now = 599_999;
    expect(h.seen("a")).toBe(true);
    now = 1_199_999; // 距上次刷新 600_000ms
    expect(h.seen("a")).toBe(false);
  });

  it("上限 1024：第 1025 个不同 sha 淘汰最久未出现者（访问会更新顺序）", () => {
    const h = new BlockHistory({ now: () => 0 });
    for (let i = 0; i < 1024; i += 1) expect(h.seen(`k${i}`)).toBe(false);
    expect(h.seen("k0")).toBe(true); // 刷新 k0 为最新
    expect(h.seen("k1024")).toBe(false); // 淘汰最旧：k1
    expect(h.seen("k1")).toBe(false); // 已淘汰 → 首见
    expect(h.seen("k0")).toBe(true); // 仍在
  });

  it("新实例（重启语义）不记得旧记录，且不落盘", () => {
    const a = new BlockHistory();
    expect(a.seen("a")).toBe(false);
    const b = new BlockHistory();
    expect(b.seen("a")).toBe(false);
  });
});
