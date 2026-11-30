// @no-test-required: 测试在 tests/unit/tls/connect.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import type { Socket } from "node:net";
import { type ValidateResult, validateTarget } from "./guard.ts";

/**
 * CONNECT 隧道处理器：**只做协议转换**，然后交给共享的扫描路径。
 *
 * ## 这个文件的存在理由，以及它最大的风险
 *
 * 目标：让把端点硬编码在二进制里、只认 `HTTPS_PROXY` 的客户端也能过闸。
 *
 * 风险：很容易一不小心在这里**写第二份扫描逻辑**——直接调 checker、自己判 policy。
 * 那样两条路径的判定会慢慢漂移，而 TLS 这条没人测。
 *
 * 所以本文件被架构边界锁死（`tests/unit/architecture-boundaries.test.ts` 的
 * `"src/tls": ["../shared", "../gateway", "./"]`）：**物理上无法** import
 * `checkers/` 或 `policy/`。唯一的出口是 `handleChatCompletions`。
 *
 * 这不是靠约定，是靠边界测试——违反时红。
 */

/** 白名单：默认空 = 全拒绝。 */
export interface ConnectOptions {
  readonly allowlist: readonly string[];
}

/** `parseConnectTarget` 额外产生的两类拒绝（不在 guard 的 RejectReason 里）。 */
export type ConnectRejectReason = "bad_authority";

/**
 * 解析 `CONNECT host:port` 的目标。
 *
 * 返回 `null` 表示格式非法——调用方应直接拒。
 */
export function parseConnectTarget(authority: string): { readonly host: string; readonly port: number } | null {
  const trimmed = authority.trim();
  if (trimmed === "") return null;
  const idx = trimmed.lastIndexOf(":");
  if (idx < 0) return null;
  const host = trimmed.slice(0, idx);
  const portText = trimmed.slice(idx + 1);
  if (host === "" || !/^\d+$/.test(portText)) return null;
  return { host, port: Number(portText) };
}

/**
 * 校验 CONNECT 目标是否允许。
 *
 * 抽成纯函数而不是内联在 socket 回调里：socket 逻辑不可测，
 * 而"放行了哪个地址"是本功能最该被断言的东西。
 */
export async function checkConnectTarget(authority: string, opts: ConnectOptions): Promise<CheckResult> {
  const target = parseConnectTarget(authority);
  if (target === null) return { ok: false, reason: "bad_authority", detail: `无法解析 CONNECT 目标：${authority}` };
  return await validateTarget({ host: target.host, port: target.port, allowlist: opts.allowlist });
}

/** 统一的校验结果：拒绝原因集合是 guard 的 ∪ CONNECT 特有的。 */
export type CheckResult =
  | ValidateResult
  | { readonly ok: false; readonly reason: ConnectRejectReason; readonly detail: string };

/** socket 写入拒绝响应并关闭。 */
export function rejectSocket(socket: Socket, status: number, detail: string): void {
  // 只写最小响应：这条路径失败时不该泄漏内部细节给客户端
  socket.write(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Gateway"}\r\n\r\n`);
  socket.destroy();
  void detail;
}
