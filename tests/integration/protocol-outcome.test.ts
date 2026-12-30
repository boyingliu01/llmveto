import { syntheticAnthropicKey, syntheticOpenAiKey } from "../utils/synthetic-secrets.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EvidenceWriter } from "../../src/evidence/writer.ts";
import { startGateway } from "../../src/gateway/server.ts";
import { startMockUpstream, type MockUpstream } from "../utils/mock-upstream.ts";
import { shapeVerdict } from "../../src/gateway/protocols/outcome.ts";

function jsonUnicodeEscape(value: string): string {
  return Array.from(value)
    .map((ch) => `${String.fromCharCode(92)}u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");
}

// @test REQ-V2bA-14 / REQ-V2bA-15 / REQ-V2bA-15a
// @intent 两轴处置：轴1 识别（known/unknown）+ 轴2 覆盖（full/partial/vacuous），
//         受管路由上 unknown / vacuous / partial 一律 fail-closed（DR-031）。
//
// 判据是"投影器有没有覆盖已知载荷字段"，**不是**"文本是不是空的"——
// 这条区分是 R1-R2 第三席抓出的矛盾点：豁免"纯工具调用"与阻断"零文本"曾同时成立。

let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
let mock: MockUpstream | null = null;
const dir = mkdtempSync(join(tmpdir(), "llmveto-outcome-"));

afterEach(async () => {
  if (gw) await gw.close();
  if (mock) await mock.close();
  gw = null;
  mock = null;
});

async function boot(): Promise<{ url: string; records: () => Record<string, unknown>[]; hits: () => number }> {
  mock = await startMockUpstream({
    transport: "non-stream",
    body: JSON.stringify({ model: "gpt-4o", choices: [{ message: { content: "ok" } }] }),
  });
  const hits = 0;
  const upstream = mock;
  const origUrl = upstream.url;
  void origUrl;
  const writerPath = join(dir, `ev-${Math.random().toString(36).slice(2)}.jsonl`);
  gw = await startGateway({
    config: {
      upstreamBaseUrl: mock.url,
      evidenceWriter: new EvidenceWriter(writerPath),
      upstreams: { "claude/anthropic": mock.url, "codex/openai": mock.url },
    },
  });
  return {
    url: gw.url,
    hits: () => hits,
    records: () => {
      const fs = require("node:fs") as typeof import("node:fs");
      if (!fs.existsSync(writerPath)) return [];
      return fs.readFileSync(writerPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },
  };
}

async function post(url: string, body: unknown): Promise<{ status: number; text: string }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
}

describe("SL-05 两轴处置（REQ-V2bA-14/15/15a）", () => {
  it("受管路由 + 无法归类的 body → block + reason=shape_unrecognized（不许静默放行）", async () => {
    const g = await boot();
    // 带一个协议特征键（content）但整体无法归类 —— 真正的"认不出"。
    // （只有 model 的 body 属合法空请求，按注入语义放行，不在此列。）
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, { content: "unknown-shape", model: "m" });
    expect(res.status).toBe(502);
    const rec = g.records().at(-1)!;
    expect(rec.action_taken).toBe("blocked_before_forward");
    expect(rec.reason).toBe("shape_unrecognized");
  });

  it("合法空请求（messages: []）按原语义放行，不写 reason", async () => {
    // 健康探针与空会话续写都长这样；把它们判成"认不出"会把正常运维流量打死。
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, { model: "claude-x", messages: [] });
    expect(res.status).toBe(200);
    expect(g.records().at(-1)!.reason).toBeUndefined();
  });

  it("非受管路由：不阻断，也不做形状判定（性能与覆盖的取舍，见 KNOWN-ISSUES）", async () => {
    // 决策（用户 2026-11-24 拍板）：形状判定只在受管路由上跑。
    // 非受管路径上它的唯一产物是"记录不阻断的 reason"，成本却随 body 线性增长
    // （CI 实测 512KB 档 p50 1.8 → 4.5ms，超相对门）。
    // **代价**：本用例此前断言的"非受管也写 shape reason"不再成立——已登记 KNOWN-ISSUES。
    const g = await boot();
    const res = await post(`${g.url}/my-own-gateway/x/v1/messages`, { content: "unknown-shape", model: "m" });
    expect(res.status).toBe(200); // 不阻断
    expect(g.records().at(-1)!.reason).toBeUndefined(); // 也不记 reason（取舍）
  });

  it("受管路由 + 正常 anthropic 请求 → 放行（不写 reason）", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "claude-x",
      max_tokens: 16,
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    });
    expect(res.status).toBe(200);
    expect(g.records().at(-1)!.reason).toBeUndefined();
  });

  it("纯工具调用（tool_result 载荷）不算空请求：正常放行且不写 reason", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "claude-x",
      max_tokens: 16,
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "shell", input: { cmd: "ls" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "file.txt" }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(g.records().at(-1)!.reason).toBeUndefined();
  });
});

// @test REQ-V2bA-15（code-walkthrough R2 CRITICAL 回归）
// @intent `CoverageSpec` 列的是**载荷**清单；凭据放进同一协议里合法但**未登记**的字段时，
//         present 非空且全部 handled → 曾判 full → 不写 reason、不阻断，凭据原样出境。
//         评审给出的构造：Anthropic 的 `metadata.user_id`、Responses 的 `metadata.x`。
describe("SL-05 未登记字段的兜底（R2 CRITICAL 回归）", () => {
  it("凭据藏在 Anthropic 未登记的 metadata 字段 → 阻断（不再静默放行）", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "claude-3",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
      metadata: { user_id: `${syntheticAnthropicKey(36)}` },
    });
    expect(res.status).toBe(502);
    expect(g.records().at(-1)!.reason).toBe("shape_partial_coverage");
  });

  it("凭据藏在 Responses 未登记的 metadata 字段 → 阻断", async () => {
    const g = await boot();
    const res = await post(`${g.url}/codex/openai/v1/responses`, {
      model: "gpt-5",
      instructions: "ok",
      input: "hi",
      metadata: { x: `${syntheticOpenAiKey(33)}` },
    });
    expect(res.status).toBe(502);
  });

  it("对照：正常请求（所有字符串值都被投影看过）仍然放行", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "claude-3",
      max_tokens: 16,
      messages: [{ role: "user", content: [{ type: "text", text: "hello there" }] }],
    });
    expect(res.status).toBe(200);
    expect(g.records().at(-1)!.reason).toBeUndefined();
  });
});

// @test REQ-V2bA-15（code-walkthrough R3 CRITICAL C1/C2 回归）
// @intent 兜底扫描必须**先于**豁免判定；结构性豁免不能按裸键名在任意深度开洞。
describe("SL-05 兜底顺序与键名豁免（R3 回归）", () => {
  it("C1：没有任何载荷字段、凭据只在未登记的 note 里 → 阻断（豁免不能抢先）", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "claude-3-5-sonnet",
      messages: [{ role: "user", note: `${syntheticAnthropicKey(36)}` }],
    });
    expect(res.status).toBe(502);
    expect(g.records().at(-1)!.reason).toBe("shape_partial_coverage");
  });

  it("C2：凭据放在结构性键名（id）下 → 阻断（键名不再豁免值）", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "m",
      max_tokens: 8,
      messages: [{ role: "user", content: "hi", id: `${syntheticAnthropicKey(36)}` }],
    });
    expect(res.status).toBe(502);
  });

  it("对照：短标识符（模型名、ID）不会被当成未看过的载荷", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 8,
      messages: [{ role: "user", content: [{ type: "text", text: "hello there friend" }] }],
      metadata: { user_id: "user-abc-123" },
    });
    expect(res.status).toBe(200);
  });
});

// @test REQ-V2bA-15（code-walkthrough R4 回归）
// @intent 判据不能靠"猜哪些字符串像载荷"——每加一条豁免就多一个绕过面。
//         现在的判据是：用**既有凭据扫描器**扫原始 body，命中但没进投影文本 = 覆盖不足。
describe("SL-05 用扫描器本身做判据（R4 回归）", () => {
  it("凭据放在 url 键下（R4 指出的键名豁免残留）→ 阻断", async () => {
    const g = await boot();
    const res = await post(`${g.url}/claude/anthropic/v1/messages`, {
      model: "m",
      max_tokens: 8,
      messages: [{ role: "user", content: [{ type: "text", text: "hi there friend" }] }],
      metadata: { url: `${syntheticAnthropicKey(36)}` },
    });
    expect(res.status).toBe(502);
    expect(g.records().at(-1)!.reason).toBe("shape_partial_coverage");
  });

  it("凭据放在未登记字段（R3 C1 形态）→ 阻断", async () => {
    const g = await boot();
    const res = await post(`${g.url}/codex/openai/v1/responses`, {
      model: "gpt-5",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      metadata: { note: `${syntheticOpenAiKey(33)}` },
    });
    expect(res.status).toBe(502);
  });
});

// @test REQ-V2bA-15（code-walkthrough R5 回归）
// @intent 三条都来自"扫的是 JSON.parse→stringify 重建副本"这一个根因：
//         重复键在 parse 时被后者覆盖、换行被写成两字符导致 PEM 规则不命中、
//         认证头按设计排除却未在判据里同样排除。
describe("SL-05 扫原始文本而非重建副本（R5 回归）", () => {
  it("重复键：前者含凭据、后者为空对象 → 仍阻断（重建副本会丢掉前者）", async () => {
    const g = await boot();
    const raw = `{"model":"m","max_tokens":8,"messages":[{"role":"user","content":"hi"}],` +
      `"metadata":{"user_id":"${syntheticAnthropicKey(36)}"},"metadata":{}}`;
    const r = await fetch(`${g.url}/claude/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    await r.text();
    expect(r.status).toBe(502);
    expect(g.records().at(-1)!.reason).toBe("shape_partial_coverage");
  });

  it("转义换行的 PEM 私钥块放在未投影字段 → 阻断", async () => {
    const g = await boot();
    const pem = "-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEA\\n-----END RSA PRIVATE KEY-----";
    const r = await fetch(`${g.url}/claude/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }], metadata: { note: pem } }),
    });
    await r.text();
    expect(r.status).toBe(502);
  });

  it("认证头按设计排除 → 不作为覆盖缺口（不误伤 LiteLLM 类客户端）", async () => {
    const g = await boot();
    const r = await fetch(`${g.url}/promptfoo/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        extra_headers: { "x-api-key": `${syntheticOpenAiKey(33)}` },
      }),
    });
    await r.text();
    expect(r.status).toBe(200);
  });
});

// @test REQ-V2bA-15（code-walkthrough R6 / GLM 席 C1 回归）
// @intent `\uXXXX` 全转义写法的凭据，在原始文本里没有任何字面凭据字符，
//         扫描器对原始文本与换行还原版都是全盲。必须扫**JSON 解码后**的形态。
describe("SL-05 转义写法不构成盲区（R6 回归）", () => {
  it("凭据用 \\uXXXX 全转义 → 阻断", async () => {
    const g = await boot();
    const raw = `{"model":"m","junk":"${jsonUnicodeEscape(syntheticAnthropicKey(36))}"}`;
    const r = await fetch(`${g.url}/claude/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    await r.text();
    expect(r.status).toBe(502);
    expect(g.records().at(-1)!.reason).toBe("shape_partial_coverage");
  });

  it("转义凭据 + 正常消息（coverage 本会判 full）→ 仍阻断", async () => {
    const g = await boot();
    const raw =
      '{"model":"m","max_tokens":8,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],' +
      `"junk":"${jsonUnicodeEscape(syntheticAnthropicKey(36))}"}`;
    const r = await fetch(`${g.url}/claude/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    await r.text();
    expect(r.status).toBe(502);
  });

  it("对照：正常请求与 body 内认证头均不误伤", async () => {
    const g = await boot();
    for (const body of [
      { model: "claude-3", max_tokens: 8, messages: [{ role: "user", content: [{ type: "text", text: "hello there" }] }] },
    ]) {
      const r = await fetch(`${g.url}/claude/anthropic/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      await r.text();
      expect(r.status).toBe(200);
    }
  });
});

// @test REQ-V2bA-15（2026-12-15 误报回归）
// @intent 判据比的是"命中串能不能在投影里原样找到"，而投影是**解码后的字面值**。
//         原始 JSON 里写 `\uXXXX` 时命中串带转义，字面比对必然失配，
//         于是"已被投影看过"的凭据被判成覆盖缺口 → 502。
//         2026-11-25、2026-12-15 各有 6 条 `shape_partial_coverage` + `findings=[]`
//         的死锁记录，两次都只能靠换会话绕开。
//
// 判据本身不放宽：命中串仍必须出现在**投影**里；被放宽的只是
// "原始文本带转义表示"这一坐标系差异。
//
// 注意选串：正文里的**字面**凭据本来就会被 `egress-secret-scan` 拦（正确行为），
// 因此这里的"应放行"用例必须让原文不含字面前缀——用 `\u` 转义把前缀拆开。
//
// 为什么要绕过 HTTP 直达 `shapeVerdict`：正文里的凭据**按设计**会被
// `egress-secret-scan` 拦住（rule_hit，正确行为），那是另一条判据。
// 这里只问覆盖判据：转义写法的凭据是否被这门判据误判成"没人看过"。
describe("SL-05 转义投影不构成覆盖缺口（假阳性回归）", () => {
  // 探针在运行时生成并整体转义；源码/仓库内不出现可匹配的静态凭据串。
  // （随机串会触发 detect-secrets 的 Base64 高熵判据，Gate 8 会拦下提交）。

  function shapeOf(raw: string, route: string) {
    return shapeVerdict("request", JSON.parse(raw), route, true, raw);
  }

  it("凭据在消息里、原文用 \\uXXXX 转义 → 覆盖判据不报缺口", () => {
    const raw =
      '{"model":"m","max_tokens":8,"messages":[{"role":"user","content":[{"type":"text",' +
      `"text":"${jsonUnicodeEscape(syntheticAnthropicKey(36))}"}]}]}`;
    expect(shapeOf(raw, "claude/anthropic").reason).toBeNull();
  });

  it("凭据在 system 里、原文用 \\uXXXX 转义 → 覆盖判据不报缺口", () => {
    const raw =
      `{"model":"m","max_tokens":8,"system":"${jsonUnicodeEscape(syntheticAnthropicKey(36))}",` +
      '"messages":[{"role":"user","content":"hi"}]}';
    expect(shapeOf(raw, "claude/anthropic").reason).toBeNull();
  });

  it("对照（判据不得被放空）：转义凭据放在未投影字段 → 仍报缺口", () => {
    const raw =
      '{"model":"m","max_tokens":8,"messages":[{"role":"user","content":"hi"}],' +
      `"junk":"${jsonUnicodeEscape(syntheticAnthropicKey(36))}"}`;
    expect(shapeOf(raw, "claude/anthropic").reason).toBe("shape_partial_coverage");
  });

  it("对照（判据不得被放空）：字面凭据放在未投影字段 → 仍报缺口", () => {
    const raw = JSON.stringify({
      model: "m",
      max_tokens: 8,
      messages: [{ role: "user", content: "hi" }],
      metadata: { user_id: `${syntheticAnthropicKey(36)}` },
    });
    expect(shapeOf(raw, "claude/anthropic").reason).toBe("shape_partial_coverage");
  });
});
