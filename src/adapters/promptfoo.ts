// @no-test-required: 测试在 tests/unit/adapters/promptfoo.test.ts（本项目测试布局为 tests/ 目录；Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter, ConfigId, Env } from "./index.ts";
import { requireManagedWriteConfirmation } from "./config-io.ts";
import { writePromptfooScalar } from "./promptfoo-io.ts";

/**
 * @test REQ-V2bA-08 / AC-V2bA-08a~c
 * @intent promptfoo 适配器：项目级 `promptfooconfig.yaml` 的 `providers[].config.apiBaseUrl`。
 *
 * 这个适配器与另两个**语义不同**，原因都在官方文档里：
 *   - 配置是**项目级**的（"promptfoo eval reads promptfooconfig.yaml in your current directory"），
 *     通常进版本库、与团队共享，所以默认只报告、写入需显式 opt-in；
 *   - baseURL 必须用 `config.apiBaseUrl`（含协议/端口/自定义路径）：`apiHost` 只会拼成
 *     `https://<host>/v1`，在本地网关上直接失效。
 *
 * 受管 provider 用**稳定标识**（`id`，缺省退 `config.label`），不用数组下标——
 * 用户增删 provider 不该被读成漂移。
 */

/**
 * 受管 provider 的判定：**所有** openai 兼容 provider 都受管。
 *
 * 为什么不是"只第一个"：同一份配置里可以有多个 provider，只把第一个指向网关，
 * 其余的照旧直连官方——那正是本需求要消灭的覆盖缺口（配了网关 ≠ 被保护）。
 * 受管项以**稳定标识**（provider id）一一定名，不用数组下标。
 */
function isManagedProvider(entry: { id: string }): boolean {
  return entry.id.startsWith("openai:");
}

/** 某个 provider 的受管项 id。 */
function managedIdOf(providerId: string): string {
  return `promptfoo.provider.${providerId}.config.apiBaseUrl`;
}

/** 受管项清单（每个 openai 兼容 provider 一条）。 */
export const MANAGED_CONFIG_IDS: readonly ConfigId[] = Object.freeze([
  { id: managedIdOf("openai:chat:<model>"), description: "promptfoo providers[<openai 兼容 id>].config.apiBaseUrl（网关地址）" },
]);

/** 期望的 base URL：`<gw>/promptfoo/openai/v1`（apiBaseUrl 含 API 前缀）。 */
function expectedBaseUrl(gatewayBaseUrl: string): string {
  return `${gatewayBaseUrl.replace(/\/+$/, "")}/promptfoo/openai/v1`;
}

/**
 * 配置文件定位：env 覆写 → cwd 的 `promptfooconfig.yaml` → `promptfooconfig.yml`。
 * @param cwd 调用方的工作目录（CLI 里就是 process.cwd()；测试注入临时目录）
 */
export function promptfooConfigPath(env: Env, cwd: string = process.cwd()): string {
  if (env.LLMVETO_PROMPTFOO_CONFIG) return env.LLMVETO_PROMPTFOO_CONFIG;
  const yaml = join(cwd, "promptfooconfig.yaml");
  if (existsSync(yaml)) return yaml;
  const yml = join(cwd, "promptfooconfig.yml");
  return existsSync(yml) ? yml : yaml;
}

/** 一个 provider 条目在 YAML 里的关键信息（极简解析：只认本适配器关心的形状）。 */
interface ProviderEntry {
  readonly id: string;
  readonly apiBaseUrl?: string;
  readonly apiHost?: string;
  readonly line: number;
}

/**
 * 极简 YAML 扫描：只提取 `providers:` 列表里的条目与它们的 `config.apiBaseUrl` / `config.apiHost`。
 *
 * 刻意不引入 YAML 库：受管面只有"一个标量值"，而引入库就要承担它的解析/序列化行为
 * （注释与排版全部重写，和 Codex 的 TOML 是同一个问题）。定位用行扫描，替换用行级编辑。
 */
/** 去掉 YAML 字符串两端的引号。 */
function unquote(s: string): string {
  return s.replace(/^["']|["']$/g, "");
}

/** 把一行 `apiBaseUrl:` / `apiHost:` 写进当前 provider；认不出的行忽略。 */
function applyEntryKey(current: { apiBaseUrl?: string; apiHost?: string }, line: string): void {
  const kv = /^\s+(apiBaseUrl|apiHost):\s*(.+?)\s*$/.exec(line);
  if (kv === null) return;
  const value = unquote(kv[2]!);
  if (kv[1] === "apiBaseUrl") current.apiBaseUrl = value;
  else current.apiHost = value;
}

/**
 * 从 promptfoo 的 YAML 里扫出 provider 条目。
 *
 * 只认 `providers:` 之后的 `- id: ...` 与其下的 apiBaseUrl/apiHost 两行——
 * 这是本适配器要管的全部，完整 YAML 解析会引入一个依赖去读两类字段。
 * 状态机三个状态（是否在 providers 段内、当前条目、行内容）分开表达。
 */
function scanProviders(text: string): ProviderEntry[] {
  const st: ScanState = { out: [], inProviders: false, current: null };
  for (const [i, line] of text.split(/\r?\n/).entries()) applyLine(st, line, i);
  flushEntry(st);
  return st.out;
}

/** 解析过程中的可变状态（入口块边界、当前条目）。 */
interface ScanState {
  readonly out: ProviderEntry[];
  inProviders: boolean;
  current: ProviderEntry | null;
}

/**
 * 处理一行，可能是三种角色之一：
 *   - 顶层键（`key:` 从第 0 列）→ 进出 providers 段
 *   - 列表项（`- id: x`）→ 收尾上一条并开启新条目
 *   - 段内的键 → 归属当前条目
 */
function applyLine(st: ScanState, line: string, index: number): void {
  if (isTopLevelKey(line)) {
    flushEntry(st);
    st.inProviders = line.startsWith("providers:");
    return;
  }
  if (!st.inProviders) return;
  const id = listItemId(line);
  if (id !== null) {
    flushEntry(st);
    st.current = { id, line: index };
    return;
  }
  if (st.current !== null) applyEntryKey(st.current, line);
}

/** 收尾当前条目（若有）并入结果。 */
function flushEntry(st: ScanState): void {
  if (st.current !== null) st.out.push(st.current);
  st.current = null;
}

/** 顶层键行（`key:` 从第 0 列开始）——用来判定是否仍在 providers 段内。 */
function isTopLevelKey(line: string): boolean {
  return /^[A-Za-z_]+:/.test(line);
}

/** `- id: xxx` / `- xxx` 两种列表项形态；不是列表项返回 null。 */
function listItemId(line: string): string | null {
  const m = /^\s*-\s+(?:id:\s*)?(\S+)\s*$/.exec(line);
  return m === null ? null : unquote(m[1]!);
}
function asConfig(current: Record<string, unknown>): readonly ProviderEntry[] {
  const providers = current.providers;
  return Array.isArray(providers) ? (providers as ProviderEntry[]) : [];
}

export interface PromptfooAdapter extends Adapter {
  /** 默认是否写项目文件（恒为 false：写入必须显式 opt-in）。 */
  readonly writesProjectConfigByDefault: boolean;
  /** 若配置用了替代手段（apiHost 等）覆盖 baseURL，返回人类可读原因；否则 undefined。 */
  unmanagedReason(current: Record<string, unknown>): string | undefined;
}

/**
 * 该 provider 的受管端点是否漂移。
 *
 * 两个**不**计漂移的理由各不相同，所以拆开写：
 *   - 非 openai 兼容 provider：不受本适配器管；
 *   - 用 `apiHost` 指定端点：这是替代手段，由 `unmanagedReason` 单独报告。
 *     `apiHost` 只拼 `https://<host>/v1`，本来也无法指向本地网关，报漂移会让用户
 *     去改一个改不成的东西。
 */
function isDriftedProvider(p: ProviderEntry, wanted: string): boolean {
  if (!isManagedProvider(p)) return false;
  if (p.apiHost !== undefined) return false;
  return p.apiBaseUrl !== wanted;
}

/** 漂移项的用户可见描述。 */
function driftOf(p: ProviderEntry): ConfigId {
  return { id: managedIdOf(p.id), description: `promptfoo provider ${p.id} 的 apiBaseUrl` };
}

export const promptfooAdapter: PromptfooAdapter = {
  name: "promptfoo",
  MANAGED_CONFIG_IDS,
  writesProjectConfigByDefault: false,
  defaultConfigPath(env: Env): string {
    return promptfooConfigPath(env);
  },
  buildPatch(gatewayBaseUrl: string): Record<string, unknown> {
    return { providers: [{ id: "openai:chat:<model>", config: { apiBaseUrl: expectedBaseUrl(gatewayBaseUrl) } }] };
  },
  readCurrentConfig(env: Env): Record<string, unknown> {
    const path = this.defaultConfigPath(env);
    if (!existsSync(path)) return { providers: [] };
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return { providers: [], __unreadable: true };
    }
    // 有内容却扫不出一条 provider：可能是"空项目"，也可能是"格式不认识"。
    // 把"一个 provider 都没有但文件非空"标出来，由 doctor 报 drift 而不是绿灯
    // （code-walkthrough R2：坏配置此前落 coverage_unknown，状态不对）。
    const providers = scanProviders(text);
    const hasProviderKey = /^providers:\s*$/m.test(text);
    if (providers.length === 0 && hasProviderKey) return { providers: [], __unreadable: true };
    return { providers };
  },
  detectDrift(current: Record<string, unknown>, gatewayBaseUrl: string): readonly ConfigId[] {
    // 没有任何 provider = 这个项目还没用 promptfoo（或没配 provider），属"未配置"而不是"漂移"。
    // 会在每个项目里都报漂移的适配器，等于把告警变成噪音。
    const providers = asConfig(current);
    if (providers.length === 0) return [];
    const wanted = expectedBaseUrl(gatewayBaseUrl);
    const drifted = providers.filter((p) => isDriftedProvider(p, wanted)).map(driftOf);
    // 一个 openai 兼容 provider 都没有 → 该客户端根本没在使用本网关（按全量漂移报）
    if (drifted.length === 0 && !providers.some(isManagedProvider)) return MANAGED_CONFIG_IDS;
    return drifted;
  },
  unmanagedReason(current: Record<string, unknown>): string | undefined {
    const withHost = asConfig(current).filter((p) => p.apiHost !== undefined);
    if (withHost.length === 0) return undefined;
    return `unmanaged: ${withHost.map((p) => p.id).join(", ")} 用 apiHost 指定端点（apiHost 只拼 https://<host>/v1，无法指向本地网关）`;
  },
  applyManagedConfig(env: Env, gatewayBaseUrl: string): string {
    requireManagedWriteConfirmation(env);
    const path = this.defaultConfigPath(env);
    // 项目级文件默认只报告；写入必须显式 opt-in（AC-V2bA-08a）。
    if (env.LLMVETO_INCLUDE_PROJECT_CONFIG !== "1") return path;
    // 项目级配置不存在时**显式失败**：本适配器不创建项目文件（那等于替用户开一个新项目），
    // 而"没写却报告成功"会让 doctor 的写盘项说谎。
    if (!existsSync(path)) throw new Error(`promptfoo 配置不存在：${path}（本适配器不创建项目文件；请先用 promptfoo eval 生成）`);
    for (const p of asConfig(this.readCurrentConfig(env))) {
      if (isManagedProvider(p)) writePromptfooScalar(path, p.id, "apiBaseUrl", expectedBaseUrl(gatewayBaseUrl));
    }
    return path;
  },
};
