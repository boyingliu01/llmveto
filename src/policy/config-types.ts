/**
 * 策略配置的**类型形状**（2026-12-04 从 `config.ts` 拆出）。
 *
 * 这个文件只有声明，没有逻辑：读盘、校验、有效期判定都在 `config.ts`。
 * 分开的好处是消费方（doctor、policy 引擎）可以只依赖形状而不拉进整条加载链，
 * 也让"改字段"与"改校验"在 diff 里可区分——前者影响契约，后者只影响实现。
 */

/** 策略允许的判定动作。与 `shared/vocab.ts` 的 `Action` 不同：配置里没有 `redact`（v3 才引入）。 */
export type FindingAction = "allow" | "warn" | "block";

export interface PolicyOverride {
  readonly checker: string;
  readonly rule_id?: string;
  readonly finding_action: FindingAction;
}

export interface AcknowledgedRisk {
  readonly rule_id: string;
  readonly action: FindingAction;
  readonly reason: string;
  readonly expires_at: string;
}

export interface PolicyConfigFile {
  readonly schema_version: number;
  readonly overrides?: readonly PolicyOverride[];
  readonly acknowledged_risks?: readonly AcknowledgedRisk[];
}

export interface PolicyConfig {
  readonly status: "ok" | "rejected";
  /** 被降级的 checker/rule 列表；空表示**没有任何降级生效**。 */
  readonly degraded: readonly string[];
  /**
   * 其中属于"阻断规则的风险接受"的部分（C 类）。
   *
   * 与 `degraded` 分开是因为语义不同：观测类降级是调低灵敏度，
   * 阻断类降级是**接受一次凭据出境的风险**。医生报告要能区分这两件事。
   */
  readonly acceptedRisks: readonly string[];
  /** 加载失败时检查项应以默认策略继续运行（AC-8）。 */
  readonly fallback: boolean;
  readonly error?: string;
}
