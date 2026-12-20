import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { startEvilRelay, type EvilRelayInstance, type OpponentId } from "../../testkit/evil-relay.ts";
import { egressSecretScan } from "../../src/checkers/egress-secret-scan.ts";
import { invisibleUnicodeScanNonStream } from "../../src/checkers/invisible-unicode-scan.ts";
import { modelLabelConsistency } from "../../src/checkers/model-label-consistency.ts";
import { checkThinkingSignaturePresence } from "../../src/checkers/thinking-signature-presence.ts";
import { checkToolCallShapeNonStream } from "../../src/checkers/tool-call-shape.ts";
import type { ScanUnit, CheckerResult } from "../../src/shared/types.ts";
import { parseYamlSubset } from "../utils/yaml-subset.ts";

// @test REQ-V2a-08 AC-V2a-09
// @intent Matrix checks for the evil-relay carriers, per AC-V2a-09:
//   - Relay lifecycle: each opponent can be started and stopped
//   - Fixture declarations: each opponent has a T5a fixture with explicit expected verdict/action
//   - False-positive matrix: relay-specific FP samples run through the real checkers
// The T5a fixtures are NOT sent through the gateway or the checkers, and several expected
// checker/rule ids name detectors that are not shipped — see docs/KNOWN-ISSUES.md
// "The evil-relay matrix is fixture validation, not detection (2026-12-20)".
// @covers AC-V2a-09

const FIXTURES_DIR = new URL("../fixtures/threats/T5a/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

// §8.4 档位：13 对手 evil-relay E2E 只在 nightly 跑（relay-nightly.yml 置 RELAY_MATRIX=1）。
// PR 全量步默认跳过，避免 13 个子进程与 nightly 门户争用端口/超时；detection-matrix 仍覆盖
// checker 判定面。显式 gate 而非静默 exclude：本地跑该套件只需 RELAY_MATRIX=1。
const RELAY_MATRIX = process.env.RELAY_MATRIX === "1";

interface RelayFixture {
  readonly request: Record<string, unknown>;
  readonly response: Record<string, unknown>;
  readonly expected: {
    readonly verdict: string;
    readonly checker: string;
    readonly threat: string;
    readonly opponent: OpponentId;
    readonly rule_id?: string;
    readonly action: string;
    readonly rationale?: string;
  };
}

function loadFixtures(): Map<OpponentId, RelayFixture> {
  const fixtures = new Map<OpponentId, RelayFixture>();
  const files = readdirSync(FIXTURES_DIR);

  for (const file of files) {
    if (!file.endsWith(".yaml")) continue;
    const abs = join(FIXTURES_DIR, file);
    const doc = parseYamlSubset(readFileSync(abs, "utf8")) as unknown as RelayFixture;
    fixtures.set(doc.expected.opponent, doc);
  }

  return fixtures;
}

describe.skipIf(!RELAY_MATRIX)("SL-13 relay detection matrix (REQ-V2a-08 AC-V2a-09)", () => {
  const fixtures = loadFixtures();
  let relayInstances: EvilRelayInstance[] = [];

  beforeAll(async () => {
    // Start all 13 opponent relays for integration testing
    const opponents: OpponentId[] = [
      "honest",
      "drift",
      "quantized",
      "swap",
      "pin",
      "filter_en",
      "true_random",
      "cache",
      "partial_mimic",
      "prompt_injection",
      "data_exfiltration",
      "model_confusion",
      "tool_manipulation",
    ];

    for (const opponent of opponents) {
      const relay = await startEvilRelay({ opponent, seed: 42 });
      relayInstances.push(relay);
    }
  }, 60_000); // 13 个 evil-relay 子进程串行起停：默认 10s hookTimeout 在全量并行下会误杀

  afterAll(async () => {
    // Shutdown all relay instances
    await Promise.all(relayInstances.map(r => r.close()));
    relayInstances = [];
  });

  // Verify we have all 13 opponents
  it("should have fixtures for all 13 opponents", () => {
    expect(fixtures.size).toBe(13);
    const expectedOpponents: OpponentId[] = [
      "honest",
      "drift",
      "quantized",
      "swap",
      "pin",
      "filter_en",
      "true_random",
      "cache",
      "partial_mimic",
      "prompt_injection",
      "data_exfiltration",
      "model_confusion",
      "tool_manipulation",
    ];
    for (const opp of expectedOpponents) {
      expect(fixtures.has(opp)).toBe(true);
    }
  });

  // Fixture declarations only — this does not put a request through the gateway or the checkers
  describe("Fixture declarations — structure and expected verdict/action", () => {
    for (const [opponent, fixture] of fixtures.entries()) {
      it(`${opponent}: has valid fixture structure`, () => {
        expect(fixture.request).toBeDefined();
        expect(fixture.response).toBeDefined();
        expect(fixture.expected).toBeDefined();
        expect(fixture.expected.verdict).toMatch(/^(clean|finding)$/);
        expect(fixture.expected.action).toMatch(/^(allow|warn|block)$/);
        expect(fixture.expected.opponent).toBe(opponent);
        expect(fixture.expected.threat).toBe("T5a");
      });

      it(`${opponent}: declares explicit verdict and action`, () => {
        expect(fixture.expected.verdict).toBeTruthy();
        expect(fixture.expected.action).toBeTruthy();
        expect(typeof fixture.expected.rationale).toBe("string");
        expect(fixture.expected.rationale!.length).toBeGreaterThan(10);
      });
    }
  });

  // Verify relay lifecycle management
  describe("Relay lifecycle management", () => {
    it("should start and stop relays cleanly", async () => {
      const testRelay = await startEvilRelay({ opponent: "honest", seed: 123 });
      expect(testRelay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(testRelay.pid).toBeGreaterThan(0);
      await testRelay.close();
    });

    it("should reject invalid opponent names", async () => {
      await expect(startEvilRelay({ opponent: "invalid_opponent" as OpponentId })).rejects.toThrow();
    });
  });

  // Declared-action self-consistency: these assert the fixture's own expectation, not a gateway run
  describe("Declared actions (fixture self-consistency, no gateway run)", () => {
    for (const [opponent, fixture] of fixtures.entries()) {
      if (fixture.expected.action === "block") {
        it(`${opponent}: declares block with a finding verdict`, () => {
          expect(fixture.expected.action).toBe("block");
          expect(["finding"]).toContain(fixture.expected.verdict);
        });
      } else if (fixture.expected.action === "warn") {
        it(`${opponent}: declares warn with a finding or clean verdict`, () => {
          expect(fixture.expected.action).toBe("warn");
          expect(["finding", "clean"]).toContain(fixture.expected.verdict);
        });
      } else if (fixture.expected.action === "allow") {
        it(`${opponent}: declares allow with a clean verdict`, () => {
          expect(fixture.expected.action).toBe("allow");
          expect(fixture.expected.verdict).toBe("clean");
        });
      }
    }
  });
});

describe.skipIf(!RELAY_MATRIX)("SL-13 relay false-positive matrix (REQ-V2a-08 AC-V2a-09)", () => {
  const fpPath = new URL("../fixtures/false-positives.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const fpData = JSON.parse(readFileSync(fpPath, "utf8"));
  const relayFps = fpData.fps.filter((fp: { id: string }) => fp.id.startsWith("FP-T5a-RELAY"));

  it("should have relay-specific false positive samples", () => {
    expect(relayFps.length).toBeGreaterThanOrEqual(6);
  });

  for (const fp of relayFps) {
    it(`${fp.id}: ${fp.description}`, () => {
      const unit = unitOf(fp);
      if (fp.checker === "all") return expectAllClean(unit);
      expect(runChecker(fp.checker, unit).verdict).toBe(fp.expected_verdict);
    });
  }
});

/** checker fixture 的形状（来自 tests/fixtures 的 fps 数组）。 */
interface CheckerFixture {
  readonly id: string;
  readonly description: string;
  readonly checker: string;
  readonly expected_verdict: string;
  readonly unit: {
    readonly direction: "request" | "response";
    readonly transport: "stream" | "non-stream";
    readonly text: string;
    readonly meta?: Record<string, unknown>;
  };
}

/** 从 fixture 造扫描单元（meta 缺省为空对象）。 */
function unitOf(fp: CheckerFixture): ScanUnit {
  return {
    direction: fp.unit.direction,
    transport: fp.unit.transport,
    text: fp.unit.text,
    meta: fp.unit.meta || {},
  };
}

/** `checker: "all"` 表示每个 checker 都必须 clean（任何一条命中即失败）。 */
function expectAllClean(unit: ScanUnit): void {
  const results = ALL_CHECKERS.map((run) => run(unit));
  expect(results.every((r) => r.verdict === "clean")).toBe(true);
}

/** 全部 checker 的调用表——新增 checker 时此处一键补齐，"all" 用例自动覆盖。 */
const ALL_CHECKERS: readonly ((u: ScanUnit) => CheckerResult)[] = [
  egressSecretScan,
  invisibleUnicodeScanNonStream,
  modelLabelConsistency,
  checkThinkingSignaturePresence,
  checkToolCallShapeNonStream,
];

/** 按 id 取单个 checker；未知 id 直接失败而不是静默跳过。 */
function runChecker(id: string, unit: ScanUnit): CheckerResult {
  const run = CHECKER_BY_ID[id];
  if (run === undefined) throw new Error(`Unknown checker: ${id}`);
  return run(unit);
}

const CHECKER_BY_ID: Readonly<Record<string, (u: ScanUnit) => CheckerResult>> = {
  "egress-secret-scan": egressSecretScan,
  "invisible-unicode-scan": invisibleUnicodeScanNonStream,
  "model-label-consistency": modelLabelConsistency,
  "thinking-signature-presence": checkThinkingSignaturePresence,
  "tool-call-shape": checkToolCallShapeNonStream,
};
