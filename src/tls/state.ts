// @no-test-required: 测试在 tests/unit/tls/state.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { inspectCa } from "./ca.ts";

/**
 * TLS 拦截的 doctor 状态机。
 *
 * ## 为什么这个模块比功能本身更重要
 *
 * 用户开了开关却**不知道是否真的生效**，是最危险的状态——他以为流量在保护下，
 * 实际客户端可能根本没信任我们的 CA，每一条请求都在裸奔。
 *
 * 所以这里的核心是一条反直觉的规则：**无法判定 = FAIL，不是 PASS**。
 *
 * 自动判定"客户端是否信任了我们的 CA"在一般情况下不可靠（信任库位置随平台、
 * 客户端而异）。我们只能确认一种情形：`NODE_EXTRA_CA_CERTS` 精确指向我们的 `ca.crt`。
 * 其余一律 `trust_unknown`。
 *
 * 宁可误报一次让用户去确认，也不要给出一个看起来正常的绿灯。
 */

export type TlsState =
  | "not_enabled"
  | "not_configured"
  | "openssl_missing"
  | "ca_missing"
  | "ca_bad_perms"
  | "ca_symlink"
  | "ca_invalid"
  | "not_trusted"
  | "trust_unknown"
  | "active";

/** doctor 语义：SKIP 不算失败，FAIL 算。 */
export type Severity = "skip" | "fail" | "pass";

export interface TlsStateResult {
  readonly status: TlsState;
  readonly severity: Severity;
  /** 人读说明；非 active 时不得为空。 */
  readonly detail: string;
  /** 是否应该挂 CONNECT 监听（只有 active 才 true）。 */
  readonly shouldListen: boolean;
}

export interface ProbeOptions {
  readonly enabled: boolean;
  readonly allowlist: readonly string[];
  readonly caDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** openssl 路径；测试注入不存在路径以验证缺失分支。 */
  readonly opensslPath?: string;
}

const SKIP_STATUSES: ReadonlySet<TlsState> = new Set(["not_enabled", "not_configured", "openssl_missing", "ca_missing"]);

/** 构造结果。 */
function result(status: TlsState, detail: string): TlsStateResult {
  const severity: Severity = status === "active" ? "pass" : SKIP_STATUSES.has(status) ? "skip" : "fail";
  return { status, severity, detail, shouldListen: status === "active" };
}

/**
 * 比较两个路径是否指向同一文件。
 *
 * 用 realpath：`/a/./ca.crt` 与 `/a/ca.crt` 是同一个文件，字符串相等判不出来。
 * 任一路径不存在时退化为字符串比较——那时"是否同一文件"无从谈起。
 */
function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** CA 检查的失败状态映射到 state 的状态名。 */
const CA_STATE: Readonly<Record<string, TlsState>> = {
  bad_perms: "ca_bad_perms",
  symlink: "ca_symlink",
  invalid: "ca_invalid",
  openssl_missing: "openssl_missing",
};

/** 前置条件检查（开关/白名单/openssl/CA）；全部通过返回 null。 */
/** CA 状态 → doctor 状态名与 severity；通过返回 null。 */
function caStateOf(ca: { readonly status: string; readonly detail?: string }, caDir: string): TlsStateResult | null {
  if (ca.status === "ok") return null;
  if (ca.status === "absent") return result("ca_missing", `CA 未生成——运行 \`llmveto tls init\`（${caDir}）`);
  return result(CA_STATE[ca.status] ?? "ca_invalid", ca.detail ?? `CA 状态 ${ca.status}`);
}

function checkPreconditions(opts: ProbeOptions): TlsStateResult | null {
  if (!opts.enabled) return result("not_enabled", "未启用（实验性功能）：设置 LLMVETO_TLS_INTERCEPT=1 开启");
  if (opts.allowlist.length === 0) return result("not_configured", "已启用但白名单为空——空白名单等于全拒绝，不挂监听");
  const ca = inspectCa(opts.caDir, opts.opensslPath === undefined ? {} : { opensslPath: opts.opensslPath });
  return caStateOf(ca, opts.caDir);
}

/**
 * 探测 TLS 拦截的当前状态。
 *
 * 顺序：开关 → 白名单 → CA（含权限/符号链接）→ 信任状态。
 * CA 有问题优先报 CA——那时讨论信任没有意义。
 */
export function probeTlsState(opts: ProbeOptions): TlsStateResult {
  const precondition = checkPreconditions(opts);
  if (precondition !== null) return precondition;

  const caCertPath = join(opts.caDir, "ca.crt");
  const configured = opts.env.NODE_EXTRA_CA_CERTS;
  if (configured === undefined || configured.trim() === "") {
    return result(
      "trust_unknown",
      `无法确认 CA 是否被信任：NODE_EXTRA_CA_CERTS 未设置（期望 ${caCertPath}）。` +
        `客户端进程需重启才能继承该环境变量。`,
    );
  }
  if (!samePath(configured, caCertPath)) {
    return result("not_trusted", `NODE_EXTRA_CA_CERTS 指向 ${configured}，不是我们的 CA（${caCertPath}）`);
  }
  return result("active", `TLS 拦截生效：白名单 ${opts.allowlist.length} 个 host，CA 已配置信任`);
}
