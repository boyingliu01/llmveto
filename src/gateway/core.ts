import { createHash } from "node:crypto";
import { diagnose, renderRejectionBody, type BlockDetail, type DiagnosisType } from "./rejection-diagnostics.ts";
import { checkersFor, CHECKER_THREAT_BY_ID, REGISTRY } from "./registry.ts";
import { handleStreaming } from "./stream-delivery.ts";
import { HTTP_STATUS } from "../shared/http-status.ts";
import { budgetFor, g3BudgetForBodyBytes, runStreamWithBudget, runWithBudget, streamBudgetFor } from "./budget.ts";
import { initialWindow, isWindowStore, recombineWindow, type WindowStore } from "./window-store.ts";
import { buildRequestScanUnit, buildResponseScanUnit, declaredToolsMeta } from "./scan-unit.ts";
import { instructionSpansOf } from "./instruction-spans.ts";
import { judgeRequest } from "./request-verdict.ts";
import { tryParseJson } from "./sse-tee.ts";
import type { WireFormat } from "./protocols/types.ts";
import { protocolFor } from "./protocols/table.ts";
import { judgeShape, shapeVerdict, type CoverageHit } from "./protocols/outcome.ts";
import type { BlockingCause, BlockingHit } from "./blocking-cause.ts";
import { BlockHistory } from "./block-history.ts";
import { attemptEscape, escapeNoteText, type EscapeApplication } from "./escape-gate.ts";
import { isEscapableReason } from "./escape-grants.ts";
import type { BlockResult } from "./request-verdict.ts";
import { type PolicyDecision, decide, decideRequestAndResponse, pickTopReasonFromErrorFindings, type BehaviorScenario } from "../policy/engine.ts";
import type { PolicyInput } from "../policy/engine.ts";
import { resolveActionTaken } from "../policy/mapping.ts";
import { directionsOf } from "../shared/types.ts";
import { isRuleHitReason, isValidRuleId, ruleHitReason } from "../shared/vocab.ts";
import type {
  CheckerResult,
  CheckerSpec,
  Direction,
  Finding,
  ScanUnit,
  ScanWindow,
  NonStreamChecker,
  StreamChecker,
  BodyCapture,
} from "../shared/types.ts";
import type { EvidenceWriter } from "../evidence/writer.ts";
import type { EvidenceFinding } from "../evidence/schema.ts";
import type { ActionTaken } from "../shared/types.ts";
import { CanaryStore } from "../canary/store.ts";
import { deriveSessionKey } from "../canary/session-key.ts";
import { inject } from "../canary/inject.ts";
import { checkDangerousCommandWithDedup, createDangerousCommandDedup } from "../checkers/dangerous-command-scan.ts";
import { CANARY_FORMAT } from "../checkers/canary-return-scan.ts";

/**
 * @test REQ-VETO-002
 * @intent 反代核：per-chunk 先扫描后转发（零缓冲 + 终止流契约）+ fail-closed。
 *
 * 关键契约：
 *   - AC-VETO-002-01 硬绑 127.0.0.1（server 启动层校验，见 server.ts）
 *   - AC-VETO-002-02 事件循环 tick 内完成扫描 + 转发，不缓冲整段
 *   - AC-VETO-002-03 命中 → event:error + delivered_chunks + 关闭连接
 *   - AC-VETO-002-04 upstream 可注入（配置）
 *   - AC-VETO-002-05 所有 sink 走 redactSink()
 *   - AC-VETO-002-06 认证类头排除出扫描单元
 */

export interface GatewayConfig {
  readonly upstreamBaseUrl: string; // TEST 契约 #1：可注入 mock-upstream；亦作路径路由未命中时的 catch-all
  readonly evidenceWriter: EvidenceWriter;
  readonly bodyCapture?: BodyCapture;
  /**
   * 已生效的策略降级（来自 policy 配置加载）。
   *
   * 落进每条 evidence 记录，让"我降级了什么"在**每次命中时**可见，
   * 而不只是启动时看一次 doctor（delphi 评审可行席要求明确指出的缺口：
   * 风险必须持续显式呈现，不能仅依赖启动提示）。
   */
  readonly degradedPolicy?: readonly string[];
  /**
   * 用户已声明承担风险的规则 id（来自策略配置的 `acceptedRisks`）。
   *
   * 与 `degradedPolicy` 的区别：后者是"给报告看的清单"，这个是"给判定用的清单"。
   * 两者同源，但只有这个真的会改变 action——分开是因为混用会让"报告了但没生效"
   * 这种缺陷再次隐身。
   */
  readonly acceptedRules?: readonly string[];
  /**
   * TLS 拦截的白名单（v3，实验性）。空/未设 = 功能未配置，不挂 CONNECT 监听。
   *
   * **默认拒绝**：反过来（默认允许）会让"开启开关"本身成为危险操作。
   * 见 docs/plans/2026-11-30-v3-tls-interception-design.md §Q5。
   */
  readonly tlsAllowlist?: readonly string[];
  /** TLS 拦截的 CA 目录（默认 `~/.llmveto/tls`）。测试与多用户场景可覆盖。 */
  readonly tlsCaDir?: string;
  readonly clientHeaderName?: string; // 客户端身份头，默认 x-llmveto-client
  readonly providerId?: string;
  /**
   * 路径路由表（REQ-VETO-009/014）：键 `"client/provider"` 或 `"client/*"`，值为该 provider 的 upstream base URL。
   * 解析优先级：upstreams["client/provider"] > upstreams["client/*"] > upstreamBaseUrl(catch-all) > fail-closed；
   * 若显式开启 allowUpstreamHeaderOverride，则 x-llmveto-upstream-url 头置于最前。
   */
  readonly upstreams?: Readonly<Record<string, string>>;
  /**
   * 可测试性契约 #1 的注入开关：开启后 `x-llmveto-upstream-url` 头可覆盖转发目标（完整 URL）。
   * 默认 false —— 生产 daemon 不开启，转发目标只由受管路由表决定；在网关进程内（in-process）
   * 测试通过显式配置开启，命令行/网络客户端无法自行开启。
   */
  readonly allowUpstreamHeaderOverride?: boolean;
  /** OpenCode 模型目录快照文件路径；设置后 GET /opencode/models 本地伺服（P1 缓解：锁定 models URL）。 */
  readonly modelsSnapshotPath?: string;
  /**
   * 测试注入通道（TEST 契约 #1 精神）：额外的 checker（按 side 过滤后并入分派序列，
   * 与 REGISTRY checkers 并存）。生产 daemon 不配置；SL-02 的 AC-V2a-26 判定
   * （tool-call-shape 桩 × 隐形字符扫描同连接隔离）经此通道成立。
   */
  readonly extraCheckers?: readonly CheckerSpec[];
  /**
   * D-09（REQ-V2a-12 / AC-V2a-27）：按 checkerId 注入预算覆盖（ms）。
   * 注入只影响被点名的 checker（③），其余保持默认档位——请求体/非流式响应体路径
   * 按 G3 body 字节数分档、流式每 chunk 按 G1 门（budget.ts 单一常量源）。
   * 值为裁决面预算：超时改写为 checker_timeout（事后判定，见 budget.ts）。
   */
  readonly checkerBudgetMs?: ReadonlyMap<string, number>;
  /** canary registry 路径（D-02 单写者：常驻网关唯一实例）；缺省 = canary 关闭（判定域外：不注入不匹配、rotate 503、计数全零）。 */
  readonly canaryRegistryPath?: string;
  /**
   * 用户额外声明的 canary 路由键（`"client/provider"` 形式），并入注入判定域。
   *
   * 为什么需要这个旋钮（2026-12-10）：注入判定域 `CANARY_MANAGED_ROUTES` 是**随软件分发**
   * 的编译期常量，而"哪个 provider 走独立路由"是**部署相关**的——把某个用户的 provider 名
   * 写进常量，对其他用户就是"看着他自己的 provider 静默不注入"。所以由用户在这里声明，
   * 例如 DSH 的 profile 给每个 provider 各写一条 `<gw>/dsh/<id>` 时，
   * `LLMVETO_CANARY_ROUTES=dsh/myrelay` 即可让该路由获得注入。
   *
   * 来源是环境变量 `LLMVETO_CANARY_ROUTES`（逗号分隔），由 CLI 启动时解析后传入——
   * core 不发环境变量，配置经参数进入，测试可显式构造。
   */
  readonly canaryRoutes?: readonly string[];
  /** Opt-in bounded local diagnostics for the shape coverage guard. */
  readonly coverageDiagnostics?: boolean;
  /** CLI 注入的 JSONL sink；缺省 = 仅 stderr（库调用方），不构造记录、不写文件。 */
  readonly coverageDiagnosticSink?: import("./coverage-diagnostics.ts").CoverageDiagnosticSink;
  /**
   * REQ-ESC-006：逃生 grant 目录（CLI 启动时 <state-dir>/escape-grants）。
   * 缺省 = 逃生未启用：不读目录、不消费，502 的 escape.available=false。
   */
  readonly escapeGrantDir?: string;
}

/** SL-01/D-07：归并重投影单元的 meta 标记（advance:false 时由 core 统一打标，单一真相源）。 */
export const REPROJECTION_META_KEY = "llmveto_reprojected" as const;

/**
 * 无 adapter 契约的显式判定域扩展（与 adapter 推导集合分开维护）：
 * dsh 的全部 OpenAI 兼容 provider 共用 `<gw>/dsh/cliproxy/v1` 路由（LLMVETO_UPSTREAMS 的
 * `dsh/cliproxy` 条目），故注入/串流检出按该单一路由键生效。集成测试断言
 * CANARY_MANAGED_ROUTES = adapter 推导集合 ∪ 本集合，adapter 侧漂移仍会被抓到。
 *
 * **不要把具体用户的 provider 名写进这里。** 本集合随软件分发给所有用户，而 provider 名
 * 是部署相关的（用户 A 的 provider 名对用户 B 毫无意义）。要让某个 provider 走独立路由
 * 并获得注入，正确做法是它出现在 `LLMVETO_CANARY_ROUTES` 里（见 core.ts 的
 * `canaryRoutesFrom`），由用户自己声明——2026-12-10 一度在此写死过一个 provider 名，
 * 结果对其他用户等于"静默不注入"。
 */
export const MANUAL_CANARY_MANAGED_ROUTES: ReadonlySet<string> = Object.freeze(
  // v2b-A（REQ-V2bA-13）：两条新路由**在注入判定域内**，但对应的线格式不支持注入——
  // 所以它们会以 inject_skipped 被记账，而不是被当成"非受管路径"静默跳过。
  // "不在域内"与"在域内但不注入"是两件不同的事：前者无声，后者可观测。
  new Set(["dsh/cliproxy", "claude/anthropic", "codex/openai"]),
);

/** REQ-V2a-11/D-05 注入判定域（路由键 client/provider）：gateway 层镜像常量——architecture.yaml 禁 import adapters，与 adapters 层 MANAGED_CONFIG_IDS 的同源一致性由集成测试以真实 adapter 产物推导钉死（canary-inject 防漂移断言）。 */
export const CANARY_MANAGED_ROUTES: ReadonlySet<string> = Object.freeze(new Set([
  "opencode/openai", "opencode/anthropic", "opencode/mock", "delphi/default",
  ...MANUAL_CANARY_MANAGED_ROUTES,
]));

/** D-03 计数面：GET /_llmveto/metrics 的 canary 观测（D-14 live p50/p95/max 属 SL-12 handoff）。 */
export type CanaryMetrics = { inject_skipped: number; registry_unavailable: number; canary_injected: number };

/** 响应侧扫描单元 meta 的 canary 形状（SL-08 return-scan 判定面）：快照不可用时 canary_candidates 键缺席。 */
export interface CanaryRequestMeta {
  readonly canary_injected: boolean;
  /**
   * 本会话自身 canary 的**熵段**（2026-12-02）：只给 checker 判定"自身回流"用。
   *
   * 不传完整 canary：它是留存凭证，扫描单元 meta 会流经日志/调试/第三方集成。
   * 不传整串哈希：那样必须在文本上逐 27 字符窗口做 SHA-256（每帧上千次），是 CPU 放大面。
   * 传熵段（`llmveto-canary-` 之后的 12 hex）即可：前缀是公开常量，匹配退化为子串查找。
   * 也**不**并入 canary_candidates：候选集语义是"其他会话的串"，混进来会让 origin 归因说谎。
   */
  readonly canary_self_entropy?: string;
  readonly canary_candidates?: readonly string[];
  /** P1-2 归因面：与 canary_candidates 同集合，附带来源会话键；缺席时 checker 退化为只报命中。 */
  readonly canary_candidates_with_origin?: readonly { readonly canary: string; readonly origin: string }[];
}

/**
 * 从 canary 串取熵段（`llmveto-canary-` 之后的部分）。
 *
 * 运行时断言而不是靠测试互钉：格式一旦漂移（前缀改变、长度变化），自身回流检测会**静默失效**
 * ——这正是本项目反复出现过的缺陷形态（"探针通过了，但它检查的不是它声称检查的东西"）。
 * 宁可在分配时抛错，也不要让一条安全检测无声地不再工作。
 */
function canaryEntropyOf(canary: string): string {
  const { prefix, entropyLength } = CANARY_FORMAT;
  if (!canary.startsWith(prefix)) {
    throw new Error(`canary 格式漂移：期望前缀 "${prefix}"，实际 "${canary.slice(0, prefix.length)}"（自身回流检测会静默失效）`);
  }
  const entropy = canary.slice(prefix.length);
  if (entropy.length !== entropyLength) {
    throw new Error(`canary 格式漂移：期望熵长 ${entropyLength}，实际 ${entropy.length}（自身回流检测会静默失效）`);
  }
  return entropy;
}

/** canary 域的装配点（类体不直接 new 依赖：测试仍可经 config 注入路径构造替身）。 */
function createCanaryStore(cfg: GatewayConfig): CanaryStore | null {
  return cfg.canaryRegistryPath !== undefined ? new CanaryStore(cfg.canaryRegistryPath) : null;
}

/** 0.6.0：需要在一次请求内跨单元去重的 checker（同一命令被 DSH 全历史重放 20 次是常态）。 */
const DEDUP_CHECKER_IDS: ReadonlySet<string> = Object.freeze(new Set(["dangerous-command-scan"]));

export class GatewayCore {
  /** canary：D-02 单写者 store（null = 未配置，判定域外）；计数面恒在（进程内，durable 聚合属 SL-12），未配置全零。 */
  readonly canary: CanaryStore | null;
  readonly canaryMetrics: CanaryMetrics = { inject_skipped: 0, registry_unavailable: 0, canary_injected: 0 };

  /** 诊断 JSONL sink（构造时取一次；缺省 = 仅 stderr，库调用方默认）。 */
  readonly coverageDiagnosticSink: import("./coverage-diagnostics.ts").CoverageDiagnosticSink | undefined;
  /** REQ-ESC-003：同 body 重试窗口（进程内 LRU，重启清空）。 */
  readonly blockHistory = new BlockHistory();

  constructor(private readonly cfg: GatewayConfig) {
    this.canary = createCanaryStore(cfg);
    this.coverageDiagnosticSink = cfg.coverageDiagnosticSink;
  }

  /**
   * 用户已声明承担的风险规则（来自策略配置）。
   *
   * 这层访问器存在的理由：`decide()` 在四个模块级函数里被调用，而它们只拿到 `core`。
   * 没有它，配置就停在 `doctor` 和 evidence 上、到不了真正的判定——
   * 那正是 delphi 三席一致否决的那个缺口。
   */
  acceptedRules(): readonly string[] {
    return this.cfg.acceptedRules ?? [];
  }

  coverageDiagnosticsEnabled(): boolean {
    return this.cfg.coverageDiagnostics === true;
  }

  /** 逃生 grant 目录；undefined = 逃生未启用。 */
  escapeGrantDir(): string | undefined {
    return this.cfg.escapeGrantDir;
  }

  /**
   * 注入判定域：编译期常量 ∪ 用户在 `LLMVETO_CANARY_ROUTES` 里声明的路由键。
   *
   * 每次都从配置读（而不是在构造时并成一个字段），是为了让"判定域"只有一个定义点：
   * 若在这里缓存，测试和生产会在不同时机拿到不同的集合，而判定域恰恰是最不能有两个版本的东西。
   */
  canaryRoutes(): ReadonlySet<string> {
    const extra = this.cfg.canaryRoutes ?? [];
    if (extra.length === 0) return CANARY_MANAGED_ROUTES;
    return new Set([...CANARY_MANAGED_ROUTES, ...extra]);
  }

  /** 分派序列：REGISTRY + 配置注入的额外 checker（按 side 过滤）。 */
  private checkersIncludingInjected(side: Direction): readonly CheckerSpec[] {
    const extra = this.cfg.extraCheckers;
    if (extra === undefined || extra.length === 0) return checkersFor(side);
    return [...checkersFor(side), ...extra.filter((c) => directionsOf(c).includes(side))];
  }

  /** 请求侧扫描 + policy → action；返回 action 与 evidence findings。 */
  scanRequest(
    bodyText: string,
    headers: Readonly<Record<string, string>>,
    transport: "stream" | "non-stream",
    cmdDedup: ReturnType<typeof createDangerousCommandDedup> = createDangerousCommandDedup(),
    shape?: { readonly format: WireFormat } | undefined,
    preParsed?: Record<string, unknown> | null,
  ): { inputs: PolicyInput[]; scanUnit: ScanUnit } {
    // 调用方已解析过就复用——同一份 body 不解析两遍（G2 512KB 档的实测教训）。
    const parsed = preParsed === undefined ? tryParseJson(bodyText) : preParsed;
    const scanUnit = buildRequestScanUnit(bodyText, parsed, headers, transport, shape);
    // D-09 默认接线（AC-V2a-27①）：请求体路径按 body 字节数走 G3 分档。
    const defaultBudget = g3BudgetForBodyBytes(Buffer.byteLength(bodyText, "utf8"));
    const inputs = this.checkersIncludingInjected("request")
      .map((spec) => runRequestSpec(spec, scanUnit, defaultBudget, cmdDedup, (id, d) => budgetFor(this.cfg, id, d)))
      .filter((x): x is PolicyInput => x !== null);
    return { inputs, scanUnit };
  }




  /** 危险命令去重入口（0.6.0）：请求侧与响应侧共用一份状态；其它 checker 不受影响。 */
  scanWithDangerousCommandDedup(unit: ScanUnit, dedup: ReturnType<typeof createDangerousCommandDedup>): PolicyInput[] {
    const spec = this.checkersIncludingInjected(unit.direction).find((c) => c.id === "dangerous-command-scan");
    if (spec === undefined) return [];
    // 2026-12-02：与 runStreamSpec 同口径——按单元字节取预算，不让 12ms 延迟门冒充判定上限。
    const result = safeRun((u: ScanUnit) => checkDangerousCommandWithDedup(u, dedup), unit, streamBudgetFor(this.cfg, spec.id, unit));
    return [{ checkerId: spec.id, safetyClass: spec.safetyClass, threat: spec.threat, result }];
  }

  /** 响应侧非流式扫描 + policy。 */
  scanResponseNonStream(bodyText: string, requestedModel: string | null, declaredMeta?: Readonly<Record<string, unknown>>): PolicyInput[] {
    const parsed = tryParseJson(bodyText);
    const unit = buildResponseScanUnit(bodyText, parsed, requestedModel, "non-stream", declaredMeta);
    // D-09 默认接线（AC-V2a-27①）：非流式响应体路径按 body 字节数走 G3 分档。
    const defaultBudget = g3BudgetForBodyBytes(Buffer.byteLength(bodyText, "utf8"));
    const inputs: PolicyInput[] = [];
    for (const spec of this.checkersIncludingInjected("response")) {
      const fn = spec.runNonStream as NonStreamChecker | undefined;
      if (!fn) continue;
      const r = safeRun(fn, unit, budgetFor(this.cfg, spec.id, defaultBudget));
      inputs.push({ checkerId: spec.id, safetyClass: spec.safetyClass, threat: spec.threat, result: r });
    }
    return inputs;
  }

  /**
   * 响应侧流式 checker 分派（逐帧与 SL-01 归并单元共用）—— D-07/ADR-0005 窗口归属：
   *
   *   - 窗口按 checkerId 分持（`windows` map，逐帧路径传 WindowStore，账本随分派自记）。
   *     注意：ledger 在场时 `windows` 本身被就地推进（账本即状态），返回的 nextWindows 是
   *     同内容的视图；调用方可继续用原 store，也可换用返回值，两者不得各推一份。
   *   - R2 A-M1（最高优先）：checker 收到的是**推进前**窗口（AC-VETO-004-02 冻结语义：
   *     cursor = 本片之前已消费的 UTF-16 code unit 数）；网关在 checker 返回后的重组点
   *     单点推进（旧值 + unit.text.length），回传 cursor 一律忽略、回传 extra 原样保留。
   *     推进恰好一次、绝不提前——"先推进后扫"即 v1 双推进镜像，AC-V2a-25 系统性失败。
   *   - 归并重投影（advance:false，SL-01）：归并文本是已消费内容的重放，meta 打
   *     REPROJECTION_META_KEY 标记（累积型 checker 据此跳过再累积/再判定），窗口零推进。
   */
  scanResponseStreamUnit(
    windows: ReadonlyMap<string, ScanWindow>,
    unit: ScanUnit,
    opts?: { readonly advance?: boolean },
  ): { inputs: PolicyInput[]; nextWindows: ReadonlyMap<string, ScanWindow> } {
    const { advance, ledger, effectiveUnit } = resolveStreamScanContext(windows, unit, opts);
    // D-09 默认接线（AC-V2a-27①）：流式路径每次 checker 调用走 G1 每 chunk 门。
    // advance:false 的归并重投影再扫描（归并文本 = 已消费内容的重放）按"每次调用"
    // 字面同样包裹与裁决（含注入 override）；超时只改写 result，窗口推进语义不变。
    const inputs: PolicyInput[] = [];
    const nextWindows = new Map<string, ScanWindow>();
    for (const spec of this.checkersIncludingInjected("response")) {
      const prev = windows.get(spec.id) ?? initialWindow();
      const step = this.runStreamSpec(spec, prev, effectiveUnit, {
        advance,
        ledger,
        sourceText: unit.text,
      });
      if (step === null) continue;
      inputs.push(step.input);
      if (step.window !== undefined) nextWindows.set(spec.id, step.window);
    }
    return { inputs, nextWindows };
  }

  private policyInput(spec: CheckerSpec, result: CheckerResult): PolicyInput {
    return { checkerId: spec.id, safetyClass: spec.safetyClass, threat: spec.threat, result };
  }

  /** 重组点 = 网关唯一推进点；ledger 在场时落账（AC-V2a-26③ 字节账本）随行。 */
  private advanceWindow(
    ledger: WindowStore | undefined,
    checkerId: string,
    prev: ScanWindow,
    returned: ScanWindow,
    consumedText: string,
  ): ScanWindow {
    return ledger ? ledger.recordChunk(checkerId, returned, consumedText) : recombineWindow(prev, returned, consumedText.length);
  }

  /** 响应侧流式扫描：per-chunk → policy；返回 action + evidence。 */
  /**
   * 单 checker 在流式单元上的执行（D-09 逐调用 G1 门）：runStream 优先，
   * 否则退到 runNonStream；两者都没有时返回 null（该 spec 不参与本单元）。
   * advance=false（归并重投影）不推进窗口，窗口原样回收。
   */
  private runStreamSpec(
    spec: { readonly id: string; readonly runStream?: StreamChecker; readonly runNonStream?: NonStreamChecker },
    prev: ScanWindow,
    unit: ScanUnit,
    ctx: { readonly advance: boolean; readonly ledger: WindowStore | undefined; readonly sourceText: string },
  ): { readonly input: PolicyInput; readonly window?: ScanWindow } | null {
    // 2026-12-02 修正：流式路径的预算不再是写死的 G1_PER_CHUNK(12ms)。
    // 12ms 是**延迟目标**（G1 p99），不是"这一帧的判定成本上限"；拿它当 fail-closed 的
    // 触发器，等于让 GC/系统负载决定"是否判定为危险"——whale-sql-audit 实测 1.9MB 请求
    // 在 mvn test 占满 CPU 时 ~21% 被 canary-return-scan 超时中止流（内容完全无害）。
    // 现在按帧字节数走 G3 分档（与请求侧同一套档位），12ms 只是下限：小帧仍用 G1 门，
    // 大帧按其实际规模取预算。
    if (spec.runStream) {
      const budget = streamBudgetFor(this.cfg, spec.id, unit);
      const [result, returned] = runStreamWithBudget(spec.runStream, prev, unit, budget);
      const window = ctx.advance ? this.advanceWindow(ctx.ledger, spec.id, prev, returned, ctx.sourceText) : prev;
      return { input: this.policyInput(spec as CheckerSpec, result), window };
    }
    if (!spec.runNonStream) return null;
    const result = safeRun(spec.runNonStream, unit, budgetFor(this.cfg, spec.id, streamBudgetFor(this.cfg, spec.id, unit)));
    return { input: this.policyInput(spec as CheckerSpec, result) };
  }

  scanResponseStreamChunk(
    windows: ReadonlyMap<string, ScanWindow>,
    chunkData: string,
    requestedModel: string | null,
    declaredMeta?: Readonly<Record<string, unknown>>,
    opts?: { readonly advance?: boolean },
  ): {
    inputs: PolicyInput[];
    nextWindows: ReadonlyMap<string, ScanWindow>;
    parsed: Record<string, unknown> | null;
  } {
    const parsed = tryParseJson(chunkData);
    const unit = buildResponseScanUnit(chunkData, parsed, requestedModel, "stream", declaredMeta);
    const { inputs, nextWindows } = this.scanResponseStreamUnit(windows, unit, opts);
    return { inputs, nextWindows, parsed };
  }
}

/**
 * D-09 与 safeRun 的关系（key decision）：safeRun 在外层——checker 抛异常时，异常在
 * runWithBudget 的事后判定之前穿出（抛出先于改写），在此翻译为 scanner_error 优先；
 * 超时改写仅对正常返回生效（具体错误比超时判定信息量大）。默认预算由调用点按路径
 * 传入（请求体/非流式响应体 = G3 分档，流式每 chunk = G1 门），已三路径全接线。
 */
function safeRun(fn: NonStreamChecker, unit: ScanUnit, budgetMs: number): CheckerResult {
  try {
    return runWithBudget(fn, unit, budgetMs);
  } catch {
    return { verdict: "error", evidence: [], reason: "scanner_error" };
  }
}

/**
 * D-10 tie-break 单一真相源：checker 注册表声明序。同级（同固定序排位）error 并列时
 * 由它决定顶层 reason 归属；findings 重放（pickTopReasonFromErrorFindings）共用。
 */
const CHECKER_DECLARATION_ORDER: readonly string[] = REGISTRY.map((c) => c.id);

/** R3 T-M1 + D-10：reason = findings error 条目重放；gatewayReasons 非空时无条件胜过 checker error（registry_unavailable > inject_skipped）。SL-07 还债：gateway 值经此统一产出落链；无异常 → undefined（键整体缺席）。 */
function reasonOf(findings: readonly EvidenceFinding[], gatewayReasons?: readonly string[]): string | undefined {
  return pickTopReasonFromErrorFindings({ findings, checkerDeclarationOrder: CHECKER_DECLARATION_ORDER, ...(gatewayReasons !== undefined && gatewayReasons.length > 0 ? { gatewayReasons } : {}) })?.reason;
}

/**
 * 内容命中阻断的顶层 reason（2026-12-02 修正）。
 *
 * 缺陷实测：2026-12-01～02 的 33 条 `blocked_before_forward` 记录**全部没有 reason 键**
 * ——它们由 `dangerous-command-scan` 的 blocking 规则命中（verdict=finding）触发，
 * 而 `reasonOf()` 只重放 verdict=error 的条目。顶层于是永远缺席，自动化消费方
 * （告警/看板/verify 摘要）拿不到"为什么拒"，违反"每个拒绝都要给出一行具体诊断"。
 *
 * **只用于阻断路径**（`blockedBeforeForward`）：观测类 finding（如 model-label-mismatch）
 * 只是 warn、请求照常放行，给它们写 reason 会把"这是一次拒绝"与"我看见一个告警"
 * 混成同一形状——reason 的语义是"为什么没放行"，放行时它应当缺席。
 *
 * 取值：取第一个带 rule_id 的 finding 条目，构造 `rule_hit:<rule_id>`
 *（前缀与校验同在 shared/vocab.ts，与 §4.5 词表分开：后者是"没能覆盖"，内容命中相反）。
 * 无 rule_id 时退回 checker id——宁可粗也不留空。
 */
function ruleHitFindingReason(findings: readonly EvidenceFinding[]): string | undefined {
  // 优先用满足格式契约的 rule_id；非法 id（理论上只会在新增规则时出错）退到 checker id，
  // 再不行返回 undefined——**阻断路径绝不能因为构造 reason 而抛错**，那会让一次本该
  // 正常返回 502 的阻断变成未捕获异常。
  const validRuleId = findings.find((f) => f.verdict === "finding" && f.rule_id !== undefined && isValidRuleId(f.rule_id))?.rule_id;
  if (validRuleId !== undefined) return ruleHitReason(validRuleId);
  const anyHit = findings.find((f) => f.verdict === "finding");
  if (anyHit === undefined) return undefined;
  return isValidRuleId(anyHit.checker) ? ruleHitReason(anyHit.checker) : undefined;
}

/** canary 编排单步（D-04）：meta=null = 判定域外（非受管/未配置/block），不携带任何 canary 字段。 */
interface CanaryStep { readonly forwardedBody: string; readonly meta: CanaryRequestMeta | null; readonly gatewayReason?: "registry_unavailable" | "inject_skipped"; }

/** canary 注入编排（D-04，§4.4 时序 deriveSessionKey → assign → snapshot → inject）：前置 = 受管路径且未 block（调用点保证）。registry 不可用 → 不注入不匹配 + reason + 计数（fail-open 可观测，§4.3 不得静默）。 */
function orchestrateCanary(core: GatewayCore, req: CanaryRequest): CanaryStep {
  const skip = canarySkipReason(core, req);
  return skip === null ? injectCanary(core, req) : skip;
}

/**
 * 决定"是否进入注入流程"；返回要原样转发的跳过结果，或 null 表示应当注入。
 *
 * 三处跳过各自记账，因为它们的含义不同：
 *   - 判定域外：正常（未配置 canary 或这条路由本就不管），零计数零字段
 *   - 协议不支持：**显式不注入并记账**——"没注入"必须是可观测事实，不能是沉默的缺口
 *   - registry 不可用：能注入但拿不到 canary，属覆盖降级
 */
function canarySkipReason(core: GatewayCore, req: CanaryRequest): CanaryStep | null {
  const store = core.canary;
  // isOutOfScope 已排除 null，但类型收窄不跨函数——这里显式断言，而不是在上面重复判空。
  if (isOutOfScope(core, req)) return { forwardedBody: req.body, meta: null };
  // SL-12（REQ-V2bA-13 / D4）：注入只对 chat 线格式生效
  if (req.wireFormat !== undefined && !supportsCanaryInjection(req.wireFormat)) {
    core.canaryMetrics.inject_skipped += 1;
    return { forwardedBody: req.body, meta: { canary_injected: false }, gatewayReason: "inject_skipped" };
  }
  if (store!.loadStatus.status !== "ok") {
    core.canaryMetrics.registry_unavailable += 1;
    return { forwardedBody: req.body, meta: { canary_injected: false }, gatewayReason: "registry_unavailable" };
  }
  return null;
}

/**
 * 判定域外：没配置 canary，或这条路由根本不在受管集合里。
 *
 * 与"跳过注入"是两件事：域外什么都不该记（零计数零字段），
 * 而域内的跳过必须产生可观测的计数与 reason。
 */
function isOutOfScope(core: GatewayCore, req: CanaryRequest): boolean {
  if (core.canary === null) return true;
  return !core.canaryRoutes().has(`${req.client}/${req.providerId}`);
}

/** 执行注入：分配 canary、冻结候选快照、改写请求体。 */
function injectCanary(core: GatewayCore, req: CanaryRequest): CanaryStep {
  const store = core.canary!;
  const sessionKey = deriveSessionKey(req.headers, req.body);
  const { canary } = store.assign(sessionKey); // 分配点 = 过闸时
  const result = inject(req.body, canary);
  return injectionStep(core, store, sessionKey, canary, result);
}

/** 注入结果 → CanaryStep。成功与失败都要带同一份 meta（候选集与自身熵）。 */
function injectionStep(
  core: GatewayCore,
  store: NonNullable<GatewayCore["canary"]>,
  sessionKey: string,
  canary: string,
  result: ReturnType<typeof inject>,
): CanaryStep {
  if (!result.injected) {
    core.canaryMetrics.inject_skipped += 1;
    return { forwardedBody: result.body, meta: canaryMeta(store, sessionKey, canary, false), gatewayReason: "inject_skipped" };
  }
  core.canaryMetrics.canary_injected += 1;
  return { forwardedBody: result.body, meta: canaryMeta(store, sessionKey, canary, true) };
}

/**
 * 下传给 checker 的 canary 元信息。
 *
 * 2026-12-02：自身 canary 以哈希哨兵下传。它留存在客户端上下文里，上游"没删干净"时会在
 * **后续轮次**回显；只给候选集（跨会话快照）的话这条路径永远看不见（实测：单会话时为空）。
 */
function canaryMeta(
  store: NonNullable<GatewayCore["canary"]>,
  sessionKey: string,
  canary: string,
  injected: boolean,
): CanaryRequestMeta {
  return {
    canary_injected: injected,
    canary_self_entropy: canaryEntropyOf(canary),
    canary_candidates: store.snapshot(sessionKey), // 冻结只读快照（跨客户端共享；在途请求不受后续轮换影响）
    canary_candidates_with_origin: store.snapshotWithOrigin(sessionKey),
  };
}

/** 注入请求的入参（字段与 orchestrateCanary 的入参一致）。 */
interface CanaryRequest {
  readonly body: string;
  readonly headers: Record<string, string>;
  readonly client: string;
  readonly providerId: string;
  readonly wireFormat?: WireFormat;
}

/** handler 的统一返回形状：流式路径用 getter，交付完成时才读终止真值。 */
export interface ChatOutcome {
  readonly status: number;
  readonly body: string;
  readonly sse?: AsyncIterable<string>;
  readonly actionTaken: ActionTaken;
  readonly findings: EvidenceFinding[];
  readonly deliveredChunks: number;
  readonly scenario: BehaviorScenario;
  readonly reason?: string | undefined;
  readonly forwardedBody: string;
  readonly canaryMeta: CanaryRequestMeta | null;
  /**
   * 上游自报的响应模型（流式路径的唯一可靠来源）。
   *
   * 流式响应的 `body` 恒为空（帧逐条转发，不累积），从它解析 model 只能得到 null；
   * 而**逐帧扫描单元里本来就有** `meta.model_responded`（每个 SSE 帧都带 model 字段）。
   * 这里把它从扫描面接到留痕面，否则「checker 已判定」的事实会被写成「无从判定」。
   * 流式路径由 getter 提供（随帧累积），其余路径不设（留痕回落到从 body 解析）。
   */
  readonly modelResponded?: string | null;
  /** 诊断开启的 shape 阻断：与诊断记录共享的同一次 request_body_sha256（evidence 复用，不重算）。 */
  readonly requestBodySha256?: string;
  /** REQ-ESC-006：本请求被单次逃生放行时的授权留痕（否则键缺席）。 */
  readonly escape?: EscapeApplication;
}

/** 请求侧 block 早退：canary 编排尚未执行 ⇒ 无 gateway reason 可携带（恒空）。 */
/**
 * 网关侧 reason 清单。
 *
 * 形状降级（受管路由上已阻断，走到这说明是非受管路径）与 canary 原因可能同时存在；
 * 两者都是"网关没能覆盖这段流量"的事实，都要可查。
 */
function gatewayReasonsOf(canaryReason: string | undefined, shapeReason: string | undefined): readonly string[] | undefined {
  const out = [shapeReason, canaryReason].filter((r): r is string => r !== undefined);
  return out.length === 0 ? undefined : out;
}

/** 阻断的 action 序列（block 恒胜；degraded 仅作附加事实）。 */
function blockActions(degraded: boolean): readonly ("blocked_before_forward" | "degraded_observational")[] {
  return degraded ? ["blocked_before_forward", "degraded_observational"] : ["blocked_before_forward"];
}

/**
 * 阻断原因的三级取值：形状覆盖 > checker error 重放 > 内容命中（`rule_hit:<id>`）。
 *
 * 顺序判断而不是 `a ?? b ?? c`：`??` 链让调用点在 CCN 上各记一个分支，
 * 而三级回退的**顺序**才是这里要表达的东西，顺序判断读起来也更直白。
 */
function ruleFromPrimary(primary: BlockingHit | undefined): string | undefined {
  return primary === undefined ? undefined : ruleHitReason(primary.ruleId);
}

function reasonAfterChecks(reqFindings: readonly EvidenceFinding[], cause?: BlockingCause): string | undefined {
  return ruleFromPrimary(cause?.primary) ?? ruleHitFindingReason(reqFindings);
}

function blockReasonOf(reqFindings: readonly EvidenceFinding[], overrideReason?: string, cause?: BlockingCause): string | undefined {
  if (overrideReason !== undefined) return overrideReason;
  const fromErrors = reasonOf(reqFindings);
  if (fromErrors !== undefined) return fromErrors;
  return reasonAfterChecks(reqFindings, cause);
}

/** 请求侧阻断（含 REQ-ESC-001/002 归因与结构化 detail）。 */
/**
 * 阻断 outcome：body 先算 SHA-256，detail 里查重试窗口（只在真实 pre-forward 阻断时记录）；
 * 逃生成功路径不调用本函数。
 */
function blockedOutcome(p: {
  readonly findings: EvidenceFinding[];
  readonly actionTaken: ActionTaken;
  readonly reason: string | undefined;
  readonly body: string;
  readonly detail: BlockDetail;
  readonly requestBodySha256: string;
}): ChatOutcome {
  return {
    status: REJECT_STATUS,
    body: renderRejectionBody(p.reason, p.detail),
    actionTaken: p.actionTaken,
    findings: p.findings,
    reason: p.reason,
    forwardedBody: p.body, canaryMeta: null, // block 前置：编排不进入，链上 sha = 客户端原体
    deliveredChunks: 0,
    scenario: "1",
    requestBodySha256: p.requestBodySha256,
  };
}

interface BlockDetailParams {
  readonly core: GatewayCore;
  readonly body: string;
  readonly reason: string;
  readonly cause?: BlockingCause | undefined;
  readonly shapeHit?: CoverageHit | undefined;
  readonly escapeNote?: string | undefined;
  readonly requestBodySha256?: string | undefined;
}

/** 归因字段：覆盖命中优先，其次规则主因；结构阻断/非规则原因不带这些键。 */
function attributionFields(p: BlockDetailParams): Pick<BlockDetail, "ruleId" | "checker" | "offsets" | "hit" | "jsonPath" | "projectionStatus"> {
  const shape = p.shapeHit;
  if (shape !== undefined) {
    return {
      ruleId: shape.ruleId,
      checker: "egress-secret-scan",
      offsets: [shape.offset],
      hit: shape.hit,
      jsonPath: shape.jsonPath,
      projectionStatus: shape.projectionStatus,
    };
  }
  const primary = isRuleHitReason(p.reason) ? p.cause?.primary : undefined;
  if (primary === undefined) return {};
  return {
    ruleId: primary.ruleId,
    checker: primary.checker,
    ...(primary.offsets !== undefined ? { offsets: primary.offsets } : {}),
    ...(primary.hit !== undefined ? { hit: primary.hit } : {}),
  };
}

function blockingRulesOfDetail(shape: CoverageHit | undefined, cause: BlockingCause | undefined): readonly string[] {
  if (shape !== undefined) return [];
  return cause?.blockingRules ?? [];
}

/** 组装 502 的结构化详情：规则/覆盖/命中摘要 + 重试窗口 + 逃生可用性与 note。 */
function makeBlockDetail(p: BlockDetailParams): BlockDetail {
  const requestBodySha256 = p.requestBodySha256 ?? sha256Hex(p.body);
  const retrySameBody = p.core.blockHistory.seen(requestBodySha256);
  const ruleCause = isRuleHitReason(p.reason) ? p.cause : undefined;
  const escapeAvailable = p.core.escapeGrantDir() !== undefined && isEscapableReason(p.reason);
  return {
    type: diagnose(p.reason).type as DiagnosisType,
    reason: p.reason,
    requestBodySha256,
    ...attributionFields(p),
    blockingRules: blockingRulesOfDetail(p.shapeHit, ruleCause),
    retrySameBody,
    escapeAvailable,
    ...(escapeAvailable && p.escapeNote !== undefined ? { escapeNote: p.escapeNote } : {}),
  };
}

interface BlockOutcomeOptions {
  readonly overrideReason?: string;
  readonly cause?: BlockingCause;
  readonly shapeHit?: CoverageHit;
  readonly escapeNote?: string;
  readonly requestBodySha256?: string;
}

/** 只构造阻断 outcome、不尝试逃生（形状降级等非逃生路径与逃生失败的共用出口）。 */
function blockedOutcomeFor(
  core: GatewayCore,
  findings: EvidenceFinding[],
  degraded: boolean,
  body: string,
  opts: BlockOutcomeOptions = {},
): ChatOutcome {
  const reason = blockReasonOf(findings, opts.overrideReason, opts.cause);
  const detail = makeBlockDetail({
    core,
    body,
    reason: reason ?? "unknown",
    cause: opts.cause,
    shapeHit: opts.shapeHit,
    escapeNote: opts.escapeNote,
    requestBodySha256: opts.requestBodySha256,
  });
  return blockedOutcome({
    findings,
    actionTaken: resolveActionTaken(blockActions(degraded)),
    reason,
    body,
    detail,
    requestBodySha256: detail.requestBodySha256,
  });
}

/**
 * 规则路径阻断（judgeRequest 的 blockWith）：先尝试消费覆盖 grant；成功则请求继续转发
 * （findings 与 degraded 保留），失败则构造 502 并附 attempt.note。
 */
function ruleBlockOutcome(
  core: GatewayCore,
  findings: EvidenceFinding[],
  degraded: boolean,
  body: string,
  cause: BlockingCause,
): BlockResult<ChatOutcome> {
  const reason = blockReasonOf(findings, undefined, cause);
  const attempt = attemptEscape(core.escapeGrantDir(), { reason: reason ?? "unknown", blockingRules: cause.blockingRules });
  if (attempt.escape !== undefined) return { kind: "escaped", escape: attempt.escape };
  return {
    kind: "blocked",
    outcome: blockedOutcomeFor(core, findings, degraded, body, {
      cause,
      ...(attempt.note !== undefined ? { escapeNote: escapeNoteText(attempt.note) } : {}),
    }),
  };
}

/** 阻断状态码保持兼容；body 由诊断表构造。 */
const REJECT_STATUS = HTTP_STATUS.BAD_GATEWAY;

interface UpstreamFailureParams {
  readonly upstream: Awaited<ReturnType<typeof fetch>>;
  readonly degraded: boolean;
  readonly reqFindings: EvidenceFinding[];
  readonly gwReasons: readonly string[] | undefined;
  readonly forwardedBody: string;
  readonly canaryMeta: CanaryRequestMeta | null;
  readonly stream: boolean;
  readonly escape?: EscapeApplication;
}

function upstreamFailureOutcome(p: UpstreamFailureParams): Promise<ChatOutcome> {
  return p.upstream.text().then((body) => ({
    status: p.upstream.status,
    body,
    actionTaken: resolveActionTaken([
      "allowed",
      ...(p.degraded ? (["degraded_observational"] as const) : []),
    ]),
    findings: p.reqFindings,
    reason: reasonOf(p.reqFindings, p.gwReasons),
    forwardedBody: p.forwardedBody, canaryMeta: p.canaryMeta,
    deliveredChunks: 0,
    scenario: p.stream ? "3" : "2",
    ...(p.escape !== undefined ? { escape: p.escape } : {}),
  }));
}

/** canary meta 随声明面并入全部响应侧扫描单元（SL-08 return-scan 判定面）；判定域外保持 declaredMeta 原样。 */
const CANARY_META_KEYS = ["canary_self_entropy", "canary_candidates", "canary_candidates_with_origin"] as const;

function responseMetaFor(canaryMeta: CanaryRequestMeta | null, declaredMeta: Record<string, unknown>): Record<string, unknown> {
  if (canaryMeta === null) return declaredMeta;
  // 逐键构造曾是两个"静默丢弃"点（哨兵、归因面）：加了新键却忘了在这里透传，
  // checker 就永远读不到。改成"按键名清单拷贝"，新键只需登记进 CANARY_META_KEYS。
  const passthrough: Record<string, unknown> = { canary_injected: canaryMeta.canary_injected };
  for (const key of CANARY_META_KEYS) {
    const v = canaryMeta[key];
    if (v !== undefined) passthrough[key] = v;
  }
  return { ...declaredMeta, ...passthrough };
}

/**
 * 0.6.0：把「共享去重」的第二遍扫描结果与常规响应侧结果合并——只替换
 * dangerous-command-scan 这一项（其它 checker 结果原样）。若注入的 checker 集合里
 * 没有该 checker（登记域外），则保留常规结果不动。
 */
function withDedupScan(
  _meta: Record<string, unknown>,
  regular: readonly PolicyInput[],
  dedup: readonly PolicyInput[],
): readonly PolicyInput[] {
  if (dedup.length === 0) return regular;
  const id = dedup[0]!.checkerId;
  return [...regular.filter((i) => i.checkerId !== id), ...dedup];
}

/**
 * 流式扫描的上下文解析（D-09）：advance 缺省为 true；只有 advance 且 windows 本身是
 * WindowStore 时才启用窗口账本；归并重投影（advance=false）给单元打 reprojected 标记，
 * 让 checker 知道这段文本是"已消费内容的重放"。
 */
function resolveStreamScanContext(
  windows: ReadonlyMap<string, ScanWindow>,
  unit: ScanUnit,
  opts?: { readonly advance?: boolean },
): { readonly advance: boolean; readonly ledger: WindowStore | undefined; readonly effectiveUnit: ScanUnit } {
  const advance = opts?.advance !== false;
  const ledger = advance && isWindowStore(windows) ? windows : undefined;
  const effectiveUnit = advance ? unit : { ...unit, meta: { ...unit.meta, [REPROJECTION_META_KEY]: true } };
  return { advance, ledger, effectiveUnit };
}

/** 区间缺席时让键整体不出现（exactOptionalPropertyTypes 下不能用 undefined 赋值）。 */
function spansProp(
  spans: readonly { readonly start: number; readonly end: number }[] | undefined,
): { instructionSpans?: readonly { readonly start: number; readonly end: number }[] } {
  return spans === undefined ? {} : { instructionSpans: spans };
}

function escapeProp(app: EscapeApplication | undefined): { escape?: EscapeApplication } {
  return app === undefined ? {} : { escape: app };
}

interface NonStreamResponseParams {
  readonly core: GatewayCore;
  readonly text: string;
  readonly requestedModel: string | null;
  readonly responseMeta: Record<string, unknown>;
  readonly requestInputs: readonly PolicyInput[];
  /**
   * 请求侧"当前指令"区间。响应侧判定会重新合并请求侧输入，若这里不传，
   * 请求侧已降为 warn 的命中会在响应侧被再次升成 block —— 位置分级就成了摆设。
   */
  readonly instructionSpans?: readonly { readonly start: number; readonly end: number }[];
  readonly reqFindings: EvidenceFinding[];
  readonly forwardedBody: string;
  readonly canaryMeta: CanaryRequestMeta | null;
  readonly gwReasons: readonly string[] | undefined;
  readonly cmdDedup: ReturnType<typeof createDangerousCommandDedup>;
  /** 该请求是否走在受管路由上（响应侧闸门据此决定阻断还是只记录）。 */
  readonly managedRoute: boolean;
  /** REQ-ESC-006：请求侧逃生留痕（透传到本交互 outcome 的 evidence）。 */
  readonly escape?: EscapeApplication;
}

/**
 * 响应侧的两轴判定（REQ-V2bA-14「响应侧同样跑两轴」，code-walkthrough R2 MAJOR-1）。
 *
 * 响应侧此前只接了投影、没有覆盖闸门：受管路由上若投影片段为空、或内容落在未投影字段，
 * 既无 `shape_*` reason 也不 fail-closed。响应同样是"上游写给 agent 的东西"，
 * 它没有理由比请求侧更宽。非受管路由按既有分权只记录不阻断。
 */
function responseShapeReason(p: NonStreamResponseParams): string | undefined {
  const fmt = p.responseMeta.wire_format;
  // 只对**新协议**启用响应侧闸门：Chat 响应的既有语义（上游可能带各种字段）
  // 不在本 sprint 的改动面内，贸然收紧会误伤存量流量。两种新协议没有这样的历史包袱。
  if (fmt !== "anthropic-messages" && fmt !== "openai-responses") return undefined;
  // 受管标志必须与请求侧同源（R3：此前硬编码 true，使任何新协议响应都 502，
  // 与非受管"只记录不阻断"的分权直接矛盾）。
  return shapeVerdict("response", tryParseJson(p.text), null, p.managedRoute === true).reason ?? undefined;
}

/**
 * 响应阶段的判定域（REQ-ESC-006）：请求逃生已豁免的请求侧 finding 不得在响应阶段
 * 再次阻断同一请求——响应阶段只判响应输入。未逃生时保留既有的"请求+响应"合并判定。
 */
function responseDecisionFor(p: NonStreamResponseParams, combinedResp: readonly PolicyInput[]): ReturnType<typeof decideRequestAndResponse> {
  const acceptedRules = p.core.acceptedRules();
  if (p.escape !== undefined) return decide(combinedResp, { acceptedRules });
  return decideRequestAndResponse(p.requestInputs, combinedResp, {
    acceptedRules,
    ...spansProp(p.instructionSpans),
  });
}

function handleNonStreamResponse(p: NonStreamResponseParams): ChatOutcome {
  const combinedResp = scanResponseBothWays(p);
  const shapeReason = responseShapeReason(p);
  // 分组判定（#15）：请求输入带指令区间，响应输入不带——两者的 offset 不在同一坐标系。
  const decision = responseDecisionFor(p, combinedResp);
  const findings = [...p.reqFindings, ...flattenFindings(combinedResp)];
  return decision.action === "block" || shapeReason !== undefined
    ? nonStreamBlockedOutcome(p, decision, findings, shapeReason)
    : nonStreamAllowedOutcome(p, decision, findings);
}

/** 响应扫两遍：常规扫描 + 与请求侧共享去重的第二遍（响应复述同一命令不再二次告警）。 */
function scanResponseBothWays(p: NonStreamResponseParams): readonly PolicyInput[] {
  const respInputs = p.core.scanResponseNonStream(p.text, p.requestedModel, p.responseMeta);
  const dedupInputs = p.core.scanWithDangerousCommandDedup(
    buildResponseScanUnit(p.text, tryParseJson(p.text), p.requestedModel, "non-stream", p.responseMeta),
    p.cmdDedup,
  );
  return withDedupScan(p.responseMeta, respInputs, dedupInputs);
}

/** 响应阶段拦截：不交付任何字节。 */
function nonStreamBlockedOutcome(
  p: NonStreamResponseParams,
  decision: PolicyDecision,
  findings: EvidenceFinding[],
  shapeReason: string | undefined,
): ChatOutcome {
  return {
    status: HTTP_STATUS.BAD_GATEWAY,
    body: "",
    actionTaken: resolveActionTaken([
      "blocked_before_deliver",
      ...(decision.degraded ? (["degraded_observational"] as const) : []),
    ]),
    findings,
    reason: reasonOf(findings, gatewayReasonsOf(shapeReason, p.gwReasons?.[0])),
    forwardedBody: p.forwardedBody,
    canaryMeta: p.canaryMeta,
    deliveredChunks: 0,
    scenario: "2",
    ...(p.escape !== undefined ? { escape: p.escape } : {}),
  };
}

/** 放行（可能附 warn 或降级标记）。 */
function nonStreamAllowedOutcome(p: NonStreamResponseParams, decision: PolicyDecision, findings: EvidenceFinding[]): ChatOutcome {
  const actionTaken = resolveActionTaken([
    "allowed",
    ...(decision.action === "warn" ? (["warned"] as const) : []),
    ...(decision.degraded ? (["degraded_observational"] as const) : []),
  ]);
  return {
    status: HTTP_STATUS.OK,
    body: p.text,
    actionTaken,
    findings,
    reason: reasonOf(findings, p.gwReasons),
    forwardedBody: p.forwardedBody,
    canaryMeta: p.canaryMeta,
    deliveredChunks: 1,
    scenario: "2",
    ...(p.escape !== undefined ? { escape: p.escape } : {}),
  };
}

/**
 * 上游 POST 的边界封装：`fetch` 的网络层异常（DNS / 连接重置 / TLS）在此翻译成带阶段标记的错误，
 * 由 server 的 dispatch 兜底路径统一收敛为 502 + evidence（rule_id 直接携带该消息，便于区分
 * "转发阶段就失败"与"扫描内部异常"）。其余 `!upstream.ok` 属协议层，走正常 outcome 分支。
 */
async function postToUpstream(url: string, forwardedBody: string, authorization: string | undefined): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: forwardedBody,
    });
  } catch (err) {
    throw new Error(`upstream fetch failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * 端到端 handler：接收 req（HTTP），向 upstream 转发 + 扫描 + 落 evidence。
 * 该函数是 gateway 层的"骨架"，测试通过 mock-upstream 集成。
 */
/**
 * 形状阻断 outcome：仅覆盖缺口阻断（`shape_partial_coverage`，唯一会写诊断记录的阻断）在诊断开启时
 * 携带已算出的 request_body_sha256，供 evidence 写入复用；其余形状阻断不为此多算一次 hash。
 */
interface ShapeGateResult {
  readonly outcome?: ChatOutcome;
  readonly escape?: EscapeApplication;
}

/** 形状阻断的逃生判定：命中并消费 grant → 继续转发；否则构造带 shapeHit 的 502。 */
function shapeBlockOutcome(
  core: GatewayCore,
  body: string,
  reason: string,
  shapeHit: CoverageHit | undefined,
  requestBodySha256?: () => string,
): ShapeGateResult {
  const attempt = attemptEscape(core.escapeGrantDir(), { reason, blockingRules: [] });
  if (attempt.escape !== undefined) return { escape: attempt.escape };
  return {
    outcome: blockedOutcomeFor(core, [], false, body, {
      overrideReason: reason,
      ...(shapeHit !== undefined ? { shapeHit } : {}),
      ...(attempt.note !== undefined ? { escapeNote: escapeNoteText(attempt.note) } : {}),
      ...(requestBodySha256 !== undefined ? { requestBodySha256: requestBodySha256() } : {}),
    }),
  };
}

/** 仅当形状判定确实阻断时尝试逃生（非阻断/非受管路径不读 grant 目录）。 */
function shapeGateOf(
  core: GatewayCore,
  body: string,
  judge: { readonly blockReason?: string; readonly shape: { readonly coverageHit?: CoverageHit } },
  requestBodySha256?: () => string,
): ShapeGateResult {
  if (judge.blockReason === undefined) return {};
  return shapeBlockOutcome(core, body, judge.blockReason, judge.shape.coverageHit, requestBodySha256);
}

/** 诊断关闭 = 不构造；开启 = 延迟并记忆一次 sha256Hex(body)：只有真落记录或 shape 阻断时才计算。 */
function coverageDiagnosticContext(core: GatewayCore, req: { readonly body: string; readonly requestId: string; readonly sessionId: string; readonly client: string; readonly providerId: string }): import("./coverage-diagnostics.ts").CoverageDiagnosticContext | undefined {
  if (!core.coverageDiagnosticsEnabled()) return undefined;
  let cached: string | undefined;
  const getRequestBodySha256 = (): string => (cached ??= sha256Hex(req.body));
  return { sink: core.coverageDiagnosticSink, requestId: req.requestId, sessionId: req.sessionId, route: `${req.client}/${req.providerId}`, getRequestBodySha256 };
}

export async function handleChatCompletions(
  core: GatewayCore,
  req: { body: string; headers: Record<string, string>; upstreamUrl: string; requestId: string; sessionId: string; turnId: string; client: string; providerId: string; endpointHost: string; transport: "stream" | "non-stream"; routePrefix?: string | null; managedRoute?: boolean },
): Promise<ChatOutcome> {
  // transport 由 server 层判定后下传（单一真相源）：本层不再自行从 headers/body 重判。
  const { transport } = req;
  const stream = transport === "stream";
  const cmdDedup = createDangerousCommandDedup();
  // SL-05（REQ-V2bA-14/15）：先判形状——认不出的形态在这里就阻断，
  // 不让它走到"扫了但什么都没扫到、然后判 clean"那条路。
  // 形状判定两条路都必须做（非受管也要记 reason，REQ-15），但**解析只做一次**：
  // 解析结果直接交给 scanRequest 复用，避免同一份 body 被 JSON.parse 两遍。
  // CI 的 G2 512KB 档实测：多解析一次就是 0.44ms，足以把这一档推过门槛。
  const reqParsed = tryParseJson(req.body);
  const coverageDiagnostic = coverageDiagnosticContext(core, req);
  const judge = judgeShape({ ...req, coverageDiagnostics: core.coverageDiagnosticsEnabled(), coverageDiagnostic }, reqParsed);
  const shapeGate = shapeGateOf(core, req.body, judge, coverageDiagnostic?.getRequestBodySha256);
  if (shapeGate.outcome !== undefined) return shapeGate.outcome;
  const shapeEscape = shapeGate.escape;
  const degradedReason = judge.degradedReason;
  const reqScan = core.scanRequest(req.body, req.headers, transport, cmdDedup, shapeFormat(judge.shape), reqParsed);
  const reqVerdict = judgeRequest(reqScan.inputs, reqScan.scanUnit.meta, req.body, {
    acceptedRules: () => core.acceptedRules(),
    flatten: flattenFindings,
    declaredMeta: declaredToolsMeta,
    blockWith: (f, degraded, body, cause) => ruleBlockOutcome(core, f, degraded, body, cause),
  });
  if (reqVerdict.outcome !== null) return reqVerdict.outcome;
  const escapeApp = shapeEscape ?? reqVerdict.escape;
  // canary 注入编排（D-04）：先于 fetch，注入后体作为转发体；请求侧扫描仍以客户端原体为准。
  const canaryStep = orchestrateCanary(core, canaryRequest(req, judge.shape));
  // 转发到 upstream（体 = 注入编排产出：受管路径为注入后体，其余为原体）
  const upstream = await postToUpstream(req.upstreamUrl, canaryStep.forwardedBody, req.headers.authorization);
  return deliverUpstream({
    core,
    upstream,
    stream,
    requestedModel: requestedModelOf(reqScan.scanUnit),
    // canary meta 随声明面并入全部响应侧扫描单元（SL-08 return-scan 判定面）；判定域外保持 declaredMeta 原样。
    responseMeta: responseMetaFor(canaryStep.meta, reqVerdict.declaredMeta),
    requestInputs: reqScan.inputs,
    ...spansProp(instructionSpansOf(reqScan.scanUnit.meta)),
    cmdDedup,
    degraded: reqVerdict.degraded,
    reqFindings: reqVerdict.reqFindings,
    forwardedBody: canaryStep.forwardedBody,
    canaryMeta: canaryStep.meta,
    gwReasons: gatewayReasonsOf(canaryStep.gatewayReason, degradedReason),
    managedRoute: req.managedRoute === true,
    ...escapeProp(escapeApp),
  });
}

function canaryRequest(req: Parameters<typeof handleChatCompletions>[1], shape: { readonly format: WireFormat | null }): CanaryRequest {
  return { ...req, ...(shape.format === null ? {} : { wireFormat: shape.format }) };
}

/** 该线格式是否支持 canary 注入（协议表是唯一权威：chat 为 true，其余为 false）。 */
function supportsCanaryInjection(format: WireFormat): boolean {
  return protocolFor(format)?.canaryInjection === true;
}

/** 形状判定给出的线格式 → scanRequest 的协议参数（未识别时 undefined，走既有 Chat 投影）。 */
function shapeFormat(shape: { readonly format: WireFormat | null }): { readonly format: WireFormat } | undefined {
  return shape.format === null ? undefined : { format: shape.format };
}

/** 请求扫描单元里声明的 response model（缺声明即 null）。 */
function requestedModelOf(unit: ScanUnit): string | null {
  return (unit.meta.model_requested as string | undefined) ?? null;
}

/** 上游已应答后的三分支交付（非 2xx / 非流式 / 流式）——主 handler 只保留请求侧骨架。 */
interface UpstreamDelivery {
  readonly core: GatewayCore;
  readonly upstream: Response;
  readonly stream: boolean;
  readonly requestedModel: string | null;
  readonly responseMeta: Record<string, unknown>;
  readonly requestInputs: readonly PolicyInput[];
  /**
   * 请求侧「当前指令」区间（#15）。`handleChatCompletions` 已经用 `spansProp(...)`
   * 把它带进了这个对象，但类型与两个下游分支此前都没接——spread 不触发多余属性检查，
   * 所以属性在运行时存在却从未被读取。现在显式声明并透传。
   */
  readonly instructionSpans?: readonly { readonly start: number; readonly end: number }[];
  readonly degraded: boolean;
  readonly reqFindings: EvidenceFinding[];
  readonly forwardedBody: string;
  readonly canaryMeta: CanaryRequestMeta | null;
  readonly gwReasons: readonly string[] | undefined;
  /** 该请求是否走在受管路由上（响应侧闸门据此决定阻断还是只记录）。 */
  readonly managedRoute: boolean;
  /** 危险命令去重状态（请求侧已消费），透传给响应侧各路径。 */
  readonly cmdDedup: ReturnType<typeof createDangerousCommandDedup>;
  /** REQ-ESC-006：请求侧逃生留痕。 */
  readonly escape?: EscapeApplication;
}

async function deliverUpstream(d: UpstreamDelivery): Promise<ChatOutcome> {
  if (!d.upstream.ok) {
    return upstreamFailureOutcome({
      upstream: d.upstream,
      degraded: d.degraded,
      reqFindings: d.reqFindings,
      gwReasons: d.gwReasons,
      forwardedBody: d.forwardedBody,
      canaryMeta: d.canaryMeta,
      stream: d.stream,
      ...escapeProp(d.escape),
    });
  }
  if (!d.stream) {
    return handleNonStreamResponse({
      core: d.core,
      text: await d.upstream.text(),
      requestedModel: d.requestedModel,
      responseMeta: d.responseMeta,
      requestInputs: d.requestInputs,
      ...spansProp(d.instructionSpans),
      reqFindings: d.reqFindings,
      forwardedBody: d.forwardedBody,
      canaryMeta: d.canaryMeta,
      gwReasons: d.gwReasons,
      cmdDedup: d.cmdDedup,
      managedRoute: d.managedRoute,
      ...escapeProp(d.escape),
    });
  }
  // 流式：tee（逐帧交付逻辑独立成 handleStreaming，主 handler 只保留分支骨架）
  return handleStreaming({
    core: d.core,
    helpers: {
      flatten: flattenFindings,
      reasonOf,
      withDedupScan,
    },
    body: d.upstream.body,
    requested: d.requestedModel,
    responseMeta: d.responseMeta,
    requestInputs: d.requestInputs,
    ...spansProp(d.instructionSpans),
    degraded: d.degraded,
    reqFindings: d.reqFindings,
    forwardedBody: d.forwardedBody,
    canaryMeta: d.canaryMeta,
    gwReasons: d.gwReasons,
    cmdDedup: d.cmdDedup,
    ...escapeProp(d.escape),
  }, (id) => CHECKER_THREAT_BY_ID[id]);
}

/** D-10 第二层：verdict=error 的输入本身落一条 error 条目（rule_id 承载成因）。
 * threat 从 CheckerSpec.threat 经 PolicyInput 下传——单一声明，缺登记即显式失败；
 * 缺 reason 归一为 scanner_error，保证 reasonOf 不会静默丢条目（§4.5）。 */
function errorFindingOf(input: PolicyInput): EvidenceFinding | null {
  if (input.result.verdict !== "error") return null;
  const threat = input.threat ?? CHECKER_THREAT_BY_ID[input.checkerId];
  if (threat === undefined) {
    throw new Error(`D-10: checker '${input.checkerId}' has no threat mapping (registration defect)`);
  }
  return {
    checker: input.checkerId,
    threat,
    verdict: "error",
    rule_id: input.result.reason ?? "scanner_error",
  };
}

function toEvidenceFinding(f: Finding): EvidenceFinding {
  return {
    checker: f.checker,
    threat: f.threat,
    verdict: f.verdict,
    ...(f.severity !== undefined ? { severity: f.severity } : {}),
    ...(f.offsets !== undefined ? { offsets: f.offsets } : {}),
    ...(f.rule_id !== undefined ? { rule_id: f.rule_id } : {}),
    // P1-2：命中来源会话键（canary 串入归因）。逐字段构造会静默丢弃它，必须显式透传，
    // 否则 checker 算出了 origin 却永远进不了证据链（"看起来实现了、实际没生效"）。
    ...(f.origin !== undefined ? { origin: f.origin } : {}),
  };
}

/**
 * 流式留痕去重账本：checkerId → 本请求已记过的 rule_id。
 *
 * 只收 `dedupeStreamFindings: "per-request"` 的 checker（见 CheckerSpec），且只在流式路径
 * 使用。缺席（非流式、归并重投影）时一律全量保留——非流式一次调用只跑一遍，没有可去重的
 * 东西，多传一个空账本只会多一条分支。
 *
 * 删的是**重复留痕**，不是判定：PolicyInput 原样交给 decide()，action 与 reason 不受影响。
 */
type FindingLedger = Map<string, Set<string>>;

/** 按账本去重：本请求记过 → true（调用方跳过）。 */
function dedupeByLedger(ledger: FindingLedger): (checkerId: string, ruleId: string) => boolean {
  return (checkerId, ruleId) => {
    const seen = ledger.get(checkerId) ?? new Set<string>();
    ledger.set(checkerId, seen);
    if (seen.has(ruleId)) return true;
    seen.add(ruleId);
    return false;
  };
}

/**
 * 本 checker 在本请求的重复判定；`undefined`（不传）即全量保留。
 *
 * 拆出来是因为"是否 per-request""是否有账本"是两条正交的取值，留在 flattenFindings 里
 * 会让它的圈复杂度跟着去重策略的每次扩展一起涨。
 */
function perRequestSkip(i: PolicyInput, ledger: FindingLedger | undefined): ((checkerId: string, ruleId: string) => boolean) | undefined {
  const perRequest = ledger !== undefined && REGISTRY.some((c) => c.id === i.checkerId && c.dedupeStreamFindings === "per-request");
  return perRequest ? dedupeByLedger(ledger) : undefined;
}

/**
 * 一条 PolicyInput 的留痕：error 条目在前，其后是（可去重的）checker findings。
 * 去重与连接拆成两层：`keptEvidence` 只做筛选，主循环只做拼接，各自的分支数各自记。
 */
function keptEvidence(i: PolicyInput, skip: ((checkerId: string, ruleId: string) => boolean) | undefined): PolicyInput["result"]["evidence"] {
  if (skip === undefined) return i.result.evidence;
  // 无 rule_id 的 finding 无从比对：宁可重复也不合并（不同命中可能只是没写 rule_id）。
  return i.result.evidence.filter((f) => f.rule_id === undefined || !skip(i.checkerId, f.rule_id));
}

function flattenFindings(inputs: readonly PolicyInput[], ledger?: FindingLedger): EvidenceFinding[] {
  const out: EvidenceFinding[] = [];
  for (const i of inputs) {
    const errorFinding = errorFindingOf(i);
    if (errorFinding !== null) out.push(errorFinding);
    for (const f of keptEvidence(i, perRequestSkip(i, ledger))) out.push(toEvidenceFinding(f));
  }
  return out;
}

/**
 * 一条 PolicyInput 的留痕：error 条目在前，其后是（可去重的）checker findings。
 * 去重与连接拆成两层：`keptEvidence` 只做筛选，主循环只做拼接，各自的分支数各自记。
 */
export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/**
 * 跑一条请求侧 checker；没有非流式实现则返回 null（该 spec 不参与本侧判定）。
 *
 * 写成模块级函数而不是 `GatewayCore` 的方法：那个类的方法数已到上限，
 * 而这段逻辑只需要一个"取预算"的回调，不依赖实例的其它状态。
 *
 * 危险命令走共享去重入口（0.6.0）：请求侧与响应侧同一份状态，其它 checker 不受影响。
 */
function runRequestSpec(
  spec: CheckerSpec,
  scanUnit: ScanUnit,
  defaultBudget: number,
  cmdDedup: ReturnType<typeof createDangerousCommandDedup>,
  budgetOf: (id: string, fallback: number) => number,
): PolicyInput | null {
  const fn = spec.runNonStream as NonStreamChecker | undefined;
  if (!fn) return null;
  const run = DEDUP_CHECKER_IDS.has(spec.id)
    ? (u: ScanUnit) => checkDangerousCommandWithDedup(u, cmdDedup)
    : fn;
  const result = safeRun(run, scanUnit, budgetOf(spec.id, defaultBudget));
  return { checkerId: spec.id, safetyClass: spec.safetyClass, threat: spec.threat, result };
}
