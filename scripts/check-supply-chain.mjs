#!/usr/bin/env node
/**
 * 供应链卫生检查（issue #25）——零依赖，只用 Node 内置模块。
 *
 * 用法：node scripts/check-supply-chain.mjs   （在仓库根目录运行）
 *
 * 检查三项：
 *   1. 运行时依赖白名单：package.json dependencies 必须恰好等于已核验集合。
 *      这是「不引入未经核验的运行时依赖」的可执行守卫——在流量路径上的代理，
 *      被投毒的运行时依赖与恶意中转站能力等价（LiteLLM 依赖混淆事件）。
 *   2. 依赖锁定完整性：bun.lock 存在，且每个运行时依赖都有 sha512 锁定条目。
 *   3. 构建产物来源：bin 入口存在且 dist/ 非空（dist 是源码构建的产物）。
 *
 * 不检查：tag↔package.json 版本一致性（由 release:gate 检查）；
 *         npm 发布 tarball 与源码构建的逐字节比对（见 docs/supply-chain.md，
 *         需要 npm 和网络，属人工核验步骤）。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 已核验的运行时依赖白名单。新增条目必须先核验：来源、签名、锁定 hash、
// 许可证、以及「为何必须是运行时依赖而非 devDependencies」，并同步更新
// docs/supply-chain.md 的核验记录，否则本检查失败。
const ALLOWED_RUNTIME_DEPS = Object.freeze({ "smol-toml": "1.9.1" });

/** 读文本文件；失败时带上文件用途与路径上下文。 */
function readText(path, what) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`读取 ${what} 失败（${path}）：${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function readJson(path) {
  return JSON.parse(readText(path, "JSON 文件"));
}

/** 去掉 JSONC 尾随逗号，使 bun.lock 可被 JSON.parse 读取。 */
function stripTrailingCommas(text) {
  return text.replace(/,\s*([}\]])/g, "$1");
}

/** 检查 1：运行时依赖白名单。返回问题数组。 */
function checkRuntimeDeps(pkg) {
  const problems = [];
  const deps = pkg.dependencies ?? {};
  for (const [name, version] of Object.entries(deps)) {
    if (ALLOWED_RUNTIME_DEPS[name] !== version) {
      problems.push(`unverified runtime dependency: ${name}@${version} (allowed: ${ALLOWED_RUNTIME_DEPS[name] ?? "none"})`);
    }
  }
  for (const name of Object.keys(ALLOWED_RUNTIME_DEPS)) {
    if (!(name in deps)) problems.push(`expected runtime dependency missing: ${name}`);
  }
  return problems;
}

/** 检查 2：lockfile 里每个运行时依赖都有 sha512 锁定条目。 */
function checkLockIntegrity(pkg, lock) {
  const problems = [];
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    const entry = lock.packages?.[name];
    if (!Array.isArray(entry)) {
      problems.push(`no lockfile entry for runtime dep: ${name}`);
      continue;
    }
    const integrity = entry[entry.length - 1];
    if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
      problems.push(`no sha512 integrity for runtime dep: ${name}`);
    }
  }
  return problems;
}

/** dist/ 是否存在且非空；读取失败按缺失报告，而不是让脚本裸崩。 */
function distHasEntries(dist) {
  try {
    return existsSync(dist) && readdirSync(dist).length > 0;
  } catch {
    return false;
  }
}

/** 检查 3：构建产物入口存在。 */
function checkBuildOutput(pkg) {
  const problems = [];
  const bin = pkg.bin?.llmveto;
  if (!bin) {
    problems.push("package.json bin.llmveto missing");
    return problems;
  }
  if (!existsSync(join(ROOT, bin))) problems.push(`bin entry not built: ${bin} (run bun run build)`);
  const dist = join(ROOT, "dist");
  if (!distHasEntries(dist)) problems.push("dist/ empty or missing");
  return problems;
}

function main() {
  const pkg = readJson(join(ROOT, "package.json"));
  const lockPath = join(ROOT, "bun.lock");
  if (!existsSync(lockPath)) {
    process.stdout.write("FAIL: bun.lock missing — dependencies are not locked\n");
    process.exit(1);
  }
  const lock = JSON.parse(stripTrailingCommas(readText(lockPath, "bun.lock")));
  const checks = [
    ["runtime dependency whitelist", checkRuntimeDeps(pkg)],
    ["dependency lockfile integrity", checkLockIntegrity(pkg, lock)],
    ["build output present", checkBuildOutput(pkg)],
  ];
  const problems = checks.flatMap(([, list]) => list);
  if (problems.length === 0) {
    process.stdout.write(`PASS: ${checks.length} supply-chain checks\n`);
    for (const [name] of checks) process.stdout.write(`  ok  ${name}\n`);
    process.exit(0);
  }
  process.stdout.write(`FAIL: ${problems.length} supply-chain problem(s)\n`);
  for (const p of problems) process.stdout.write(`  - ${p}\n`);
  process.exit(1);
}

main();
