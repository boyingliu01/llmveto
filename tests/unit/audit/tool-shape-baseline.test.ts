/**
 * #21 warn-only 跨请求结构基线：结构指纹不记录明文，漂移只产出观察项，不参与任何判定。
 * 模块用 `@no-test-required` 指向本文件（测试布局 tests/{unit,integration,e2e}/**，Gate 5a 口径）。
 */
import { describe, expect, it } from "vitest";
import {
  evaluateToolShapeBaseline,
  structureFingerprint,
  type ToolShapeSample,
} from "../../../src/audit/tool-shape-baseline.ts";

const sample = (route: string, tool: string, fingerprint: string, ts: number): ToolShapeSample => ({
  route,
  tool,
  fingerprint,
  ts,
});
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

describe("structureFingerprint（#21 结构指纹，不记录明文）", () => {
  it("相同结构、不同明文值 → 相同指纹", () => {
    // 两个值的长度桶一致（cmd 9-32 / path 1-8），只换明文 → 指纹应相同
    const a = structureFingerprint('{"cmd":"echo hello","path":"/tmp/x"}');
    const b = structureFingerprint('{"cmd":"rm -rf 1234","path":"/a/b"}');
    expect(a).toBe(b);
  });

  it("不同 key 集合 → 不同指纹", () => {
    expect(structureFingerprint('{"cmd":"x"}')).not.toBe(structureFingerprint('{"command":"x"}'));
  });

  it("不同值类型 → 不同指纹", () => {
    expect(structureFingerprint('{"x":"1"}')).not.toBe(structureFingerprint('{"x":1}'));
  });

  it("不同长度桶 → 不同指纹（字符串长度分桶，不记原文）", () => {
    expect(structureFingerprint('{"x":"short"}')).not.toBe(structureFingerprint(`{"x":"${"a".repeat(200)}"}`));
  });

  it("指纹不含明文：key 名与值都不泄漏，且是 64 hex", () => {
    const fp = structureFingerprint('{"supersecretkey":"supersecretvalue"}');
    expect(fp).not.toContain("supersecretkey");
    expect(fp).not.toContain("supersecretvalue");
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
  });

  it("不可解析参数 → 稳定指纹（不抛；跨帧半截也归此类）", () => {
    expect(structureFingerprint('{"x":')).toBe(structureFingerprint('{"totally-different":'));
  });

  it("嵌套对象/数组结构参与指纹", () => {
    expect(structureFingerprint('{"a":{"b":1}}')).not.toBe(structureFingerprint('{"a":[1]}'));
  });
});

describe("evaluateToolShapeBaseline（#21 长期稳定后结构漂移 → warn 观察）", () => {
  it("稳定基线出现后突变 → 恰好一条 structure_drift 观察", () => {
    const obs = evaluateToolShapeBaseline([
      sample("claude/g-hy4", "run", FP_A, 1),
      sample("claude/g-hy4", "run", FP_A, 2),
      sample("claude/g-hy4", "run", FP_A, 3),
      sample("claude/g-hy4", "run", FP_A, 4),
      sample("claude/g-hy4", "run", FP_A, 5),
      sample("claude/g-hy4", "run", FP_B, 6),
    ]);
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({
      route: "claude/g-hy4",
      tool: "run",
      kind: "structure_drift",
      baseline: FP_A,
      observed: FP_B,
    });
  });

  it("未达稳定阈值（默认 5 次）→ 不报观察", () => {
    const obs = evaluateToolShapeBaseline([
      sample("claude/g-hy4", "run", FP_A, 1),
      sample("claude/g-hy4", "run", FP_A, 2),
      sample("claude/g-hy4", "run", FP_B, 3),
    ]);
    expect(obs).toHaveLength(0);
  });

  it("route + tool 双键隔离：另一 route 的同名工具独立判定，不串基线", () => {
    const obs = evaluateToolShapeBaseline([
      sample("codex/g-hy4", "run", FP_B, 1),
      sample("codex/g-hy4", "run", FP_B, 2),
      sample("codex/g-hy4", "run", FP_B, 3),
      sample("codex/g-hy4", "run", FP_B, 4),
      sample("codex/g-hy4", "run", FP_B, 5),
      sample("claude/g-hy4", "run", FP_A, 6),
      sample("claude/g-hy4", "run", FP_A, 7),
      sample("claude/g-hy4", "run", FP_A, 8),
      sample("claude/g-hy4", "run", FP_A, 9),
      sample("claude/g-hy4", "run", FP_A, 10),
    ]);
    expect(obs).toHaveLength(0);
  });

  it("漂移指纹去重：同一 (route,tool,observed) 多次出现只报一条", () => {
    const obs = evaluateToolShapeBaseline([
      sample("r", "t", FP_A, 1),
      sample("r", "t", FP_A, 2),
      sample("r", "t", FP_A, 3),
      sample("r", "t", FP_A, 4),
      sample("r", "t", FP_A, 5),
      sample("r", "t", FP_B, 6),
      sample("r", "t", FP_B, 7),
      sample("r", "t", FP_B, 8),
    ]);
    expect(obs).toHaveLength(1);
  });

  it("观测值只读：不修改传入样本，也不夹带任何 verdict/action 字段", () => {
    const samples = [
      sample("r", "t", FP_A, 1),
      sample("r", "t", FP_A, 2),
      sample("r", "t", FP_A, 3),
      sample("r", "t", FP_A, 4),
      sample("r", "t", FP_A, 5),
      sample("r", "t", FP_B, 6),
    ];
    const snapshot = JSON.stringify(samples);
    const obs = evaluateToolShapeBaseline(samples);
    expect(JSON.stringify(samples)).toBe(snapshot);
    expect(Object.keys(obs[0]!).sort()).toEqual(
      ["baseline", "baselineCount", "kind", "observed", "observedCount", "route", "tool"].sort(),
    );
  });
});
