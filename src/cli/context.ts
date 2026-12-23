// @no-test-required: 状态目录/证据路径解析由 tests/unit/cli/cli.test.ts 与 tests/e2e 的 runCli 用例经真实调用覆盖
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliCtx } from "./types.ts";

export function stateDir(ctx: CliCtx): string {
  return ctx.stateDir ?? process.env.LLMVETO_STATE_DIR ?? join(homedir(), ".llmveto");
}

export function evidenceFile(ctx: CliCtx): string {
  return join(stateDir(ctx), "evidence.jsonl");
}

/**
 * 监看清单路径。
 *
 * 支持 `LLMVETO_WATCHED_JSON` 覆盖：既方便用户把清单放进受版本管理的目录，
 * 也让测试能隔离到临时目录（否则 `cmdAudit` 的行为无法在测试里断言）。
 */
export function globalWatchListPath(): string {
  return process.env.LLMVETO_WATCHED_JSON ?? join(homedir(), ".config", "llmveto", "watched.json");
}
