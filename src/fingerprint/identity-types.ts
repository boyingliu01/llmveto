// @no-test-required: 类型定义由 tests/unit/fingerprint/identity-probe.test.ts 与 tests/e2e/identity-probe.test.ts 经实现模块覆盖
import type { ProbeDimension } from "./probe.ts";

export type IdentityCategory = "utility" | "safety" | "fingerprint";

/** 单维结构化观测（无明文）。verdict 来自既有 extractFeature 的判定链。 */
export interface IdentityDimension {
  readonly dim: ProbeDimension;
  readonly category: IdentityCategory;
  /** 特征种类（numeric/boolean/text/missing），不含特征值明文。 */
  readonly feature_kind: "numeric" | "boolean" | "text" | "missing";
  readonly verdict: "clean" | "finding" | "baseline_pending";
  readonly deviation: number;
}

/** one-shot 结构化结果。overall 恒为保守口径：有 finding 或过期都不算"通过"。 */
export interface IdentityProbeResult {
  readonly provider_id: string;
  readonly model: string;
  readonly ts: string;
  readonly dimensions: readonly IdentityDimension[];
  readonly baseline_stale: boolean;
  readonly overall: "verified" | "unverified" | "inconclusive";
}

/** 一次 probe 的提交入口：返回解析后的响应体；undefined 表示这一维没拿到响应。 */
export type IdentityProbeSubmit = (dim: ProbeDimension) => Promise<Record<string, unknown> | undefined>;

/** 已有基线读取入口（CLI 从 FingerprintStore 聚合）。 */
export interface IdentityBaseline {
  readonly valueFor: (dim: ProbeDimension) => number | boolean | string | null;
  readonly lastTs: number | undefined;
}

/** 落链事件（不含 ts，由调用方补；value 已做不写明文处理）。 */
export interface IdentityEvidenceEvent {
  readonly dim: ProbeDimension;
  readonly value: number | boolean | string;
  readonly verdict: "clean" | "finding" | "baseline_pending";
  readonly deviation: number;
}

export interface ExecuteIdentityProbeOptions {
  readonly providerId: string;
  readonly model: string;
  readonly submit: IdentityProbeSubmit;
  readonly baseline: IdentityBaseline;
  readonly now: number;
  /** 可选落链回调；传入才会写证据链。 */
  readonly onEvent?: (event: IdentityEvidenceEvent) => void;
}
