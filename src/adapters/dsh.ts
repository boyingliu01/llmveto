// @no-test-required: 测试在 tests/unit/adapters/dsh.test.ts（本项目测试布局为 tests/ 目录；Gate 5a 仅识别同目录/根 tests/ 六种路径）

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Adapter, ConfigId, Env } from "./index.ts";
import { requireManagedWriteConfirmation } from "./config-io.ts";
import { readBaseUrl, writeBaseUrl } from "./dsh-io.ts";

/**
 * @test REQ-VETO-009
 * @intent DSH（DeepSeek Harness）适配器：`cordis.patch.yml` 里 `providers.<id>.baseURL`。
 *
 * 为什么这个适配器是必要的（2026-12-08 实测）：DSH 是常用客户端之一，却在受管客户端
 * 枚举之外，于是 `doctor` 对它一无所知。实际后果——同一个 profile 里往往并存两类 provider：
 * 一类指向网关，一类刻意直连上游；**没有任何工具会告诉你哪条是哪条**。这正是 KNOWN-ISSUES
 * 「Providers pointing straight at the upstream are unprotected」记录的情形：用户只能靠人工发现。
 *
 * 受管项是**每个已存在的 provider 各一条** `dsh.provider.<id>.baseURL`：
 *   - 只处理 profile 里**已经存在**的 provider，不凭空创建（创建会造成"已接入"的错觉）；
 *   - 刻意直连的 provider 会以「漂移」出现在 doctor 里，那是**正确的**——它确实没走网关。
 *     用户据此知道哪些流量不受保护，而不是被静默跳过。
 *
 * 本适配器<b>不认识任何具体的 provider 名</b>：哪些 provider 要过闸由用户通过
 * `LLMVETO_DSH_MANAGED_PROVIDERS` 声明，见该常量处的说明。
 *
 * 为什么不写 `provider:`（单数）：那是当前选中的 provider id，不是定义表。
 */
export const PROVIDERS_KEY = "providers" as const;

/**
 * 受管项是**动态**的（取决于 profile 里实际存在哪些 provider），故静态声明只放一个占位。
 *
 * 这个占位的 leaf 必须是 `baseURL`：`client-coverage.ts` 的 `hasManagedKeys` 用受管 id 的
 * **最后一段**去匹配配置文本，而 DSH 各个受管项的真实键名就是 `baseURL`。
 * 若这里写成 `present` 之类的名字，它永远匹配不上，doctor 会把一个完全正常的 profile
 * 报成 "not_configured"（2026-12-09 实测踩到过：适配器读得出 7 个 provider，doctor 却说没配）。
 */
export const MANAGED_CONFIG_IDS: readonly ConfigId[] = Object.freeze([
  { id: "dsh.providers.baseURL", description: "providers.<id>.baseURL（每个 provider 一条，由 detectDrift 动态给出）" },
]);

/** 网关路由约定：`<gw>/dsh/<providerId>`（MANUAL_CANARY_MANAGED_ROUTES 里的 `dsh/cliproxy` 同族）。 */
export function routeFor(gatewayBaseUrl: string, providerId: string): string {
  return gatewayBaseUrl.replace(/\/$/, "") + "/dsh/" + providerId;
}

/**
 * 写盘接管的白名单环境变量（2026-12-10）：逗号分隔的 provider id。
 *
 * 为什么必须有白名单，而不是"遍历 profile 里所有 provider"：那正是本项目反复踩到的
 * 那种缺陷——一次写盘把用户刻意直连的 provider 也接回网关，用户手工改回去以后，
 * 下一次写盘再改回去，而**没有任何东西提示他**。2026-12-10 实测发生：用户刻意直连的
 * provider 被反复接回网关，当天的会话因此被误拦 42 次。
 *
 * **默认空**：本软件是开源的，provider 名是每个部署自己的事。没有任何一个名字可以被
 * 当作合理的默认值——写死任何一个,对其他用户都是"接管了他没指定的东西"或"没接管他指定的东西"。
 * 没声明 = 一个都不写盘，用户必须显式列出要让哪些 provider 过闸。
 */
export const MANAGED_PROVIDERS_ENV = "LLMVETO_DSH_MANAGED_PROVIDERS";

/**
 * 用户声明「刻意直连、不要报漂移」的 provider（`LLMVETO_DSH_DIRECT_PROVIDERS`，逗号分隔）。
 *
 * 与 MANAGED_PROVIDERS_ENV 是两种不同的意图，不能合并：
 *   - `..._MANAGED_`：**让**这些 provider 过闸（写盘时改它们）；
 *   - `..._DIRECT_` ：**承认**这些 provider 不过闸（doctor 不报漂移）。
 * 合并成一个变量会让"我不想你改它"和"我接受它不受保护"无法分别表达。
 */
export const DIRECT_PROVIDERS_ENV = "LLMVETO_DSH_DIRECT_PROVIDERS";

/** `readCurrentConfig` 带出的声明信息键（不进 profile，只在本进程内传递）。 */
const DIRECT_PROVIDERS_KEY = "directProviders" as const;

/** 逗号分隔的 id 列表解析（空 / 未设 → 空数组）。 */
function csvOf(env: Env, name: string): readonly string[] {
  const raw = env[name];
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/**
 * 解析白名单：`LLMVETO_DSH_MANAGED_PROVIDERS=myrelay,foo` → `["myrelay","foo"]`。
 *
 * 未设 / 空串 / 全空白 → 空数组（= 一个都不接管）。这三者在这里**必须**同义：
 * 任何"未设时回落某个默认 provider"的分支,都会让本软件替用户做一次他没做过的选择。
 */
export function managedProvidersOf(env: Env): readonly string[] {
  return csvOf(env, MANAGED_PROVIDERS_ENV);
}

/** 用户声明「刻意直连」的 provider；doctor 不把它们算作漂移。 */
export function directProvidersOf(env: Env): readonly string[] {
  return csvOf(env, DIRECT_PROVIDERS_ENV);
}

/** profile 里所有顶格子项的 provider id（顺序即文件顺序）。 */
export function providerIdsOf(raw: string): readonly string[] {
  const lines = raw.split(/\r?\n/);
  const ids: string[] = [];
  const block = findBlock(lines);
  if (block === null) return ids;
  const { from, to, itemIndent } = block;
  for (let i = from + 1; i < to; i += 1) {
    const line = lines[i]!;
    if (indentWidth(line) !== itemIndent) continue;
    const m = /^\s*(["']?)([A-Za-z0-9._-]+)\1:\s*$/.exec(line);
    if (m !== null) ids.push(m[2]!);
  }
  return ids;
}

function indentWidth(line: string): number {
  const m = /^ */.exec(line);
  return m === null ? 0 : m[0].length;
}

function findBlock(lines: readonly string[]): { from: number; to: number; itemIndent: number } | null {
  const from = lines.findIndex((l) => new RegExp(`^( *)${PROVIDERS_KEY}:\\s*(?:#.*)?$`).test(l));
  if (from === -1) return null;
  const base = indentWidth(lines[from]!);
  const to = blockEndAfter(lines, from, base);
  return { from, to, itemIndent: itemIndentAt(lines, from, to, base) };
}

/** 块结束行：下一条缩进不深于块头的非空非注释行；没有则文件末尾。 */
function blockEndAfter(lines: readonly string[], from: number, base: number): number {
  for (let i = from + 1; i < lines.length; i += 1) {
    if (isIgnorable(lines[i]!)) continue;
    if (indentWidth(lines[i]!) <= base) return i;
  }
  return lines.length;
}

/** 空行与注释不参与缩进比较。 */
function isIgnorable(line: string): boolean {
  const t = line.trim();
  return t === "" || t.startsWith("#");
}

/** 子项缩进取第一条有效子项；块为空时按"块头 +2"推断。 */
function itemIndentAt(lines: readonly string[], from: number, to: number, base: number): number {
  const first = lines.slice(from + 1, to).find((l) => !isIgnorable(l));
  return first === undefined ? base + 2 : indentWidth(first);
}

/**
 * baseURL 是否指向本机回环（任何本地代理都算，不只是 llmveto）。
 *
 * 用 `URL` 解析而不是字符串匹配：`http://localhost:8317/v1`、`http://[::1]:8787/dsh/x`
 * 与 `http://127.0.0.1:8317/v1` 都是回环，字符串前缀判断会漏掉后两者。
 * 解析失败按"不是回环"处理（无法确认 → 报出来让人看，不静默放过）。
 */
export function isLoopbackUpstream(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

export const dshAdapter: Adapter = {
  name: "dsh",
  MANAGED_CONFIG_IDS,
  /**
   * 补丁形状：`{ providers: { <id>: { baseURL: … } } }`，只含 profile 里已有的 provider。
   * 用 `env` 解析路径（`applyManagedPatch` 的 JSON 合并路径不适用于 YAML，故本适配器
   * 自行落实写入，见 applyManagedConfig）。
   */
  buildPatch(gatewayBaseUrl: string): Record<string, unknown> {
    return { gatewayRoute: gatewayBaseUrl.replace(/\/$/, "") + "/dsh/<providerId>" };
  },

  /**
   * 漂移 = provider 的 baseURL **指向外部上游**（即不经过任何本机回环代理）。
   *
   * 为什么不是"只要不等于 `<gw>/dsh/<id>` 就算漂移"（2026-12-09 修正）：
   * 用户 profile 里常有多个 provider 指向**另一个**本机代理（例如别家的 model bridge）——
   * 那**同样是本机代理**，只是不是 llmveto。逐个报成漂移会产出一片噪音，把真正需要
   * 用户决定的那几条淹掉。
   * 本项目对 doctor 的要求是"每个 FAIL 都能解释为什么值得处理"（AGENTS.md
   * 「误报会打断用户正在做的事」）。回环地址的 provider 由用户自行选择代理，不在此列。
   *
   * 判据：baseURL 的 host 是回环（127.0.0.1 / localhost / ::1）→ 不走外部上游，不算漂移；
   * 否则算漂移（无论它是不是 llmveto 的地址——指向别的回环代理也算"未接本网关"，
   * 但那种情况下面 `isLoopback` 已排除）。
   *
   * 用户声明的「本来就该直连」的 provider（`LLMVETO_DSH_DIRECT_PROVIDERS`）不算漂移。
   *
   * 为什么需要这条出口（2026-12-10）：一个**刻意**直连的 provider 会让 doctor 永久 FAIL。
   * 用户知道自己在做什么（网关故障时留一条活路，见 KNOWN-ISSUES 的 escape hatch），
   * 但每次 doctor 都报红灯，红灯很快就失去意义——这正是本项目「误报会打断用户正在做的事」
   * 要避免的形态。声明之后，doctor 不再对它报漂移；它仍然**不经过网关**，这层事实不会因为
   * 声明而改变，只是不再被当成故障。
   */
  detectDrift(current: Record<string, unknown>, gatewayBaseUrl: string): readonly ConfigId[] {
    const providers = (current.providers ?? {}) as Record<string, { baseURL?: string } | undefined>;
    const ctx: DriftContext = {
      gatewayBaseUrl,
      direct: new Set((current[DIRECT_PROVIDERS_KEY] ?? []) as readonly string[]),
    };
    return Object.entries(providers)
      .map(([id, p]) => driftOf(id, p?.baseURL, ctx))
      .filter((d): d is ConfigId => d !== null);
  },

  defaultConfigPath(env: Env): string {
    // DSH profile 目录：`$DSH_HOME/profiles/<profile>`，未设 DSH_HOME 时回落 `~/.dsh`。
    // 本适配器只管理 **web** profile（本机实际在用的那个）。
    if (env.LLMVETO_DSH_PROFILE !== undefined) return env.LLMVETO_DSH_PROFILE;
    const home = env.DSH_HOME ?? join(homedir(), ".dsh");
    return join(home, "profiles", "web", "cordis.patch.yml");
  },

  /** 读成与 detectDrift 入参同形：把 YAML 的 providers 块解析成 `{ providers: { id: { baseURL } } }`。 */
  readCurrentConfig(env: Env): Record<string, unknown> {
    const path = this.defaultConfigPath(env);
    if (!existsSync(path)) return {};
    const raw = readFileSync(path, "utf8");
    const providers: Record<string, { baseURL: string }> = {};
    for (const id of providerIdsOf(raw)) {
      const url = readBaseUrl(raw, PROVIDERS_KEY, id);
      if (url !== null) providers[id] = { baseURL: url };
    }
    // 声明的"刻意直连"名单随配置一起交给 detectDrift：后者签名拿不到 env，
    // 而它的判据需要这条信息。放在同一个对象里，两者不会各读一次 env 而漂移。
    const direct = directProvidersOf(env);
    return direct.length === 0 ? { providers } : { providers, [DIRECT_PROVIDERS_KEY]: direct };
  },

  /**
   * 只接管**白名单里**的 provider，其余一律不碰。
   *
   * 2026-12-10 修正：原实现遍历 profile 里**所有** provider 并逐个改写，于是用户刻意
   * 直连的 provider 每次写盘都被接回网关（当天因此被误拦 42 次）。改成白名单后，
   * "把某个 provider 接进网关"变成一个必须被**声明**的动作，而不是一次写盘的副作用。
   *
   * 白名单外的 provider 保持原样：本函数不读也不写它们的 baseURL 行。
   * 白名单里但 profile 中不存在的 provider 直接跳过——本适配器不凭空创建 provider。
   *
   * 未声明白名单时返回路径 **附说明**，而不是只返回路径：什么都不做的写盘必须可诊断，
   * 否则用户只会以为工具坏了（AGENTS.md「fail-closed 与可诊断必须同时成立」）。
   */
  applyManagedConfig(env: Env, gatewayBaseUrl: string): string {
    requireManagedWriteConfirmation(env);
    const path = this.defaultConfigPath(env);
    const managed = new Set(managedProvidersOf(env));
    if (managed.size === 0) {
      return `${path} (nothing written: ${MANAGED_PROVIDERS_ENV} is unset; list the provider ids you want routed through the gateway)`;
    }
    for (const id of providerIdsOf(readFileSync(path, "utf8"))) {
      if (!managed.has(id)) continue;
      writeBaseUrl(path, PROVIDERS_KEY, id, routeFor(gatewayBaseUrl, id));
    }
    return path;
  },
};

/** 判定漂移所需的上下文：网关地址与用户声明的直连名单。 */
interface DriftContext {
  readonly gatewayBaseUrl: string;
  readonly direct: ReadonlySet<string>;
}

/**
 * 单个 provider 的漂移判定；不漂移返回 null。
 *
 * 四种"不算漂移"各有理由，且顺序有意义：
 *   - 没有 baseURL：这条 provider 不走 HTTP，与网关无关
 *   - 已指向网关：本来就是我们要的状态
 *   - 指向本机任何回环：用户有本地代理，不是绕过网关去外部
 *   - 用户在直连名单里声明过：**这是他的选择**，报告它等于反复劝他改回去
 */
function driftOf(id: string, url: string | undefined, ctx: DriftContext): ConfigId | null {
  if (url === undefined) return null;
  if (url === routeFor(ctx.gatewayBaseUrl, id)) return null;
  if (isLoopbackUpstream(url)) return null;
  if (ctx.direct.has(id)) return null;
  return { id: `dsh.provider.${id}.baseURL`, description: `${id} provider 直连外部上游` };
}
