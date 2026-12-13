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
  const hits = keyLineIndices(lines, providersKey);
  assertExactlyOneBlock(hits, providersKey);
  const start = hits[0]!;
  return { from: start, to: blockEnd(lines, start) };
}

/** `providersKey:`（可带引号，可带尾注释）出现的所有行号。 */
function keyLineIndices(lines: readonly string[], providersKey: string): number[] {
  const re = providersKeyRe(providersKey);
  const out: number[] = [];
  for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i]!)) out.push(i);
  return out;
}

function providersKeyRe(providersKey: string): RegExp {
  const k = escapeRe(providersKey);
  return new RegExp(`^( *)(?:${k}|["']${k}["']):\\s*(?:#.*)?$`);
}

/** 0 处或多处都拒绝写入：前者会凭空造结构，后者无法确定改哪一块。 */
function assertExactlyOneBlock(hits: readonly number[], providersKey: string): void {
  if (hits.length === 0) throw new Error(`找不到 ${providersKey}: 块，拒绝写入（本适配器不创建 profile 结构）`);
  if (hits.length > 1) throw new Error(`${providersKey}: 出现 ${hits.length} 次，无法确定改哪一块，拒绝写入`);
}

/** 块结束行：下一个缩进不深于块头的有效行；没有则到文件末尾。 */
function blockEnd(lines: readonly string[], start: number): number {
  const base = indentOf(lines[start]!);
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isSkippable(lines[i]!)) continue;
    if (indentOf(lines[i]!) <= base) return i;
  }
  return lines.length;
}

/** 空行与注释行不参与缩进比较（否则块内空行会被当成块结束）。 */
function isSkippable(line: string): boolean {
  return line.trim() === "" || line.trimStart().startsWith("#");
}

/** `<providersKey>:` 块内某个 provider 的行区间（到下一个同级 provider 或块结束）。 */
export function providerRange(lines: readonly string[], providersKey: string, providerId: string): ProviderRange | null {
  const block = providersBlockRange(lines, providersKey);
  const itemIndent = itemIndentOf(lines, block, providersKey);
  const from = findItemStart(lines, firstContentLine(lines, block), block.to, itemIndent, providerId);
  if (from === null) return null;
  return { from, to: itemEnd(lines, from, block.to, itemIndent) };
}

/** 块内子项的缩进：取第一条有效子项；块为空时按"块头 +2"推断，但要求比块头深。 */
function itemIndentOf(lines: readonly string[], block: ProviderRange, providersKey: string): number {
  const blockIndent = indentOf(lines[block.from]!);
  const firstIdx = firstContentLine(lines, block);
  const itemIndent = firstIdx < block.to ? indentOf(lines[firstIdx]!) : blockIndent + 2;
  if (itemIndent <= blockIndent) throw new Error(`${providersKey}: 块没有子项，拒绝写入`);
  return itemIndent;
}

/** 找到指定 provider 的起始行；没有返回 null。 */
function findItemStart(
  lines: readonly string[],
  start: number,
  end: number,
  itemIndent: number,
  providerId: string,
): number | null {
  const re = providerIdRe(providerId);
  for (let i = start; i < end; i += 1) {
    if (indentOf(lines[i]!) !== itemIndent) continue;
    if (re.test(lines[i]!)) return i;
  }
  return null;
}

function providerIdRe(providerId: string): RegExp {
  const k = escapeRe(providerId);
  return new RegExp(`^\\s*(?:${k}|["']${k}["']):\\s*$`);
}

/** provider 区间的结束行：下一个同级键（非注释）或块结束。 */
function itemEnd(lines: readonly string[], from: number, blockTo: number, itemIndent: number): number {
  for (let j = from + 1; j < blockTo; j += 1) {
    if (indentOf(lines[j]!) === itemIndent && !lines[j]!.trimStart().startsWith("#")) return j;
  }
  return blockTo;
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
  const lines = raw.split(/\r?\n/);
  const at = requireBaseUrlLine(lines, providersKey, providerId);
  const text = replaceLine(lines, at, value, raw);
  if (text === raw) return false;
  persistWithBackup(path, text, "dsh profile write");
  return true;
}

/** 定位要改的行；provider 或 baseURL 缺失都拒绝——它们的语义不同，不能当"空位"补。 */
function requireBaseUrlLine(lines: readonly string[], providersKey: string, providerId: string): number {
  const r = providerRange(lines, providersKey, providerId);
  if (r === null) throw new Error(`找不到 provider：${providerId}（拒绝新建：凭空创建会造成"已接入"的错觉）`);
  const at = baseUrlLine(lines, r);
  if (at === null) throw new Error(`provider ${providerId} 没有 baseURL 键（拒绝插入：无 baseURL 的 provider 语义不同）`);
  return at;
}

/** 把第 `at` 行换成新的 baseURL 行，保留原缩进与文件末尾换行形态。 */
function replaceLine(lines: readonly string[], at: number, value: string, raw: string): string {
  const next = lines.map((l, i) => (i === at ? baseUrlLineOf(l, value) : l));
  return joinPreservingTrailingEol(next, raw);
}

function baseUrlLineOf(line: string, value: string): string {
  const indent = /^\s*/.exec(line)?.[0] ?? "";
  return `${indent}baseURL: ${value}`;
}

/** 按原文件的 EOL 拼接，并保持"末尾是否有换行"不变（否则整个文件都进 diff）。 */
function joinPreservingTrailingEol(next: readonly string[], raw: string): string {
  const eol = eolOf(raw);
  const joined = next.join(eol);
  return raw.endsWith("\n") ? joined : joined.replace(new RegExp(`${eol}$`), "");
}

function eolOf(raw: string): string {
  return raw.includes("\r\n") ? "\r\n" : "\n";
}
