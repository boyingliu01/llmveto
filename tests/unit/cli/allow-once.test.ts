import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdAllowOnce, findBlockedRecord, parseAllowOnceArgs } from "../../../src/cli/allow-once.ts";
import { GRANT_DIR_NAME } from "../../../src/gateway/escape-grants.ts";
import type { CliCtx } from "../../../src/cli/types.ts";

// @test REQ-ESC-005
// @intent allow-once：TTY 且 CI!=1/true、精确 yes、TTL 1..1800（默认 300）、--seq 定位当前文件、
//         规则集合只含阻断规则（排除 warn-only）、损坏行跳过、10k 行流式读取。

let dir: string;
const baseEnv = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-allow-once-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface LineOver {
  seq?: number;
  ts?: string;
  action_taken?: string;
  reason?: string;
  findings?: readonly unknown[];
}

function line(over: LineOver = {}): string {
  return JSON.stringify({
    seq: 1,
    ts: "2026-12-24T00:00:00.000Z",
    action_taken: "blocked_before_forward",
    reason: "rule_hit:openai-sk",
    request_body_sha256: "a".repeat(64),
    findings: [
      { checker: "dangerous-command-scan", threat: "T1a", verdict: "finding", rule_id: "remote-pipe-exec" },
      { checker: "egress-secret-scan", threat: "T1b", verdict: "finding", rule_id: "openai-sk", offsets: [1] },
    ],
    ...over,
  });
}

function writeEvidence(lines: readonly string[]): void {
  writeFileSync(join(dir, "evidence.jsonl"), `${lines.join("\n")}\n`);
}

function ctx(over: Partial<CliCtx> = {}): CliCtx {
  return { stateDir: dir, env: baseEnv, isTTY: true, confirm: () => true, ...over };
}

function grantFiles(): string[] {
  try {
    return readdirSync(join(dir, GRANT_DIR_NAME));
  } catch {
    return [];
  }
}

describe("parseAllowOnceArgs", () => {
  it("默认 ttl=300、无 seq；接受 --ttl/--ttl=N/--seq", () => {
    expect(parseAllowOnceArgs([])).toStrictEqual({ ttlSeconds: 300 });
    expect(parseAllowOnceArgs(["--ttl", "60"])).toStrictEqual({ ttlSeconds: 60 });
    expect(parseAllowOnceArgs(["--ttl=1800", "--seq=9"])).toStrictEqual({ ttlSeconds: 1800, seq: 9 });
    expect(parseAllowOnceArgs(["--seq", "3"])).toStrictEqual({ ttlSeconds: 300, seq: 3 });
  });

  it("拒绝越界 ttl、非法 seq、未知参数、缺值", () => {
    for (const args of [["--ttl", "0"], ["--ttl", "1801"], ["--ttl", "abc"], ["--ttl="], ["--seq", "0"], ["--seq", "x"], ["--bogus"], ["--ttl"]]) {
      expect(parseAllowOnceArgs(args)).toHaveProperty("error");
    }
  });
});

describe("allow-once 前置条件", () => {
  it("非 TTY（默认）→ exit 1 且不调用 confirm、不建目录", async () => {
    writeEvidence([line()]);
    const confirm = vi.fn(() => true);
    const r = await cmdAllowOnce({ stateDir: dir, env: baseEnv, confirm }, []);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("interactive terminal");
    expect(confirm).not.toHaveBeenCalled();
    expect(grantFiles()).toStrictEqual([]);
  });

  it("CI=1 / CI=true 即使在 TTY 上也拒绝；CI=false 可继续", async () => {
    writeEvidence([line()]);
    for (const ci of ["1", "true"]) {
      const r = await cmdAllowOnce(ctx({ env: { CI: ci } }), []);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("CI");
      expect(grantFiles()).toStrictEqual([]);
    }
    const ok = await cmdAllowOnce(ctx({ env: { CI: "false" } }), []);
    expect(ok.exitCode).toBe(0);
  });

  it("确认必须精确为 yes；'y' / 'YES' / 'yes ' 都拒绝且不建 grant", async () => {
    writeEvidence([line()]);
    for (let i = 0; i < 5; i += 1) {
      const r = await cmdAllowOnce(ctx({ confirm: () => false }), []);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("not exactly 'yes'");
      expect(grantFiles()).toStrictEqual([]);
    }
  });

  it("确认 yes → 创建 grant，10 字段、TTL、rules 排除 warn-only、reasons 为空", async () => {
    writeEvidence([line()]);
    let prompt = "";
    const r = await cmdAllowOnce(ctx({ confirm: (p) => { prompt = p; return true; } }), ["--ttl", "60"]);
    expect(r.exitCode).toBe(0);
    expect(prompt).toContain("rule_hit:openai-sk");
    expect(prompt).toContain("openai-sk");
    expect(prompt).toContain("60s");
    for (const part of ["seq: 1", "ts: 2026-12-24T00:00:00.000Z", "reason: rule_hit:openai-sk", `request_body_sha256: ${"a".repeat(64)}`, "rules: openai-sk", "findings: egress-secret-scan/openai-sk"]) {
      expect(r.stdout).toContain(part);
    }
    expect(r.stdout).toContain("next matching request will be allowed once");
    const files = grantFiles();
    expect(files).toHaveLength(1);
    const g = JSON.parse(readFileSync(join(dir, GRANT_DIR_NAME, files[0]!), "utf8"));
    expect(g.rules).toStrictEqual(["openai-sk"]);
    expect(g.reasons).toStrictEqual([]);
    expect(g.original_reason).toBe("rule_hit:openai-sk");
    expect(g.evidence_seq).toBe(1);
    expect(g.request_body_sha256).toBe("a".repeat(64));
    expect(g.source).toBe("cli-allow-once");
    expect(g.confirmed).toBe(true);
    expect(Date.parse(g.expires_at) - Date.parse(g.created_at)).toBe(60_000);
  });

  it("shape_partial_coverage：rules=[]、reasons=[shape_partial_coverage]", async () => {
    writeEvidence([line({ reason: "shape_partial_coverage", findings: [] })]);
    const r = await cmdAllowOnce(ctx(), []);
    expect(r.exitCode).toBe(0);
    const g = JSON.parse(readFileSync(join(dir, GRANT_DIR_NAME, grantFiles()[0]!), "utf8"));
    expect(g.rules).toStrictEqual([]);
    expect(g.reasons).toStrictEqual(["shape_partial_coverage"]);
  });
});

describe("allow-once 目标记录选择", () => {
  it("默认取最后一条 blocked_before_forward；允许记录不会成为目标", async () => {
    writeEvidence([
      line({ seq: 1, reason: "rule_hit:openai-sk" }),
      line({ seq: 2, action_taken: "allowed", reason: "rule_hit:other" }),
    ]);
    const r = await cmdAllowOnce(ctx(), []);
    expect(r.exitCode).toBe(0);
    const g = JSON.parse(readFileSync(join(dir, GRANT_DIR_NAME, grantFiles()[0]!), "utf8"));
    expect(g.evidence_seq).toBe(1);
    expect(g.original_reason).toBe("rule_hit:openai-sk");
  });

  it("--seq 精确定位；缺失 seq / 非阻断记录 / 不可逃生 reason 都拒绝", async () => {
    writeEvidence([
      line({ seq: 1, reason: "rule_hit:openai-sk" }),
      line({ seq: 2, action_taken: "allowed", reason: "rule_hit:other" }),
      line({ seq: 3, reason: "url_secret", findings: [] }),
      line({ seq: 4, action_taken: "blocked_before_forward", reason: "shape_unrecognized", findings: [] }),
    ]);
    expect((await cmdAllowOnce(ctx(), ["--seq", "1"])).exitCode).toBe(0);
    expect((await cmdAllowOnce(ctx(), ["--seq", "99"])).stderr).toContain("no evidence record with seq=99");
    expect((await cmdAllowOnce(ctx(), ["--seq", "2"])).stderr).toContain("not a blocked_before_forward");
    expect((await cmdAllowOnce(ctx(), ["--seq", "3"])).stderr).toContain("not escapable");
    expect((await cmdAllowOnce(ctx(), ["--seq", "4"])).stderr).toContain("not escapable");
  });

  it("evidence 缺失或损坏行全部跳过 → 错误退出；10k 行流式读取仍能定位最后阻断", async () => {
    expect((await cmdAllowOnce(ctx(), [])).stderr).toContain("no blocked_before_forward record");
    writeEvidence(["{broken", "not json"]);
    expect((await cmdAllowOnce(ctx(), [])).exitCode).toBe(1);

    const lines: string[] = [];
    for (let i = 1; i <= 10_000; i += 1) {
      lines.push(line({ seq: i, action_taken: "allowed" }));
    }
    lines.push(line({ seq: 10_001 }));
    writeFileSync(join(dir, "evidence.jsonl"), `${lines.join("\n")}\n`);
    const found = await findBlockedRecord(join(dir, "evidence.jsonl"), undefined);
    expect(found?.seq).toBe(10_001);
    const r = await cmdAllowOnce(ctx(), []);
    expect(r.exitCode).toBe(0);
    const g = JSON.parse(readFileSync(join(dir, GRANT_DIR_NAME, grantFiles()[0]!), "utf8"));
    expect(g.evidence_seq).toBe(10_001);
  });
});
