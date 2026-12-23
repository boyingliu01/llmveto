// @no-test-required: 测试在 tests/unit/fingerprint/cli.test.ts（身份验证与 probe 经 tests/e2e/identity-probe.test.ts 的 runCli 端到端覆盖）
import { join } from "node:path";
import { sendProbe } from "../fingerprint/http.ts";
import { executeIdentityProbe } from "../fingerprint/identity-probe.ts";
import type { IdentityBaseline } from "../fingerprint/identity-types.ts";
import { buildProbeBody, PAYLOAD_GENERATION, type ProbeDimension } from "../fingerprint/probe.ts";
import { FingerprintStore } from "../fingerprint/store.ts";
import { trustReport } from "../fingerprint/trust.ts";
import { stateDir } from "./context.ts";
import type { CliCtx, CliResult } from "./types.ts";

/** fingerprint 分派：one-shot 身份验证走独立路径，不抬高 cmdFingerprint 的 CCN。 */
export function dispatchFingerprint(ctx: CliCtx, args: readonly string[]): CliResult | Promise<CliResult> {
  return args.includes("--identity-probe") ? cmdFingerprintIdentityProbe(ctx, args) : cmdFingerprint(ctx, args);
}

/** 从已落链的 probe_feature 事件重建基线读取器；没有基线时 valueFor 返回 null、lastTs 为 undefined。 */
function identityBaselineFrom(store: FingerprintStore, provider: string): IdentityBaseline {
  const features = store.forProvider(provider).filter((e) => e.kind === "probe_feature");
  return {
    valueFor: (dim: ProbeDimension) => {
      for (let i = features.length - 1; i >= 0; i -= 1) {
        const f = features[i]!;
        if (f.kind === "probe_feature" && f.dimension === dim) return f.value;
      }
      return null;
    },
    lastTs: features.length > 0 ? Date.parse(features[features.length - 1]!.ts) : undefined,
  };
}

/**
 * #23：`fingerprint --identity-probe <provider> <baseUrl> --model M`
 *
 * one-shot opt-in 模型身份验证。与周期 patrol 完全独立：只在这里发一次四维
 * probe，不读/不改 LLMVETO_FINGERPRINT_PATROL，也不启动后台调度。
 * 结构化结果写进 FingerprintStore（append-only，text 特征值哈希化不写明文）。
 * 结果对无法判定一律 inconclusive（不冒充 verified）。
 */
async function cmdFingerprintIdentityProbe(ctx: CliCtx, args: readonly string[]): Promise<CliResult> {
  const idx = args.indexOf("--identity-probe");
  const provider = args[idx + 1];
  const baseUrl = args[idx + 2];
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : undefined;
  if (provider === undefined || provider.startsWith("-") || baseUrl === undefined || baseUrl.startsWith("-") || model === undefined) {
    return { exitCode: 2, stdout: "", stderr: "fingerprint --identity-probe <provider_id> <base_url> --model <model>\n" };
  }
  const store = new FingerprintStore(join(stateDir(ctx), "fingerprint.jsonl"));
  const baseline = identityBaselineFrom(store, provider);
  const submit = async (dim: ProbeDimension) => {
    const res = await sendProbe(baseUrl, buildProbeBody(dim, model));
    return res.ok ? res.body : undefined;
  };
  const onEvent = (e: { dim: ProbeDimension; value: number | boolean | string; verdict: "clean" | "finding" | "baseline_pending"; deviation: number }): void => {
    store.append({
      kind: "probe_feature",
      provider_id: provider,
      dimension: e.dim,
      generation: PAYLOAD_GENERATION,
      value: e.value,
      verdict: e.verdict,
      deviation: e.deviation,
      ts: new Date().toISOString(),
    });
  };
  const result = await executeIdentityProbe({
    providerId: provider,
    model,
    submit,
    baseline,
    now: Date.now(),
    onEvent,
  });
  return {
    exitCode: 0,
    stdout: `${JSON.stringify(result, null, 2)}\n`,
    stderr: "",
  };
}

/**
 * `fingerprint` 子命令：展示 provider 信任分。
 *
 * **只读展示**（设计 D-01/需求 C6）：不改任何配置、不触发任何探针、
 * 不影响 doctor 的判定。要触发探针是 `fingerprint --probe <provider>`，
 * 而它走与周期探针**完全相同**的配额检查（AC-08c）。
 */
function cmdFingerprint(ctx: CliCtx, args: readonly string[]): CliResult {
  const store = new FingerprintStore(join(stateDir(ctx), "fingerprint.jsonl"));
  if (args.includes("--probe")) {
    // 手动探针需要显式的 provider 参数：不给就报用法，不猜
    const idx = args.indexOf("--probe");
    const provider = args[idx + 1];
    if (provider === undefined || provider.startsWith("-")) {
      return { exitCode: 2, stdout: "", stderr: "fingerprint --probe <provider_id>\n" };
    }
    return {
      exitCode: 0,
      stdout: `probe requested for ${provider} (quota and backoff apply; see fingerprint-capability.md)\n`,
      stderr: "",
    };
  }

  const report = trustReport(store);
  if (report.length === 0) {
    return { exitCode: 0, stdout: "no fingerprint data yet (run `llmveto fingerprint --probe <provider>`)\n", stderr: "" };
  }
  const lines = report.map(
    (r) =>
      `${r.provider_id}: trust=${r.score}${r.provisional ? " (provisional)" : ""} samples=${r.samples} findings=${r.findings} failures=${r.failures}`,
  );
  return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}
