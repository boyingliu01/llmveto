// @no-test-required: 测试在 tests/unit/gateway/diagnostic-path.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
/**
 * json_path 映射（REQ-DIAG-003）：只对 scan_index = 0 的原始 rawText 定义。
 *
 * 对 `JSON.parse(rawText)` 的树按确定性顺序遍历**字符串值**，返回首个内容包含
 * 命中串的值的路径；不做 token 化 offset 映射（设计 §10.2）。未完成判定时返回
 * `SKIPPED_*` 哨兵，与「完整遍历且无匹配」的 `null` 区分开。
 */
export type JsonPath =
  | string
  | null
  | "SKIPPED_SIZE_LIMIT"
  | "SKIPPED_PARSE"
  | "SKIPPED_BUDGET"
  | "SKIPPED_DEPTH"
  | "SKIPPED_PATH_LEN";

const MAX_BYTES = 2_000_000;
const MAX_NODES = 10_000;
const MAX_DEPTH = 32;
const MAX_PATH_LEN = 256;

type PathStep = { readonly kind: "key"; readonly key: string } | { readonly kind: "index"; readonly index: number };

type VisitOutcome =
  | { readonly kind: "found"; readonly steps: readonly PathStep[] }
  | { readonly kind: "notfound" }
  | { readonly kind: "skipped"; readonly reason: "SKIPPED_BUDGET" | "SKIPPED_DEPTH" | "SKIPPED_PATH_LEN" };

interface SearchState {
  nodes: number;
}

/** 命中串在 rawText 中的路径；`scanIndex !== 0` 恒为 null（不映射、不报哨兵）。 */
export function mapJsonPath(rawText: string, hit: string, scanIndex: number): JsonPath {
  if (scanIndex !== 0) return null;
  if (Buffer.byteLength(rawText, "utf8") > MAX_BYTES) return "SKIPPED_SIZE_LIMIT";
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return "SKIPPED_PARSE";
  }
  const outcome = search(parsed, hit);
  if (outcome.kind === "found") return renderPath(outcome.steps, hit);
  if (outcome.kind === "skipped") return outcome.reason;
  return null;
}

function search(root: unknown, hit: string): VisitOutcome {
  const state: SearchState = { nodes: 0 };
  return visit(root, hit, 0, "", [], state);
}

/** 访问一个值：字符串值参与匹配；容器按确定性顺序下钻；标量不匹配。 */
function visit(value: unknown, hit: string, depth: number, path: string, steps: readonly PathStep[], state: SearchState): VisitOutcome {
  state.nodes += 1;
  if (typeof value === "string") return value.includes(hit) ? { kind: "found", steps } : { kind: "notfound" };
  if (Array.isArray(value)) return visitArray(value, hit, depth, path, steps, state);
  if (typeof value === "object" && value !== null) {
    return visitObject(value as Record<string, unknown>, hit, depth, path, steps, state);
  }
  return { kind: "notfound" };
}

/** 对象子项按 `Object.keys().sort()` 升序；键名不参与匹配。 */
function visitObject(obj: Record<string, unknown>, hit: string, depth: number, path: string, steps: readonly PathStep[], state: SearchState): VisitOutcome {
  for (const key of Object.keys(obj).sort()) {
    const step: PathStep = { kind: "key", key };
    const childPath = path + formatKeySegment(key, path === "");
    const outcome = descend(obj[key], step, childPath, hit, depth, steps, state);
    if (outcome.kind !== "notfound") return outcome;
  }
  return { kind: "notfound" };
}

/** 数组元素按数值索引升序（不复用 `Object.keys().sort()`）。 */
function visitArray(items: readonly unknown[], hit: string, depth: number, path: string, steps: readonly PathStep[], state: SearchState): VisitOutcome {
  for (let index = 0; index < items.length; index += 1) {
    const step: PathStep = { kind: "index", index };
    const outcome = descend(items[index], step, `${path}[${index}]`, hit, depth, steps, state);
    if (outcome.kind !== "notfound") return outcome;
  }
  return { kind: "notfound" };
}

/** 下钻前依次检查 BUDGET → DEPTH → PATH_LEN（AC-DIAG-003m 的优先级）。 */
function descend(value: unknown, step: PathStep, childPath: string, hit: string, depth: number, steps: readonly PathStep[], state: SearchState): VisitOutcome {
  if (state.nodes >= MAX_NODES) return { kind: "skipped", reason: "SKIPPED_BUDGET" };
  if (depth + 1 > MAX_DEPTH) return { kind: "skipped", reason: "SKIPPED_DEPTH" };
  if (codePointLength(childPath) > MAX_PATH_LEN) return { kind: "skipped", reason: "SKIPPED_PATH_LEN" };
  return visit(value, hit, depth + 1, childPath, [...steps, step], state);
}

/** 序列化路径；含命中串的祖先键段整体替换为 `["<redacted>"]`（保留位置）。 */
function renderPath(steps: readonly PathStep[], hit: string): string {
  let path = "";
  for (const step of steps) {
    path += step.kind === "index" ? `[${step.index}]` : redactKeySegment(step.key, hit, path);
  }
  return path.includes(hit) ? '["<redacted>"]' : path;
}

/**
 * 键段渲染：含命中串的整段脱敏。兜底在 renderPath 末尾：相邻未命中键段拼起来仍可能
 * 复现命中串（如 hit="a.b"、路径 `a.b`），那时整条路径退化为 `["<redacted>"]`，
 * 保证记录里绝不出现完整命中串（AC-DIAG-003n 的"无部分替换"在整条路径上也成立）。
 */
function redactKeySegment(key: string, hit: string, path: string): string {
  return key.includes(hit) ? '["<redacted>"]' : formatKeySegment(key, path === "");
}

/** 标识符键用 `.key`（首段无点），其余用 `["..."]`（JSON 引号形式）。 */
function formatKeySegment(key: string, isRoot: boolean): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return isRoot ? key : `.${key}`;
  return `[${JSON.stringify(key)}]`;
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}
