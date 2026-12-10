// @no-test-required: 测试在 tests/unit/adapters/dsh.test.ts（本项目测试布局为 tests/ 目录；Gate 5a 仅识别同目录/根 tests/ 六种路径）

import { existsSync } from "node:fs";
import { persistWithBackup, readWithContext } from "./config-io.ts";

/**
 * @test REQ-VETO-009
 * @intent DSH（DeepSeek Harness）profile 的**行级定点编辑**原语。
 *
 * 为什么不是"读 YAML → 改 → 写回去"：
 *   1. 项目刻意不引入 YAML 依赖（runtime 依赖保持极少，见 AGENTS.md「何时该停下来问」）；
 *   2. DSH 的 `cordis.patch.yml` 是**用户自己的补丁层**，里面有注释、排版与只在特定
 *      顺序下才成立的锚点。用库重写会把它们全部重排，产出一个看不出改了什么的 diff。
 *   两者与 promptfoo 适配器同因由，故同样只改目标 `baseURL` 那一行标量。
 *
 * 失败语义：**定位不确定就拒绝写入并抛错**，绝不猜位置。
 *   - 找不到 `<providersKey>:` → 抛
 *   - provider 不存在 → 抛（本适配器不凭空创建 provider：那会让 user 以为已接入）
 *   - 同一 provider 内出现多个 `baseURL` → 抛（无法确定改哪个）
 *
 * 2026-12-09 实测的结构（`~/.dsh/profiles/web/cordis.patch.yml`）：
 *   ```yaml
 *       providers:            # 4 空格缩进
 *         <provider-id>:      # 6 空格缩进
 *           baseURL: http://127.0.0.1:8787/dsh/<provider-id>
 *   ```
 * 注意 `provider:`（单数）是**另一个键**——当前选中的 provider id，不是定义表。
 * 只认带子项的 `providers:`。
 */

/** 一个 provider 在文件里的行区间（`[from, to)`）。 */
export interface ProviderRange {
  readonly from: number;
  readonly to: number;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 缩进宽度（空格数）；tab 缩进直接视为不可安全定位。 */
function indentOf(line: string): number {
  const m = /^ */.exec(line);
  if (m === null) return 0;
  return line.startsWith("\t") ? -1 : m[0].length;
}

/**
 * 找到 `providers:` 块的行范围。
 *
 * 守卫：必须存在**唯一**一个 `providers:` 且它下面第一个非空行缩进更深（说明有子项）。
 * 多条命中（例如文件里同时有 `providers:` 与某个映射里的 `providers:` 子键）时拒绝，
 * 因为"改哪一个"无法从文本判定。
 */
export function providersBlockRange(lines: readonly string[], providersKey: string): ProviderRange {
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (new RegExp(`^( *)(?:${escapeRe(providersKey)}|[\\"']${escapeRe(providersKey)}[\\"']):\\s*(?:#.*)?$`).test(lines[i]!)) {
      hits.push(i);
    }
  }
  if (hits.length === 0) throw new Error(`找不到 ${providersKey}: 块，拒绝写入（本适配器不创建 profile 结构）`);
  if (hits.length > 1) throw new Error(`${providersKey}: 出现 ${hits.length} 次，无法确定改哪一块，拒绝写入`);
  const start = hits[0]!;
  const base = indentOf(lines[start]!);
  let to = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (indentOf(line) <= base) {
      to = i;
      break;
    }
  }
  return { from: start, to };
}

/** `<providersKey>:` 块内某个 provider 的行区间（到下一个同级 provider 或块结束）。 */
export function providerRange(lines: readonly string[], providersKey: string, providerId: string): ProviderRange | null {
  const block = providersBlockRange(lines, providersKey);
  const blockIndent = indentOf(lines[block.from]!);
  const firstIdx = firstContentLine(lines, block);
  const itemIndent = firstIdx < block.to ? indentOf(lines[firstIdx]!) : blockIndent + 2;
  if (itemIndent <= blockIndent) throw new Error(`${providersKey}: 块没有子项，拒绝写入`);

  const start = firstContentLine(lines, block);
  for (let i = start; i < block.to; i += 1) {
    const line = lines[i]!;
    if (indentOf(line) !== itemIndent) continue;
    if (new RegExp(`^\\s*(?:${escapeRe(providerId)}|[\\"']${escapeRe(providerId)}[\\"']):\\s*$`).test(line)) {
      let to = block.to;
      for (let j = i + 1; j < block.to; j += 1) {
        if (indentOf(lines[j]!) === itemIndent && !lines[j]!.trimStart().startsWith("#")) {
          to = j;
          break;
        }
      }
      return { from: i, to };
    }
  }
  return null;
}

/** 区间内第一个非空、非注释行。 */
function firstContentLine(lines: readonly string[], r: ProviderRange): number {
  for (let i = r.from + 1; i < r.to; i += 1) {
    const t = lines[i]!.trim();
    if (t !== "" && !t.startsWith("#")) return i;
  }
  return r.to;
}

/** provider 区间内 `baseURL` 的行号；多条 → 抛错。 */
export function baseUrlLine(lines: readonly string[], r: ProviderRange): number | null {
  const hits: number[] = [];
  for (let i = r.from + 1; i < r.to; i += 1) {
    if (/^\s*baseURL\s*:/.test(lines[i]!)) hits.push(i);
  }
  if (hits.length > 1) throw new Error(`同一 provider 内出现 ${hits.length} 个 baseURL，拒绝写入`);
  return hits[0] ?? null;
}

/** 读某 provider 的 baseURL（不存在 → null）。 */
export function readBaseUrl(raw: string, providersKey: string, providerId: string): string | null {
  const lines = raw.split(/\r?\n/);
  const r = providerRange(lines, providersKey, providerId);
  if (r === null) return null;
  const at = baseUrlLine(lines, r);
  if (at === null) return null;
  const m = /^\s*baseURL\s*:\s*(.*?)\s*$/.exec(lines[at]!);
  if (m === null) return null;
  return m[1]!.replace(/^["']|["']$/g, "");
}

/**
 * 改 provider 的 baseURL（保留缩进、注释与行尾风格）。
 *
 * 只做**替换**，不插入：provider 里原本没有 `baseURL` 时抛出，而不是新增一个键——
 * 没有 baseURL 的 provider 走的是客户端自带的默认端点，语义与"指向网关"完全不同，
 * 悄悄加一个键会改变它的行为而用户看不到。
 *
 * @returns 是否真的写了盘（值本来就是目标值 → false）
 */
export function writeBaseUrl(path: string, providersKey: string, providerId: string, value: string): boolean {
  if (!existsSync(path)) throw new Error(`DSH profile 不存在：${path}（本适配器不创建 profile）`);
  const raw = readWithContext(path, "dsh profile");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const r = providerRange(lines, providersKey, providerId);
  if (r === null) throw new Error(`找不到 provider：${providerId}（拒绝新建：凭空创建会造成"已接入"的错觉）`);
  const at = baseUrlLine(lines, r);
  if (at === null) throw new Error(`provider ${providerId} 没有 baseURL 键（拒绝插入：无 baseURL 的 provider 语义不同）`);
  const indent = /^\s*/.exec(lines[at]!)?.[0] ?? "";
  const next = lines.map((l, i) => (i === at ? `${indent}baseURL: ${value}` : l));
  const text = raw.endsWith("\n") ? next.join(eol) : next.join(eol).replace(new RegExp(`${eol}$`), "");
  if (text === raw) return false;
  persistWithBackup(path, text, "dsh profile write");
  return true;
}
