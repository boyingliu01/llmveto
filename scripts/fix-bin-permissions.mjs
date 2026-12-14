#!/usr/bin/env node
/**
 * 给 `dist/cli/index.js` 补可执行位（2026-12-10）。
 *
 * 为什么需要：`tsc` 的产物一律是 0644，它不读源文件的权限位。而 `package.json` 的
 * `bin` 指向这个文件，全局安装后 `~/.npm-global/bin/llmveto` 是指向它的**符号链接**
 * （不是 npm 生成的 shim），因此执行时依赖目标文件自身的 x 位。缺了它，`llmveto`
 * 报 `Permission denied`——而网关本身正常（systemd 用 `node <path>` 启动，不经 shell）。
 *
 * 这是实测过的故障形态：装完 CLI 不可用，用来确认部署的工具恰恰是坏掉的那个，
 * 于是"部署成功"无从验证。修在构建端而不是每次手工 chmod，因为它每次构建都会复发。
 *
 * Windows 上 no-op：NTFS 没有 POSIX 权限位，`.cmd` shim 由 npm 生成，不依赖它。
 */
import { chmodSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "dist", "cli", "index.js");

/** `bin` 指向的入口需要 0755；Windows 无此概念，直接跳过。 */
export function fixBinPermissions(path = CLI, platform = process.platform) {
  const skip = skipReason(path, platform);
  if (skip !== null) return skip;
  try {
    chmodSync(path, 0o755);
  } catch (err) {
    // 抛而不是静默：权限没设上，装出来的 CLI 就是坏的，且症状要到使用时才出现。
    throw new Error(`fix-bin-permissions: cannot chmod ${path}`, { cause: err });
  }
  return `chmod 755 ${path}`;
}

/** 无需或无法补权限时给出说明；可执行则返回 null。 */
function skipReason(path, platform) {
  if (platform === "win32") return "skipped (win32 has no POSIX permission bits)";
  return existsSync(path) ? null : `missing: ${path} (build first)`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`[fix-bin-permissions] ${fixBinPermissions()}`);
}
