/**
 * @test REQ-VETO-012
 * @intent 极简 YAML 子集解析器：仅支持 key: value / list of maps / 字符串字面量。
 *         避免引入第三方 yaml 依赖（DD-VETO-009 Node stdlib only）。
 *
 * 支持：
 *   - 顶层 map（scalar / nested map / indented list）
 *   - indented list of scalars 或 list of maps（`- key: value` 起手，同 obj 其他字段缩进 +2）
 *   - scalar：number / boolean / null / 'quoted' / "quoted" / bare string
 *   - 注释行（`# ...`）与空行
 *
 * 不支持（本项目 fixture 约定不使用）：
 *   - 同缩进 list（`key:\n- a`）、flow syntax（`[a, b]` / `{k: v}`）、多行块标量（`|` / `>`）、anchor / alias
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | { [k: string]: YamlValue };

type YamlMap = { [k: string]: YamlValue };

export function parseYamlSubset(src: string): YamlMap {
  const lines = src.split(/\r?\n/).filter((l) => !/^\s*#/.test(l) && l.trim().length > 0);
  const root: YamlMap = {};
  parseBlock(lines, 0, 0, root);
  return root;
}

function indentOf(l: string): number { return l.length - l.trimStart().length; }

/** 逐行推进到缩进回收（`ind < indent`）为止；列表项与 kv 行各交一个专职函数。 */
function parseBlock(lines: string[], start: number, indent: number, out: YamlMap | YamlValue[]): number {
  const isArray = Array.isArray(out);
  let i = start;
  while (i < lines.length) {
    const step = advance(lines, i, indent, isArray, out);
    if (step.done) return i;
    i = step.next;
  }
  return i;
}

/** 推进结果：是否应当结束本块，以及下一行游标。 */
interface BlockStep {
  readonly done: boolean;
  readonly next: number;
}

/**
 * 一行的归属判断。
 *
 * 缩进浅于本块 → 本块结束；缩进深于本块 → 属于更深层的块，由调用方在那层处理过，跳过；
 * 缩进相同 → 按容器类型解析（数组项 / 键值 / 其它忽略）。
 */
function advance(
  lines: string[],
  i: number,
  indent: number,
  isArray: boolean,
  out: YamlMap | YamlValue[],
): BlockStep {
  const line = lines[i]!;
  const ind = indentOf(line);
  if (ind < indent) return { done: true, next: i };
  if (ind > indent) return { done: false, next: i + 1 };
  return { done: false, next: parseAt(lines, i, indent, line.trim(), isArray, out) };
}

/** 同缩进的一行：数组项或键值行各自解析，其它跳过。 */
function parseAt(
  lines: string[],
  i: number,
  indent: number,
  trimmed: string,
  isArray: boolean,
  out: YamlMap | YamlValue[],
): number {
  if (isArray && trimmed.startsWith("- ")) return parseListItem(lines, i, indent, trimmed, out as YamlValue[]);
  if (!isArray && trimmed.includes(":")) return parseKeyLine(lines, i, indent, trimmed, out as YamlMap);
  return i + 1;
}

/** `- 标量` 或 `- key: value` 起手的列表项；返回下一行游标。 */
function parseListItem(lines: string[], i: number, indent: number, trimmed: string, out: YamlValue[]): number {
  const inline = trimmed.slice(2);
  if (!inline.includes(":")) {
    out.push(scalar(inline));
    return i + 1;
  }
  const obj: YamlMap = {};
  out.push(obj);
  // 首行 kv 与该 obj 同一缩进层：把 inline 视作第一行塞回 lines，递归继续吃后续字段。
  const sub = indent + 2;
  lines[i] = " ".repeat(sub) + inline;
  return parseBlock(lines, i, sub, obj);
}

/** `key: value` / `key:`（嵌套块或 null）；返回下一行游标。 */
function parseKeyLine(lines: string[], i: number, indent: number, trimmed: string, out: YamlMap): number {
  const idx = trimmed.indexOf(":");
  const key = trimmed.slice(0, idx).trim();
  const rest = trimmed.slice(idx + 1).trim();
  if (rest.length > 0) {
    out[key] = scalar(rest);
    return i + 1;
  }
  const next = lines[i + 1];
  if (next === undefined || indentOf(next) <= indent) {
    out[key] = null; // 空值键：下一个兄弟缩进已回收
    return i + 1;
  }
  const childIndent = indentOf(next);
  const child: YamlValue[] | YamlMap = next.trim().startsWith("- ") ? [] : {};
  out[key] = child;
  return parseBlock(lines, i + 1, childIndent, child);
}

function scalar(raw: string): YamlValue {
  const s = raw.trim();
  const literal = scalarLiteral(s);
  if (literal !== undefined) return literal.value;
  if (isQuoted(s)) return s.slice(1, -1);
  return s;
}

/** YAML 的三种字面量（布尔/空/数字）；不是字面量返回 undefined。 */
function scalarLiteral(s: string): { readonly value: YamlValue } | undefined {
  if (s === "true") return { value: true };
  if (s === "false") return { value: false };
  if (isNullLiteral(s)) return { value: null };
  if (!isNumericLiteral(s)) return undefined;
  return { value: Number(s) };
}

/** `null`、`~` 与空串都表示"没有值"。 */
function isNullLiteral(s: string): boolean {
  return s === "null" || s === "~" || s === "";
}

function isNumericLiteral(s: string): boolean {
  return /^-?\d+(\.\d+)?$/.test(s);
}

/** 成对的单/双引号包裹。 */
function isQuoted(s: string): boolean {
  if (s.startsWith('"') && s.endsWith('"')) return true;
  return s.startsWith("'") && s.endsWith("'");
}
