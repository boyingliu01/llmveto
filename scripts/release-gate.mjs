#!/usr/bin/env node
// 发布前置构建门链（SPEC-REL-001 / REQ-REL-01 / AC-REL-01a，设计冻结件 docs/plans/2026-10-08-release-design.md D-01）。
// 链序：install → clean → build → test → typecheck → typecheck:dist → changelog → pack → install-tarball → smoke → publish-dry-run。
// changelog 步不是原冻结链的一部分：它把 CI 的 GitHub Release 判据（`## [<version>]` 节非空）前移到本地。
// CI 侧该判据失败发生在 tag 推送之后、而 tag 不可变，所以只能在本地先拦。
// 见 .github/workflows/release.yml 的 GitHub Release 步与 docs/release/publishing.md。
// 任一步失败即阻断并打印首个失败步；install-tarball / smoke / publish-dry-run 整体 try/finally teardown，
// 门链失败不留全局包与常驻 daemon。冒烟 8 行判据 + seed 步内置为结构化常量（锚定串依据 src/cli/index.ts 实况，
// CLI 无 --help；改 CLI 输出必须同步更新 SMOKE_ROWS）。本文件为 dev 工具，不属于任何既有门的面
// （lint=biome check .（仅 lint）/ typecheck=两个 tsconfig / vitest include=tests+bench / coverage include=src）。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readOrThrow } from "./lib/io-guard.mjs";
import { hasReleaseBody } from "./changelog-section.ts";
import { delimiter, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";

// v1 冻结基线（全量 296 passed | 3 skipped）；只设下界，测试增长不阻断。
const TEST_BASELINE_MIN_PASSED = 296;

// 冒烟判据表（D-01 冻结 8 行 + seed 步）。seed 步：向无路由路径 POST → fail-closed 502 + evidence 留痕
// （server.ts no-upstream-route 分支），为 row 5 verify / row 6 doctor.evidence-chain 提供 1 条真实链记录。
const SMOKE_ROWS = [
  { id: 1, args: [], env: null, expect: { exit: 2, stderr: ["valid: start, stop, status, doctor, verify"] } },
  { id: 2, args: ["status"], env: null, expect: { exit: 1, stdout: ["not running"] } },
  { id: 3, args: ["start"], env: () => ({ LLMVETO_PORT: "0" }), expect: { exit: 0, stdout: ["gateway started in background (pid="] } },
  { id: 4, args: ["status"], env: null, expect: { exit: 0, stdout: ["running pid=", "url=http://127.0.0.1:"] }, capture: "gatewayUrl" },
  { id: "seed" },
  { id: 5, args: ["verify"], env: null, expect: { exit: 0, stdout: ["ok: ", "records verified"] } },
  {
    id: 6, args: ["doctor"], env: (c) => ({
      LLMVETO_GATEWAY_URL: c.gatewayUrl,
      LLMVETO_OPENCODE_CONFIG: join(c.ws, "opencode.smoke.json"),
      LLMVETO_DELPHI_CONFIG: join(c.ws, "delphi.smoke.json"),
      // v2b-A 新增三个适配器：同样钉到工作区，绝不读使用者真实家目录。
      // 漏掉任何一个，doctor 都会在**发布机上**报出该机器自身的配置漂移——
      // 那不是发布门该管的事，却会让门红。
      LLMVETO_CLAUDE_SETTINGS: join(c.ws, "claude.smoke.json"),
      LLMVETO_CODEX_CONFIG: join(c.ws, "codex.smoke.toml"),
      LLMVETO_PROMPTFOO_CONFIG: join(c.ws, "promptfoo.smoke.yaml"),
      // dsh 同理（2026-12-10 实测踩到）：不隔离会读发布机真实的
      // `~/.dsh/profiles/web/cordis.patch.yml`，该文件里刻意直连的 provider 会让
      // doctor.config-drift 恒 FAIL——门红的原因是被发布机器的配置，不是被测代码。
      LLMVETO_DSH_PROFILE: join(c.ws, "cordis.smoke.yml"),
      LLMVETO_DSH_MANAGED_PROVIDERS: "smoke-provider",
      // 副本里指向外部上游的 provider 属于"刻意直连"，声明它才符合发布机的真实意图；
      // 不声明会让 row 6 因这份副本自身的形状而红。
      LLMVETO_DSH_DIRECT_PROVIDERS: "smoke-direct",
    }),
    expect: { exit: 0, stdout: ["[PASS] doctor.evidence-chain: chain ok (", "[PASS] doctor.port-reachable"] },
  },
  { id: 7, args: ["stop"], env: null, expect: { exit: 0, stdout: ["stop: signal sent"] } },
  { id: 8, args: ["status"], env: null, expect: { exit: 1, stdout: ["not running"] } },
];

class GateError extends Error {}

// SKIP 与 PASS 必须分开：版本已在 registry 时（重跑/重建场景），dry-run 无东西可验。
// 这不是"检查过且没问题"，不能打成 ok。抛出它让 runStepChain 打印 skip 而非 ok。
class GateSkip extends Error {}

function errorDetail(e) {
  return e instanceof GateError ? `\n${e.message}` : `\n${e?.stack ?? String(e)}`;
}

function fail(msg, extra = []) {
  throw new GateError(`[release-gate] FAIL: ${msg}${extra.length ? "\n" + extra.join("\n") : ""}`);
}

function tail(s, n = 30) {
  const lines = String(s ?? "").split(/\r?\n/).filter((l) => l.length > 0);
  return lines.length ? lines.slice(-n).join("\n") : "(empty)";
}

/**
 * 解析实际要 spawn 的可执行文件与参数。
 *
 * 无 shell 直调（semgrep spawn-shell-true / detect-child-process + Node DEP0190）：
 * `.exe`（bun/tar）由 CreateProcess 走 PATH 解析；`.cmd` shim（npm/llmveto）在 Node ≥18.20
 * 无 shell 直调会 EINVAL，改为 node 直调其等价入口 JS —— npm 走安装目录自带的
 * npm-cli.js，llmveto 走全局 bin 入口（等价于 `.cmd` shim 的转发目标）。
 *
 * 表而不是 if/else：哪些命令需要绕 shim 是数据，加一个命令时只需加一行，
 * 不会漏掉 `IS_WIN` 这个还埋在分支里的前提。
 */
const WINDOWS_SHIM_ENTRY = {
  npm: npmCliJs,
  llmveto: llmvetoEntry,
};

function resolveShim(cmd, args) {
  const entry = IS_WIN ? WINDOWS_SHIM_ENTRY[cmd] : undefined;
  if (entry === undefined) return { file: cmd, finalArgs: args };
  return { file: process.execPath, finalArgs: [entry(), ...args] };
}

/**
 * 起子进程；起不来时返回 `{error}` 而不是抛出——调用方靠 `code` 判定，
 * 抛出会让门链以未捕获异常结束，丢掉"哪一步失败"的诊断。
 * cmd 仅为脚本内的固定调用名（bun/npm/llmveto/tar），无外部输入汇入。
 */
function spawnOrError(file, finalArgs, options) {
  try {
    // file 来自 resolveShim()（上面 run() 的固定调用名），不是外部输入；与 provider-probe.ts 同一形态。
    return { result: spawnSync(file, finalArgs, options) }; // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function run(cmd, args, opts = {}) {
  const { timeout = 300_000, ...rest } = opts;
  const { file, finalArgs } = resolveShim(cmd, args);
  return toRunResult(spawnOrError(file, finalArgs, { encoding: "utf8", cwd: ROOT, timeout, windowsHide: true, ...rest }));
}

/** 把 spawn 的两种结果（成功 / 起不来）统一成调用方消费的形状。 */
function toRunResult(spawned) {
  if (spawned.error !== undefined) {
    return { code: null, signal: null, stdout: "", stderr: `spawn failed: ${spawned.error}`, err: undefined, timeoutHit: false };
  }
  const r = spawned.result;
  return {
    code: r.status,
    signal: r.signal,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
    err: r.error,
    timeoutHit: r.signal === "SIGTERM",
  };
}

function npmCliJs() {
  const p = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (!existsSync(p)) fail(`release-gate: npm-cli.js not found at ${p} —— node 安装布局非标准，无法无 shell 调用 npm`);
  return p;
}

let llmvetoEntryCache = null;
function llmvetoEntry() {
  if (llmvetoEntryCache) return llmvetoEntryCache;
  // 同 captureGlobalInstall：走 `npm` 命令，不拼 npm-cli.js 路径。
  // 原写法 `dirname(process.execPath)/node_modules/npm/bin/npm-cli.js` 在 node 装于
  // /usr/bin、npm 实际在 /usr/lib/node_modules 的机器上必然失败（实测本机即是）。
  const r = npmGlobalPrefix();
  if (r.status !== 0) fail("release-gate: `npm prefix -g` 失败，无法定位全局 llmveto 入口", [tail(r.stderr)]);
  const p = join(String(r.stdout).trim(), "node_modules", "llmveto", "dist", "cli", "index.js");
  if (!existsSync(p)) fail(`release-gate: global llmveto entry not found at ${p} —— install-tarball 步是否成功？`);
  llmvetoEntryCache = p;
  return p;
}

/** `npm prefix -g`（IO 与错误处理同住此处）。 */
function npmGlobalPrefix() {
  try {
    return spawnSync("npm", ["prefix", "-g"], { encoding: "utf8", cwd: ROOT, timeout: 60_000, windowsHide: true, shell: IS_WIN });
  } catch (err) {
    fail("release-gate: 无法执行 `npm prefix -g`", [err instanceof Error ? err.message : String(err)]);
    return undefined;
  }
}

/** 建目录（IO 与错误处理同住此处）。 */
function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    fail("smoke 工作目录创建失败", [err instanceof Error ? err.message : String(err)]);
  }
}

function readPkg() {
  return JSON.parse(readOrThrow(join(ROOT, "package.json"), "release-gate: package.json"));
}

// ---- smoke 环境：受控 PATH（剥离含 bun 可执行文件的目录）+ 清除所有 LLMVETO_* ambient 干扰 ----
function hasBunExecutable(dir) {
  for (const name of IS_WIN ? ["bun.exe", "bun.cmd", "bun.bat", "bun"] : ["bun"]) {
    try { if (existsSync(join(dir, name))) return true; } catch { /* unreadable dir: keep it */ }
  }
  return false;
}

function buildSmokeEnv() {
  const env = { ...process.env };
  delete env.Path;
  env.PATH = (process.env.PATH ?? process.env.Path ?? "")
    .split(delimiter)
    .filter((seg) => seg && !hasBunExecutable(seg))
    .join(delimiter);
  for (const k of [
    "LLMVETO_STATE_DIR", "LLMVETO_PORT", "LLMVETO_GATEWAY_URL", "LLMVETO_OPENCODE_CONFIG",
    "LLMVETO_DELPHI_CONFIG", "LLMVETO_UPSTREAMS", "LLMVETO_UPSTREAM_BASE_URL",
    "LLMVETO_MODELS_SNAPSHOT", "LLMVETO_DAEMON_CHILD",
    // 2026-12-10 新增的旋钮同样要剥掉：ambient 里设了它们会让 smoke 的结果随本机部署漂移。
    "LLMVETO_DSH_PROFILE", "LLMVETO_DSH_MANAGED_PROVIDERS", "LLMVETO_CANARY_ROUTES",
    "LLMVETO_DSH_DIRECT_PROVIDERS",
    "LLMVETO_CLAUDE_SETTINGS", "LLMVETO_CODEX_CONFIG", "LLMVETO_PROMPTFOO_CONFIG",
    "LLMVETO_CONFIRM_MANAGED_WRITE", "LLMVETO_INCLUDE_PROJECT_CONFIG",
  ]) delete env[k];
  return env;
}

// R2 T-R2-01 冻结：doctor 前置受管配置副本最小字段集，与 src/adapters/{opencode,delphi}.ts 的
// detectDrift 期望值一一对应；适配器受管字段演进时必须同步此处。
// 机器校验面（REL-CW R2 T-R2-02 处置）：副本对错并不只靠本注释声明——smoke row 6 以真
// detectDrift 对副本执行（doctor.config-drift 任一失配即 exit 1 → 门红），适配器期望值演进而
// 副本未同步时门链大声失败、非静默失配；row 6 报 drift 时以本函数为诊断起点。
// 注：src/ 本迭代冻结（AC-REL-05a），故不在适配器侧导出常量供本脚本导入。
function managedConfigCopies(gatewayUrl) {
  const base = gatewayUrl.replace(/\/+$/, "");
  return {
    opencode: {
      provider: {
        openai: { options: { baseURL: `${base}/opencode/openai` } },
        anthropic: { options: { baseURL: `${base}/opencode/anthropic` } },
        mock: { options: { baseURL: `${base}/opencode/mock` } },
      },
      env: { OPENCODE_MODELS_URL: `${base}/opencode/models` },
    },
    delphi: {
      endpoint: {
        chat: `${base}/delphi/default/v1/chat/completions`,
        stream: `${base}/delphi/default/v1/chat/completions?stream=1`,
      },
    },
    // v2b-A 新增三个适配器：doctor 的受管配置枚举已含它们，副本必须同步，
    // 否则 doctor.config-drift 会把这些"没预置"的条目当作漂移，冒烟行红。
    claudeCode: { env: { ANTHROPIC_BASE_URL: `${base}/claude/anthropic` } },
    codex: `[model_providers.llmveto]\nname = "llmveto"\nbase_url = "${base}/codex/openai/v1"\nwire_api = "responses"\n`,
    promptfoo: `providers:\n  - id: openai:chat:gpt-5\n    config:\n      apiBaseUrl: ${base}/promptfoo/openai/v1\n`,
  };
}

function writeManagedCopies(ctx) {
  const copies = managedConfigCopies(ctx.gatewayUrl);
  writeSmokeCopies(ctx, copies);
}

/** 把受管配置副本写进 smoke 工作区（IO 与错误处理同住此处）。 */
function writeSmokeCopies(ctx, copies) {
  try {
    writeFileSync(join(ctx.ws, "opencode.smoke.json"), JSON.stringify(copies.opencode, null, 2), "utf8");
    writeFileSync(join(ctx.ws, "delphi.smoke.json"), JSON.stringify(copies.delphi, null, 2), "utf8");
    writeFileSync(join(ctx.ws, "claude.smoke.json"), JSON.stringify(copies.claudeCode, null, 2), "utf8");
    writeFileSync(join(ctx.ws, "codex.smoke.toml"), copies.codex, "utf8");
    writeFileSync(join(ctx.ws, "promptfoo.smoke.yaml"), copies.promptfoo, "utf8");
  } catch (err) {
    fail("smoke 副本写入失败", [err instanceof Error ? err.message : String(err)]);
  }
}

async function seedEvidenceRecord(gatewayUrl) {
  // 与 run() 的每步超时纪律一致（REL-CW R2 T-R2-01）：daemon 挂起时 fail-closed 而非无限阻塞。
  let res;
  try {
    res = await fetch(`${gatewayUrl}/smoke/seed`, {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "release-gate smoke: seed one evidence record via fail-closed no-route path" }),
    });
  } catch (e) {
    fail("smoke seed: request failed (daemon hung or unreachable?)", [e?.message ?? String(e)]);
  }
  if (res.status !== 502) {
    const body = await res.text().catch(() => "");
    fail(`smoke seed: expected 502 (no-upstream-route), got ${res.status}`, [tail(body, 5)]);
  }
}

/** 期望出现却没出现的锚定串。 */
function missingAnchors(want, got, stream) {
  return (want ?? []).filter((s) => !got.includes(s)).map((s) => `${stream} missing: ${JSON.stringify(s)}`);
}

function assertSmokeRow(row, r) {
  const problems = [
    ...(r.code === row.expect.exit ? [] : [`exit: want ${row.expect.exit}, got ${r.code}${r.timeoutHit ? " (timeout)" : ""}`]),
    ...missingAnchors(row.expect.stdout, r.stdout, "stdout"),
    ...missingAnchors(row.expect.stderr, r.stderr, "stderr"),
  ];
  if (problems.length) {
    fail(`smoke row ${row.id} (llmveto ${row.args.join(" ")})`, [
      ...problems,
      `--- stdout tail ---`, tail(r.stdout),
      `--- stderr tail ---`, tail(r.stderr),
    ]);
  }
}

async function smokeStep(ctx) {
  ensureDir(ctx.stateDir);
  ctx.smokeEnv = buildSmokeEnv();
  assertBunStripped(ctx.smokeEnv);
  // 顺序遍历：每行都依赖上一行留下的状态（网关已起、配置已写），不能并发
  for (const row of SMOKE_ROWS) await runOneSmokeRow(ctx, row);
}

/**
 * 跑一行冒烟判据。
 *
 * seed 行只写证据（不起网关），由它把 gatewayUrl 交给后续各行。
 */
async function runOneSmokeRow(ctx, row) {
  if (row.id === "seed") return await seedEvidenceRecord(ctx.gatewayUrl);
  if (row.id === 6) writeManagedCopies(ctx);
  const r = runSmokeRow(ctx, row);
  assertSmokeRow(row, r);
  if (row.capture === "gatewayUrl") ctx.gatewayUrl = parseGatewayUrl(row, r.stdout);
}

/** D-01「纯 Node ≥18」判定：bun 在冒烟 PATH 中不可达（node ≥18 已在 preflight 断言）。 */
function assertBunStripped(env) {
  const b = run("bun", ["--version"], { env, timeout: 30_000 });
  if (b.code === 0) fail("smoke env: bun 仍可达（PATH 剥离失败）", [tail(b.stdout, 3)]);
}


/** 跑一行冒烟判据（环境 = 冒烟环境 + 状态目录 + 该行独有的覆盖）。 */
function runSmokeRow(ctx, row) {
  const env = { ...ctx.smokeEnv, LLMVETO_STATE_DIR: ctx.stateDir, ...(row.env ? row.env(ctx) : {}) };
  return run("llmveto", row.args, { env, timeout: 120_000 });
}

/** 从 `status` 输出里取出网关 URL；取不到说明该行判据本身没跑出预期形态。 */
function parseGatewayUrl(row, stdout) {
  const m = /url=(\S+)/.exec(stdout);
  if (m) return m[1];
  fail(`smoke row ${row.id}: cannot parse gateway url from status output`, [tail(stdout, 5)]);
}

/** npm pack 声称成功但产物不在 → 不能继续（后续每步都会读到不存在的文件）。 */
function requireTarball(ws, name, r) {
  const tgz = join(ws, name);
  if (!existsSync(tgz)) fail(`pack: tarball ${name} not found in ${ws}`, [tail(r.stdout, 10)]);
  return tgz;
}

/** DD-5 内容白名单：固定项 + files 声明的前缀。 */
function isAllowedEntry(entry, pkg, files) {
  return isFixedEntry(entry, pkg) || matchesFilesEntry(entry, files);
}

/** 包根、package.json、main 指向的文件、中文 README。 */
function isFixedEntry(entry, pkg) {
  if (entry === "package/" || entry === "package/package.json") return true;
  if (pkg.main && entry === `package/${pkg.main}`) return true;
  return entry === "package/README.zh-CN.md";
}

/** 是否落在 files 声明的某个前缀之下（目录本身或目录内文件）。 */
function matchesFilesEntry(entry, files) {
  return files.some((f) => {
    const prefix = `package/${f.replace(/\/+$/, "")}`;
    return entry === prefix || entry.startsWith(`${prefix}/`);
  });
}

function packStep(ctx) {
  const pkg = readPkg();
  const name = `llmveto-${pkg.version}.tgz`;
  const r = run("npm", ["pack", "--pack-destination", ctx.ws]);
  if (r.code !== 0) fail("pack (npm pack)", [tail(r.stdout), tail(r.stderr)]);
  const tgz = requireTarball(ctx.ws, name, r);
  ctx.tgz = tgz;
  // 内容白名单（DD-5）：package.json + files + main + README.zh-CN.md。
  // 修订注（2026-10-09 实测，npm 11）：npm 默认纳入 README* 全部变体，files 白名单/.npmignore/
  // files 取反（"!x"）均无法排除——README.zh-CN.md 随包为不可消除的既成事实；DD-5 意图
  // （npm 渲染面 = 英文 README）不受影响（npm 取 readme 时用 README.md）。
  // 该例外绑定 npm 11 实测行为（REL-CW R2 T-R2-03）：npm 大版本升级若改变 README* 自动
  // 收录语义，白名单须随其实测结果修订，勿凭记忆改动。
  const t = run("tar", ["-tzf", name], { cwd: ctx.ws, timeout: 60_000 });
  if (t.code !== 0) fail("pack: tar -tzf inspection failed", [tail(t.stderr, 10)]);
  const files = pkg.files ?? [];
  const bad = t.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).filter((e) => !isAllowedEntry(e, pkg, files));
  if (bad.length) fail("pack: tarball 含白名单之外的内容", bad.slice(0, 20));
}

/**
 * 记录本机**原有**全局 llmveto 安装的状态，供 teardown 精确还原。
 *
 * 为什么需要（实测缺陷，见 docs/KNOWN-ISSUES.md「release:gate uninstalls the machine's
 * global llmveto install」）：install-tarball 用 `npm i -g <tgz>` 覆盖全局包，teardown
 * 再用 `npm rm -g` 删掉。在只做构建的机器上这没问题，但在**用户正用全局安装跑网关**
 * 的机器上，这次删除与"卸载用户的东西"不可区分——而服务进程已载入内存，unit 仍显示
 * active，直到下次重启才静默失败。
 *
 * 判据不是"猜用户装没装"，而是在动手前**读一次真实状态**：有全局包就把版本记下来，
 * 收尾时按版本装回去；本来没有就照旧删干净。这样 CI 与工作站两种语义各自正确，
 * 且不需要可信标记文件（标记会被上一次失败的运行污染）。
 */
/**
 * `npm ls -g` 的结果。
 *
 * spawnSync 不抛异常（失败信息在返回值里），但 `shell: IS_WIN` 下偶尔会抛
 * ENOENT——那种情况按"拿不到输出"返回，由调用方归为 unknown。
 */
function npmListGlobal() {
  try {
    return spawnSync("npm", ["ls", "-g", "--depth=0", "--json", "llmveto"], {
      encoding: "utf8",
      cwd: ROOT,
      timeout: 60_000,
      windowsHide: true,
      shell: IS_WIN,
    });
  } catch (err) {
    return { stdout: "", stderr: err instanceof Error ? err.message : String(err), status: null };
  }
}

function captureGlobalInstall() {
  // 用 `npm` 命令而非拼 npm-cli.js 路径：本机 node 装在 /usr/bin，npm 的
  // cli 实际在 /usr/lib/node_modules/npm/bin（/usr/bin/npm 是符号链接），
  // 因此 `dirname(process.execPath) + node_modules/npm` 这类推导会指向不存在的路径。
  const r = npmListGlobal();
  // npm ls 在"包不存在"时返回非 0，这是正常状态而非失败：按"原本没有"处理。
  // 只有拿不到任何 JSON 时才当作未知——未知不能当作"没有"，否则又会误删。
  const raw = String(r.stdout ?? "").trim();
  if (!raw) return emptyOutputState(String(r.stderr ?? ""));
  return parsedInstallState(raw);
}

/** 空 stdout 的两种可能：包不存在，或 npm 根本无法执行（用 stderr 区分）。 */
function emptyOutputState(stderr) {
  if (/Cannot find module|ENOENT|not found/i.test(stderr)) {
    return { state: "unknown", detail: `npm 无法执行：${stderr.split("\n")[0]}` };
  }
  return { state: "absent" };
}

/** 解析 npm ls --json 的输出，得出"原本装了什么"。 */
function parsedInstallState(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "unknown", detail: "npm ls -g 输出无法解析" };
  }
  const dep = parsed?.dependencies?.llmveto;
  if (!dep) return { state: "absent" };
  return { state: "present", version: typeof dep.version === "string" ? dep.version : null };
}

function installTarballStep(ctx) {
  const r = run("npm", ["i", "-g", ctx.tgz]);
  if (r.code !== 0) fail("install-tarball (npm i -g)", [tail(r.stdout), tail(r.stderr)]);
}

function publishDryRunStep() {
  // 防递归两层（REL-CW R1 ARCH-M-01 澄清）：主防线 = --ignore-scripts，本 dry-run 内
  // prepublishOnly（即 release:gate 整链）根本不执行；RELEASE_GATE_RUNNING 是兜底断言，
  // 覆盖主防线失效的情形（如有人删掉该 flag、或从其他 lifecycle 钩子直接调 release:gate）。
  // 真实 publish 的 hook 纵深防御仍由 package.json prepublishOnly 承担（D-01 防跳过定位）。
  const r = run("npm", ["publish", "--dry-run", "--ignore-scripts"], {
    env: { ...process.env, RELEASE_GATE_RUNNING: "1" },
  });
  checkDryRunResult(r);
}

/** 把 dry-run 的结果判定抽成独立函数，保持 publishDryRunStep 的 CCN 不涨。 */
function checkDryRunResult(r) {
  if (r.code === 0) return;
  // 幂等：版本已在 registry（dispatch 重建 Release / tag 重推）时 npm 必然报
  // "cannot publish over previously published versions"。这不是 tarball 缺陷，
  // 恰恰证明该版本已被一次真实 publish 验证过 —— 明确记 SKIP，不混成 ok。
  // 其它失败照旧 fail-closed（网络 / 权限 / 签名 / tarball 形状）。
  if (alreadyPublished(r.stderr)) {
    throw new GateSkip("版本已在 registry，tarball 已由真实 publish 验证（幂等重跑）");
  }
  fail("publish-dry-run (npm publish --dry-run)", [tail(r.stdout), tail(r.stderr)]);
}

/** 只认 npm 关于"版本已发布"的确切措辞；其余错误一律不吞。 */
function alreadyPublished(stderr) {
  return /cannot publish over (the )?previously published versions/i.test(String(stderr ?? ""));
}

/** 尽力而为：清理失败不改变门链结论，但也不吞成静默（调试时可把 BEST_EFFORT_VERBOSE 打开）。 */
function bestEffort(label, fn) {
  try {
    fn();
  } catch (e) {
    if (process.env.RELEASE_GATE_VERBOSE === "1") console.error(`[teardown] ${label}: ${e?.message ?? e}`);
  }
}

/**
 * 清理：停 daemon、**还原/删除**全局包、删临时目录。任何一步失败都不影响门链结论。
 *
 * 全局包一律走这里而不是无条件 `npm rm -g`：见 captureGlobalInstall 的说明。
 * 行为矩阵：
 *   - prior.state === "present"  → 按记录版本 `npm i -g llmveto@<version>` 装回（保留用户环境）
 *   - prior.state === "absent"   → `npm rm -g`（CI 语义：不留下本门自己装的东西）
 *   - prior.state === "unknown"  → **不删**，并大声告知：宁可留一个包，也不能删用户的东西
 */
function teardown(ctx) {
  const canStop = Boolean(ctx.smokeEnv && ctx.stateDir);
  if (canStop) {
    bestEffort("stop daemon", () =>
      run("llmveto", ["stop"], { env: { ...ctx.smokeEnv, LLMVETO_STATE_DIR: ctx.stateDir }, timeout: 30_000 }),
    );
  }
  restoreGlobalInstall(ctx.globalInstall);
  for (const p of [ctx.stateDir, ctx.ws]) {
    if (p) bestEffort(`rm ${p}`, () => rmSync(p, { recursive: true, force: true }));
  }
}

function restoreGlobalInstall(prior) {
  if (prior?.state === "present") return restorePresent(prior);
  if (prior?.state === "unknown") return skipUnknown(prior);
  // 原本没有 → 把门链装上去的那个删掉
  bestEffort("npm rm -g", () => run("npm", ["rm", "-g", "--ignore-scripts", "llmveto"], { timeout: 120_000 }));
}

/** 原本装了：还回原版本；版本号读不到就只提示，不动全局包。 */
function restorePresent(prior) {
  if (!prior.version) return warnNoVersion();
  const plan = restorePlan(prior.version);
  const r = run("npm", plan.args, { timeout: 300_000 });
  if (r.code === 0) return reportRestored(prior.version, plan.useLocal);
  warnRestoreFailed(prior.version, plan.useLocal, r);
}

/**
 * 还原方案：**优先用本地包**。
 *
 * 门链跑在待发布的版本上，而该版本通常尚未进 registry（实测 0.16.4 未发布时
 * `npm i -g llmveto@0.16.4` 报 ETARGET）。版本号一致时本地工作区就是要还原的东西；
 * 不一致（本地已是下一个待发布版本）才回退到 registry。
 */
function restorePlan(priorVersion) {
  const useLocal = readPkg().version === priorVersion;
  return { useLocal, args: useLocal ? ["i", "-g", ROOT] : ["i", "-g", `llmveto@${priorVersion}`] };
}

function reportRestored(priorVersion, useLocal) {
  console.log(
    `[release-gate] 已还原本机原有的全局 llmveto@${priorVersion}` + (useLocal ? "（取自本地工作区）" : ""),
  );
}

function warnNoVersion() {
  console.warn(
    "[release-gate] ⚠️ 本机原有全局 llmveto，但版本号读不到，无法自动还原。\n" +
      "  请手工执行： npm i -g llmveto@<原版本>",
  );
}

function warnRestoreFailed(priorVersion, useLocal, r) {
  console.warn(
    `[release-gate] ⚠️ 还原全局 llmveto@${priorVersion} 失败，请手工执行：\n` +
      `  npm i -g ${useLocal ? "<本仓库路径>" : `llmveto@${priorVersion}`}\n` +
      `  然后确认： systemctl --user is-active llmveto.service && llmveto status`,
    [tail(r.stderr)],
  );
}

/** 原本状态不可判定 → **不删除**全局包（未知不等于没有）。 */
function skipUnknown(prior) {
  console.warn(
    "[release-gate] ⚠️ 无法判定本机是否原本装有全局 llmveto，**未删除**全局包。\n" +
      `  原因：${prior.detail ?? "未知"}\n` +
      "  若这台机器本不该有全局包，请手工执行： npm rm -g llmveto",
  );
}

function preflight() {
  const major = Number(process.versions.node.split(".")[0]);
  if (!(major >= 18)) fail(`node >= 18 required, running ${process.versions.node}`);
  const pkg = readPkg();
  const versionFile = readOrThrow(join(ROOT, "VERSION"), "release-gate: VERSION").trim();
  if (versionFile !== pkg.version) fail(`Gate 0 镜像核对失败: VERSION(${versionFile}) != package.json(${pkg.version})`);
  if (pkg.private) fail("package.json 仍为 private:true —— 元数据转正未完成，npm publish 必被拒");
  if (!pkg.bin?.llmveto) fail("package.json 缺 bin.llmveto");
}

/**
 * 顺序跑门链；第一个失败步立即中断并打印其名。
 *
 * `failed` 由调用方据此区分"步骤失败"与"意外异常"——两者的收尾诊断不同，
 * 所以这里只负责跑，不决定退出码。
 */
async function runStepChain(steps) {
  for (let i = 0; i < steps.length; i++) {
    const [name, fn] = steps[i];
    const t0 = Date.now();
    try {
      await fn();
      console.log(`[gate ${String(i + 1).padStart(2, "0")}/${steps.length}] ${name} ... ok (${Date.now() - t0}ms)`);
    } catch (e) {
      if (e instanceof GateSkip) {
        console.log(`[gate ${String(i + 1).padStart(2, "0")}/${steps.length}] ${name} ... SKIP (${e.message})`);
        continue;
      }
      const extra = errorDetail(e);
      console.error(`\n[release-gate] 首个失败步 = ${name}${extra}`);
      throw e;
    }
  }
}

/**
 * 测试步：跑全量并核对吞吐基线。
 *
 * 单独成函数的理由：这一支里同时有"命令失败""汇总行解析不出""passed 数倒退"
 * 三种失败面，各自要给不同的诊断；混在 main 的步骤表里会让整张表都难以扫读。
 */
function testStep() {
  const r = run("bun", ["run", "test"], { timeout: 900_000 });
  if (r.code !== 0) fail("test (bun run test)", [tail(r.stdout), tail(r.stderr)]);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC (0x1b) 是 ANSI SGR 序列的首字节，这里就是要剥掉它
  const combined = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, ""); // 剥 ANSI，否则 \b 不成立（[32m326 无词边界）
  const passed = /\bTests\s+(\d+)\s+passed\b/.exec(combined);
  if (!passed) {
    fail(
      "test: 无法解析 vitest passed 计数（基线核对不可能）——若 vitest 版本升级导致汇总行格式变更，须同步修订本脚本正则",
      [tail(combined, 10)],
    );
  }
  if (Number(passed[1]) < TEST_BASELINE_MIN_PASSED) {
    fail(`test 基线倒退: passed=${passed[1]} < 冻结基线 ${TEST_BASELINE_MIN_PASSED}`);
  }
  const skipped = /\bTests\s+\d+\s+passed\s*\|\s*(\d+)\s+skipped\b/.exec(combined);
  console.log(`    baseline: ${passed[1]} passed | ${skipped ? skipped[1] : "?"} skipped (下界 ${TEST_BASELINE_MIN_PASSED})`);
}

/**
 * 造一个"跑命令、非零即失败"的步骤函数。
 *
 * 五个步骤原本各写一遍 `const r = run(...); if (r.code !== 0) fail(...)`，
 * 每个都带同样的两行分支；抽出来之后 `main` 剩下的分支只表达**这一步独有的判据**。
 */
function mustRun(cmd, args, label) {
  return () => {
    const r = run(cmd, args);
    if (r.code !== 0) fail(label, [tail(r.stderr)]);
  };
}

/** CHANGELOG 节检查（对齐 .github/workflows/release.yml 的 GitHub Release 步判据）。 */
function changelogStep() {
  const { version } = readPkg();
  const text = readOrThrow(join(ROOT, "CHANGELOG.md"), "release-gate: CHANGELOG.md");
  if (!hasReleaseBody(text, version)) {
    fail(
      `CHANGELOG.md 缺 '## [${version}]' 节或该节为空`,
      [
        `  package.json version = ${version}，CI 的 GitHub Release 步会以同样判据 fail-closed；`,
        "  届时 tag 已推送且不可变。先补 CHANGELOG 再打 tag。",
      ],
    );
  }
}

/**
 * 文档自检（issue #9）：会随版本过期的自述必须跟着 VERSION 走，否则用户读到的
 * 「支持哪一版 / 该报不该报」是几十个版本之前的答案。
 *
 * 判据是「文档里不应出现的过期事实串」而不是措辞——润色文案不会误伤。
 */
function docsFreshnessStep() {
  const { version } = readPkg();
  checkSecurityTable(version);
  checkContributingLint();
  checkKnownIssuesStamp(version);
  checkReadmeVersion(version);
}

/** SECURITY.md 的支持版本表不得写死某个小版本（写死了会让报告者以为当前线不受支持）。 */
function checkSecurityTable(version) {
  const text = readOrThrow(join(ROOT, "SECURITY.md"), "release-gate: SECURITY.md");
  const staleMinor = /^\|\s*\d+\.\d+\.x\s*\|\s*yes\s*\|$/m.exec(text);
  if (staleMinor === null) return;
  fail(`SECURITY.md 的支持版本表写死了过期小版本: ${staleMinor[0].trim()}`, [
    `  当前 package.json version = ${version}；写死的小版本会让安全报告者以为当前线不受支持。`,
    "  改成跟随 npm latest 的表述，不要写死具体小版本。",
  ]);
}

/** CONTRIBUTING.md 的 lint 行必须指向 package.json 里真实存在的 biome。 */
function checkContributingLint() {
  const text = readOrThrow(join(ROOT, "CONTRIBUTING.md"), "release-gate: CONTRIBUTING.md");
  const lint = /^\|\s*`bun run lint`\s*\|([^|]*)\|$/m.exec(text);
  if (lint?.[1].includes("biome")) return;
  fail(`CONTRIBUTING.md 的 bun run lint 行未指向 biome: ${lint === null ? "(缺该行)" : lint[0].trim()}`, [
    "  package.json 的 lint 是 biome；文档指一个不存在的工具会让新贡献者找不到。",
  ]);
}

/** KNOWN-ISSUES.md 头部的"管到哪个版本"必须等于当前 VERSION。 */
function checkKnownIssuesStamp(version) {
  const text = readOrThrow(join(ROOT, "docs/KNOWN-ISSUES.md"), "release-gate: KNOWN-ISSUES.md");
  const stamp = /^> Last updated: (\d{4}-\d{2}-\d{2}) \(v([0-9.]+)\)$/m.exec(text);
  if (stamp !== null && stamp[2] === version) return;
  fail(`docs/KNOWN-ISSUES.md 头部版本戳与 package.json 不一致: ${stamp === null ? "(缺该行)" : stamp[0]}`, [
    `  当前 package.json version = ${version}；读者靠它判断边界文档是否覆盖当前版本。`,
  ]);
}

/** 中英 README 不得写死当前版本串（应当指向 VERSION / npm，否则每一版都过期）。 */
function checkReadmeVersion(version) {
  for (const doc of ["README.md", "README.zh-CN.md"]) {
    const text = readOrThrow(join(ROOT, doc), `release-gate: ${doc}`);
    if (!/Version\s+`?\d+\.\d+\.\d+`?\./.test(text)) continue;
    fail(`${doc} 里写死了当前版本串（应当指向 VERSION / npm；当前 ${version}）`, [
      "  写死的版本号每一版都过期，且会与「现状」措辞一起误导读者。",
    ]);
  }
}

async function main() {
  if (process.env.RELEASE_GATE_RUNNING === "1") {
    // 兜底层：主防线是 publishDryRunStep 的 --ignore-scripts（prepublishOnly 不触发）；
    // 能走到这里说明防线被绕开（flag 丢失/钩子直调本门），此时宁拒不跑。
    fail("递归保护触发：release-gate 正在运行中（publish-dry-run 的 hook 再次进入本门）");
  }
  preflight();
  const ctx = { ws: null, stateDir: null, tgz: null, gatewayUrl: null, smokeEnv: null, globalInstall: null };
  ctx.ws = mkdtempSync(join(tmpdir(), "llmveto-gate-"));
  ctx.stateDir = join(ctx.ws, "state");
  // 在任何 `npm i -g` 之前抓一次原始状态——这是 install-tarball 覆盖全局包之前的唯一机会。
  ctx.globalInstall = captureGlobalInstall();

  const steps = [
    // 链序注：D-01 原文为 clean → install，但 fresh checkout 下 rimraf 尚未安装（CI 能跑通仅因
    // 装依赖先行）。改为 install → clean：install 不产 dist，clean-rebuild 保证（dist 先删后建）不变。
    ["install", mustRun("bun", ["install"], "install (bun install)")],
    ["clean", mustRun("bun", ["run", "clean"], "clean (bun run clean)")],
    ["build", () => {
      mustRun("bun", ["run", "build"], "build (bun run build)")();
      if (!existsSync(join(ROOT, "dist", "cli", "index.js"))) fail("build: dist/cli/index.js 未生成");
    }],
    ["test", testStep],
    ["typecheck", mustRun("bun", ["run", "typecheck"], "typecheck")],
    ["typecheck:dist", mustRun("bun", ["run", "typecheck:dist"], "typecheck:dist")],
    // 放在 pack 之前：这是纯文件检查且是"改了代码却忘了写 CHANGELOG"的唯一拦截点，
    // 越早红越省时间。CI 侧同一判据在 GitHub Release 步，失败时 tag 已不可变。
    ["changelog", changelogStep],
    ["docs-freshness", docsFreshnessStep],
    ["pack", () => packStep(ctx)],
    ["install-tarball", () => installTarballStep(ctx)],
    ["smoke", () => smokeStep(ctx)],
    ["publish-dry-run", () => publishDryRunStep()],
  ];

  try {
    await runStepChain(steps);
    console.log(`\n[release-gate] PASS — ${steps.length} 步门链全过；smoke 8 行判据全过（含 seed 留痕）；tarball: ${ctx.tgz}`);
  } catch (e) {
    process.exitCode = 1;
    if (!(e instanceof GateError)) console.error(`[release-gate] UNEXPECTED: ${e?.stack ?? String(e)}`);
  } finally {
    teardown(ctx);
  }
}

await main();
