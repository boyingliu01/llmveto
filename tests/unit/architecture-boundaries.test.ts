import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// @test REQ-VETO-003
// @intent 架构边界断言 —— 落实 TEST 可测试性契约 #2：checker 不得 import gateway/evidence/policy
//         与 architecture.yaml 双重锁。违反者使表驱动单测失效，且无法事后补。
// @covers AC-VETO-003-04
// 边界：src/checkers/** 只允许 import 自身目录 + src/shared/**；
//       src/policy/** 允许 shared + checkers；
//       src/gateway/** 允许 shared + checkers + policy + evidence。
// 参见 architecture.yaml。

// 本文件位于 tests/unit/ → 上两级 = 仓库根。（历史教训：曾用 "../../.."，文件移入
// tests/unit/ 后 ROOT 指向仓库上一级，walk 静默返回空集 → 旧断言在 Windows 上空转；
// v2a canary 断言真实读文件才暴露。）
const ROOT = new URL("../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function walk(dir: string): string[] {
  const abs = join(ROOT, dir);
  if (!isDirectory(abs)) return [];
  const out: string[] = [];
  for (const name of readdirSync(abs)) collectEntry(out, join(abs, name), name);
  return out;
}

/** 目录可读且确实是目录；读不到（不存在/无权限）当作空。 */
function isDirectory(abs: string): boolean {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** 子项：目录递归，`.ts` 且非 `.d.ts` 收进结果，其余忽略。 */
function collectEntry(out: string[], fullPath: string, name: string): void {
  if (statSync(fullPath).isDirectory()) {
    out.push(...walk(relative(ROOT, fullPath)));
    return;
  }
  if (isSourceFile(name)) out.push(relative(ROOT, fullPath));
}

function isSourceFile(name: string): boolean {
  return name.endsWith(".ts") && !name.endsWith(".d.ts");
}
const LAYER_ALLOW: Record<string, string[]> = {
  "src/shared":    ["../shared", "./"],
  "src/canary":    ["../shared", "./"],
  "src/checkers":  ["../shared", "../checkers", "./"],
  "src/policy":    ["../shared", "../checkers", "../policy", "./"],
  "src/evidence":  ["../shared", "../evidence", "./"],
  "src/adapters":  ["../shared", "../adapters", "./"],
  "src/gateway":   ["../shared", "../checkers", "../policy", "../evidence", "../canary", "../tls", "../gateway", "./"],
  // v2b-C：fingerprint 是独立功能层，只依赖 shared；不得 import gateway/adapters（探针不经过反代核）
  "src/fingerprint": ["../shared", "../fingerprint", "./"],
  // v3：audit 只读落盘数据（watched 声明 + evidence），不参与流量路径，故不 import gateway
  "src/audit": ["../shared", "../audit", "./"],
  // v3 TLS 拦截：**只能依赖 shared 与 gateway**。
  // 这条是 AC18 的主防线——禁止 import checkers/policy 意味着 TLS 路径
  // 物理上无法复制一份扫描逻辑，只能走 gateway/core.ts 的 handleChatCompletions。
  // 用路径解析而非源码正则：后者实测可被 import * as / 别名 / 动态 import 绕过。
  "src/tls": ["../shared", "../gateway", "./"],
  "src/cli":       ["../shared", "../checkers", "../policy", "../evidence", "../adapters", "../gateway", "../fingerprint", "../audit", "../tls", "../cli", "./"],
};

function layerOf(file: string): string | null {
  for (const layer of Object.keys(LAYER_ALLOW)) {
    if (file.startsWith(layer.replace(/\\/g, "/")) || file.startsWith(layer + "/")) return layer;
  }
  return null;
}

const allSrcFiles = walk("src").filter((f) => layerOf(f.replace(/\\/g, "/")) !== null);

describe("architecture boundaries (TEST 契约 #2)", () => {
  it("src/checkers/** 不 import gateway/evidence/policy/adapters/cli", () => {
    expect(forbiddenCheckerImports(FORBIDDEN_FOR_CHECKERS)).toEqual([]);
  });

  it("所有 src 层 import 路径落在 LAYER_ALLOW 白名单内", () => {
    // 当前 SL-02 只引入 checkers→shared，其他跨层留待后续 slice；先断言"已知安全"
    expect(allLayerViolations()).toEqual([]);
  });
});

/**
 * 三种导入形态都要覆盖（2026-11-30 delphi 设计评审可行席指出）：
 *   静态 `from "./x"`、动态 `import("./x")`、CommonJS `require("./x")`。
 * 原实现只有第一种——实测 `await import("../checkers/a.ts")` 与
 * `require("../checkers/a.ts")` 都能绕过层边界。这不只影响 TLS 功能，
 * 是**所有层的边界**都漏了这个口子。
 */
const IMPORT_SPEC = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;

/** 全部跨层违规。 */
function allLayerViolations(): string[] {
  return allSrcFiles.map(toPosix).flatMap(layerViolationsOf);
}

/** 单个文件的跨层违规行。 */
function layerViolationsOf(fposix: string): string[] {
  const layer = layerOf(fposix);
  if (!layer) return [];
  const allow = LAYER_ALLOW[layer]!;
  const src = readFileSync(join(ROOT, fposix), "utf8");
  return [...src.matchAll(IMPORT_SPEC)].flatMap((m) => violationOf(fposix, m[1]!, allow));
}

/** 归一化：src/checkers/x.ts 中 import "../shared/types" → 目标为 src/shared。 */
function resolveSpec(fposix: string, spec: string): string {
  const targetDir = fposix.replace(/\/[^/]+$/, "");
  return join(targetDir, spec).replace(/\\/g, "/").replace(/^(\.\.\/)+/, "");
}

/** 该 import 是否违规；不违规返回空数组（便于 flatMap）。 */
function violationOf(fposix: string, spec: string, allow: readonly string[]): string[] {
  const resolved = resolveSpec(fposix, spec);
  const targetLayer = "src/" + resolved.split("/").find((seg) => !seg.startsWith("."));
  // 同层与相对同目录导入都不算跨层
  if (!isCrossLayer(spec, targetLayer, layerOf(fposix)!)) return [];
  if (isAllowedTarget(resolved, allow)) return [];
  return [`${fposix}: import ${spec} → ${resolved} (layer ${targetLayer} not allowed)`];
}

function isCrossLayer(spec: string, targetLayer: string, layer: string): boolean {
  if (spec.startsWith("./")) return false;
  return targetLayer !== layer;
}

function isAllowedTarget(resolved: string, allow: readonly string[]): boolean {
  return Object.keys(LAYER_ALLOW).some(
    (l) => resolved.startsWith(l + "/") && allow.includes("../" + l.split("/").pop()!),
  );
}


// ── v2a 扩展（REQ-V2a-07 / AC-V2a-19③，设计决策 D-01）────────────────────────

// @test REQ-V2a-07
// @intent canary 新域分层断言：canary=[shared]、gateway 扩列 +canary、checkers 不变且不 import
//         canary、cli 无 canary 写侧 import —— architecture.yaml 与源码扫描双重锁。
// @covers AC-V2a-19③（静态侧）

function parseLayers(): Record<string, string[]> {
  const text = readFileSync(join(ROOT, "architecture.yaml"), "utf8");
  const st: LayerState = { layers: {}, current: null, inLayers: false };
  for (const line of text.split("\n")) {
    if (!applyLayerLine(st, line)) break;
  }
  return st.layers;
}

/** 逐行解析状态：已解析出的层、当前层名、是否已进入 layers 块。 */
interface LayerState {
  readonly layers: Record<string, string[]>;
  current: string | null;
  inLayers: boolean;
}

/**
 * 一行 architecture.yaml 对解析状态的影响。
 *
 * 返回 false 表示可以停止（遇到 `layers:` 块之后的顶层键）。
 */
function applyLayerLine(st: LayerState, line: string): boolean {
  if (isLayersHeader(line)) {
    st.inLayers = true;
    return true;
  }
  if (!st.inLayers) return true;
  // 顶层键结束 layers 块
  if (isTopLevel(line)) return false;
  const name = layerNameOf(line);
  if (name !== null) return startLayer(st, name);
  return applyAllowedImports(st, line);
}

describe("architecture boundaries v2a (REQ-V2a-07 / AC-V2a-19③, D-01)", () => {
  const layers = parseLayers();

  it("architecture.yaml：canary 层存在且 allowed_imports = [shared]", () => {
    expect(layers["canary"]).toEqual(["shared"]);
  });

  it("architecture.yaml：gateway 层扩列含 canary；checkers 层不变且不含 canary", () => {
    expect(layers["gateway"]).toContain("canary");
    expect(layers["checkers"]).toEqual(["shared", "checkers"]);
  });

  it("src/canary/** 源码只 import shared 层与自身", () => {
    const files = walk("src/canary");
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const f of files) {
      const fposix = f.replace(/\\/g, "/");
      const src = readFileSync(join(ROOT, fposix), "utf8");
      for (const m of src.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g)) {
        const targetDir = fposix.replace(/\/[^/]+$/, "");
        const resolved = join(targetDir, m[1]!).replace(/\\/g, "/").replace(/^(\.\.\/)+/, "");
        if (!resolved.startsWith("src/shared/") && !resolved.startsWith("src/canary/")) {
          violations.push(`${fposix}: import ${m[1]} → ${resolved}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("src/checkers/** 源码不 import canary（AC-V2a-26④ 不放宽）", () => {
    expect(forbiddenCheckerImports(FORBIDDEN_FOR_CHECKERS_CANARY)).toEqual([]);
  });

  it("src/cli/** 不 import canary 写侧（AC-V2a-19③ 静态断言，防未来回归）", () => {
    const offenders: string[] = [];
    const targets = [...walk("src/cli"), "src/index.ts"];
    expect(targets.length).toBeGreaterThan(0);
    for (const f of targets) {
      const fposix = f.replace(/\\/g, "/");
      const src = readFileSync(join(ROOT, fposix), "utf8");
      if (/from\s+["'][^"']*canary/.test(src)) offenders.push(fposix);
    }
    expect(offenders).toEqual([]);
  });
});

/** `layers:` 块头（独占一行）。 */
function isLayersHeader(line: string): boolean {
  return /^layers:\s*$/.test(line);
}

/** 顶层键（第 0 列非空白）——layers 块到此结束。 */
function isTopLevel(line: string): boolean {
  return /^\S/.test(line);
}

/**
 * 层名。
 *
 * 同时接受序列形式（`- name: X`）与 xp-gate 层检查器要求的 map 形式（两空格缩进 `X:`）。
 */
function layerNameOf(line: string): string | null {
  const seq = /^\s*-\s*name:\s*(\S+)\s*$/.exec(line);
  if (seq !== null) return seq[1]!;
  const map = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
  return map === null ? null : map[1]!;
}

/** 开启一个新层（同名层重复出现时重置）。 */
function startLayer(st: LayerState, name: string): boolean {
  st.current = name;
  st.layers[name] = [];
  return true;
}

/** `allowed_imports: [a, b]` 行归属当前层；当前层未知时忽略。 */
function applyAllowedImports(st: LayerState, line: string): boolean {
  const m = /^\s*allowed_imports:\s*\[([^\]]*)\]/.exec(line);
  if (m === null || st.current === null) return true;
  st.layers[st.current] = splitImports(m[1]!);
  return true;
}

function splitImports(list: string): string[] {
  return list.split(",").map((x) => x.trim()).filter((x) => x.length > 0);
}

/** checkers 层禁止 import 的上层模块。 */
const FORBIDDEN_FOR_CHECKERS = /from\s+["'][^"']*(?:gateway|evidence|policy|adapters|cli)[^"']*["']/;

/** checkers 层禁止 import 的 canary 模块（AC-V2a-26④ 不放宽）。 */
const FORBIDDEN_FOR_CHECKERS_CANARY = /from\s+["'][^"']*canary[^"']*["']/;

/** 全部 checkers 文件里命中给定正则的 import 行（已排除注释）。 */
function forbiddenCheckerImports(forbidden: RegExp): string[] {
  return checkerFiles().flatMap((f) => violationsIn(f, forbidden));
}

function checkerFiles(): string[] {
  return allSrcFiles.map(toPosix).filter((f) => f.startsWith("src/checkers/"));
}

function toPosix(f: string): string {
  return f.replace(/\\/g, "/");
}

/** 单个文件里命中禁用 import 的行。 */
function violationsIn(file: string, forbidden: RegExp): string[] {
  const src = readFileSync(join(ROOT, file), "utf8");
  return src
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .filter((line) => forbidden.test(line))
    .map((line) => `${file}: ${line.trim()}`);
}
