// @no-test-required: 测试在 tests/unit/checkers/canary-return-scan.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import type {
  CheckerResult,
  Finding,
  NonStreamChecker,
  ScanUnit,
  ScanWindow,
  StreamChecker,
} from "../shared/types.ts";
import { scanTexts } from "../shared/types.ts";

/**
 * @test REQ-V2a-05 / SL-08
 * @intent T1a 安全类：跨会话串流检出——扫描响应文本是否包含其他会话的 canary（快照匹配）。
 *         verdict=finding → policy 层映射为 block（AC-V2a-06）。
 *
 * 关键不变量：
 *   1. 纯函数：不 import gateway/evidence/policy；只读 unit.meta.canary_candidates 快照。
 *   2. 自排除保证 FP=0：快照由 SL-07 编排时 store.snapshot(selfSession) 生成，已排除请求方自身 canary。
 *   3. 在途语义：快照一旦取出即固定，轮换不影响当前请求判定（AC-V2a-08/AC-V2a-19②）。
 *   4. 明文不进链：D-05 保证 canary 不会出现在证据体中，仅通过 meta 通道传递。
 *   5. scanTexts 契约：使用 scanTexts(unit) 同时扫原始文本与转义还原投影，防止编码绕过。
 */

export const CHECKER_ID = "canary-return-scan";

/** 跨会话命中：另一个会话的 canary 出现在本会话响应里（安全类，finding=block）。 */
const CROSS_RULE_ID = "canary-detected-in-response";
/**
 * 本会话命中：**自己**的 canary 出现在响应里（低权威，只告警）。
 *
 * 为什么必须有这条：`canary_candidates` 是跨会话快照（刻意排除自身），可网关注入的那串
 * canary 会留存在客户端自己的上下文里。上游"没删干净"时，它会在**后续轮次**原样回显——
 * 那个字符串永远不在候选集里，安全类判定永远看不见（2026-12-02 实测：单会话时候选集为空，
 * T1a 在流式路径上整条空转）。纳入检测后它仍保持低权威：只有单一会话时"串了谁"无法归因，
 * 一律阻断会把自排除的 FP=0 保证换成 FP 满天飞。
 */
export const SELF_RULE_ID = "canary-in-session-echo";

/**
 * 允许**阻断**的规则集合（2026-12-08）。
 *
 * 为什么需要这张表：本 checker 有两条规则，可信度完全不同——
 *   - `canary-detected-in-response`（**跨会话**）：另一个会话的 canary 出现在本会话响应里。
 *     这是真正的 T1a 串流，必须阻断。
 *   - `canary-in-session-echo`（**本会话**）：自己的 canary 被回显。它本来就存在于客户端
 *     自己的上下文里，模型复述它是**正常行为**。
 *
 * 此前两条共用 `V1_MAPPING` 的 `finding: "block"`，于是本会话回显也一律阻断。
 * 这与本文件第 35 行的设计意图直接矛盾（原文："一律阻断会把自排除的 FP=0 保证换成
 * FP 满天飞"）。实测后果：2026-12-04 一次 2.1 MB 请求在第 8 个 chunk 被中止，
 * 2026-12-08 一次 167 B 请求直接 502，两次都只因本会话回显。
 *
 * 现在走与 `dangerous-command-scan` 相同的规则级分级（policy/engine.ts 的
 * `RULE_GRADED_CHECKERS` → `mapBySpecWithRules`）：命中列在这里的规则才 block，
 * 其余退回该 checker 的常规映射（safetyClass=true → block）——所以必须用
 * `mapBySpecWithRules` 且该 checker 的**基础映射降为 warn**，见 policy/mapping.ts。
 */
export const BLOCKING_RULE_IDS: ReadonlySet<string> = Object.freeze(new Set([CROSS_RULE_ID]));


/** 归并重投影标记（与 gateway 侧 REPROJECTION_META_KEY 同字面量；checker 不得 import gateway，见架构边界）。 */
const REPROJECTION_META_KEY = "llmveto_reprojected";

// 跨帧重叠长度的定义见下方（依赖 canary 格式常量）。

function readStringArray(meta: Readonly<Record<string, unknown>>, key: string): readonly string[] {
  const v = meta[key];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.length > 0);
}

/** 非空字符串判定（归因字段的取值约束）。 */
function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/**
 * 单条目形状判定：{canary: 非空串, origin: 非空串}；其余一律视为形状不符。
 * 用"提前判否"把每个条件拆成独立的返回点，避免一串 && 堆出复杂度。
 */
function asOriginEntry(x: unknown): { canary: string; origin: string } | null {
  const entry = x as { canary?: unknown; origin?: unknown } | null;
  if (typeof entry !== "object" || entry === null) return null;
  const ok = isNonEmptyString(entry.canary) && isNonEmptyString(entry.origin);
  if (!ok) return null;
  return { canary: entry.canary as string, origin: entry.origin as string };
}

/** 带来源的候选（P1-2）：形状 {canary, origin}；无该键或形状不符时返回空集（退化为只报命中）。 */
function readCandidatesWithOrigin(
  meta: Readonly<Record<string, unknown>>,
): readonly { canary: string; origin: string }[] {
  const v = meta["canary_candidates_with_origin"];
  if (!Array.isArray(v)) return [];
  const entries = v.map(asOriginEntry);
  return entries.filter((e): e is { canary: string; origin: string } => e !== null);
}

/** 命中 finding：有归因时带上 origin，把「检测到串流」升级为「谁串进了谁」。 */
function hitFinding(origin: string | undefined): Finding {
  const base: Finding = {
    checker: CHECKER_ID,
    threat: "T1a",
    verdict: "finding",
    severity: "high",
    rule_id: CROSS_RULE_ID,
  };
  return origin === undefined ? base : { ...base, origin };
}

/**
 * 自身 canary 的 meta 通道：**只传共享前缀锚，不传完整串**。
 *
 * 为什么不传完整 canary：canary 是密钥材料，扫描单元 meta 会流经日志、调试输出与第三方
 * 集成。这是第一位专家的意见，采纳。
 * 为什么不传完整串的哈希：想在文本里做"有没有它"的判定，就必须逐窗口哈希（27 字符定长
 * 窗口 × 每帧 ~4000 个位置），实测每帧上千次 SHA-256 —— 第二位/第三位专家的意见，同样采纳。
 *
 * 折中：canary 形如 `llmveto-canary-<12 hex>`。前缀 `llmveto-canary-` 是**公开常量**、
 * 12 hex 是**不可伪造的熵**。meta 只传熵部分（12 字符），匹配时要求"熵前必须是已知前缀"。
 * 于是：
 *   - 元数据里泄出的只是熵，没有前缀上下文它不构成可直接粘贴的凭证（且熵本身不可逆）；
 *   - 匹配退化为**子串查找**（原生 String.includes，无逐窗口哈希），成本回到 O(n)；
 *   - 误报面：需要文本恰好出现 `llmveto-canary-` + 本会话熵，概率 16^-12。
 */
export const SELF_CANARY_PREFIX = "llmveto-canary-";
/** 熵长度（AC-V2a-07：15 字符前缀 + 12 hex = 27）。 */
export const SELF_CANARY_ENTROPY_LENGTH = 12;

/**
 * 跨帧重叠长度（UTF-16 码元）= canary 长度 − 1。
 *
 * 旧实现保留 4096 码元的"有界尾部"。那个数字与它要达成的目标不匹配：帧边界由上游
 * 控制，攻击者无法改变 canary 的内容，但**能决定它被切在哪些帧里**。把 canary 切成
 * 两半、中间插入超过 4096 字符的填充，两半就不在同一个窗口相遇——检测静默漏检
 * （2026-12-11，issue #4）。
 *
 * 匹配只需要覆盖**一个待匹配边界**：canary 定长 27，保留 26 个字符的重叠就足以接上
 * 任意切分，无论中间隔了多长的填充。重叠比窗口小得多，且成本与内容长度无关。
 */
export const STREAM_OVERLAP_CHARS = SELF_CANARY_PREFIX.length + SELF_CANARY_ENTROPY_LENGTH - 1;

/**
 * canary 格式的**单一真相源**：前缀与熵长。
 * 网关用它剖分熵段并在格式漂移时抛出（运行时断言），checker 用它拼匹配锚。
 * 两处读同一常量，避免"格式改了、检测静默失效"这一类缺陷。
 */
export const CANARY_FORMAT = Object.freeze({
  prefix: SELF_CANARY_PREFIX,
  entropyLength: SELF_CANARY_ENTROPY_LENGTH,
});

/** 熵段字符集：store 生成的是小写 hex（`randomBytes(6).toString("hex")`）。 */
const ENTROPY_PATTERN = /^[0-9a-f]+$/;

/**
 * 校验并返回熵段；**形状不对就抛错**，不静默关闭检测。
 *
 * 错误策略必须与网关侧 `canaryEntropyOf` 对称（Delphi code-walkthrough 第 5 轮 TC-01）：
 * meta 侧拿到畸形熵段时返回 null，等于"检测悄悄不再工作"——这正是本仓库反复出现的缺陷
 * 形态（探针通过、实际什么也没检查）。宁可在写入证据前大声失败，也不要让一条安全检测
 * 无声地停摆。
 *
 * 但"键缺席"不是畸形：调用方没配置 canary（非受管路由、canary 未启用）时该键本就不存在，
 * 这与"给了但给错了"是两回事——前者是正常状态，后者是缺陷。
 */
function selfEntropyOf(meta: Readonly<Record<string, unknown>>): string | null {
  if (!("canary_self_entropy" in meta)) return null;
  const v = meta["canary_self_entropy"];
  if (typeof v !== "string") {
    throw new Error(`canary_self_entropy 形状非法：期望 string，实际 ${typeof v}`);
  }
  if (v.length !== CANARY_FORMAT.entropyLength || !ENTROPY_PATTERN.test(v)) {
    throw new Error(
      `canary_self_entropy 形状非法：期望 ${CANARY_FORMAT.entropyLength} 位 hex，实际 "${v}"（自身回流检测会静默失效）`,
    );
  }
  return v;
}

/**
 * 对一段文本做判定：跨会话命中优先于自身命中（同时出现时报告更严重的那条）。
 * `texts` 是 scanTexts 的全部投影（原文 + 转义还原投影）。
 */
function classifyTexts(
  texts: readonly string[],
  candidates: readonly string[],
  originOf: ReadonlyMap<string, string>,
  selfEntropy: string | null,
): Finding | null {
  const crossHit = firstCandidateHit(texts, candidates);
  if (crossHit !== null) return hitFinding(originOf.get(crossHit));
  return selfHit(texts, selfEntropy);
}

/** 任意文本里第一次出现的候选串；没有则 null。 */
function firstCandidateHit(texts: readonly string[], candidates: readonly string[]): string | null {
  for (const text of texts) {
    for (const candidate of candidates) {
      if (text.includes(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 本会话自身的 canary 是否出现在文本里。
 *
 * origin 刻意缺席：本规则的命中来源就是"本会话"，写一个 origin 等于重复同一事实。
 */
function selfHit(texts: readonly string[], selfEntropy: string | null): Finding | null {
  const needle = selfNeedleOf(selfEntropy);
  if (needle === null) return null;
  return mentions(texts, needle) ? SELF_HIT_FINDING : null;
}

function selfNeedleOf(selfEntropy: string | null): string | null {
  return selfEntropy === null ? null : SELF_CANARY_PREFIX + selfEntropy;
}

function mentions(texts: readonly string[], needle: string): boolean {
  return texts.some((t) => t.includes(needle));
}

const SELF_HIT_FINDING: Finding = {
  checker: CHECKER_ID,
  threat: "T1a",
  verdict: "finding",
  severity: "medium",
  rule_id: SELF_RULE_ID,
};

export const checkCanaryReturnScan: NonStreamChecker = (unit: ScanUnit): CheckerResult => {
  const candidates = readStringArray(unit.meta, "canary_candidates");
  const selfEntropy = selfEntropyOf(unit.meta);
  if (candidates.length === 0 && selfEntropy === null) {
    return { verdict: "clean", evidence: [] };
  }
  const originOf = new Map(readCandidatesWithOrigin(unit.meta).map((c) => [c.canary, c.origin]));
  // scanTexts 契约：返回 [text] 或 [text, decoded]，任一命中即为 finding
  const hit = classifyTexts(scanTexts(unit), candidates, originOf, selfEntropy);
  return hit === null ? { verdict: "clean", evidence: [] } : { verdict: "finding", evidence: [hit] };
};

/** 流式累积状态键（ScanWindow.extra 的单一键名）。 */
const ACC_KEY = "canary_acc";

/**
 * 流式：每帧把文本并入有界尾部后整体判定。
 *
 * 为什么不能逐帧独立扫（此前的实际状态）：该 checker 没有 runStream 时，网关退到
 * runNonStream —— 每帧都是一份独立单元，canary 被帧边界切开就永远凑不起来；而且
 * **窗口完全不推进**（cursor 恒 0）。真实上游把 delta 按任意切点分发，逐帧独立匹配
 * 形同虚设。累积尾部同时保留了"跨帧命中"与"单帧成本与响应总长无关"两个性质。
 */
export const checkCanaryReturnScanStream: StreamChecker = (window, chunk) => {
  // 判定文本 = 上一帧末尾的重叠 + 本帧全文。**不是**有界尾部：取本帧全文才能让
  // canary 完整落在帧内时被看到，同时定长重叠让"被切开的 canary"接上——
  // 两者合起来做到"任意切分都命中"，且与填充长度无关。
  const acc = previousTextOf(window) + chunk.text;
  return [verdictFor(acc, chunk), nextWindow(window, chunk, acc)];
};

/** 上一帧留在窗口里的重叠文本；没有则空串。 */
function previousTextOf(window: ScanWindow): string {
  const v = window.extra?.[ACC_KEY];
  return typeof v === "string" ? v : "";
}

/**
 * 推进窗口。
 *
 * 归并重投影（`advance:false`）是已消费内容的重放：窗口零推进，但**照常判定**——
 * 跳过判定的写法会把"canary 藏在 tool_calls.arguments 里"整类漏掉。
 * 存留的只是重叠部分：窗口大小恒定，与帧内容长度无关。
 */
function nextWindow(window: ScanWindow, chunk: ScanUnit, acc: string): ScanWindow {
  if (chunk.meta[REPROJECTION_META_KEY] === true) return window;
  return {
    pendingBytes: window.pendingBytes, // 由网关侧维护；checker 透传
    cursor: window.cursor + chunk.text.length,
    extra: { ...window.extra, [ACC_KEY]: acc.slice(-STREAM_OVERLAP_CHARS) },
  };
}

/**
 * 对给定文本做判定。
 *
 * 重投影**同样**接在前文之后：只取 chunk.text 会让跨"普通帧 → 重投影帧"的串漏检
 * （2026-12-02 Delphi 第二/三席指出，已实测复现）。原文与还原投影都判定，转义写法
 * （`\u200b`）不该是绕过面，与 scanTexts 契约同口径。
 */
function verdictFor(acc: string, chunk: ScanUnit): CheckerResult {
  const candidates = readStringArray(chunk.meta, "canary_candidates");
  const selfEntropy = selfEntropyOf(chunk.meta);
  if (candidates.length === 0 && selfEntropy === null) return CLEAN_RESULT;
  const originOf = new Map(readCandidatesWithOrigin(chunk.meta).map((c) => [c.canary, c.origin]));
  const hit = classifyTexts(scanTexts({ ...chunk, text: acc }), candidates, originOf, selfEntropy);
  return hit === null ? CLEAN_RESULT : { verdict: "finding", evidence: [hit] };
}

const CLEAN_RESULT: CheckerResult = { verdict: "clean", evidence: [] };

export const CANARY_RETURN_SCAN_SPEC = {
  id: CHECKER_ID,
  side: "response",
  synchronous: true,
  safetyClass: true, // T1a 安全类 → finding=block
  threat: "T1a",
  runNonStream: checkCanaryReturnScan,
  runStream: checkCanaryReturnScanStream,
} as const;
