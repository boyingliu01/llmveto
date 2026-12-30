import { syntheticAnthropicKey } from "../../utils/synthetic-secrets.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @test REQ-DIAG-001
// @covers AC-DIAG-001a AC-DIAG-001b AC-DIAG-002g AC-DIAG-002h AC-DIAG-002i AC-DIAG-005b
// @intent 关闭态：不建文件（无 sink 调用）、stderr 零输出、不构造诊断记录；
//         开启态无 sink 时仅 stderr、不构造诊断记录。REQ-ESC-002 的 502 命中摘要（hit.sha256）
//         独立于诊断开关：shapeVerdict 的 coverageHit 在开关外仍计算一次 hit digest；
//         另一次 createHash 来自凭据扫描器核对历史夹具精确摘要（isKnownSyntheticFixture）。
const spies = vi.hoisted(() => ({ builds: 0, hashes: 0 }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      spies.hashes += 1;
      return actual.createHash(...args);
    },
  };
});

vi.mock("../../../src/gateway/coverage-diagnostics.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/gateway/coverage-diagnostics.ts")>();
  return {
    ...actual,
    buildDiagnosticRecord: (...args: Parameters<typeof actual.buildDiagnosticRecord>) => {
      spies.builds += 1;
      return actual.buildDiagnosticRecord(...args);
    },
  };
});

import { shapeVerdict } from "../../../src/gateway/protocols/outcome.ts";

function ruleHit(): string {
  return syntheticAnthropicKey();
}

function rawWithHit(): string {
  return JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], metadata: { note: ruleHit() } });
}

const context = {
  requestId: "req-off",
  sessionId: "sess-off",
  route: "claude/anthropic",
  getRequestBodySha256: () => "b".repeat(64),
};

let errors: string[] = [];
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  spies.builds = 0;
  spies.hashes = 0;
  errors = [];
  errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map((arg) => String(arg)).join(" "));
  });
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe("coverage diagnostics three states", () => {
  it("off: no stderr, no record, only the 502 hit digest plus fixture-digest check, no sink call", () => {
    const sink = vi.fn();
    const raw = rawWithHit();
    const verdict = shapeVerdict("request", JSON.parse(raw), "claude/anthropic", true, raw, { coverageDiagnostics: false, diagnostic: { ...context, sink } });
    expect(verdict.reason).toBe("shape_partial_coverage");
    expect(sink).not.toHaveBeenCalled();
    expect(spies.builds).toBe(0);
    expect(spies.hashes).toBe(2);
    expect(errors).toStrictEqual([]);
  });

  it("on without sink: stderr only, no record, only the 502 hit digest plus fixture-digest check", () => {
    const raw = rawWithHit();
    shapeVerdict("request", JSON.parse(raw), "claude/anthropic", true, raw, { coverageDiagnostics: true });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("[llmveto] shape_partial_coverage request/scan#0@");
    expect(spies.builds).toBe(0);
    expect(spies.hashes).toBe(2);
  });

  it("on with undefined sink: stderr only, no record, only the 502 hit digest plus fixture-digest check", () => {
    const raw = rawWithHit();
    shapeVerdict("request", JSON.parse(raw), "claude/anthropic", true, raw, { coverageDiagnostics: true, diagnostic: { ...context, sink: undefined } });
    expect(errors).toHaveLength(1);
    expect(spies.builds).toBe(0);
    expect(spies.hashes).toBe(2);
  });

  it("on with sink: stderr plus exactly one redacted record", () => {
    const sink = vi.fn();
    const raw = rawWithHit();
    shapeVerdict("request", JSON.parse(raw), "claude/anthropic", true, raw, { coverageDiagnostics: true, diagnostic: { ...context, sink } });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("hit=sk-ant-a…");
    expect(spies.builds).toBe(1);
    expect(spies.hashes).toBe(2);
    expect(sink).toHaveBeenCalledTimes(1);
    const line = sink.mock.calls[0]?.[0] as string;
    const record = JSON.parse(line);
    expect(record.request_id).toBe("req-off");
    expect(record.session_id).toBe("sess-off");
    expect(record.route).toBe("claude/anthropic");
    expect(record.rule_id).toBe("anthropic-sk-ant");
    expect(record.json_path).toBe("metadata.note");
    expect(record.projection_status).toBe("no");
    expect(record.hit_prefix).toBe("sk-ant-a…");
    expect(record.hit_len).toBe(36);
    expect(record.request_body_sha256).toBe("b".repeat(64));
    expect(line).not.toContain(ruleHit());
    expect(line).not.toContain("\n");
  });

  it("on with sink: two unseen hits in one request still write one record", () => {
    const sink = vi.fn();
    const second = ["ghp_", "b".repeat(36)].join("");
    const raw = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], metadata: { note: `${ruleHit()} ${second}` } });
    shapeVerdict("request", JSON.parse(raw), "claude/anthropic", true, raw, { coverageDiagnostics: true, diagnostic: { ...context, sink } });
    expect(sink).toHaveBeenCalledTimes(1);
    const record = JSON.parse(sink.mock.calls[0]?.[0] as string);
    expect(record.projection_status).toBe("no");
    expect(record.reason).toBe("shape_partial_coverage");
  });

  it("reports offsets and projection sizes in UTF-16 units for non-BMP content", () => {
    const sink = vi.fn();
    const hit = ruleHit();
    const asciiRaw = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], metadata: { note: hit } });
    shapeVerdict("request", JSON.parse(asciiRaw), "claude/anthropic", true, asciiRaw, { coverageDiagnostics: true, diagnostic: { ...context, sink } });
    const asciiRecord = JSON.parse(sink.mock.calls[0]?.[0] as string);
    sink.mockClear();
    const wideRaw = JSON.stringify({ model: "m", messages: [{ role: "user", content: "😀hi" }], metadata: { note: `😀${hit}` } });
    shapeVerdict("request", JSON.parse(wideRaw), "claude/anthropic", true, wideRaw, { coverageDiagnostics: true, diagnostic: { ...context, sink } });
    const wideRecord = JSON.parse(sink.mock.calls[0]?.[0] as string);
    expect(wideRecord.offset).toBe(wideRaw.indexOf(hit));
    expect(wideRecord.offset).toBe(asciiRecord.offset + 4);
    expect(wideRecord.projection_chars).toBe(asciiRecord.projection_chars + 2);
    expect(wideRecord.hit_len).toBe(Array.from(hit).length);
  });
});
