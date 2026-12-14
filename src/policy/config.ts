// @no-test-required: 测试在 tests/unit/policy/config.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { DAY_MS } from "../shared/time-constants.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * 策略可配置化的边界（设计：docs/plans/2026-11-27-v3-policy-config.md）。
 *
 * 本模块存在的理由：`credential-file-read` 是全系统唯一有阻断权的规则。
 * 开放配置后，它可以被一行 JSON 降级成 `warn`——改配置的人多半刚被误报折磨过，
 * 降级在他看来是"修复问题"，实际是拆防线。
 *
 * ## 命名修正（delphi 评审 R5 可行席指出）
 *
 * 早期版本把这里叫"禁止降级"，但实现是"登记后允许"——**名字与行为不符**。
 * 一个自称禁止、实际可放行的机制比没有机制更糟：它给人"这个开关关不上"的错觉。
 *
 * 现在如实命名：阻断规则的降级是**风险接受**（risk acceptance），不是禁止。
 * 网关不阻止你，但它会让你每一次都看见自己在做什么：
 *   - 必须写明理由
 *   - 必须带 ≤90 天有效期
 *   - 每次启动进 evidence、doctor 显示 DEGRADED（不是 FAIL——网关仍在跑）
 *
 * 三类配置：
 *   A 偏好        — 完全可配，不影响防护
 *   B 观测类降级  — 可配，记入 degraded
 *   C 阻断类降级  — 允许，但**必须声明为风险接受**（reason + expires_at）
 */

/** 允许的 finding 动作。 */
import type { AcknowledgedRisk, FindingAction, PolicyConfig, PolicyConfigFile, PolicyOverride } from "./config-types.ts";

export type { AcknowledgedRisk, FindingAction, PolicyConfig, PolicyConfigFile, PolicyOverride };

const ALLOWED_ACTIONS: ReadonlySet<string> = new Set(["allow", "warn", "block"]);

/** 阻断规则白名单（与 checkers 层同源，此处复制以避免 policy → checkers 的额外耦合）。 */
const PROTECTED_RULES: ReadonlySet<string> = new Set(["credential-file-read"]);

/** 豁免有效期上限（设计文档：没有上限的话写 2099 就等于永久关闭）。 */
export const ACK_MAX_DAYS = 90;



const OK: PolicyConfig = Object.freeze({ status: "ok", degraded: [], acceptedRisks: [], fallback: false });

function rejected(error: string): PolicyConfig {
  // AC-8：配置错误 → 回退默认，degraded 为空（没有降级生效）。
  // 最初的版本是 fail-fast（拒绝启动），自审时推翻了：安全网关的核心价值是"它在拦"，
  // 而不是"它的配置正确"。一个起不来的网关会让用户干脆放弃使用。
  return { status: "rejected", degraded: [], acceptedRisks: [], fallback: true, error };
}

/** 该 override 是否试图降级一条受保护的阻断规则。 */
function isProtectedDowngrade(o: PolicyOverride): boolean {
  if (o.rule_id === undefined) return false;
  if (!PROTECTED_RULES.has(o.rule_id)) return false;
  return o.finding_action !== "block";
}

/** 找到覆盖该 rule 的豁免登记（没有则 undefined）。 */
function ackFor(config: PolicyConfigFile, ruleId: string): AcknowledgedRisk | undefined {
  return (config.acknowledged_risks ?? []).find((a) => a.rule_id === ruleId);
}

/** 理由最小长度（技术席 R5：防止 "x" 这类占位符绕过）。 */
export const ACK_MIN_REASON_LENGTH = 10;

/** ISO-8601 UTC 严格形态：不接受 Date.parse 的各种宽松变体。 */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** 豁免登记是否合法（AC-2/AC-3）。返回错误串或 null。 */
/** 校验 `expires_at` 的形态与时效；通过返回 null。 */
function validateExpiry(ack: AcknowledgedRisk, nowMs: number): string | null {
  const prefix = `acknowledged_risks[${ack.rule_id}]`;
  const shapeProblem = expiryShapeProblem(ack, prefix);
  if (shapeProblem !== null) return shapeProblem;
  return expiryRangeProblem(Date.parse(ack.expires_at), ack.expires_at, prefix, nowMs);
}

/** 时间字面量的形态：必须是 ISO-8601 UTC 且可解析。 */
function expiryShapeProblem(ack: AcknowledgedRisk, prefix: string): string | null {
  if (typeof ack.expires_at !== "string") return `${prefix}: expires_at is required`;
  if (!ISO_UTC.test(ack.expires_at)) return `${prefix}: expires_at 必须是 ISO-8601 UTC（如 2026-12-31T00:00:00Z）`;
  if (Number.isNaN(Date.parse(ack.expires_at))) return `${prefix}: expires_at 不是合法时间`;
  return null;
}

/** 时间语义：不能已过期，也不能一次接受过久（否则"有期限"名不副实）。 */
function expiryRangeProblem(expiry: number, raw: string, prefix: string, nowMs: number): string | null {
  if (expiry <= nowMs) return `${prefix}: expired at ${raw}`;
  if (expiry - nowMs > ACK_MAX_DAYS * DAY_MS) return `${prefix}: expires_at 超过 ${ACK_MAX_DAYS} 天上限`;
  return null;
}

function validateAck(ack: AcknowledgedRisk, nowMs: number): string | null {
  if (typeof ack.reason !== "string" || ack.reason.trim().length < ACK_MIN_REASON_LENGTH) {
    return `acknowledged_risks[${ack.rule_id}]: reason 至少 ${ACK_MIN_REASON_LENGTH} 个字符（说明为什么承担这个风险）`;
  }
  return validateExpiry(ack, nowMs);
}

/** 校验整份配置的形状（schema_version / finding_action 合法性）。 */
function validateShape(config: PolicyConfigFile): string | null {
  if (config.schema_version !== 1) return `unsupported schema_version: ${String(config.schema_version)}`;
  for (const o of config.overrides ?? []) {
    if (!ALLOWED_ACTIONS.has(o.finding_action)) {
      return `overrides[${o.checker}]: invalid finding_action ${String(o.finding_action)}`;
    }
  }
  return null;
}

/** 逐条校验 override 与豁免，产出降级清单。 */
function collectDegraded(config: PolicyConfigFile, nowMs: number): DegradedResult {
  const degraded: string[] = [];
  const acceptedRisks: string[] = [];
  for (const o of config.overrides ?? []) {
    const step = classifyOverride(config, o, nowMs);
    if ("error" in step) return step;
    pushIfPresent(degraded, step.entry);
    pushIfPresent(acceptedRisks, step.acknowledged);
  }
  return { degraded, acceptedRisks };
}

function pushIfPresent(list: string[], v: string | null): void {
  if (v !== null) list.push(v);
}

type DegradedResult = { degraded: string[]; acceptedRisks: string[] } | { error: string };
type OverrideStep = { error: string } | { entry: string | null; acknowledged: string | null };

/**
 * 单条 override 的分类结果。
 *
 * B 类（观测类降级）只需记入降级清单；A 类（受保护规则）必须有未过期的登记，
 * 否则整份配置被拒——放宽一条受保护规则却不留痕是这里唯一不允许的事。
 */
function classifyOverride(config: PolicyConfigFile, o: PolicyOverride, nowMs: number): OverrideStep {
  if (!isProtectedDowngrade(o)) {
    return { entry: o.finding_action === "block" ? null : o.checker, acknowledged: null };
  }
  return acknowledgeProtected(config, o, nowMs);
}

/** 受保护规则降级：必须有登记，且登记本身要有效。 */
function acknowledgeProtected(config: PolicyConfigFile, o: PolicyOverride, nowMs: number): OverrideStep {
  const ack = ackFor(config, o.rule_id!);
  if (ack === undefined) {
    return {
      error: `overrides: 尝试降级受保护规则 ${o.rule_id}（block → ${o.finding_action}）但缺少 acknowledged_risks 登记`,
    };
  }
  const problem = validateAck(ack, nowMs);
  if (problem !== null) return { error: problem };
  return { entry: o.rule_id!, acknowledged: o.rule_id! };
}

/**
 * 加载策略配置。
 *
 * @param now 时钟注入——有效期判定不该依赖不可测的真实时间。
 */
/** 读并解析策略配置；失败返回错误串。 */
function readPolicyFile(path: string): { readonly config: PolicyConfigFile } | { readonly error: string } {
  try {
    return { config: JSON.parse(readFileSync(path, "utf8")) as PolicyConfigFile };
  } catch (err) {
    return { error: `配置无法解析：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function loadPolicyConfig(path: string, opts: { readonly now?: () => number } = {}): PolicyConfig {
  if (!existsSync(path)) return OK; // 没有配置 = 默认策略，不是错误
  const first = firstRejection(path);
  return "value" in first ? first.value : finishLoad(first.config, (opts.now ?? Date.now)());
}

/** 逐步校验直到第一次拒绝；全部通过时返回解析出的配置。 */
function firstRejection(path: string): { config: PolicyConfigFile } | { value: PolicyConfig } {
  const read = readPolicyFile(path);
  if ("error" in read) return { value: rejected(read.error) };
  const shapeError = validateShape(read.config);
  return shapeError === null ? { config: read.config } : { value: rejected(shapeError) };
}

/** 形状校验通过后的最后一步：把 override 分类成降级清单（含拒绝条件）。 */
function finishLoad(config: PolicyConfigFile, nowMs: number): PolicyConfig {
  const result = collectDegraded(config, nowMs);
  if ("error" in result) return rejected(result.error);
  return { status: "ok", degraded: result.degraded, acceptedRisks: result.acceptedRisks, fallback: false };
}

/** 续期审计条目：谁在何时把哪条风险接受续到了什么时候。 */
export interface RenewAudit {
  readonly rule_id: string;
  readonly days: number;
  readonly renewed_at: string;
  readonly expires_at: string;
}

/** 续期结果。 */
export interface RenewResult {
  readonly status: "ok" | "rejected";
  readonly error?: string;
  /** 续期后的到期时刻（ISO-8601）。 */
  readonly expiresAt?: string;
  /**
   * 审计条目（delphi R4 架构席建议）。
   *
   * 风险接受本身是用户权利，但"续了多久、什么时候续的"应当可查——
   * 否则"每 90 天续一次"就是一个日志上看不见的永久降级。
   */
  readonly audit?: RenewAudit;
}

/**
 * 续期一条已声明的风险接受。
 *
 * 为什么需要这个命令（delphi 可行席指出的闭环缺口）：90 天上限逼用户重新面对决定，
 * 但如果重新面对的唯一方式是手改 JSON，那"摩擦"就退化成了"复制粘贴同一个理由"。
 * 一个显式命令至少留下"我在某天主动续了期"的痕迹。
 *
 * **续期仍受 90 天上限约束**：它不是"永久化"的后门，只是把重新评估的动作变得明确。
 */
/** 续期参数校验：天数合法且不超过上限。 */
function validateRenewDays(days: number): string | null {
  if (!Number.isFinite(days) || days <= 0) return `days 必须是正整数，收到 ${days}`;
  if (days > ACK_MAX_DAYS) return `续期天数不能超过 ${ACK_MAX_DAYS} 天`;
  return null;
}

/** 读配置；失败返回错误串而不是抛。 */
function readConfigForRenew(path: string): { readonly config: PolicyConfigFile } | { readonly error: string } {
  if (!existsSync(path)) return { error: `配置文件不存在：${path}` };
  try {
    return { config: JSON.parse(readFileSync(path, "utf8")) as PolicyConfigFile };
  } catch (err) {
    return { error: `配置无法解析：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 推出新配置并校验；失败返回错误串。 */
function applyRenewal(
  config: PolicyConfigFile,
  ruleId: string,
  expiresAt: string,
  nowMs: number,
): { readonly next: PolicyConfigFile } | { readonly error: string } {
  const risks = config.acknowledged_risks ?? [];
  if (!risks.some((r) => r.rule_id === ruleId)) return { error: `没有找到 rule_id=${ruleId} 的风险接受登记` };

  const updated = risks.map((r) => (r.rule_id === ruleId ? { ...r, expires_at: expiresAt } : r));
  const next: PolicyConfigFile = { ...config, acknowledged_risks: updated };
  // 续期后必须仍是合法配置，否则拒绝写盘——不制造一份加载不了的文件
  const problem = validateShape(next) ?? validateAck(updated.find((r) => r.rule_id === ruleId)!, nowMs);
  return problem === null ? { next } : { error: problem };
}

/** 写回续期后的配置；写失败要报错（用户以为续期成功最危险）。 */
function writeRenewal(path: string, next: PolicyConfigFile, expiresAt: string): RenewResult {
  try {
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  } catch (err) {
    return { status: "rejected", error: `写入失败：${err instanceof Error ? err.message : String(err)}` };
  }
  return { status: "ok", expiresAt };
}

/**
 * 续期一条已声明的风险接受。
 *
 * 为什么需要这个命令（delphi 可行席指出的闭环缺口）：90 天上限逼用户重新面对决定，
 * 但如果重新面对的唯一方式是手改 JSON，那"摩擦"就退化成了"复制粘贴同一个理由"。
 * 一个显式命令至少留下"我在某天主动续了期"的痕迹。
 *
 * **续期仍受 90 天上限约束**：它不是"永久化"的后门，只是把重新评估的动作变得明确。
 */
export function renewPolicyRisk(
  path: string,
  ruleId: string,
  days: number,
  opts: { readonly now?: () => number } = {},
): RenewResult {
  const gate = renewalGate(path, days);
  if ("error" in gate) return gate;
  const nowMs = (opts.now ?? Date.now)();
  const expiresAt = new Date(nowMs + days * DAY_MS).toISOString();
  const applied = applyRenewal(gate.config, ruleId, expiresAt, nowMs);
  if ("error" in applied) return { status: "rejected", error: applied.error };
  return renewWithAudit(path, applied.next, { ruleId, days, nowMs, expiresAt });
}

/** 续期前置条件：天数合法 + 配置可读。任一不成立即终止。 */
function renewalGate(path: string, days: number): { config: PolicyConfigFile } | { status: "rejected"; error: string } {
  const dayProblem = validateRenewDays(days);
  if (dayProblem !== null) return { status: "rejected", error: dayProblem };
  const read = readConfigForRenew(path);
  return "error" in read ? { status: "rejected", error: read.error } : { config: read.config };
}

/** 落盘 + 返回审计条目（谁在何时把哪条风险续到了什么时候）。 */
function renewWithAudit(
  path: string,
  next: PolicyConfigFile,
  a: { readonly ruleId: string; readonly days: number; readonly nowMs: number; readonly expiresAt: string },
): RenewResult {
  const written = writeRenewal(path, next, a.expiresAt);
  if (written.status !== "ok") return written;
  return {
    ...written,
    audit: { rule_id: a.ruleId, days: a.days, renewed_at: new Date(a.nowMs).toISOString(), expires_at: a.expiresAt },
  };
}
