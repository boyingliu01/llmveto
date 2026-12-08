/**
 * Checker 的注册契约：`CheckerSpec` 与它的作用侧推导（2026-12-04 从 `types.ts` 拆出）。
 *
 * 与 `types.ts`（扫描单元的形状）分开：后者描述"交给 checker 什么"，这里描述
 * "checker 如何被登记与分派"。两者的变更节奏不同——加一个 checker 只动这里，
 * 改扫描单元的投影面才动 `types.ts`。
 */
import type { Direction, NonStreamChecker, StreamChecker } from "./types.ts";

/** checker 的实际作用侧集合（缺省 = {side}；见 CheckerSpec.sides）。 */
export function directionsOf(spec: { readonly side: Direction; readonly sides?: readonly Direction[] }): readonly Direction[] {
  return spec.sides ?? [spec.side];
}

export interface CheckerSpec {
  readonly id: string;
  /** 主作用侧（单一来源：策略映射、文档与 evidence 归属都以它为准）。 */
  readonly side: Direction;
  /**
   * 额外作用侧（0.6.0）。缺省时作用域就是 `{side}`；声明后 checker 在两侧都参与分派。
   * 为什么需要：凭据出境的真实形态是「上游要求 agent 用 read 工具读 `~/.ssh/id_rsa`」——
   * 这条指令从**响应**下发、被读文件路径出现在**请求**里，只挂单侧的 checker 只能看见一半
   * （2026-11-24 本机实测：本会话 32 个读工具调用无一进入判定面）。
   * 不变量：分派集合仍是枚举（registry ∩ 请求/响应），不是"所有 checker 到处跑"；
   * 每个 checker 用 `directionsOf(spec)` 自行确认本条侧是否适用。
   */
  readonly sides?: readonly Direction[];
  readonly synchronous: true;
  readonly safetyClass: boolean;
  /**
   * 流式路径的留痕去重范围（2026-12-03）。
   *
   * 逐帧窗口是为**跨帧才完整**的载荷设计的（arguments 分片、隐形字符转义被帧边界切开）。
   * 对"每帧都在回答同一个问题"的 checker，逐帧重算会把**同一个事实**记成 N 条 finding：
   * `model-label-consistency` 看的是"本响应的 model 是否等于请求的 model"，与帧内容无关，
   * 一条 500 帧的响应就产 500 条 `model-label-mismatch`（实测占全部 finding 的 96.6%）。
   *
   * - `"per-request"`：同一 (checker, rule_id) 每次请求只留第一条。**只用于观测类**——
   *   它的输出不驱动 block，去重删掉的是重复留痕，不是判定。
   * - 缺省：逐帧全部保留（阻断类必须如此：删掉任何一条都可能放过一次真实命中）。
   */
  readonly dedupeStreamFindings?: "per-request";
  /** §4.5 威胁表归属：error 条目落链时的 threat 唯一来源（禁止在 policy 侧另设表）。 */
  readonly threat: string;
  readonly runNonStream?: NonStreamChecker;
  readonly runStream?: StreamChecker;
}
