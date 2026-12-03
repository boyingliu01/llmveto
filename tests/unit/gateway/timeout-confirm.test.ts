// @test REQ-V2a-12
import { describe, expect, it } from "vitest";
import {
  CHECKER_TIMEOUT_RESULT,
  G3_TIER_512KB,
  G1_PER_CHUNK,
  TIMEOUT_CONFIRM_ATTEMPTS,
  runStreamWithBudget,
  runWithBudget,
  type Clock,
} from "../../../src/gateway/budget.ts";
import type { CheckerResult, ScanUnit, ScanWindow } from "../../../src/shared/types.ts";

// @test REQ-V2a-12
// @intent 2026-12-02：超时必须**复核**才算数——单次执行超预算是对本次执行的测量，
// 不是对内容的判定。
//
// 事故实测（whale-sql-audit）：canary-return-scan 单帧 p99=0.04ms、max=20.2ms。
// 尖峰与内容规模无关，纯粹是 GC / 调度 / 邻进程抢占。旧模型"单次超 → verdict=error →
// safetyClass 映射 block"让机器负载决定是否阻断，于是 1.9MB 请求里 21.4% 被误中止。
//
// 复核成立的前提：checker 是纯函数（TEST 契约 #2），同一输入必然得到同一结论。
//
// **测试用注入时钟，不用忙等**：真实时钟 + 忙等在满负载机器上会让"快"的那一轮也超时，
// 那样的测试间歇变红，而间歇变红的门禁最后一定被改成空断言（本仓库既有教训）。

const EMPTY_WINDOW: ScanWindow = { pendingBytes: new Uint8Array(), cursor: 0 };
const BUDGET_MS = 10;
const OVER = 50;

/** 确定性时钟：每次读数前进 `step` ms，调用方按"第几次读数"控制每轮耗时。 */
function stepClock(steps: readonly number[]): Clock {
  let i = 0;
  return () => {
    const v = steps[Math.min(i, steps.length - 1)] ?? 0;
    i += 1;
    return v;
  };
}

function unit(): ScanUnit {
  return { direction: "response", transport: "non-stream", text: "abc", meta: {} };
}

const CLEAN: CheckerResult = { verdict: "clean", evidence: [] };
const ERROR_RESULT: CheckerResult = { verdict: "error", evidence: [], reason: "scanner_error" };

/**
 * 每轮两个读数：开始、结束。`runs` 给出每轮耗时（ms）。
 * 例：[OVER, 0] = 首轮超、复核在预算内。
 */
function clockFor(runs: readonly number[]): Clock {
  const steps: number[] = [];
  let t = 0;
  for (const cost of runs) {
    steps.push(t, t + cost);
    t += cost;
  }
  return stepClock(steps);
}

describe("2026-12-02: 超时复核（单次尖峰不再直接产出 checker_timeout）", () => {
  it("首轮超时、复核在预算内 → 采用复核结果，不产出超时", () => {
    let calls = 0;
    const result = runWithBudget(() => {
      calls += 1;
      return CLEAN;
    }, unit(), BUDGET_MS, clockFor([OVER, 0]));
    expect(calls).toBe(2);
    expect(result.verdict).toBe("clean");
    expect(result.reason).toBeUndefined();
  });

  it("两次都超时 → 确属超限，改写为 checker_timeout（硬门没有消失）", () => {
    let calls = 0;
    const result = runWithBudget(() => {
      calls += 1;
      return CLEAN;
    }, unit(), BUDGET_MS, clockFor([OVER, OVER]));
    // R3 FC-01：复核按剩余额度计，额度耗尽后不再调用——所以可能是 1 次也可能是 2 次，
    // 但**必须**有界，且结果必须是超限。
    expect(calls).toBeLessThanOrEqual(TIMEOUT_CONFIRM_ATTEMPTS);
    expect(result).toEqual(CHECKER_TIMEOUT_RESULT);
  });

  it("**复核新增成本有界**：复核至多再花一个 budget，不会让单帧新增成本翻倍（R3 FC-01）", () => {
    // 首轮 100ms（budget 10ms）→ 复核额度从首轮结束起算 = 10ms。复核花 50ms > 10ms → 判超。
    // 关键：复核的额度是 1×budget，不是"无限重试"，也不是"首轮起点+1.5×budget"。
    const t = { v: 0 };
    const clock = (): number => t.v;
    let calls = 0;
    const result = runWithBudget(() => {
      calls += 1;
      t.v += calls === 1 ? 100 : 50; // 首轮 100ms，复核 50ms
      return CLEAN;
    }, unit(), BUDGET_MS, clock);
    expect(calls).toBe(2); // 复核确实执行了（额度足够开始）
    expect(result).toEqual(CHECKER_TIMEOUT_RESULT); // 但复核超出额度 → 判超
  });

  it("复核额度足够时完成：首轮 100ms，复核只花 1ms（< budget 10ms）→ 采用复核结果", () => {
    const t = { v: 0 };
    const clock = (): number => t.v;
    let calls = 0;
    const result = runWithBudget(() => {
      calls += 1;
      t.v += calls === 1 ? 100 : 1;
      return CLEAN;
    }, unit(), BUDGET_MS, clock);
    expect(calls).toBe(2);
    expect(result.verdict).toBe("clean");
  });

  it("剩余额度足够时仍会复核：首轮 11ms（略超 budget 10ms）→ 余 4ms，复核 0ms 通过", () => {
    let calls = 0;
    const result = runWithBudget(() => {
      calls += 1;
      return CLEAN;
    }, unit(), BUDGET_MS, clockFor([BUDGET_MS + 1, 0]));
    expect(calls).toBe(2);
    expect(result.verdict).toBe("clean");
  });

  it("首轮未超时 → 不复核，零额外开销（常态路径不变）", () => {
    let calls = 0;
    const result = runWithBudget(() => {
      calls += 1;
      return CLEAN;
    }, unit(), BUDGET_MS, clockFor([0]));
    expect(calls).toBe(1);
    expect(result).toEqual(CLEAN);
  });

  it("**复核不能推翻已发现的危险**：有状态 checker 首轮 finding、复核 clean → 仍取 finding", () => {
    // 2026-12-03 Delphi 三席否决的缺陷（AR-01/TC-01/FC-01/FC-02）： cerebellum
    // dangerous-command-scan 携带跨单元去重状态，实测同一输入第 1 次 finding、
    // 第 2 次 clean。若"最后一轮胜出"，一次真实的凭据读取会被静默放行。
    const finding: CheckerResult = {
      verdict: "finding",
      evidence: [{ checker: "probe", threat: "T2a", verdict: "finding", severity: "high", rule_id: "credential-file-read" }],
    };
    let round = 0;
    const result = runWithBudget(() => {
      round += 1;
      return round === 1 ? finding : CLEAN; // 首轮命中，复核被去重成了 clean
    }, unit(), BUDGET_MS, clockFor([OVER, 0]));
    expect(result.verdict).toBe("finding");
    expect(result.evidence[0]?.rule_id).toBe("credential-file-read");
  });

  it("首轮 clean、复核 finding → 取 finding（复核可以新增证据）", () => {
    const finding: CheckerResult = {
      verdict: "finding",
      evidence: [{ checker: "probe", threat: "T1a", verdict: "finding", severity: "high", rule_id: "real-hit" }],
    };
    let round = 0;
    const result = runWithBudget(() => {
      round += 1;
      return round === 1 ? CLEAN : finding;
    }, unit(), BUDGET_MS, clockFor([OVER, 0]));
    expect(result.verdict).toBe("finding");
  });

  it("首轮超时掩盖了真实命中：复核返回 finding 时采用 finding，不丢失危险判定", () => {
    const finding: CheckerResult = {
      verdict: "finding",
      evidence: [{ checker: "probe", threat: "T1a", verdict: "finding", severity: "high", rule_id: "real-hit" }],
    };
    const result = runWithBudget(() => finding, unit(), BUDGET_MS, clockFor([OVER, 0]));
    expect(result.verdict).toBe("finding");
    expect(result.evidence[0]?.rule_id).toBe("real-hit");
  });

  it("流式复核：窗口沿用首轮回传值，不因复核重复推进", () => {
    let calls = 0;
    const [result, returned] = runStreamWithBudget(
      (window) => {
        calls += 1;
        return [CLEAN, { pendingBytes: window.pendingBytes, cursor: 42 }] as const;
      },
      EMPTY_WINDOW,
      unit(),
      BUDGET_MS,
      clockFor([OVER, 0]),
    );
    expect(result.verdict).toBe("clean");
    expect(returned.cursor).toBe(42);
    expect(calls).toBe(2);
  });

  it("**error 不与 finding 同权**：首轮 error(超时)、复核 clean → 仍 error（fail-closed 不变）", () => {
    // 2026-12-03 Delphi R2 AR-01：'error' 语义是"没跑完"，不是"证据"。
    // 复核拿不到证据时不能把"没查完"洗成 clean。
    let round = 0;
    const result = runWithBudget(() => {
      round += 1;
      return round === 1 ? ERROR_RESULT : CLEAN;
    }, unit(), BUDGET_MS, clockFor([OVER, 0]));
    expect(result.verdict).toBe("error");
  });

  it("finding 优先于 error：首轮 finding、复核超时 → 取 finding（证据不被未完成覆盖）", () => {
    const finding: CheckerResult = {
      verdict: "finding",
      evidence: [{ checker: "probe", threat: "T1a", verdict: "finding", severity: "high", rule_id: "hit" }],
    };
    let round = 0;
    const result = runWithBudget(() => {
      round += 1;
      return round === 1 ? finding : ERROR_RESULT;
    }, unit(), BUDGET_MS, clockFor([OVER, 0]));
    expect(result.verdict).toBe("finding");
    expect(result.evidence[0]?.rule_id).toBe("hit");
  });

  it("复核次数有上界：不会把慢 checker 变成无限重试", () => {
    let calls = 0;
    runWithBudget(() => {
      calls += 1;
      return CLEAN;
    }, unit(), 0, clockFor(Array.from({ length: 10 }, () => OVER)));
    expect(calls).toBeLessThanOrEqual(TIMEOUT_CONFIRM_ATTEMPTS);
    expect(TIMEOUT_CONFIRM_ATTEMPTS).toBeLessThan(G1_PER_CHUNK); // 复核次数远小于预算毫秒数
  });

  it("**持续性超时（如死循环）不会无限重试**：两轮后降级为 checker_timeout（R5 TC-01）", () => {
    // 评审担心：若超时来自持续性问题而非抖动，重试也会超时，可能造成反复阻塞。
    // 实测行为：有界——至多 TIMEOUT_CONFIRM_ATTEMPTS 次调用后降级。
    const t = { v: 0 };
    let calls = 0;
    const result = runWithBudget(() => {
      calls += 1;
      t.v += 50; // 每轮都远超 budget 10ms
      return CLEAN;
    }, unit(), BUDGET_MS, () => t.v);
    expect(calls).toBe(TIMEOUT_CONFIRM_ATTEMPTS);
    expect(result.reason).toBe("checker_timeout");
  });

  it("**error 与超时的合并**：一轮 error + 另一轮超时 → error，reason 取自带值（R5 FC-02）", () => {
    let round = 0;
    const result = runWithBudget(() => {
      round += 1;
      return round === 1 ? ERROR_RESULT : CLEAN;
    }, unit(), BUDGET_MS, clockFor([OVER, OVER]));
    // 首轮 error(scanner_error)，复核也超时 → 结果 error，reason 保留 scanner_error
    // （"两轮都超才改写为 checker_timeout"是改写条件，不覆盖已有的 error）
    expect(result.verdict).toBe("error");
    expect(result.reason).toBe("scanner_error");
  });

  it("默认时钟仍走真实 performance.now：不注入时行为与生产一致", () => {
    // 预算给到 G3 顶档，任何正常执行的纯函数都不会超时——验证默认路径不被测试钩子改写。
    const result = runWithBudget(() => CLEAN, unit(), G3_TIER_512KB);
    expect(result).toEqual(CLEAN);
  });
});
