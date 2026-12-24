/**
 * 从本机 DSH 会话录制离线导出工具调用结构样本（#30 Option A）。
 *
 * 只读落盘数据，不参与流量路径、不产 verdict / action；导出物只含
 * `{route, tool, fingerprint}`，**不含任何参数明文、命令或地址**，可直接喂给
 * `llmveto audit tool-shape <records.json>` 回放结构基线。
 *
 * DSH 会话文件位于 `$DSH_HOME/sessions/<workspace>/<session>/session.v4.jsonl.zstd`，
 * 每行一条 JSON 事件；`request/header` 给出 `data.header.config.{provider,model}`，
 * `tool/call` 给出 `data.{name,arguments,time,seq}`。当前路由取该会话中
 * 最近一次 header 的 provider/model（回放按 `time` 排序，与会话中的上下文一致）。
 *
 * @no-test-required: 测试在 tests/unit/audit/dsh-session-export.test.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { structureFingerprint } from "./tool-shape-baseline.ts";

/** 单条脱敏结构记录（与 `audit tool-shape` 的输入契约兼容，明文永不出此模块）。 */
export interface DshShapeRecord {
  readonly route: string;
  readonly tool: string;
  readonly fingerprint: string;
}

export interface DshSessionExportOptions {
  /** 覆盖 `$DSH_HOME`；传入 sessionsDir 时忽略。 */
  readonly dshHome?: string | undefined;
  /** 直接指定会话根目录（测试隔离用）。 */
  readonly sessionsDir?: string | undefined;
}

export interface DshSessionExportResult {
  readonly records: readonly DshShapeRecord[];
  readonly files: readonly string[];
  readonly malformedLines: number;
}

interface TimedRecord {
  readonly ts: number;
  readonly seq: number;
  readonly record: DshShapeRecord;
}

/** DSH 会话根目录：显式 sessionsDir > `$DSH_HOME/sessions` > `~/.dsh/sessions`。 */
function sessionsRoot(options: DshSessionExportOptions): string {
  if (options.sessionsDir !== undefined) return options.sessionsDir;
  const home = options.dshHome ?? process.env.DSH_HOME ?? homedir();
  return join(home, "sessions");
}

/** 递归列出所有 `session.v4.jsonl.zstd`（或 `.jsonl`）文件，路径排序保证确定性。 */
function listSessionFiles(root: string): string[] {
  const out: string[] = [];
  try {
    visit(root, out);
  } catch {
    return out; // 目录不存在/不可读：如实返回空集，由调用方报"0 个会话文件"
  }
  return out.sort();
}

function visit(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) visit(full, out);
    else if (name === "session.v4.jsonl.zstd" || name === "session.v4.jsonl") out.push(full);
  }
}

/** zstd 帧魔数；DSH 会话是逐条追加的多帧 zstd 文件。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * 解压多帧 zstd。Node 的 zstdDecompressSync 会一次解所有帧，但 Bun 的只解第一帧
 * （实测 294 行会话在 Bun 下只出 2 行），故按帧魔数切片逐帧解压，保证双运行时一致。
 */
function decompressZstd(raw: Buffer): string {
  const starts: number[] = [];
  let pos = 0;
  for (;;) {
    const next = raw.indexOf(ZSTD_MAGIC, pos);
    if (next < 0) break;
    starts.push(next);
    pos = next + ZSTD_MAGIC.length;
  }
  if (starts.length <= 1) return zstdDecompressSync(raw).toString("utf8");
  try {
    return starts
      .map((start, i) => zstdDecompressSync(raw.subarray(start, starts[i + 1] ?? raw.length)).toString("utf8"))
      .join("");
  } catch {
    // 帧内偶然出现魔数导致误切 → 退回整包解压（Node 支持）
    return zstdDecompressSync(raw).toString("utf8");
  }
}

/** 读并解压会话；`.zstd` 用 Node 内置 zstd，其它按原文读。 */
function readSessionLines(file: string): string[] {
  const raw = readFileSync(file);
  const text = file.endsWith(".zstd") ? decompressZstd(raw) : raw.toString("utf8");
  return text.split("\n");
}

/** 沿 `obj[key]` 取一层普通对象；非对象返回 null。 */
function objectAt(obj: unknown, key: string): Record<string, unknown> | null {
  const v = typeof obj === "object" && obj !== null ? (obj as Record<string, unknown>)[key] : null;
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
}

/** 从 `request/header` 事件取 provider/model；字段不齐返回 null（保持上一路由）。 */
function routeFromHeader(event: Record<string, unknown>): string | null {
  const config = objectAt(objectAt(objectAt(event, "data"), "header"), "config");
  if (config === null) return null;
  const { provider, model } = config;
  return typeof provider === "string" && provider && typeof model === "string" && model
    ? `${provider}/${model}`
    : null;
}

/** 从 `tool/call` 事件取脱敏结构记录；参数不可解析或缺失时按空串算稳定哨兵指纹。 */
function callFromEvent(event: Record<string, unknown>, route: string): TimedRecord | null {
  const data = event.data;
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  if (typeof d.name !== "string" || !d.name) return null;
  const args = typeof d.arguments === "string" ? d.arguments : JSON.stringify(d.arguments ?? "");
  const ts = typeof event.time === "number" ? event.time : typeof d.time === "number" ? d.time : 0;
  return {
    ts,
    seq: typeof event.seq === "number" ? event.seq : 0,
    record: { route, tool: d.name, fingerprint: structureFingerprint(args) },
  };
}

/** 单行 JSON → 事件对象；不可解析或非对象返回 null。 */
function parseEvent(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 单文件扫描：只保留有明确 route 的 tool/call，坏行跳过并计数。 */
function scanFile(file: string, calls: TimedRecord[]): number {
  let route = "";
  let malformed = 0;
  for (const line of readSessionLines(file)) {
    if (!line.trim()) continue;
    const event = parseEvent(line);
    if (event === null) {
      malformed += 1;
      continue;
    }
    if (event.type === "request/header") route = routeFromHeader(event) ?? route;
    else if (event.type === "tool/call" && route) {
      const call = callFromEvent(event, route);
      if (call !== null) calls.push(call);
    }
  }
  return malformed;
}

/**
 * 离线导出全部 DSH 会话的工具调用结构样本。
 * 跨文件按 (time, seq) 排序，保证与真实发生顺序一致、与读取顺序无关。
 */
export function exportDshToolShapes(options: DshSessionExportOptions = {}): DshSessionExportResult {
  const files = listSessionFiles(sessionsRoot(options));
  const calls: TimedRecord[] = [];
  let malformedLines = 0;
  for (const file of files) malformedLines += scanFile(file, calls);
  calls.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  return {
    records: calls.map((c) => c.record),
    files: files.map((f) => relative(process.cwd(), f)),
    malformedLines,
  };
}
