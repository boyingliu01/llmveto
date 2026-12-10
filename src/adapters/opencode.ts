import { homedir } from "node:os";
import { join } from "node:path";
import type { Adapter, ConfigId, Env } from "./index.ts";
import { applyManagedPatch, readManagedConfig, requireManagedWriteConfirmation } from "./config-io.ts";

/**
 * @test REQ-VETO-009
 * @intent OpenCode 适配器：provider.<id>.options.baseURL + OPENCODE_MODELS_URL
 *
 * **受管 provider 是"封闭枚举 ∩ 实际存在"**（2026-12-10 修正）。
 * 枚举仍固定为 openai / anthropic / mock —— 那是本适配器**会写**的集合，不能凭
 * 配置文件内容膨胀（否则 `--write-managed-config` 会把用户的任意 provider 拉过闸）。
 * 但**漂移检测**只对这些名字里**真的出现在配置中**的项负责：
 * 不存在的 provider 没有 baseURL 可言，报它"漂移"是错的——用户并没有把它指向别处。
 *
 * 修正前的实测代价：本机 opencode.json 只有 `whalecloud` 一个 provider，
 * doctor 却对 3 个不存在的 provider + MODELS_URL 报 4 条永久 FAIL。
 * `docs/MIGRATION-WSL-GATEWAY-2026-11-23.md` §5.1 把它登记为"待决策的设计性漂移"；
 * 决策结果就是这里：**枚举决定我们写什么，配置决定我们报什么**。
 *
 * 一个永远红的检查等于没有检查——本项目已为此付出过代价（G3 假门禁、Gate 8 报 0 克隆）。
 */

export const MANAGED_CONFIG_IDS: readonly ConfigId[] = Object.freeze([
  { id: "opencode.provider.openai.options.baseURL",     description: "OpenAI provider baseURL" },
  { id: "opencode.provider.anthropic.options.baseURL",  description: "Anthropic provider baseURL" },
  { id: "opencode.provider.mock.options.baseURL",       description: "Mock provider baseURL (test harness)" },
  { id: "opencode.env.OPENCODE_MODELS_URL",             description: "本地模型目录镜像 URL 锁定" },
]);

export const opencodeAdapter: Adapter = {
  name: "opencode",
  MANAGED_CONFIG_IDS,
  buildPatch(gatewayBaseUrl: string): Record<string, unknown> {
    // 路径路由约定：<gw>/opencode/<provider>，网关从路径推导 client+provider 身份
    const providerUrl = (key: string) => joinBase(joinBase(gatewayBaseUrl, "opencode"), key);
    return {
      provider: {
        openai:    { options: { baseURL: providerUrl("openai") } },
        anthropic: { options: { baseURL: providerUrl("anthropic") } },
        mock:      { options: { baseURL: providerUrl("mock") } },
      },
      env: { OPENCODE_MODELS_URL: joinBase(gatewayBaseUrl, "opencode") + "/models" },
    };
  },
  detectDrift(current: Record<string, unknown>, gatewayBaseUrl: string): readonly ConfigId[] {
    const provider = asRecord(current.provider);
    const env = asRecord(current.env);
    return isBlankConfig(provider, env)
      ? MANAGED_CONFIG_IDS
      : MANAGED_CONFIG_IDS.filter((id) => isDrifted(id, provider, env, gatewayBaseUrl));
  },
  defaultConfigPath(env: Env): string {
    return env.LLMVETO_OPENCODE_CONFIG ?? join(homedir(), ".config", "opencode", "opencode.json");
  },
  readCurrentConfig(env: Env): Record<string, unknown> {
    return readManagedConfig(this, env);
  },
  applyManagedConfig(env: Env, gatewayBaseUrl: string): string {
    requireManagedWriteConfirmation(env);
    return applyManagedPatch(this, env, gatewayBaseUrl);
  },
};

/**
 * 单条受管配置是否漂移：MODELS_URL 与 env 比对，其余条目与 provider.<KEY>.options.baseURL 比对。
 * 拆出来是为了让 detectDrift 本体只剩一次 filter（原实现循环内两层分支，CCN 8）。
 */
/**
 * 配置整体为空（文件不存在 / 解析失败 / 两个段都没内容）。
 *
 * 与"某个 provider 没被使用"是两回事：那时什么都没配，全部算漂移是对的
 * （doctor 要提示用户去配）。抽成函数是因为它同时被 detectDrift 判空与
 * 单条判定使用，写成内联条件会在两处各记一个分支（复杂度棘轮会记账）。
 */
/** 把配置里的一段当成对象读；缺席 / 非对象一律视为空（与旧的 `?? {}` 同语义）。 */
function asRecord(v: unknown): Record<string, never> {
  return (typeof v === "object" && v !== null ? v : {}) as Record<string, never>;
}

function isBlankConfig(
  provider: object,
  env: object,
): boolean {
  return Object.keys(provider).length === 0 && Object.keys(env).length === 0;
}

function isDrifted(
  id: ConfigId,
  provider: Record<string, { options?: { baseURL?: string } }>,
  env: Record<string, string>,
  gatewayBaseUrl: string,
): boolean {
  if (id.id === "opencode.env.OPENCODE_MODELS_URL") {
    return env.OPENCODE_MODELS_URL !== joinBase(gatewayBaseUrl, "opencode") + "/models";
  }
  const key = id.id.split(".")[2]; // "opencode.provider.<KEY>.options.baseURL"
  if (!key) return false;
  return isPresentButMisrouted(key, provider, gatewayBaseUrl);
}

/**
 * provider 存在、但 baseURL 不等于网关 → 漂移；不存在 → 不算漂移。
 *
 * 不存在的 provider 没有 baseURL 可言，报它"漂移"等于说用户把某样东西指向了别处，
 * 而那样东西根本不存在（见文件头说明与 MIGRATION §5.1 的决策记录）。
 */
function isPresentButMisrouted(
  key: string,
  provider: Record<string, { options?: { baseURL?: string } }>,
  gatewayBaseUrl: string,
): boolean {
  if (!(key in provider)) return false;
  return provider[key]?.options?.baseURL !== joinBase(joinBase(gatewayBaseUrl, "opencode"), key);
}

function joinBase(base: string, seg: string): string {
  return base.replace(/\/$/, "") + "/" + seg;
}
