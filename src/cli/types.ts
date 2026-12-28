// @no-test-required: 共享类型由 tests/unit/cli/cli.test.ts 等经 src/cli/index.ts 的 runCli 与公开类型覆盖

export type CliCommand = "start" | "stop" | "status" | "doctor" | "verify" | "canary" | "fingerprint" | "policy" | "audit" | "tls" | "evidence" | "allow-once";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliCtx {
  readonly stateDir?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 仅测试注入：默认取 stdin+stdout 的 TTY 状态；生产入口不传。 */
  readonly isTTY?: boolean;
  /** 仅测试注入：默认在 TTY 上交互读取精确的 yes；生产入口不传。 */
  readonly confirm?: (prompt: string) => Promise<boolean> | boolean;
}
