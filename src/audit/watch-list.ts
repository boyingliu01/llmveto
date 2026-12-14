// @no-test-required: 测试在 tests/unit/audit/watch-list.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { existsSync, readFileSync } from "node:fs";

/**
 * 读用户声明的 agent 清单（`~/.config/llmveto/watched.json`）。
 *
 * ## 这个模块不做什么
 *
 * 它**不做绕过检测**。判断"某个 agent 流量没经过网关是被人有意绕过了"
 * 需要可信遥测源（内核审计 / eBPF），而本机没有（实测：无 auditd、无 BPF 挂载点）。
 * 任何基于日志或用户自报的"检测"都可被绕过者规避——那是依赖攻击者配合的假安全。
 *
 * delphi 需求评审三席一致否决了那个定位，本功能因而降级为
 * **配置遗漏可见性**：只回答"你声明在用的 agent 中，哪些没有网关流量"。
 * 典型用例是"忘了接入"或"升级后配置漂移"，不是防恶意绕过。
 *
 * 需要更强能力时的路线见 issue #3（auditd/eBPF 评估）。
 *
 * ## 三种失败都不是 PASS
 *
 * `absent` / `invalid` / `empty` 都是独立状态。把"没检查过"报成 PASS，
 * 是本项目反复出现的缺陷形态（`coverageOf`、`persistState`、Gate 8 的 `reason:""`）。
 */

/** `window_days` 上限。太长会让 `stale` 被当成 `active`。 */
export const WATCH_MAX_WINDOW_DAYS = 90 as const;

/** `window_days` 默认值。 */
export const WATCH_DEFAULT_WINDOW_DAYS = 7 as const;

export type WatchListStatus = "ok" | "absent" | "invalid" | "empty";

export interface WatchList {
  readonly status: WatchListStatus;
  /** 声明的 agent id（去重后保序）。非 ok 时为空数组。 */
  readonly agents: readonly string[];
  readonly windowDays: number;
  readonly error?: string;
}

/** 非 ok 的统一形状：agents 为空，窗口用默认值。 */
function notOk(status: WatchListStatus, error?: string): WatchList {
  return error === undefined ? { status, agents: [], windowDays: WATCH_DEFAULT_WINDOW_DAYS } : { status, agents: [], windowDays: WATCH_DEFAULT_WINDOW_DAYS, error };
}

/** 校验并归一 `window_days`；非法返回错误串。 */
function windowDaysOf(raw: unknown): { readonly days: number } | { readonly error: string } {
  if (raw === undefined) return { days: WATCH_DEFAULT_WINDOW_DAYS };
  const shape = windowDaysShapeProblem(raw);
  if (shape !== null) return { error: shape };
  const n = raw as number;
  if (n < 1 || n > WATCH_MAX_WINDOW_DAYS) {
    return { error: `window_days 必须在 1..${WATCH_MAX_WINDOW_DAYS} 之间，收到 ${n}` };
  }
  return { days: n };
}

/** 形态校验：必须是正整数。范围另判——"类型不对"与"超出范围"是两种不同的用户错误。 */
function windowDaysShapeProblem(raw: unknown): string | null {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return `window_days 必须是整数，收到 ${String(raw)}`;
  return null;
}

/** 校验 `agents` 是字符串数组；非法返回错误串。 */
function agentsOf(raw: unknown): { readonly agents: string[] } | { readonly error: string } {
  if (!Array.isArray(raw)) return { error: "agents 必须是字符串数组" };
  if (!raw.every((a) => typeof a === "string")) return { error: "agents 含非字符串元素" };
  // 去重保序：重复声明没有额外信息，但保留首次出现的顺序便于用户对照
  return { agents: [...new Set(raw as string[])] };
}

/** 解析并校验一份配置文本。 */
/** 解析 JSON 并校验顶层形状（对象 + schema_version）；失败返回错误串。 */
function parseObject(text: string): { readonly obj: Record<string, unknown> } | { readonly error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { error: `JSON 无法解析：${err instanceof Error ? err.message : String(err)}` };
  }
  const shape = shapeProblem(parsed);
  return shape === null ? { obj: parsed as Record<string, unknown> } : { error: shape };
}

/** 两次形状校验合并成一次性检查：非对象、版本不符都是"这份文件不是我们认得的配置"。 */
function shapeProblem(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object") return "配置必须是 JSON 对象";
  const v = (parsed as Record<string, unknown>).schema_version;
  return v === 1 ? null : `不支持的 schema_version: ${String(v)}`;
}

function parse(text: string): WatchList {
  const head = parseObject(text);
  if ("error" in head) return notOk("invalid", head.error);

  const agents = agentsOf(head.obj.agents);
  if ("error" in agents) return notOk("invalid", agents.error);
  if (agents.agents.length === 0) return notOk("empty");

  const days = windowDaysOf(head.obj.window_days);
  if ("error" in days) return notOk("invalid", days.error);
  return { status: "ok", agents: agents.agents, windowDays: days.days };
}

/**
 * 加载监看清单。
 *
 * @param path 配置文件路径
 */
export function loadWatchList(path: string): WatchList {
  if (!existsSync(path)) return notOk("absent");
  try {
    return parse(readFileSync(path, "utf8"));
  } catch (err) {
    return notOk("invalid", `无法读取：${err instanceof Error ? err.message : String(err)}`);
  }
}
