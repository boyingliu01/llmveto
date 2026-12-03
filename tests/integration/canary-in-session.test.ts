import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { startGateway } from "../../src/gateway/server.ts";
import { startMockUpstream } from "../utils/mock-upstream.ts";

// @test REQ-V2a-05
// @intent T1a 在会话内的检测面（2026-12-02 补）：
//   ① 本会话 canary 的回流必须**看得见**，但**不得冒充跨会话串流**（低权威规则）；
//   ② 流式路径必须有真实检测面（runStream），否则逐帧 runNonStream 在单会话下空转；
//   ③ 跨会话命中仍走原规则且阻断（不得被本改动削弱）。
//
// 为什么必须是集成测试：①涉及 orchestrateCanary / responseMetaFor 两处「逐键构造」透传点，
// ②涉及网关对 StreamChecker 与 runNonStream 的分派选择。两处都不在 checker 单测的判定面上
// ——本仓库反复出现的缺陷形态正是"checker 有单测、生产路径上从未被调用"。
//
// ③ 是反向断言：把"看得见"做成"一律阻断"会破坏跨会话语义与本会话的 FP=0，
// 所以每条正向断言都配一条"不得升级为阻断"的断言。

/** 第 1 轮分配 canary 的成功状态码（该轮必须是正常放行的流量）。 */
const STATUS_OK = 200;
/** 证据轮询：每 20ms 一次，最多 5s（证据在 res.end() 之后落盘）。 */
const POLL_INTERVAL_MS = 20;
const POLL_MAX = 250;

let dir: string;
/** 每次 boot 的证据文件名必须确定唯一（不用随机数：失败时文件要能定位）。 */
let seq = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-canary-insession-"));
});
afterEach(() => {
  closeGateway();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface ParsedFinding {
  readonly checker: string;
  readonly verdict: string;
  readonly rule_id?: string;
  readonly origin?: string;
}
interface ParsedRecord {
  readonly findings: readonly ParsedFinding[];
  readonly action_taken: string;
  readonly chunk_count: number;
}

interface Harness {
  readonly url: string;
  readonly evidencePath: string;
  readonly registryPath: string;
}

/** 当前在跑的网关与上游（afterEach 统一收口；boot 会先换掉旧的一对）。 */
type RunningGateway = Awaited<ReturnType<typeof startGateway>>;
let booted: RunningGateway | null = null;
let upstream: Awaited<ReturnType<typeof startMockUpstream>> | null = null;

function closeGateway(): void {
  void booted?.close();
  void upstream?.close();
  booted = null;
  upstream = null;
}

function readEvidence(path: string): readonly ParsedRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as unknown as ParsedRecord);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForEvidence(path: string, count: number): Promise<readonly ParsedRecord[]> {
  for (let i = 0; i < POLL_MAX; i++) {
    const lines = readEvidence(path);
    if (lines.length >= count) return lines;
    await sleep(POLL_INTERVAL_MS);
  }
  return readEvidence(path);
}

/** 读取注册表里某会话的 canary（网关已分配时）。 */
async function canaryOf(registryPath: string, session: string): Promise<string> {
  for (let i = 0; i < POLL_MAX; i++) {
    if (existsSync(registryPath)) {
      const reg = JSON.parse(readFileSync(registryPath, "utf8")) as { entries: Record<string, { canary: string }> };
      const c = reg.entries[session]?.canary;
      if (c !== undefined) return c;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`no canary assigned for ${session}`);
}

/** 起一对「mock 上游 + 网关」；同一个 seq 让证据/注册表文件名成对且唯一。 */
async function bootPair(spec: Parameters<typeof startMockUpstream>[0]): Promise<Harness> {
  closeGateway();
  upstream = await startMockUpstream(spec);
  const id = ++seq;
  const evidencePath = join(dir, `ev-${id}.jsonl`);
  const registryPath = join(dir, `registry-${id}.json`);
  const url = upstream.url;
  booted = await startGateway({
    config: {
      upstreamBaseUrl: url,
      evidenceWriter: new EvidenceWriter(evidencePath),
      canaryRegistryPath: registryPath,
      upstreams: { "opencode/mock": url },
    },
  });
  return { url: booted.url, evidencePath, registryPath };
}

const chatBody = (content: string): string =>
  JSON.stringify({ model: "m", messages: [{ role: "user", content }] });
const streamBody = (): string =>
  JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "again" }] });
const frame = (content: string): string =>
  JSON.stringify({ model: "m", choices: [{ delta: { content } }] });
const nonStreamBody = (content: string): string =>
  JSON.stringify({ model: "m", choices: [{ message: { role: "assistant", content } }] });

async function post(target: Harness, body: string, session: string): Promise<Response> {
  return fetch(`${target.url}/opencode/mock/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-llmveto-session-id": session },
    body,
  });
}

/** 在已分配的会话上再发一轮，上游改回显指定文本（模拟"上游没删干净"）。 */
async function roundTripWithEcho(h: Harness, spec: Parameters<typeof startMockUpstream>[0], session: string, body: string): Promise<Response> {
  const next = await bootPairKeepingFiles(spec, h);
  return post(next, body, session);
}

async function bootPairKeepingFiles(spec: Parameters<typeof startMockUpstream>[0], h: Harness): Promise<Harness> {
  await booted?.close();
  await upstream?.close();
  upstream = await startMockUpstream(spec);
  const url = upstream.url;
  booted = await startGateway({
    config: {
      upstreamBaseUrl: url,
      evidenceWriter: new EvidenceWriter(h.evidencePath),
      canaryRegistryPath: h.registryPath,
      upstreams: { "opencode/mock": url },
    },
  });
  return { url: booted.url, evidencePath: h.evidencePath, registryPath: h.registryPath };
}

const errorEvents = (text: string): readonly string[] =>
  text.split("\n\n").filter((b) => b.startsWith("event: error"));

// ─────────────────────────────────────────────────────────────────────────────
// ① 非流式：本会话 canary 在**后续轮次**被上游回显 → 看得见，但不阻断
// ─────────────────────────────────────────────────────────────────────────────
describe("① 本会话 canary 的后续回显（非流式）", () => {
  it("第 2 轮上游回显本会话 canary → 落链 canary-in-session-echo（阻断与否属策略层）", async () => {
    const h = await bootPair({ transport: "non-stream", body: nonStreamBody("ROUND1") });
    const r1 = await post(h, chatBody("hello"), "sess-self");
    await r1.text();
    expect(r1.status).toBe(STATUS_OK);
    const self = await canaryOf(h.registryPath, "sess-self");

    const r2 = await roundTripWithEcho(h, { transport: "non-stream", body: nonStreamBody(`you said ${self}`) }, "sess-self", chatBody("again"));
    await r2.text();

    const recs = await waitForEvidence(h.evidencePath, 2);
    const rec2 = recs[recs.length - 1]!;
    const selfHits = rec2.findings.filter((f) => f.rule_id === "canary-in-session-echo");
    expect(selfHits).toHaveLength(1); // 看得见：证据链里有这一条
    expect(selfHits[0]!.checker).toBe("canary-return-scan");
    expect(selfHits[0]!.origin).toBeUndefined();
    expect(rec2.findings.some((f) => f.rule_id === "canary-detected-in-response")).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 流式：跨会话命中必须终止流（runStream 真实接线，不是空转）
// ─────────────────────────────────────────────────────────────────────────────
describe("② 流式检测面（runStream 接线）", () => {
  it("第 3 帧出现跨会话 canary → 前两帧已交付、event:error + terminated_after_delivery + origin", async () => {
    const h = await bootPair({ transport: "non-stream", body: nonStreamBody("a") });
    const rA = await post(h, chatBody("hello A"), "sess-A");
    await rA.text();
    const canaryA = await canaryOf(h.registryPath, "sess-A");

    const h2 = await bootPairKeepingFiles(
      { transport: "stream", chunks: [frame("first"), frame("second"), frame(`leak ${canaryA}`), frame("never")] },
      h,
    );
    const rB = await post(h2, streamBody(), "sess-B");
    const text = await rB.text();
    const errs = errorEvents(text);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('"delivered_chunks":2');
    expect(text).not.toContain("never");

    const recs = await waitForEvidence(h2.evidencePath, 2);
    const recB = recs[recs.length - 1]!;
    expect(recB.action_taken).toBe("terminated_after_delivery");
    const hit = recB.findings.find((f) => f.rule_id === "canary-detected-in-response");
    expect(hit).toBeDefined();
    expect(hit!.origin).toBe("sess-A"); // 归因在流式路径上同样落地
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 低权威命中在流式路径上必须**可见**：只把 block 改成 warn 而不把 warn 落到 action_taken，
//    等于把一次命中变成静默（流式路径此前从不产出 warned 候选）。
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// ③ 流式中本会话回显：检测面必须可达
//
// 本组只断言**检测**，不断言该规则的阻断权威——那是策略层的决定（engine 测试承载）。
// 之所以要单独测：本会话自己的 canary 此前根本不在判定域内（候选集是跨会话快照），
// 而流式路径又没有 runStream，于是这条路径在两个层面上都不存在。
// ─────────────────────────────────────────────────────────────────────────────
describe("③ 流式中本会话回显：检测面可达", () => {
  it("流式回显本会话 canary → 落链 canary-in-session-echo，且不冒充跨会话串流", async () => {
    const h = await bootPair({ transport: "non-stream", body: nonStreamBody("a") });
    const r1 = await post(h, chatBody("hello"), "sess-self2");
    await r1.text();
    const self = await canaryOf(h.registryPath, "sess-self2");

    const h2 = await bootPairKeepingFiles(
      { transport: "stream", chunks: [frame("a"), frame(`echo ${self}`), frame("b")] },
      h,
    );
    const r2 = await post(h2, streamBody(), "sess-self2");
    await r2.text();

    const recs = await waitForEvidence(h2.evidencePath, 2);
    const rec2 = recs[recs.length - 1]!;
    expect(rec2.findings.some((f) => f.rule_id === "canary-in-session-echo")).toBe(true);
    expect(rec2.findings.some((f) => f.rule_id === "canary-detected-in-response")).toBe(false);
  });
});
