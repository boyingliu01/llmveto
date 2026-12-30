import { syntheticAnthropicKey } from "../../utils/synthetic-secrets.ts";
import { describe, expect, it } from "vitest";
import { mapJsonPath } from "../../../src/gateway/diagnostic-path.ts";

// @test REQ-DIAG-003
// @covers AC-DIAG-003a AC-DIAG-003b AC-DIAG-003c AC-DIAG-003d AC-DIAG-003e AC-DIAG-003f AC-DIAG-003g AC-DIAG-003h AC-DIAG-003i AC-DIAG-003j AC-DIAG-003k AC-DIAG-003l AC-DIAG-003m AC-DIAG-003n
// @intent json_path 只对 scan_index 0 定义：确定性遍历字符串值、键段脱敏、BUDGET/DEPTH/PATH_LEN 哨兵。

function ruleHit(): string {
  return syntheticAnthropicKey();
}

describe("mapJsonPath", () => {
  it("maps object and array paths", () => {
    const hit = ruleHit();
    expect(mapJsonPath(JSON.stringify({ model: "m", metadata: { note: hit } }), hit, 0)).toBe("metadata.note");
    expect(mapJsonPath(JSON.stringify({ messages: [{ content: "x" }, { content: hit }] }), hit, 0)).toBe("messages[1].content");
  });

  it("does not map for scan_index >= 1", () => {
    const hit = ruleHit();
    const raw = JSON.stringify({ note: hit });
    expect(mapJsonPath(raw, hit, 1)).toBeNull();
    expect(mapJsonPath(raw, hit, 2)).toBeNull();
    expect(mapJsonPath(raw, hit, 3)).toBeNull();
  });

  it("reports SKIPPED_PARSE for non-JSON", () => {
    expect(mapJsonPath("not json", ruleHit(), 0)).toBe("SKIPPED_PARSE");
  });

  it("reports SKIPPED_SIZE_LIMIT above 2,000,000 bytes", () => {
    const raw = '{"note":"' + "a".repeat(2_000_000) + '"}';
    expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(2_000_000);
    expect(mapJsonPath(raw, ruleHit(), 0)).toBe("SKIPPED_SIZE_LIMIT");
  });

  it("fully redacts a path whose unredacted segments reconstruct the hit", () => {
    const hit = "abc.def";
    const path = mapJsonPath(JSON.stringify({ abc: { def: hit } }), hit, 0);
    expect(path).toBe('["<redacted>"]');
    expect(JSON.stringify({ json_path: path })).not.toContain(hit);
  });

  it("is deterministic across key orderings", () => {
    const hit = ruleHit();
    const a = JSON.stringify({ b: { v: hit }, a: { v: hit } });
    const b = JSON.stringify({ a: { v: hit }, b: { v: hit } });
    expect(mapJsonPath(a, hit, 0)).toBe("a.v");
    expect(mapJsonPath(b, hit, 0)).toBe("a.v");
  });

  it("returns null when traversal completes without a match", () => {
    expect(mapJsonPath(JSON.stringify({ note: "safe", n: 1 }), ruleHit(), 0)).toBeNull();
  });

  it("counts the node budget boundary", () => {
    const hit = ruleHit();
    const withinBudget = "[" + Array.from({ length: 9_999 }, () => "0").join(",") + "]";
    expect(mapJsonPath(withinBudget, hit, 0)).toBeNull();
    const overBudget = "[" + Array.from({ length: 10_000 }, () => "0").join(",") + "]";
    expect(mapJsonPath(overBudget, hit, 0)).toBe("SKIPPED_BUDGET");
  });

  it("allows depth 32 and reports SKIPPED_DEPTH beyond it", () => {
    const hit = ruleHit();
    let value: unknown = hit;
    for (let i = 0; i < 32; i += 1) value = { a: value };
    expect(mapJsonPath(JSON.stringify(value), hit, 0)).toBe(Array.from({ length: 32 }, () => "a").join("."));
    let deeper: unknown = "leaf";
    for (let i = 0; i < 34; i += 1) deeper = { a: deeper };
    expect(mapJsonPath(JSON.stringify(deeper), hit, 0)).toBe("SKIPPED_DEPTH");
  });

  it("reports SKIPPED_PATH_LEN above 256 codepoints", () => {
    const key = "k".repeat(300);
    expect(mapJsonPath(JSON.stringify({ [key]: "x" }), ruleHit(), 0)).toBe("SKIPPED_PATH_LEN");
  });

  it("quotes keys containing separators and empty keys", () => {
    const hit = ruleHit();
    const raw = JSON.stringify({ "a.b": { "[x]": { "": hit } } });
    expect(mapJsonPath(raw, hit, 0)).toBe('["a.b"]["[x]"][""]');
  });

  it("returns the empty path for a root string value", () => {
    const hit = ruleHit();
    expect(mapJsonPath(JSON.stringify(hit), hit, 0)).toBe("");
  });

  it("redacts ancestor keys that contain the hit", () => {
    const hit = ruleHit();
    const raw = JSON.stringify({ ["meta-" + hit]: { note: hit } });
    const path = mapJsonPath(raw, hit, 0);
    expect(path).toBe('["<redacted>"].note');
    expect(JSON.stringify(path)).not.toContain(hit);
  });

  it("redacts every ancestor key segment that contains the hit", () => {
    const hit = ruleHit();
    const raw = JSON.stringify({ ["a-" + hit]: { ["b-" + hit]: { v: hit } } });
    expect(mapJsonPath(raw, hit, 0)).toBe('["<redacted>"]["<redacted>"].v');
  });

  it("returns null when the hit appears only in keys", () => {
    const hit = ruleHit();
    expect(mapJsonPath(JSON.stringify({ [hit]: "safe" }), hit, 0)).toBeNull();
  });

  it("prefers SKIPPED_BUDGET over DEPTH and PATH_LEN", () => {
    const hit = ruleHit();
    const filler = new Array(9_966).fill(0);
    let chain: Record<string, unknown> = { ["z".repeat(300)]: "x" };
    for (let i = 0; i < 32; i += 1) chain = { b: chain };
    const raw = JSON.stringify({ "0": filler, ...chain });
    expect(mapJsonPath(raw, hit, 0)).toBe("SKIPPED_BUDGET");
  });
});
