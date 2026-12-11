#!/usr/bin/env node
/**
 * 让 xp-gate 的 Gate 3 使用本项目**花括号核验**过的复杂度计数（2026-12-11）。
 *
 * 为什么需要：xp-gate 0.41.x 的 Gate 3 在 TS 重写后改用 raw lizard 的 CSV 计数
 * （上游 #936）。lizard 的 TS 解析器会把相邻函数的复杂度记到前一个函数头上
 * （#544），本仓库实测偏差可达 5 倍：
 *
 *   函数                    raw lizard   花括号核验
 *   scanProviders               25          ≤5
 *   resumeFromTail              10           2
 *   findLastRecord（重构后）     12           5
 *
 * 最后一行是关键：把 findLastRecord 真实从 10 降到 5 之后，raw 反而从 10 升到 12。
 * **改进代码会让门禁读数变差**——那个数字与真实复杂度不相关，不能作为重构目标。
 *
 * 本脚本把计数源换成仓库自带的 `scripts/ccn-report.cjs`（写基线时用的同一个），
 * 找不到或执行失败时回退到 raw lizard。
 *
 * 与 `patch-archlint-musl.mjs` 同族：`npm i -g` 升级会覆盖补丁，需重跑本脚本。
 * 幂等：已打过会跳过。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const MARKER = "// LLMVETO-PATCH: brace-verified CCN counter";

/** 全局安装的 gate-3.ts；未安装返回 null。 */
function locateGate() {
  try {
    const prefix = execFileSync("npm", ["prefix", "-g"], { encoding: "utf8" }).trim();
    const p = join(prefix, "lib", "node_modules", "@boyingliu01", "xp-gate", "gates", "gate-3.ts");
    return existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

const IMPORT_ANCHOR = "import { readGateScope, runGateCli, type GateScope } from './gate-scope';";
const IMPORTS = `${IMPORT_ANCHOR}
${MARKER} — imports
import { existsSync as pExistsSync } from 'node:fs';
import { join as pJoin } from 'node:path';`;

const CALL_ANCHOR = `  const viaNpx = tool.via === 'npx';
  const rawOutput = runLizardCsv(`;
const CALL_PATCHED = `  const verified = verifiedVerdict(cwd);
  if (verified !== null) return verified;
  const viaNpx = tool.via === 'npx';
  const rawOutput = runLizardCsv(`;

const VERIFIED_FN = `

${MARKER}
/**
 * 项目提供 scripts/ccn-report.cjs 时以它为准：它用花括号配平重切函数体后再交给
 * lizard 重算，修正的正是"相邻函数的分支被算进来"这一缺陷（上游 #544/#936）。
 * 基线也是用它写的，两者口径必须一致。
 *
 * 找不到 verifier 或它执行失败 → null，调用方回退 raw lizard（保持原行为，
 * 不因补丁缺失而假装通过）。
 */
function verifiedVerdict(cwd: string) {
  const root = gitToplevel(cwd);
  const verifier = pJoin(root, 'scripts', 'ccn-report.cjs');
  if (!pExistsSync(verifier)) return null;
  const r = runTool('node', [verifier, '--json'], { cwd: root, timeout: 600_000 });
  if (r.exitCode !== 0) return null;
  let rows: unknown;
  try {
    rows = JSON.parse(r.stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const over = (rows as { file: string; name: string; ccn: number }[]).filter(
    (x) => typeof x?.ccn === 'number' && x.ccn > CCN_THRESHOLD,
  );
  if (over.length === 0) {
    return {
      status: 'PASS' as const,
      messages: [\`✅ PASSED - All \${rows.length} functions within complexity threshold (\${CCN_THRESHOLD}) [brace-verified].\`],
      warnings: 0,
      exitCode: 0,
    };
  }
  const lines = over.slice(0, 60).map((x) => \`\${String(x.ccn).padStart(5)}  \${x.file}::\${x.name}\`);
  if (over.length > 60) lines.push(\`... and \${over.length - 60} more\`);
  lines.push('', \`❌ BLOCKED - \${over.length} functions with CCN > \${CCN_THRESHOLD} [brace-verified].\`);
  return { status: 'FAIL' as const, messages: lines, warnings: over.length, exitCode: 1 };
}

/** 仓库根；不在仓库里就用 cwd。 */
function gitToplevel(cwd: string): string {
  const r = runTool('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 10_000 });
  const out = r.stdout.trim();
  return r.exitCode === 0 && out.length > 0 ? out : cwd;
}
`;

function main() {
  const gate = locateGate();
  if (gate === null) {
    console.error("[patch-gate3-verifier] 未找到全局安装的 gate-3.ts");
    process.exit(1);
  }
  const src = readFileSync(gate, "utf8");
  if (src.includes(MARKER)) {
    console.log(`[patch-gate3-verifier] 已打过补丁，跳过: ${gate}`);
    return;
  }
  if (!src.includes(CALL_ANCHOR) || !src.includes(IMPORT_ANCHOR)) {
    console.error("[patch-gate3-verifier] 上游结构已变，补丁需更新");
    process.exit(1);
  }
  const out = src
    .replace(IMPORT_ANCHOR, IMPORTS)
    .replace(CALL_ANCHOR, CALL_PATCHED)
    .replace("  return buildComplexityVerdict(countCcnWarnings(rawOutput), rawOutput);\n}", `  return buildComplexityVerdict(countCcnWarnings(rawOutput), rawOutput);\n}${VERIFIED_FN}`);
  writeFileSync(gate, out);
  console.log(`[patch-gate3-verifier] 已打补丁: ${gate}`);
}

main();
