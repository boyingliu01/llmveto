import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hitDigestOf, hitPrefixOf } from "../../../src/shared/hit-digest.ts";

// @test REQ-ESC-002
// @intent 命中摘要三层消费者共用：码点比例前缀（min(8, floor(len/3)) + …）、码点长度、
//         无盐 sha256；len≤2 前缀为空串；多字节码点按码点而非 UTF-16 单元计数。

describe("hit-digest", () => {
  it("prefix 为空串 when code point length <= 2", () => {
    expect(hitPrefixOf("")).toBe("");
    expect(hitPrefixOf("a")).toBe("");
    expect(hitPrefixOf("ab")).toBe("");
  });

  it("prefix 按 floor(len/3) 截断，封顶 8 个码点", () => {
    expect(hitPrefixOf("abc")).toBe("a…");
    expect(hitPrefixOf("abcdef")).toBe("ab…");
    expect(hitPrefixOf("abcdefgh")).toBe("ab…");
    expect(hitPrefixOf("a".repeat(35))).toBe(`${"a".repeat(8)}…`);
  });

  it("按 Unicode 码点计数（emoji 不是两个字符）", () => {
    const hit = "😀😀😀😀😀";
    expect(hitDigestOf(hit).len).toBe(5);
    expect(hitDigestOf(hit).prefix).toBe("😀…");
  });

  it("sha256 是 UTF-8 字节的小写 hex", () => {
    const hit = "sk-abcde-123";
    expect(hitDigestOf(hit).sha256).toBe(createHash("sha256").update(hit, "utf8").digest("hex"));
  });
});
