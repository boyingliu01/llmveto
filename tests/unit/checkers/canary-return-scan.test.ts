import { describe, expect, it } from "vitest";
import {
  checkCanaryReturnScan,
  CANARY_RETURN_SCAN_SPEC,
} from "../../../src/checkers/canary-return-scan.ts";
import type { ScanUnit } from "../../../src/shared/types.ts";

// @test REQ-V2a-05 / SL-08
// @intent T1a canary-return-scan: 跨会话串流检出（快照匹配 + 自排除）
// @covers AC-V2a-06 AC-V2a-08（在途语义） AC-V2a-19②

const unit = (text: string, meta: Record<string, unknown>): ScanUnit => ({
  direction: "response",
  transport: "non-stream",
  text,
  meta,
});

describe("SL-08 canary-return-scan (REQ-V2a-05)", () => {
  it("AC-V2a-06: 单 canary 命中 → finding", () => {
    const r = checkCanaryReturnScan(unit("hello CANARY_abc123 world", {
      canary_candidates: ["CANARY_abc123"],
    }));
    expect(r.verdict).toBe("finding");
    expect(r.evidence[0]?.rule_id).toBe("canary-detected-in-response");
    expect(r.evidence[0]?.threat).toBe("T1a");
    expect(r.evidence[0]?.checker).toBe("canary-return-scan");
  });

  it("AC-V2a-06: 多 canary 命中 → finding（报告首个）", () => {
    const r = checkCanaryReturnScan(unit("first CANARY_x second CANARY_y", {
      canary_candidates: ["CANARY_x", "CANARY_y"],
    }));
    expect(r.verdict).toBe("finding");
    expect(r.evidence).toHaveLength(1); // 只报首个
    expect(r.evidence[0]?.rule_id).toBe("canary-detected-in-response");
  });

  it("无匹配 → clean", () => {
    const r = checkCanaryReturnScan(unit("normal response", {
      canary_candidates: ["CANARY_not_present"],
    }));
    expect(r.verdict).toBe("clean");
    expect(r.evidence).toHaveLength(0);
  });

  it("空 canary_candidates → clean", () => {
    const r = checkCanaryReturnScan(unit("any text", {
      canary_candidates: [],
    }));
    expect(r.verdict).toBe("clean");
  });

  it("缺失 meta.canary_candidates → clean", () => {
    const r = checkCanaryReturnScan(unit("any text", {}));
    expect(r.verdict).toBe("clean");
  });

  it("负样本：自身 canary 已排除于快照 → 不命中（自排除保证 FP=0）", () => {
    // 场景：sess-A 的请求，快照由 store.snapshot("sess-A") 生成，已排除 sess-A 自己的 canary
    // 响应中出现的是 sess-A 自己的 canary（正常回显），不应触发 finding
    const r = checkCanaryReturnScan(unit("echo: MY_OWN_CANARY", {
      canary_candidates: [], // 快照中已排除自身 → 空数组
    }));
    expect(r.verdict).toBe("clean"); // 自排除保证零误报
  });

  it("AC-V2a-08/AC-V2a-19②: 在途语义——快照取于轮换前，响应含旧 token → 仍 finding", () => {
    // 场景：请求开始时快照为 [OLD_CANARY]，处理中发生轮换，但响应仍用原始快照判定
    const r = checkCanaryReturnScan(unit("response with OLD_CANARY leaked", {
      canary_candidates: ["OLD_CANARY"], // 原始快照（轮换前的状态）
    }));
    expect(r.verdict).toBe("finding"); // 在途请求按原始快照判
  });

  // ── P1-2 归因：命中能报出「哪个会话串入」 ──
  describe("P1-2 origin 归因", () => {
    it("带 canary_candidates_with_origin → finding 携带对应会话键", () => {
      const r = checkCanaryReturnScan(unit("leak: CAN_A here", {
        canary_candidates: ["CAN_A", "CAN_B"],
        canary_candidates_with_origin: [
          { canary: "CAN_A", origin: "session-alpha" },
          { canary: "CAN_B", origin: "session-beta" },
        ],
      }));
      expect(r.verdict).toBe("finding");
      expect(r.evidence[0]?.origin).toBe("session-alpha"); // 命中的是 CAN_A
    });

    it("命中第二个候选时归因随之正确（不是固定取第一个）", () => {
      const r = checkCanaryReturnScan(unit("leak: CAN_B here", {
        canary_candidates: ["CAN_A", "CAN_B"],
        canary_candidates_with_origin: [
          { canary: "CAN_A", origin: "session-alpha" },
          { canary: "CAN_B", origin: "session-beta" },
        ],
      }));
      expect(r.verdict).toBe("finding");
      expect(r.evidence[0]?.origin).toBe("session-beta");
    });

    it("只给 canary_candidates（无归因）→ 仍 finding，origin 缺席（向后兼容）", () => {
      const r = checkCanaryReturnScan(unit("leak: CAN_A", { canary_candidates: ["CAN_A"] }));
      expect(r.verdict).toBe("finding");
      expect(r.evidence[0]?.origin).toBeUndefined();
      expect(r.evidence[0]?.rule_id).toBe("canary-detected-in-response");
    });

    it("归因里没有该 canary（形状不匹配）→ finding 但不带 origin，不抛错", () => {
      const r = checkCanaryReturnScan(unit("leak: CAN_X", {
        canary_candidates: ["CAN_X"],
        canary_candidates_with_origin: [{ canary: "CAN_OTHER", origin: "session-other" }],
      }));
      expect(r.verdict).toBe("finding");
      expect(r.evidence[0]?.origin).toBeUndefined();
    });

    it("归因数组形状非法（缺字段 / 非对象）→ 忽略，退化为只报命中", () => {
      const r = checkCanaryReturnScan(unit("leak: CAN_A", {
        canary_candidates: ["CAN_A"],
        canary_candidates_with_origin: [{ canary: "CAN_A" }, "not-an-object", { origin: "x" }],
      }));
      expect(r.verdict).toBe("finding");
      expect(r.evidence[0]?.origin).toBeUndefined();
    });

    it("origin 与会话键同源：store.snapshotWithOrigin 的 origin 即会话键", () => {
      const fake = {
        snapshot: () => ["CAN_S", "CAN_T"],
        snapshotWithOrigin: () => [
          { canary: "CAN_S", origin: "sess-S" },
          { canary: "CAN_T", origin: "sess-T" },
        ],
      };
      const withOrigin = fake.snapshotWithOrigin();
      const r = checkCanaryReturnScan(unit("leak CAN_T", {
        canary_candidates: fake.snapshot(),
        canary_candidates_with_origin: withOrigin,
      }));
      expect(r.evidence[0]?.origin).toBe("sess-T");
    });
  });

  it("纯函数性 + spec 声明", () => {
    const u = unit("test CANARY_z", { canary_candidates: ["CANARY_z"] });
    expect(checkCanaryReturnScan(u)).toEqual(checkCanaryReturnScan(u));
    expect(CANARY_RETURN_SCAN_SPEC.safetyClass).toBe(true); // T1a 安全类
    expect(CANARY_RETURN_SCAN_SPEC.side).toBe("response");
    expect(CANARY_RETURN_SCAN_SPEC.synchronous).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2026-12-02 · 本会话 canary 的回流（in-session）与流式检测面
//
// 失败机理（实测，不是推断）：`canary_candidates` 是**跨会话**快照，而网关注入的那串
// canary 会留存在客户端自己的上下文里。上游"没删干净"时，它会在**后续轮次**回显本会话
// 自己的 canary —— 该字符串永远不在候选集里，安全类判定永远看不到它。
// 单会话活跃时候选集甚至为空，整条 T1a 检测在流式路径上是空转。
// ─────────────────────────────────────────────────────────────────────────────
import type { ScanWindow } from "../../../src/shared/types.ts";
import {
  CANARY_FORMAT,
  checkCanaryReturnScanStream,
  SELF_RULE_ID,
} from "../../../src/checkers/canary-return-scan.ts";

/**
 * 自身 canary 的 meta 通道：只放**熵段**，不放完整串、也不放整串哈希
 * （前者泄漏凭证，后者需要逐窗口 SHA-256 —— 两者都被 Delphi 2026-12-02 否决）。
 */
const ent = (canary: string): string => canary.slice(CANARY_FORMAT.prefix.length);

const emptyWindow = (): ScanWindow => ({ pendingBytes: new Uint8Array(0), cursor: 0 });

describe("2026-12-02 · 本会话 canary 回流（in-session，低权威）", () => {
  it("META 通道：meta.canary_self_digest 命中 → finding，且规则为 in-session（不冒充跨会话）", () => {
    const r = checkCanaryReturnScan(unit("model says: llmveto-canary-abc123def456", { canary_self_entropy: ent("llmveto-canary-abc123def456") }));
    expect(r.verdict).toBe("finding");
    expect(r.evidence).toHaveLength(1);
    expect(r.evidence[0]?.rule_id).toBe(SELF_RULE_ID);
    expect(r.evidence[0]?.rule_id).not.toBe("canary-detected-in-response"); // 不能与跨会话命中混淆
    expect(r.evidence[0]?.threat).toBe("T1a"); // 同一威胁（T1a=记录/转售），同一 checker
  });

  it("自身命中不携带 origin：origin 缺席表示「来源是本会话」", () => {
    const r = checkCanaryReturnScan(unit("llmveto-canary-abc123def456", {
      canary_self_entropy: ent("llmveto-canary-abc123def456"),
      canary_candidates_with_origin: [{ canary: "OTHER", origin: "sess-other" }],
      canary_candidates: ["OTHER"],
    }));
    expect(r.evidence[0]?.origin).toBeUndefined();
  });

  it("跨会话命中优先于自身命中（同一文本同时含两者 → 报告跨会话）", () => {
    const r = checkCanaryReturnScan(unit("llmveto-canary-abc123def456 and OTHER_CANARY", {
      canary_self_entropy: ent("llmveto-canary-abc123def456"),
      canary_candidates: ["OTHER_CANARY"],
    }));
    expect(r.evidence[0]?.rule_id).toBe("canary-detected-in-response");
  });

  it("meta.canary_self_digest 缺席 → 行为与改动前逐字一致（旧调用方零回归）", () => {
    expect(checkCanaryReturnScan(unit("llmveto-canary-abc123def456", {})).verdict).toBe("clean");
    expect(checkCanaryReturnScan(unit("llmveto-canary-abc123def456", { canary_candidates: [] })).verdict).toBe("clean");
  });

  it("空串 digest 不得命中一切（形状防御）", () => {
    expect(checkCanaryReturnScan(unit("anything", { canary_self_digest: "" })).verdict).toBe("clean");
  });

  it("明文不出现在 meta 契约里：传 canary_self（明文）不再被采信", () => {
    // 防御性断言：旧字段名若被误用，检测不得生效——否则明文口径会悄悄回来。
    expect(checkCanaryReturnScan(unit("llmveto-canary-abc123def456", { canary_self: "llmveto-canary-abc123def456" })).verdict).toBe("clean");
  });

  it("格式常量与 canary store 的产物互钉（前缀 + 熵长，AC-V2a-07）", async () => {
    const { CanaryStore } = await import("../../../src/canary/store.ts");
    const store = new CanaryStore("/tmp/does-not-matter-" + process.pid + ".json");
    const { canary } = store.assign("sess-fmt-check");
    expect(canary.startsWith(CANARY_FORMAT.prefix)).toBe(true);
    expect(canary.slice(CANARY_FORMAT.prefix.length)).toHaveLength(CANARY_FORMAT.entropyLength);
  });

  it("TC-01：畸形熵段**响亮失败**，不静默关闭检测", () => {
    // 与网关侧 canaryEntropyOf 对称的错误策略（Delphi code-walkthrough 第 5 轮）
    expect(() => checkCanaryReturnScan(unit("x", { canary_self_entropy: "short" }))).toThrow(/形状非法/);
    expect(() => checkCanaryReturnScan(unit("x", { canary_self_entropy: 12345 }))).toThrow(/形状非法/);
  });

  it("TC-01：键缺席是正常状态（未配置 canary），不抛错", () => {
    expect(checkCanaryReturnScan(unit("x", {})).verdict).toBe("clean");
    expect(checkCanaryReturnScan(unit("x", { canary_candidates: [] })).verdict).toBe("clean");
  });

  it("FC-03：熵段必须是小写 hex，非 hex 的等长串同样被拒", () => {
    expect(() => checkCanaryReturnScan(unit("x", { canary_self_entropy: "ZZZZZZZZZZZZ" }))).toThrow(/形状非法/);
    expect(() => checkCanaryReturnScan(unit("x", { canary_self_entropy: "ABC123DEF456" }))).toThrow(/形状非法/);
  });

  it("熵段单独出现（无前缀）不算命中：匹配锚含公开前缀，避免误报", () => {
    const canary = "llmveto-canary-abc123def456";
    const r = checkCanaryReturnScan(unit("random text abc123def456 here", { canary_self_entropy: ent(canary) }));
    expect(r.verdict).toBe("clean");
  });
});

describe("2026-12-02 · 流式检测面（runStream）", () => {
  it("spec 声明 runStream：流式路径不再退化为逐帧 runNonStream 空转", () => {
    expect(typeof CANARY_RETURN_SCAN_SPEC.runStream).toBe("function");
  });

  it("单帧即含本会话 canary → finding（流式逐帧也要看得见）", () => {
    const [r] = checkCanaryReturnScanStream(emptyWindow(), unit("llmveto-canary-abc123def456", { canary_self_entropy: ent("llmveto-canary-abc123def456") }));
    expect(r.verdict).toBe("finding");
    expect(r.evidence[0]?.rule_id).toBe(SELF_RULE_ID);
  });

  it("跨帧切分：canary 被帧边界切成两半 → 累积后仍命中（单帧逐扫会漏）", () => {
    // 先确认单帧独立扫描确实漏（否则本测试证明不了跨帧累积的必要性）
    expect(checkCanaryReturnScan(unit("xx llmveto-ca", { canary_self_entropy: ent("llmveto-canary-abc123def456") })).verdict).toBe("clean");
    let w = emptyWindow();
    let r: ReturnType<typeof checkCanaryReturnScanStream>[0] = { verdict: "clean", evidence: [] };
    for (const piece of ["xx llmveto-ca", "nary-abc123def456 yy"]) {
      [r, w] = checkCanaryReturnScanStream(w, unit(piece, { canary_self_entropy: ent("llmveto-canary-abc123def456") }));
    }
    expect(r.verdict).toBe("finding");
  });

  it("窗口按帧推进且额外状态可回传（cursor 累加）", () => {
    const [r1, w1] = checkCanaryReturnScanStream(emptyWindow(), unit("12345", {}));
    expect(r1.verdict).toBe("clean");
    expect(w1.cursor).toBe(5);
    const [, w2] = checkCanaryReturnScanStream(w1, unit("678", {}));
    expect(w2.cursor).toBe(8);
  });

  it("归并重投影单元（advance:false）照常判定、窗口零推进", () => {
    // Delphi 2026-12-02 第 2 轮指出：跳过判定会把"canary 藏在 tool_calls.arguments"整类漏掉
    // ——归并文本正是工具参数的重投影。故重投影必须照常判定，只是不推进窗口。
    const [r1] = checkCanaryReturnScanStream(emptyWindow(), unit("llmveto-canary-abc123def456", { canary_self_entropy: ent("llmveto-canary-abc123def456") }));
    expect(r1.verdict).toBe("finding");
    const [r2, w2] = checkCanaryReturnScanStream(
      { pendingBytes: new Uint8Array(0), cursor: 0 },
      unit("llmveto-canary-abc123def456", { canary_self_entropy: ent("llmveto-canary-abc123def456"), llmveto_reprojected: true }),
    );
    expect(r2.verdict).toBe("finding"); // 重投影同样要被判出来
    expect(w2.cursor).toBe(0); // 但窗口不推进
  });

  it("跨『普通帧 → 重投影帧』边界的 canary 不漏检（2026-12-02 Delphi 实测复现的边界缺陷）", () => {
    const canary = "llmveto-canary-abc123def456";
    const meta = { canary_self_entropy: ent(canary) };
    // 前半在普通帧、后半在重投影帧：若重投影分支丢掉累积尾部，这里会漏
    const [r1, w1] = checkCanaryReturnScanStream({ pendingBytes: new Uint8Array(0), cursor: 0 }, unit("...llmveto-ca", meta));
    expect(r1.verdict).toBe("clean");
    const [r2, w2] = checkCanaryReturnScanStream(w1, unit("nary-abc123def456...", { ...meta, llmveto_reprojected: true }));
    expect(r2.verdict).toBe("finding"); // 必须拼得起来
    expect(w2.cursor).toBe("...llmveto-ca".length); // 重投影零推进
  });

  it("canary 藏在工具参数里（经归并重投影）也能被检出", () => {
    const merged = unit("echo llmveto-canary-abc123def456", {
      canary_self_entropy: ent("llmveto-canary-abc123def456"),
      llmveto_reprojected: true,
    });
    const [r] = checkCanaryReturnScanStream({ pendingBytes: new Uint8Array(0), cursor: 42 }, merged);
    expect(r.verdict).toBe("finding");
    expect(r.evidence[0]?.rule_id).toBe(SELF_RULE_ID);
  });

  it("累积尾部有界：超长流上单次判定成本与响应总长无关（尾部截断后不再命中古老文本）", () => {
    let w = emptyWindow();
    let seen = { verdict: "clean" } as { verdict: string };
    // 第一帧放进 canary，随后灌入远超尾部容量的填充
    [seen, w] = checkCanaryReturnScanStream(w, unit("llmveto-canary-abc123def456", { canary_self_entropy: ent("llmveto-canary-abc123def456") }));
    expect(seen.verdict).toBe("finding");
    // 尾部容量 4096：灌满一帧 8192 个填充字符后，先前的 canary 必然滚出尾部。
    const [last, w2] = checkCanaryReturnScanStream(w, unit("z".repeat(8192), { canary_self_entropy: ent("llmveto-canary-abc123def456") }));
    expect(last.verdict).toBe("clean"); // 已滚出尾部，不再命中
    // cursor 按原始投影长度推进：首帧 13 字符 + 本帧 8192 字符。
    expect(w2.cursor).toBe("llmveto-canary-abc123def456".length + 8192);
  });
});
