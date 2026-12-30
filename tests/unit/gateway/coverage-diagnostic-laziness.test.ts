import { syntheticAnthropicKey } from "../../utils/synthetic-secrets.ts";
import { afterEach, expect, it, vi } from "vitest";

// @test REQ-DIAG-001 / REQ-DIAG-002
// @covers AC-DIAG-001a AC-DIAG-002f
// @intent 诊断开启不得让普通请求多算一次请求体 hash；shape 阻断的 502 结构化字段（REQ-ESC-002）会算一次请求体 hash。
//         命中凭据时扫描器还会算一次摘要，用于核对“历史合成夹具”精确白名单（isKnownSyntheticFixture）。
const hashes = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      hashes.count += 1;
      return actual.createHash(...args);
    },
  };
});

import { handleChatCompletions, type GatewayCore } from "../../../src/gateway/core.ts";
import { BlockHistory } from "../../../src/gateway/block-history.ts";

const SCAN_REACHED = new Error("scanRequest reached");

function fakeCore(sink: ((line: string) => void) | undefined): GatewayCore {
  const core = {
    coverageDiagnosticsEnabled: () => true,
    coverageDiagnosticSink: sink,
    blockHistory: new BlockHistory(),
    escapeGrantDir: () => undefined,
    scanRequest: () => {
      throw SCAN_REACHED;
    },
  };
  return core as unknown as GatewayCore;
}

const baseReq = {
  body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
  headers: { "content-type": "application/json" },
  upstreamUrl: "http://127.0.0.1:1/v1",
  requestId: "req-lazy",
  sessionId: "sess-lazy",
  turnId: "turn-1",
  client: "claude",
  providerId: "anthropic",
  endpointHost: "127.0.0.1",
  transport: "non-stream" as const,
  routePrefix: "claude/anthropic",
  managedRoute: true,
};

function gapReq(): typeof baseReq {
  const secret = syntheticAnthropicKey();
  return { ...baseReq, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], metadata: { note: secret } }) };
}

afterEach(() => {
  hashes.count = 0;
  vi.restoreAllMocks();
});

it("does not hash the body for a shape-clean request when diagnostics are on", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sink = vi.fn();
  await expect(handleChatCompletions(fakeCore(sink), baseReq)).rejects.toBe(SCAN_REACHED);
  expect(hashes.count).toBe(0);
  expect(sink).not.toHaveBeenCalled();
});

it("hashes once for a shape block when diagnostics are on and shares the value with evidence", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sink = vi.fn();
  const outcome = await handleChatCompletions(fakeCore(sink), gapReq());
  expect(outcome.actionTaken).toBe("blocked_before_forward");
  expect(outcome.reason).toBe("shape_partial_coverage");
  expect(outcome.requestBodySha256).toMatch(/^[0-9a-f]{64}$/);
  expect(sink).toHaveBeenCalledTimes(1);
  expect(hashes.count).toBe(3);
});

it("hashes the body once for a non-coverage shape block when diagnostics are on (502 detail)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sink = vi.fn();
  const req = { ...baseReq, body: JSON.stringify({ model: "m", weird: "x", content: "hi" }) };
  const outcome = await handleChatCompletions(fakeCore(sink), req);
  expect(outcome.actionTaken).toBe("blocked_before_forward");
  expect(outcome.reason).toBe("shape_unrecognized");
  expect(outcome.requestBodySha256).toMatch(/^[0-9a-f]{64}$/);
  expect(sink).not.toHaveBeenCalled();
  expect(hashes.count).toBe(1);
});
