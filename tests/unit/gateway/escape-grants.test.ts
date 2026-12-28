import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @test REQ-ESC-005 / REQ-ESC-006
// @intent grant 文件 10 字段、TTL、扫描忽略 used/tmp/损坏文件、覆盖判定、原子消费与
//         claim_failed 不可误判为"没有 grant"。
const fsSpy = vi.hoisted(() => ({ failRenameWith: "" as string }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsSpy.failRenameWith !== "") {
        const err = new Error("injected rename failure") as NodeJS.ErrnoException;
        err.code = fsSpy.failRenameWith;
        throw err;
      }
      return actual.renameSync(...args);
    },
  };
});

import {
  GRANT_DIR_NAME,
  consumeGrant,
  createGrant,
  grantCovers,
  isEscapableReason,
  pickGrant,
  scanGrants,
  type EscapeGrant,
} from "../../../src/gateway/escape-grants.ts";

let dir: string;
const now = Date.parse("2026-12-24T00:00:00.000Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-grants-"));
  fsSpy.failRenameWith = "";
});
afterEach(() => {
  fsSpy.failRenameWith = "";
  rmSync(dir, { recursive: true, force: true });
});

function grant(over: Partial<EscapeGrant> = {}): EscapeGrant {
  return {
    grant_id: "esc-1",
    created_at: "2026-12-23T23:59:00.000Z",
    expires_at: "2026-12-24T00:04:00.000Z",
    rules: ["openai-sk"],
    reasons: ["rule_hit:openai-sk"],
    original_reason: "rule_hit:openai-sk",
    evidence_seq: 7,
    request_body_sha256: "a".repeat(64),
    source: "cli-allow-once",
    confirmed: true,
    ...over,
  };
}

describe("escape-grants", () => {
  it("createGrant 落 10 字段、TTL 精确、临时文件不残留", () => {
    const g = createGrant(dir, {
      rules: ["openai-sk"],
      reasons: ["rule_hit:openai-sk"],
      originalReason: "rule_hit:openai-sk",
      evidenceSeq: 7,
      requestBodySha256: "a".repeat(64),
      ttlSeconds: 300,
      nowMs: now,
    });
    expect(g.grant_id).toMatch(/^esc-/);
    expect(g.expires_at).toBe("2026-12-24T00:05:00.000Z");
    const names = readdirSync(dir);
    expect(names).toStrictEqual([`${g.grant_id}.json`]);
    const parsed = JSON.parse(readFileSync(join(dir, names[0]!), "utf8"));
    expect(Object.keys(parsed).sort()).toStrictEqual([
      "confirmed", "created_at", "evidence_seq", "expires_at", "grant_id", "original_reason",
      "reasons", "request_body_sha256", "rules", "source",
    ]);
    expect(parsed.confirmed).toBe(true);
    expect(parsed.source).toBe("cli-allow-once");
    expect(GRANT_DIR_NAME).toBe("escape-grants");
  });

  it("scanGrants 只收未过期合法 *.json，忽略 .used./.tmp/损坏文件，并区分是否出现过期", () => {
    createGrant(dir, { rules: ["openai-sk"], reasons: ["rule_hit:openai-sk"], originalReason: "rule_hit:openai-sk", evidenceSeq: 1, requestBodySha256: "a".repeat(64), ttlSeconds: 300, nowMs: now - 1000 });
    writeFileSync(join(dir, "esc-used.used.1.abc.1.json"), JSON.stringify(grant({ grant_id: "esc-used" })));
    writeFileSync(join(dir, "esc-tmp.json.tmp"), JSON.stringify(grant({ grant_id: "esc-tmp" })));
    writeFileSync(join(dir, "broken.json"), "{not json");
    const fresh = scanGrants(dir, now);
    expect(fresh.hasExpired).toBe(false);
    expect(fresh.candidates).toHaveLength(1);

    const expired = scanGrants(dir, now + 301_000);
    expect(expired.candidates).toHaveLength(0);
    expect(expired.hasExpired).toBe(true);
  });

  it("pickGrant 优先最早过期者，其次 grant_id 字典序", () => {
    const target = { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk"] };
    const a = grant({ grant_id: "esc-b", expires_at: "2026-12-24T00:04:00.000Z" });
    const b = grant({ grant_id: "esc-a", expires_at: "2026-12-24T00:04:00.000Z" });
    const c = grant({ grant_id: "esc-c", expires_at: "2026-12-24T00:03:00.000Z" });
    expect(pickGrant([a, b, c], target)?.grant_id).toBe("esc-c");
    expect(pickGrant([a, b], target)?.grant_id).toBe("esc-a");
  });

  it("grantCovers：rule_hit 覆盖全部阻断规则；shape 看 reasons；不可逃生 reason 不覆盖", () => {
    expect(grantCovers(grant({ rules: ["openai-sk", "other"] }), { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk", "other"] })).toBe(true);
    expect(grantCovers(grant({ rules: ["openai-sk"] }), { reason: "rule_hit:openai-sk", blockingRules: ["openai-sk", "other"] })).toBe(false);
    expect(grantCovers(grant({ reasons: ["shape_partial_coverage"], rules: [] }), { reason: "shape_partial_coverage", blockingRules: [] })).toBe(true);
    expect(grantCovers(grant(), { reason: "url_secret", blockingRules: [] })).toBe(false);
    expect(isEscapableReason("rule_hit:openai-sk")).toBe(true);
    expect(isEscapableReason("shape_partial_coverage")).toBe(true);
    expect(isEscapableReason("shape_unrecognized")).toBe(false);
    expect(isEscapableReason(undefined)).toBe(false);
  });

  it("consumeGrant 用唯一 .used.* 目标名原子 rename，第二次消费返回 no-match", () => {
    const g = createGrant(dir, { rules: ["openai-sk"], reasons: ["rule_hit:openai-sk"], originalReason: "rule_hit:openai-sk", evidenceSeq: 1, requestBodySha256: "a".repeat(64), ttlSeconds: 300, nowMs: now });
    const first = consumeGrant(dir, g, now);
    expect(first.kind).toBe("consumed");
    if (first.kind === "consumed") {
      expect(first.usedTarget).toMatch(/\.used\.\d+\.[0-9a-f]{12}\.\d+\.json$/);
      expect(readdirSync(dir).some((n) => n.includes(`.used.${process.pid}.`))).toBe(true);
    }
    expect(consumeGrant(dir, g, now)).toStrictEqual({ kind: "no-match" });
    expect(scanGrants(dir, now).candidates).toHaveLength(0);
  });

  it("非 ENOENT/EEXIST 的 rename 错误 → claim_failed + 错误码，不当作无匹配", () => {
    const g = createGrant(dir, { rules: ["openai-sk"], reasons: ["rule_hit:openai-sk"], originalReason: "rule_hit:openai-sk", evidenceSeq: 1, requestBodySha256: "a".repeat(64), ttlSeconds: 300, nowMs: now });
    fsSpy.failRenameWith = "EPERM";
    expect(consumeGrant(dir, g, now)).toStrictEqual({ kind: "claim_failed", code: "EPERM" });
    expect(readdirSync(dir)).toContain(`${g.grant_id}.json`);
  });

  it("ENOENT/EEXIST 被捕获为 no-match", () => {
    const g = grant();
    fsSpy.failRenameWith = "ENOENT";
    expect(consumeGrant(dir, g, now)).toStrictEqual({ kind: "no-match" });
    fsSpy.failRenameWith = "EEXIST";
    expect(consumeGrant(dir, g, now)).toStrictEqual({ kind: "no-match" });
  });
});
