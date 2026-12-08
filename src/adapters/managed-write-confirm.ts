/**
 * 受管写盘的显式确认（2026-12-03 引入，2026-12-04 从 `config-io.ts` 拆出）。
 *
 * 与 JSON 读写原语分开：`config-io.ts` 回答"如何读写配置文件"，这里回答"**是否允许**写"。
 * 两者变更理由不同——前者随文件格式变，后者随"谁有权改用户配置"的决策变。
 */
import type { Env } from "./index.ts";

/**
 * 全局写盘确认（2026-12-03）。
 *
 * 背景：`doctor --write-managed-config` 会覆写用户**真实**的客户端配置。网关仍在测试阶段，
 * 用户手工把某个 provider 改回直连、以便在网关故障时继续排障，一次写盘就把它改回去——
 * 而该动作从不询问。逐适配器 opt-in（`LLMVETO_INCLUDE_PROJECT_CONFIG`）只保护项目文件，
 * 护不住"用户手工改过的用户级配置"。
 *
 * 所以写盘需要**第二个显式信号**，且必须与命令行参数分开：只敲 `--write-managed-config`
 * 不足以覆写，还要环境里设 `LLMVETO_CONFIRM_MANAGED_WRITE=1`。失败方向是"不写"，
 * 由 doctor 把未写的原因报出来（见 doctor.write-managed-config 的 SKIP 消息）。
 */
export const MANAGED_WRITE_CONFIRM_ENV = "LLMVETO_CONFIRM_MANAGED_WRITE";

export function managedWriteConfirmed(env: Env): boolean {
  return env[MANAGED_WRITE_CONFIRM_ENV] === "1";
}

/**
 * 未确认时抛错，由 doctor 降级为"未写入"（SKIP），而不是当成写成功。
 * 抛在**适配器内部**而不是 CLI 调用点：这样任何未来新增的写盘调用方都自动受约束，
 * 不会因为漏接一个 if 就绕过确认。
 */
export function requireManagedWriteConfirmation(env: Env): void {
  if (managedWriteConfirmed(env)) return;
  throw new Error(
    `managed write not confirmed: set ${MANAGED_WRITE_CONFIRM_ENV}=1 to overwrite client configs ` +
      `(--write-managed-config alone is not enough; the gateway never rewrites your endpoints implicitly)`,
  );
}

