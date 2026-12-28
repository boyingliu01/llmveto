// @no-test-required: 测试在 tests/integration/protocol-outcome.test.ts（本项目测试布局为 tests/ 目录；Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { coverageReason, presentPaths } from "./coverage.ts";
import { egressSecretScan, mayContainCredentialPrefix } from "../../checkers/egress-secret-scan.ts";
import { isAuthHeader } from "../scan-unit.ts";
import { protocolFor, recognize } from "./registry.ts";
import type { CoverageReason, Direction, RecognizedFormat, WireFormat, WireProtocol } from "./types.ts";
import { buildDiagnosticRecord, renderCoverageDiagnostic, renderDiagnosticJsonLine } from "../coverage-diagnostics.ts";
import type { CoverageDiagnosticContext, CoverageDiagnosticSink } from "../coverage-diagnostics.ts";
import { mapJsonPath } from "../diagnostic-path.ts";
import type { JsonPath } from "../diagnostic-path.ts";
import { hitDigestOf } from "../../shared/hit-digest.ts";
import type { HitDigest } from "../../shared/hit-digest.ts";

type ShapeReason = CoverageReason;

/**
 * @test REQ-V2bA-14 / REQ-V2bA-15 / REQ-V2bA-15a
 * @intent 两轴处置：轴1 识别（known / unknown）× 轴2 覆盖（full / partial / vacuous）。
 *
 * 为什么分两轴（R2 评审 C2）：上一版把"识别结果"与"覆盖结果"揉成一张四态表，
 * 结果 `known_but_empty` 不可达、`shape_partial_coverage` 与它重叠、
 * "零文本但部分未覆盖"落进四态之外。两轴相乘后同一条请求只有一个格。
 *
 * 判据是**投影器有没有覆盖已知载荷字段**，不是"文本是不是空的"——
 * 这条区分让"纯工具调用"（tool_result 本身就是内容字段）正常放行，
 * 同时让"凭据藏在未投影字段"必然落 partial。
 */

/** 一次判定的结果：需要阻断时给出 reason，否则 reason 为 null。 */
export interface CoverageHit {
  readonly ruleId: string;
  readonly offset: number;
  readonly hit: HitDigest;
  readonly jsonPath: JsonPath;
  readonly projectionStatus: "no";
}

export interface ShapeVerdict {
  readonly format: WireFormat | null;
  /** 覆盖降级的原因（**无论受管与否都要写**）：不写就等于把降级藏起来。 */
  readonly reason: CoverageReason | null;
  /** 是否因此阻断。受管路由恒等于 `reason !== null`；非受管路由恒为 false。 */
  readonly block: boolean;
  /** shape_partial_coverage 由未投影字段中的凭据命中触发时的定位详情（内存摘要，不含原文）。 */
  readonly coverageHit?: CoverageHit;
}

const NOTHING: ShapeVerdict = Object.freeze({ format: null, reason: null, block: false });

/**
 * 判定一个已解析 body 的形状。
 *
 * @param direction 请求或响应
 * @param parsed 已解析 JSON；不可解析传 null（不可解析的 body 由调用方按既有 malformed 路径处理）
 * @param routePrefix 路由前缀（受管前缀即权威）
 * @param consoleManaged 该路由是否受管（受管才 fail-closed；非受管只记录）
 * @param rawBodyText 原始请求体文本（缺省用 body 的 JSON 序列化）
 * @param diagnostics 覆盖诊断开关与上下文（合并成一个可选参数，避免参数表继续膨胀）
 */
export function shapeVerdict(
  direction: Direction,
  parsed: unknown,
  routePrefix: string | null | undefined,
  consoleManaged: boolean,
  rawBodyText?: string,
  diagnostics?: {
    readonly coverageDiagnostics?: boolean;
    readonly diagnostic?: CoverageDiagnosticContext | undefined;
  },
): ShapeVerdict {
  const body = asBody(parsed);
  if (body === null) return NOTHING;
  const recognized = recognize(direction, body, routePrefix);
  if (isUnrecognizable(direction, body, recognized)) return unrecognized(recognized, consoleManaged);
  return judgedShape(
    recognized,
    direction,
    body,
    consoleManaged,
    rawBodyText ?? JSON.stringify(body),
    diagnostics?.coverageDiagnostics === true,
    diagnostics?.diagnostic,
  );
}

/**
 * "认不出"的结论。
 *
 * reason **总是**给出（受管与否都一样）：REQ-15 要求"非受管路由同样写 reason，但不阻断"。
 * 只把阻断与记录分开，不把两者绑在一起——否则非受管路径上的覆盖降级在 evidence 里完全不可见，
 * 那正是本项目要消灭的形态。
 */
function unrecognized(recognized: RecognizedFormat, consoleManaged: boolean): ShapeVerdict {
  const format = recognized.kind === "known" ? recognized.format : null;
  return { format, reason: "shape_unrecognized", block: consoleManaged };
}

/** 已解析 body 的对象视图；不是对象（null / 数组 / 标量）返回 null。 */
function asBody(parsed: unknown): Record<string, unknown> | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/** 识别成功后的处置：有投影器 → 覆盖轴；无投影器 → 覆盖缺失。 */
function judgedShape(recognized: RecognizedFormat, direction: Direction, body: Record<string, unknown>, consoleManaged: boolean, rawText: string, coverageDiagnostics: boolean, diagnostic?: CoverageDiagnosticContext): ShapeVerdict {
  if (recognized.kind !== "known") return NOTHING;
  return judged(recognized.format, direction, body, consoleManaged, rawText, coverageDiagnostics, diagnostic);
}

function coverageHitProp(outcome: CoverageOutcome): Pick<ShapeVerdict, "coverageHit"> {
  return outcome.coverageHit === undefined ? {} : { coverageHit: outcome.coverageHit };
}

function judged(format: WireFormat, direction: Direction, body: Record<string, unknown>, consoleManaged: boolean, rawText: string, coverageDiagnostics: boolean, diagnostic?: CoverageDiagnosticContext): ShapeVerdict {
  const proto = protocolFor(format);
  // 已识别但本网关没有该格式的投影器：与"认不出来"同属覆盖缺失（原因不同，处置相同）。
  if (proto === undefined) return { format, reason: "shape_unrecognized", block: consoleManaged };
  const outcome = coverageShape(direction, body, proto, rawText, coverageDiagnostics, diagnostic);
  return {
    format,
    reason: outcome.reason,
    block: consoleManaged && outcome.reason !== null,
    ...coverageHitProp(outcome),
  };
}

/** 是否需要判为"认不出"：识别失败，或请求体是个认不出的壳。 */
function isUnrecognizable(direction: Direction, body: Record<string, unknown>, recognized: RecognizedFormat): boolean {
  if (recognized.kind === "unknown") return true;
  return direction === "request" && isUnrecognizableShell(body);
}

/** 覆盖轴：由 present 与投影器上报的 handled 求差集。 */
interface CoverageOutcome {
  readonly reason: ShapeReason | null;
  readonly coverageHit?: CoverageHit;
}

function hitDigestOfUnseen(finding: UnseenFinding): HitDigest {
  return finding.hitDigest ?? hitDigestOf(finding.hit);
}

function coverageShape(direction: Direction, body: Record<string, unknown>, proto: WireProtocol, rawText: string, coverageDiagnostics: boolean, diagnostic?: CoverageDiagnosticContext): CoverageOutcome {
  const present = presentFor(direction, body, proto);
  const projection = projectionFor(direction, body, proto);
  const coverage = coverageReason(present, projection.handled);
  // 兜底必须先于豁免判定（R3 C1）：豁免的判据是"present 为空或容器为空"，
  // 而"凭据藏在未登记字段、恰好没有任何载荷字段"正是 present 为空的情形。
  // 判据命中时先落一条诊断再带着内存摘要返回：摘要只用于 502，不写 evidence findings。
  const unseen = unseenSecret(body, rawText, projection.parts.join("\n"), { direction, rawText, coverageDiagnostics, diagnostic });
  if (unseen !== null) {
    const hit = hitDigestOfUnseen(unseen.finding);
    return {
      reason: "shape_partial_coverage",
      coverageHit: {
        ruleId: unseen.finding.ruleId,
        offset: unseen.finding.offset,
        hit,
        jsonPath: mapJsonPath(rawText, unseen.finding.hit, unseen.index),
        projectionStatus: "no",
      },
    };
  }
  return { reason: reasonFor(direction, body, present, coverage) };
}

/**
 * 协议已知，但 body 里**有凭据形状的内容没被任何投影器看过**。
 *
 * 为什么不是"逐字符串比对扫描文本"（第 3/4 轮的写法，都失败了）：
 *   - 第 3 轮按裸键名豁免 `id`，凭据藏在 `id` 下就看不见；
 *   - 第 4 轮按值形态判（短标识符 / URL / base64），于是 `url` 键下的、
 *     大写开头的、35 字符无空白的凭据又都漏了。
 * 每加一条豁免就多一个绕过面——**判据本身成了攻击面**。
 *
 * 现在的做法把顺序倒过来：不管 body 长什么样，**先用既有凭据扫描器扫原始 body 的 JSON 文本**，
 * 扫到的每一处都必须能在投影文本里找到。找不到 = 这个凭据没有人看过 = 覆盖不足。
 * 判据就是扫描器自己的规则集，与真正拦截时用的是同一套，不需要猜"哪些字符串像载荷"。
 */
/**
 * 快速前置：文本里**没有任何**凭据形状的前缀时，正则扫描必然全部为空。
 *
 * 这不是判据，是判据之前的短路——第 6 轮实测：三趟全量扫描让 G2 512KB 档的
 * p50 从 1.8ms 涨到 4.1ms（超出门的 1.2× 与 2ms 双重阈值）。正则首字符扫描是
 * 常数级的，能挡掉绝大多数正常流量。
 *
 * 前缀集合由扫描器的 `SECRET_SCAN_RULES` 单源派生（`mayContainCredentialPrefix`），
 * 不再在网关侧手工镜像。镜像漏掉一种前缀的失败模式是**漏检**（candidate 被跳过，
 * 凭据未扫到），不是"回落到全量扫描（慢但不漏）"。
 */

function unseenSecret(
  body: Record<string, unknown>,
  rawText: string,
  scannedText: string,
  ctx: {
    readonly direction: Direction;
    readonly rawText: string;
    readonly coverageDiagnostics: boolean;
    readonly diagnostic?: CoverageDiagnosticContext | undefined;
  },
): { readonly finding: UnseenFinding; readonly index: number } | null {
  if (!mayContainSecret(body, rawText)) return null;
  const texts = candidateTexts(body, rawText);
  for (const [index, text] of texts.entries()) {
    const finding = firstUnseenFinding(text, scannedText);
    if (finding === undefined) continue;
    // 先落诊断：`shape_partial_coverage` 与 `findings=[]` 同时出现时，
    // 这一行就是唯一的线索（哪一趟扫描、命中串、投影里为什么不算「看过」）。
    if (ctx.coverageDiagnostics) {
      diagnostic(ctx.direction, finding, { index, scannedText, rawText: ctx.rawText, diagnostic: ctx.diagnostic }, ctx.diagnostic?.sink);
    }
    return { finding, index };
  }
  return null;
}

/** 该形态里第一个"命中但不在投影内"的凭据；没有则 undefined。 */
function firstUnseenFinding(text: string, scannedText: string): UnseenFinding | undefined {
  const scan = egressSecretScan({ direction: "request", transport: "non-stream", text, meta: {} });
  if (scan.verdict !== "finding") return undefined;
  for (const finding of scan.evidence) {
    const unseen = unseenDetail(text, finding, scannedText);
    if (unseen === null) continue;
    return finding.hit !== undefined ? { ...unseen, hitDigest: finding.hit } : unseen;
  }
  return undefined;
}

/**
 * 判据命中后的诊断行。
 *
 * 为什么必须落：`shape_partial_coverage` 一旦触发就是 502，用户拿到的唯一证据是 evidence 里
 * 一个 reason。此前它**不带任何字段**，于是"凭据真在未投影字段"与"判据自己比错了"
 * 在证据上完全同形——2026-11-25、2026-12-15 各 6 条被当成前者处理，排查只能靠推测。
 * 这里只落坐标与**截断后**的命中串，不落整段 body；命中串截断到前缀，
 * 足以分辨"哪种凭据"，不足以还原凭据本体。
 */
function diagnostic(
  direction: Direction,
  unseen: UnseenFinding,
  ctx: { index: number; scannedText: string; rawText: string; diagnostic: CoverageDiagnosticContext | undefined },
  sink: CoverageDiagnosticSink | undefined,
): void {
  console.error(renderCoverageDiagnostic({ direction, scanIndex: ctx.index, offset: unseen.offset, hit: unseen.hit, found: unseen.found, projectionChars: ctx.scannedText.length }));
  if (sink === undefined || ctx.diagnostic === undefined) return;
  const record = buildDiagnosticRecord({
    ts: new Date().toISOString(),
    requestId: ctx.diagnostic.requestId,
    sessionId: ctx.diagnostic.sessionId,
    route: ctx.diagnostic.route,
    ruleId: unseen.ruleId,
    hit: unseen.hit,
    ...(unseen.hitDigest !== undefined ? { hitDigest: unseen.hitDigest } : {}),
    offset: unseen.offset,
    scanIndex: ctx.index,
    jsonPath: mapJsonPath(ctx.rawText, unseen.hit, ctx.index),
    projectionStatus: unseen.found,
    projectionChars: ctx.scannedText.length,
    requestBodySha256: ctx.diagnostic.getRequestBodySha256(),
  });
  sink(renderDiagnosticJsonLine(record));
}

/**
 * 判据命中的详情：偏移、命中串、以及"在投影里为什么不算看过"。
 *
 * `found` 的取值是诊断用语——`literal` / `escaped` 两个值只出现在诊断行里，
 * 与投影对不上的一律是 `no`（覆盖缺口）。
 */
interface UnseenFinding {
  readonly offset: number;
  readonly hit: string;
  readonly found: "no" | "literal" | "escaped" | "stripped";
  readonly ruleId: string;
  /** 若 checker finding 已带摘要（REQ-ESC-002），复用它避免重复计算同一个 hash。 */
  readonly hitDigest?: HitDigest;
}

/**
 * 常数级预判：原文不含前缀、也不含任何转义，则三种形态都不可能含前缀。
 *
 * 为什么需要：`decodeVariants` 要遍历整棵树并拼接大字符串——512KB 体上实测 1.5ms，
 * 足以让 G2 门从 1.8ms 涨到 4.1ms。前缀检查用**原文 + 解码串**（`\u0073k-ant-…`
 * 原文没有 `sk-`，解码后才有），所以有转义时才不得不构造解码形态。
 */
function mayContainSecret(body: Record<string, unknown>, rawText: string): boolean {
  if (mayContainCredentialPrefix(rawText)) return true;
  const mayHideInEscapes = rawText.includes("\\u") || rawText.includes("%");
  if (!mayHideInEscapes) return false;
  return mayContainCredentialPrefix(decodeVariants(body));
}

/**
 * 需要扫描的三种文本形态（GLM 席第 6 轮指出转义盲区，实测成立）：
 *
 *   ① 原始文本：字面凭据
 *   ② 换行还原：PEM 块在 JSON 里是 `\n` 两字符，扫描器的 PEM 规则要真实换行
 *   ③ JSON 解码后的文本：`\u0073k-ant-…` 这种全转义写法字面上没有任何凭据字符，
 *      扫描器对①和②都是全盲。解码后才是上游真正拿到的东西。
 *
 * 坐标系各自独立：每趟的 offsets 只在它自己那趟的文本里切片。
 */
function candidateTexts(body: Record<string, unknown>, rawText: string): string[] {
  const mayHideInEscapes = rawText.includes("\\u") || rawText.includes("%");
  const decoded = mayHideInEscapes ? decodeVariants(body) : rawText;
  return [rawText, rawText.replace(/\\n/g, "\n").replace(/\\r/g, "\r"), decoded, decodedJsonText(rawText)];
}

/**
 * 解码后的 **JSON 文本**（第 ④ 趟）。
 *
 * 为什么需要（2026-12-16 实测）：投影器给的是**解码后的消息正文**，而原始 body 里
 * 同一串凭据可能写作 `\u0073k-ant-…`。前三趟里 ① ② 都带转义、③ 是 `key: value` 行式拼接
 * 且不含 JSON 结构——命中串带 `\u` 转义时，谁也匹配不上解码后的投影。
 * 本趟把整份原文按 JSON 解一次转义再扫：它与原始 body 只差转义层，结构与分隔符一一对应，
 * 因此"原文里被转义"与"原文里是字面"两种写法在这里得到同一个串。
 */
function decodedJsonText(rawText: string): string {
  return rawText.replace(UNICODE_ESCAPE, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
}

/** JSON 的 `\uXXXX` 转义形态（`decodedJsonText` 的还原目标）。 */
const UNICODE_ESCAPE = /\\u([0-9a-fA-F]{4})/g;

/** 该形态里是否存在"命中但不在投影内"的凭据，以及它在投影里的实际形态。 */
function unseenDetail(
  text: string,
  finding: { readonly offsets?: readonly number[]; readonly rule_id?: string },
  scannedText: string,
): UnseenFinding | null {
  const start = finding.offsets?.[0];
  // 设计上排除在扫描单元之外的认证头：出现在投影之外是**预期**，不是覆盖缺口。
  if (start !== undefined && isExcludedHeaderHit(text, start)) return null;
  const hit = tokenedAt(text, finding.offsets);
  const found = projectionMatch(hit, scannedText);
  return found === "no" ? { offset: start ?? 0, hit, found, ruleId: finding.rule_id ?? "unknown" } : null;
}

/**
 * 解码形态的候选人：把所有 JSON 字符串值**解码后**重新拼成一份可扫描文本。
 *
 * 为什么不能用 `JSON.stringify(body)`：那会把换行再转义回去，等于回到①。
 * 这里直接按解码后的字面值拼接，得到的就是上游解析后真正看到的内容。
 */
/**
 * 把 body 里**所有**字符串按"键值同行"收集进 `out`。
 *
 * 规则在 `walkInto` 三处分支上成对出现：字符串直收；数组平铺；对象按 key 收，
 * 且认证头跳过、键值同行。
 *
 * 认证头的值按 AC-VETO-002-06 设计上不进扫描单元，这里同样不收——收了它就会
 * 在解码坐标系里成为"未被看过"的命中，把正常请求打成 502。
 */
function walkInto(value: unknown, out: string[], parentKey: string | undefined): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    walkArray(value, out);
    return;
  }
  if (value !== null && typeof value === "object") {
    walkObject(value as Record<string, unknown>, out, parentKey);
  }
}

/** 数组：逐项平铺。子项没有父键，认证头豁免不继承下去。 */
function walkArray(items: readonly unknown[], out: string[]): void {
  for (const item of items) walkInto(item, out, undefined);
}

/** 对象：按 key 收集，跳过认证头，键值同行。 */
function walkObject(
  value: Record<string, unknown>,
  out: string[],
  parentKey: string | undefined,
): void {
  for (const [key, item] of Object.entries(value)) {
    if (parentKey === "extra_headers" && isAuthHeader(key)) continue;
    // 键值**同行**：`deployment_token: "ghp_..."` 这类同行规则才命中得到。
    if (typeof item === "string") {
      out.push(`${key}: ${item}`);
      continue;
    }
    out.push(key);
    walkInto(item, out, key);
  }
}

function decodeVariants(body: Record<string, unknown>): string {
  const out: string[] = [];
  // 递归而不是内联闭包：`walk` 是自引用函数，写成闭包时对象分支、数组分支与
  // 键值同行规则三层嵌在一处（CCN 10）；提成模块级函数后每层各自平坦。
  walkInto(body, out, undefined);

  // 用 `key: value` 行式拼接而不是 join("\n")（GLM 席 M2）：
  // 纯换行拼接会把键名和值拆到相邻两行，键值同行的规则（如 `token: "..."`）随之失配。
  // 同时值里的真实换行（PEM）仍保留，多行规则照样命中。
  return out.join("\n");
}

/**
 * 既被扫描器命中、又被设计排除在扫描单元之外的头：它们出现在投影之外的**预期**，不是缺口。
 * 判据用 `isAuthHeader` 的同一份名单，不另造一套。
 */
function isExcludedHeaderHit(rawText: string, offset: number): boolean {
  const head = rawText.slice(0, offset);
  const m = /"([A-Za-z0-9-]+)"\s*:\s*"[^"]*$/.exec(head);
  return m !== null && isAuthHeader(m[1] ?? "");
}

/**
 * 命中位置附近的**凭据串**。
 *
 * 两条形态：
 *   - PEM 块：以 `-----BEGIN` 开头，含转义换行与 END，整块取；
 *   - 普通 token：到空白/引号/逗号为止。
 * 只按"到分隔符为止"取会把 PEM 截断成 `-----BEGIN`，于是"投影里没有整块"无法判断。
 */
/** PEM 脚注起始标记与其后收尾的 5 个连字符（`-----`）。 */
const PEM_FOOTER_MARKER = "-----END";
const PEM_FOOTER_DASHES = 5;

function tokenedAt(rawText: string, offsets: readonly number[] | undefined): string {
  const start = offsets?.[0];
  if (start === undefined) return "";
  const rest = rawText.slice(start);
  return rest.startsWith("-----BEGIN") ? pemBlock(rest) : nextToken(rest);
}

/** PEM 块：取到闭合的 `-----` 为止；缺少闭合标记时退化为普通 token。 */
function pemBlock(rest: string): string {
  const end = rest.indexOf(PEM_FOOTER_MARKER);
  if (end === -1) return nextToken(rest);
  const close = rest.indexOf("-----", end + PEM_FOOTER_MARKER.length);
  return close === -1 ? nextToken(rest) : rest.slice(0, close + PEM_FOOTER_DASHES);
}

/** 第一个不落在分隔符上的片段。 */
function nextToken(rest: string): string {
  const token = /^[^\s"',}\]]+/.exec(rest);
  return token === null ? "" : token[0];
}

/**
 * 命中串在投影文本里的形态（GLM 席第 6 轮的转义盲区，2026-12-15 由误报证实其反面）：
 *
 *   - `literal`：投影里就是同一串字符 → 这个凭据确实被看过；
 *   - `escaped`：投影里是**解码后的字面值**（原始 JSON 写的是 `\u0073k-…`），
 *     差集只在转义层——上游拿到的仍是同一串凭据，属于"看过"；
 *   - `stripped`：与解码形态比较通过（`%XX` 这类原始文本保留、投影解码的情形）；
 *   - `no`：三种比较都找不到 → 覆盖缺口。
 *
 * 为什么这不是放宽判据：任何一种命中都要求整串凭据出现在**投影**里。
 * 放宽掉的只是"原始文本里带转义表示"这个坐标系差异——判据此前把它当成了覆盖缺口。
 */
function projectionMatch(hit: string, scannedText: string): UnseenFinding["found"] {
  if (visibleInProjection(hit, scannedText)) return "literal";
  if (hit.length === 0) return "stripped";
  const decoded = decodedFor(hit);
  if (decoded !== hit && visibleInProjection(decoded, scannedText)) return "escaped";
  return "no";
}

/** 该命中是否已在投影里被看过（原样出现）。 */
function visibleInProjection(hit: string, scannedText: string): boolean {
  return hit.length === 0 || scannedText.includes(hit);
}

/** 本趟文本里该串凭据的**解码后**形态（无转义时等于原串）。 */
function decodedFor(hit: string): string {
  const decoded = decodeVariants({ hit });
  if (decoded === hit) return hit;
  // `decodeVariants` 按 `key: value` 拼行，单值情形会带一段前缀，剥掉它再比。
  return decoded.endsWith(hit) ? decoded.slice(decoded.length - hit.length) : decoded;
}

/**
 * 把"覆盖结论"落到四种情形上（顺序即优先级）：
 *
 * 1. **没有消息容器**（只有 `model` 之类元数据）→ 合法空请求，放行。
 *    注入逻辑本来就把它当"无 user message → inject_skipped"，形状判定没有理由更严。
 * 2. **容器是空的**（`messages: []`）→ 合法空请求（健康探针、空会话续写），放行。
 * 3. **容器有元素但一个已知载荷字段都没有**（`messages: [{role:"user"}]`）→ 也是合法空请求；
 *    canary 注入的"分支 4"正是这种形态，判得比注入更严会把它误杀。
 * 4. 其余 → 按覆盖结论：`full` 不写 reason；`partial` / `vacuous` 写对应码并阻断。
 *
 * 第 3 条是刻意的取舍：它让"攻击者发一个空壳 body"不被判为覆盖缺口。
 * 代价是"容器在、字段名却全都不认识"这种情况不会单独报码——那属于协议扩面的
 * 长期工作（REQ-V2bA-15a 的 partial 守卫覆盖了"已知字段未投影"那一半），
 * 而不是靠形状判定硬猜。
 */
function reasonFor(
  direction: Direction,
  body: Record<string, unknown>,
  present: readonly string[],
  coverage: "shape_known_empty" | "shape_partial_coverage" | null,
): ShapeReason | null {
  if (direction !== "request") return coverage;
  const excused = !hasAnyElement(direction, body) || present.length === 0;
  return excused ? null : coverage;
}

/**
 * 请求体是否是"认不出的壳"：既没有消息容器，正文本身也归类不了。
 *
 * 判据必须同时看两件事——
 *   - `{model:"m"}`（无容器、但正文可归为 chat/空请求）→ **不是**壳，放行；
 *   - `{totally:"x", model:"m"}`（无容器、正文也认不出）→ 是壳，阻断。
 * 只看前者会把合法空请求打死；只看后者会让任意陌生 body 借权威前缀蒙混过关。
 */
function isUnrecognizableShell(body: Record<string, unknown>): boolean {
  const hasContainer = hasMessageContainer(body.messages) || hasMessageContainer(body.input) || body.input !== undefined;
  if (hasContainer) return false;
  // 只有元数据、没有任何协议特征键：这是"空请求"，不是"壳"。
  // 与注入逻辑的"无 user message → inject_skipped"同口径——形状判定不得比它更严。
  if (!hasAnyProtocolSignal(body)) return false;
  return recognize("request", body, null).kind === "unknown";
}

/** 正文里是否出现任何一种协议特征键（出现才谈得上"试图冒充某种格式"）。 */
function hasAnyProtocolSignal(body: Record<string, unknown>): boolean {
  const signals = ["input", "output", "instructions", "system", "tools", "tool_choice", "choices", "content"];
  return signals.some((k) => body[k] !== undefined) || typeof body.type === "string";
}

/** 可读容器里是否至少有一个实际元素（空容器 = 合法空请求）。 */
function hasAnyElement(direction: Direction, body: Record<string, unknown>): boolean {
  const containers = direction === "response" ? [body.choices, body.output, body.content] : [body.messages, body.input];
  return containers.some((c) => Array.isArray(c) ? c.length > 0 : typeof c === "string");
}

/**
 * 消息容器**存在**（数组即可，空数组也算）。
 *
 * 空数组是"合法空请求"（健康探针、空会话续写），不是"认不出"——
 * 两者处置相同（受管路由 fail-closed），但判成"认不出"会让运维噪声与协议缺口混在一起。
 */
function hasMessageContainer(value: unknown): boolean {
  return Array.isArray(value);
}

/** 某方向下 body 实际存在的已知载荷路径。 */
function presentFor(direction: Direction, body: Record<string, unknown>, proto: WireProtocol): readonly string[] {
  return presentPaths(direction === "request" ? proto.coverage.requestPayloadPaths : proto.coverage.responsePayloadPaths, body);
}

/** 某方向下协议投影器的产物。 */
function projectionFor(direction: Direction, body: Record<string, unknown>, proto: WireProtocol) {
  return direction === "request" ? proto.projectRequest(body) : proto.projectResponse(body, null);
}

/**
 * 请求侧形状判定及其处置（REQ-V2bA-14/15）。
 *
 * 两个出口必须分开表达，因为它们的分权不同：**受管**路由上覆盖降级直接阻断；
 * **非受管**路由上只记录 reason（不阻断，但要可查）。把两者塞进同一个 `if`
 * 里，正是"非受管路径静默放行"那次缺陷的形态。
 *
 * 形状判定只在受管路由上做（用户决定，取舍见 KNOWN-ISSUES）：非受管路由上它的
 * 唯一产物是记录用的 reason，成本却随 body 线性增长（CI 实测 512KB 档 p50
 * 1.8ms → 4.5ms，超相对门）。
 */
export function judgeShape(
  req: {
    readonly body: string;
    readonly routePrefix?: string | null;
    readonly managedRoute?: boolean;
    readonly coverageDiagnostics?: boolean;
    readonly coverageDiagnostic?: CoverageDiagnosticContext | undefined;
  },
  reqParsed: Record<string, unknown> | null,
): {
  readonly shape: ShapeVerdict;
  readonly blockReason?: string;
  readonly degradedReason?: string;
} {
  if (req.managedRoute !== true) return { shape: NOTHING };
  const shape = shapeVerdict("request", reqParsed, req.routePrefix ?? null, true, req.body, {
    coverageDiagnostics: req.coverageDiagnostics === true,
    diagnostic: req.coverageDiagnostic,
  });
  if (shape.reason === null) return { shape };
  if (shape.block) return { shape, blockReason: shape.reason };
  // 非受管路径的覆盖降级：不阻断，但必须可查——挂到 outcome.reason 上落链。
  return { shape, degradedReason: shape.reason };
}
