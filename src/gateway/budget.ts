// @no-test-required: 测试在 tests/unit/gateway/budget.test.ts + tests/integration/budget-gate.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）

/**
 * @test REQ-V2a-12（D-09 / AC-V2a-27）
 * @intent 预算门唯一档位常量源 + runWithBudget 事后判定（裁决面非止损面）。
 *
 * 关键契约：
 *   - G3 档位（docs/issues/2-design-v1.md §性能预算 G3 行源表）：body ≤8KB→20ms /
 *     ≤64KB→50ms / ≤512KB→120ms。D-09 文字写 "32KB" 系笔误，以其引用的源表
 *     （2-design-v1.md:79）为准，命名跟源表（8/64/512）。fixture 引用本表，非复抄。
 *   - G1_PER_CHUNK = 12ms：G1 行 p99<12ms 的封顶（"该 chunk 未在 G1 预算内返回"的
 *     硬门）。与 bench/regression-formula.ts G1_TTFT_P99_MAX_MS 同源——src 不 import
 *     bench（分层），一致性由 tests/unit/gateway/budget.test.ts 互钉。
 *   - 事后判定：同步 JS 无法抢占纯函数，performance.now() 在 checker 返回后比较；
 *     elapsed >= budget 判超（与 bench classifyLatency 的 g3_timeout 谓词同口径）。
 *     超时 → 改写为 {verdict:"error", evidence:[], reason:"checker_timeout"}：连同原
 *     result 的 evidence 一并丢弃是有意为之（R2 T-m3：超时结果不具取证资格，保留部分
 *     evidence 会造成"已裁决又改判"的双痕迹；丢弃事实由 findings 的 checker_timeout
 *     条目承载）。未超预算 → 原样返回（evidence/extra 全保留）。
 *   - 改写只替换 result，不吞 checker 回传窗口（AC-V2a-27④）：流式变体把回传窗口
 *     原样透传，网关重组点照常按片推进与保留 extra。
 *   - 异常传播关系：checker 抛异常时，异常在事后判定之前穿出本模块，由调用方 safeRun
 *     捕获 → scanner_error 优先；超时改写仅对正常返回生效（具体错误比超时判定信息量大）。
 */

import { performance } from "node:perf_hooks";
import { G1_PER_CHUNK, G3_TIER_512KB, G3_TIER_TABLE } from "./budget-tiers.ts";

// 转发保持既有导入面：`budget.ts` 仍是预算相关一切的单入口，拆分的只是实现所在文件。
export { G1_PER_CHUNK, G3_TIER_8KB, G3_TIER_64KB, G3_TIER_512KB, G3_TIER_TABLE, STREAM_BUDGET } from "./budget-tiers.ts";
import type {
  CheckerResult,
  NonStreamChecker,
  ScanUnit,
  ScanWindow,
  StreamChecker,
} from "../shared/types.ts";

/** 按 body UTF-8 字节数选 G3 档：≤8192→20 / ≤65536→50 / 其余→120（超档归顶）。 */
export function g3BudgetForBodyBytes(bodyBytes: number): number {
  for (const tier of G3_TIER_TABLE) {
    if (bodyBytes <= tier.maxBytes) return tier.ms;
  }
  return G3_TIER_512KB;
}

/**
 * 预算覆盖的来源：`GatewayConfig` 里真正被预算选择读到的字段。
 *
 * 刻意不 import `GatewayConfig`：`core.ts` 依赖 `budget.ts`，反向的 type-only 导入虽然
 * 可擦除，但让预算选择只依赖一个结构类型，也把这部分从 `GatewayCore` 的方法数里拿出来
 * （原先两个私有方法把它推过了 quality gate 的 15 个方法上限）。
 */
export interface BudgetOverrides {
  readonly checkerBudgetMs?: ReadonlyMap<string, number>;
}

/**
 * D-09：checkerId 的本次预算（ms）。注入 override 只影响被点名 checker（AC-V2a-27③），
 * 其余走 defaultMs（调用点按路径传入 G3 档位值或 G1_PER_CHUNK）。
 */
export function budgetFor(cfg: BudgetOverrides, checkerId: string, defaultMs: number): number {
  const override = cfg.checkerBudgetMs?.get(checkerId);
  return override !== undefined ? override : defaultMs;
}

/**
 * 流式单元的单帧预算：G1 门与 G3 分档取**较大者**，且封顶在 G3 顶档。
 *
 * 两个量回答不同的问题，取大者是唯一不会把"延迟目标"错误升级成"安全判据"的写法：
 *   - G1_PER_CHUNK 是"这一帧不该明显拖慢首字节"——下限，保小帧的既有口径不变；
 *   - g3BudgetForBodyBytes 是"这个规模的内容允许花多久判完"——按帧字节分档。
 * 注入的 checkerBudgetMs 仍然优先（D-09 ③），保持既有覆盖语义。
 *
 * **硬上限回应 Delphi AR-02**（"大帧换更大预算"的绕过面）：上限就是 G3 顶档
 * `G3_TIER_512KB`，`g3BudgetForBodyBytes` 对超表尾的输入本就归顶档，所以
 * `Math.max` 的结果天然不会超过 120ms——不存在"发一个 100MB 帧就换到无限预算"。
 * 另需注意：流式响应侧的两个主要安全类 checker（canary-return-scan、dangerous-command-scan）
 * 都对文本做 4096 字符尾部裁剪，单帧成本与帧大小无关，这条上限对它们只是形式保障。
 * 真正的成本放大面是 tool-call-shape（按 cumulative 字节累积），它另有 256KiB 硬顶。
 */
export function streamBudgetFor(cfg: BudgetOverrides, checkerId: string, unit: ScanUnit): number {
  return budgetFor(cfg, checkerId, Math.max(G1_PER_CHUNK, g3BudgetForBodyBytes(Buffer.byteLength(unit.text, "utf8"))));
}

/** 超时改写形状（单一真相源）：evidence 一并丢弃（有意，R2 T-m3）。 */
export const CHECKER_TIMEOUT_RESULT: CheckerResult = Object.freeze({
  verdict: "error",
  evidence: Object.freeze([]),
  reason: "checker_timeout",
});

/**
 * 超时确认的重试次数（2026-12-02）。
 *
 * 为什么需要重试：超时是**对本次执行的测量**，不是对内容的判定。checker 是纯函数，
 * 同一输入再跑一次必然得到同一结论、只是耗时可能不同；因此"第一次超、重试不超"
 * 只可能是运行时抖动（GC / 调度 / 邻进程抢占），而不是这段内容更危险。
 * whale-sql-audit 实测：canary-return-scan 单帧 p99=0.04ms、max=20.2ms——
 * 尖峰与内容规模无关，纯粹是停顿。拿它当 fail-closed 触发器，等于让机器负载决定
 * "是否判定为危险"。
 *
 * 取值 2 = 首次 + 一次复核：抖动是偶发的，连续两次都超才认为输入本身确实超出预算。
 * 这保住了"真超预算必须按超限处理"的语义（重试会再超），同时把单次尖峰排除在外。
 */
export const TIMEOUT_CONFIRM_ATTEMPTS = 2 as const;

/** 事后谓词：elapsed >= budget 判超（与 bench classifyLatency 的 g3_timeout 同口径）。 */
function budgetExceeded(startedAt: number, budgetMs: number, now: () => number): boolean {
  return now() - startedAt >= budgetMs;
}

/**
 * 可注入的计时源（默认 `performance.now`）。
 *
 * 存在的理由：超时复核的**正确性**（单次尖峰不计、连续超限计）必须能被确定性测试检验。
 * 用真实时钟 + 忙等写测试，在满负载的 CI 上"快"的那一轮也可能超时——那样的测试会
 * 间歇变红，而间歇变红的门禁最后一定被改成空断言（本仓库的既有教训）。
 */
export type Clock = () => number;

const realClock: Clock = () => performance.now();

/**
 * 复核取最严结果——但"最严"的序**不是** simple severity（回应 Delphi R2 AR-01）。
 *
 * 为什么不能 "finding > error > clean" 这种线性序：`error` 的语义是**这次检查没跑完**
 * （`checker_timeout` / `scanner_error`），而 `finding` 的语义是**检查跑完了且发现危险**。
 * 把 error 排在 clean 之上，会在"首轮超时（error）+ 复核 clean"时返回 error——看似
 * fail-closed，实则把一个**没查完**的中间态当成了结论记进 evidence，让下游误以为
 * "已充分检查且判定为异常"。error 不应与 finding 同权参与"最严"。
 *
 * 正确语义：**finding 是唯一的"证据"**，error 与 clean 都是"没有证据"。
 *   - 任一轮 finding      → finding（证据优先，复核不能推翻）
 *   - 否则任一轮 error    → error  （仍未完成 → 保持 fail-closed 的降级/阻断语义）
 *   - 否则                → clean
 * 这样 error 仍按原映射生效（安全类 block、观测类 degraded），但不会被包装成证据。
 */
function strictest(a: CheckerResult, b: CheckerResult): CheckerResult {
  // 按"证据优先"的固定序逐级挑选：finding > error > clean。
  // 写成"候选表 + find"，而不是四条 if——后者每个条件各记一个分支（CCN 5），
  // 而这里要表达的只是"取序最前者"，表本身就是这份优先级的完整清单。
  const PREFERENCE: readonly CheckerResult["verdict"][] = ["finding", "error"];
  const preferred = PREFERENCE.find((v) => a.verdict === v || b.verdict === v);
  if (preferred === undefined) return b;
  return a.verdict === preferred ? a : b;
}

/**
 * 统一的"测一次 → 超阈值才复核"骨架（两条路径共用，避免分支各写一遍）。
 *
 * @param run 执行并返回结果（非流式在闭包里跑 checker；流式只取 result 位）
 * @param onOver 首次判定超阈值时的处置（即复核）
 */
function measureOnce(
  run: () => CheckerResult,
  budgetMs: number,
  clock: Clock,
  onOver: (rerun: () => CheckerResult, first: CheckerResult) => CheckerResult,
): CheckerResult {
  const startedAt = clock();
  const first = run();
  return budgetExceeded(startedAt, budgetMs, clock) ? onOver(run, first) : first;
}

/**
 * 非 stream checker 预算包裹：超时**只在复核后**才改写为 timeout，
 * 且复核结果与首轮取最严者（复核不能推翻已发现的危险）。
 */
export function runWithBudget(fn: NonStreamChecker, unit: ScanUnit, budgetMs: number, clock: Clock = realClock): CheckerResult {
  return measureOnce(() => fn(unit), budgetMs, clock, (rerun, first) => confirmTimeout(rerun, budgetMs, clock, first));
}

/**
 * 超时复核：首轮判超后用同一输入复跑，**在总截止时间内**任一轮完成即采用该轮结果。
 *
 * 抽成函数而非在调用点各写一遍：`runWithBudget` / `runStreamWithBudget` 两条路径
 * 必须用同一套确认语义，否则"请求侧认为抖动、响应侧认为危险"会出现双标准。
 *
 * **新增成本有界（回应 Delphi R3 FC-01）**：复核从**首轮结束时刻**起算，至多再花
 * 一个 `budgetMs`。即本次改动给单帧新增的最坏成本 = 1×budget，而不是让它翻倍到
 * 2×budget——同时真实抖动通常远小于这个额度（p99 0.04ms），复核几乎总能完成。
 *
 * 为什么不把上界定成"首轮起点 + 1.5×budget"：那会让"首轮严重超时"（如 5 倍 budget）
 * 时复核完全不执行，而这恰是最需要确认的情形（超得多，是抖动还是真慢？）。
 * 首轮耗时是既有行为、不受本次改动约束；本次能承诺的只是"我自己新增的成本有界"。
 *
 * @param first 首轮结果（已确认超时）。它**参与比较**而不被直接丢弃：
 *   即便 checker 有状态导致复核返回 clean，首轮的 finding 仍然胜出。
 */
function confirmTimeout(rerun: () => CheckerResult, budgetMs: number, clock: Clock, first: CheckerResult): CheckerResult {
  // 截止时间从**首轮结束**算起：复核这一份新增成本不超过一个预算。
  const deadline = clock() + budgetMs;
  for (let attempt = 1; attempt < TIMEOUT_CONFIRM_ATTEMPTS; attempt += 1) {
    const remaining = deadline - clock();
    // 剩余额度已耗尽：不再复核。这是"确属超限"的另一种形态（两轮合计超出上界）。
    if (remaining <= 0) break;
    const startedAt = clock();
    const retry = rerun();
    if (!budgetExceeded(startedAt, remaining, clock)) return strictest(first, retry);
  }
  // 复核也超时：确属超限。但若首轮（或复核）已经拿到 finding，那个命中必须保留——
  // 超时只说明"没在预算内跑完"，不说明"没发现东西"。
  return strictest(first, CHECKER_TIMEOUT_RESULT);
}

/**
 * stream checker 预算包裹：超时只改写 result 位，回传窗口原样透传（AC-V2a-27④——
 * 改写不吞窗口，网关重组点照常单点推进与保留 extra）。
 *
 * 2026-12-02：与 `runWithBudget` 同样走复核——单次停顿不再直接产出 checker_timeout。
 * 复核用的窗口是首轮的 `returned`（checker 已回传，窗口推进不受影响）。
 * 2026-12-03：与 `runWithBudget` 同样取**最严**结果——复核不能推翻首轮的 finding。
 */
export function runStreamWithBudget(
  fn: StreamChecker,
  window: ScanWindow,
  unit: ScanUnit,
  budgetMs: number,
  clock: Clock = realClock,
): readonly [CheckerResult, ScanWindow] {
  // 回传窗口只取首轮：复核沿用同一 (window, unit)，二次推进会把账本记重。
  // 首轮一定先于 measureOnce 内的超时判定执行，所以 returnedWindow 必然被赋值。
  const returnedWindow = { value: window };
  const result = measureOnce(
    () => {
      const [r, returned] = fn(window, unit);
      returnedWindow.value = returned;
      return r;
    },
    budgetMs,
    clock,
    (rerun, first) => confirmTimeout(rerun, budgetMs, clock, first),
  );
  return [result, returnedWindow.value];
}


