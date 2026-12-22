// @no-test-required: 测试在 tests/unit/gateway/diagnostic-log.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { appendFileSync, closeSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_RECORD_BYTES = 2048;
const DEFAULT_KEEP = 3;
const BREAKER_FAILURES = 3;
const TAG_PROBE_BYTES = 64;

/** 写入器可调上限（测试用）；缺省即规范值（5MB / 2048B / KEEP=3）。 */
export interface DiagnosticLogLimits {
  readonly maxBytes?: number;
  readonly maxRecordBytes?: number;
  readonly keep?: number;
}

export interface DiagnosticLogOptions {
  readonly dir: string;
  readonly pid?: number;
  readonly stderr?: (line: string) => void;
  readonly limits?: DiagnosticLogLimits;
}

/** 每进程轮转 JSONL writer（REQ-DIAG-004）：全同步、懒创建、失败降级/熔断。 */
export interface DiagnosticLog {
  append(line: string): void;
}

type IoOp = "stat" | "append" | "rename" | "unlink" | "read-tag";

interface WriterState {
  readonly dir: string;
  readonly pid: number;
  readonly maxBytes: number;
  readonly maxRecordBytes: number;
  readonly keep: number;
  readonly stderr: (line: string) => void;
  initialized: boolean;
  consecutiveFailures: number;
  disabled: boolean;
  lastOp: IoOp;
}

export function createDiagnosticLog(opts: DiagnosticLogOptions): DiagnosticLog {
  const state: WriterState = {
    dir: opts.dir,
    pid: opts.pid ?? process.pid,
    maxBytes: opts.limits?.maxBytes ?? DEFAULT_MAX_BYTES,
    maxRecordBytes: opts.limits?.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES,
    keep: opts.limits?.keep ?? DEFAULT_KEEP,
    stderr: opts.stderr ?? ((line) => console.error(line)),
    initialized: false,
    consecutiveFailures: 0,
    disabled: false,
    lastOp: "stat",
  };
  return { append: (line) => appendRecord(state, line) };
}

/**
 * 追加一条记录（不含换行）：先做体积闸门，再初始化/轮转/写入；任何 I/O 失败只降级不抛出。
 * 体积闸门的跳过是静默的（写路径不额外打 stderr）：调用方 `outcome.diagnostic()` 在 sink 之前
 * 已经打印拒绝诊断行，JSONL 只是少一条；边界见 `docs/KNOWN-ISSUES.md`。
 */
function appendRecord(state: WriterState, line: string): void {
  if (state.disabled) return;
  const recordBytes = Buffer.byteLength(line, "utf8");
  if (recordBytes > state.maxRecordBytes) return;
  if (recordBytes > state.maxBytes) return;
  const writeBytes = recordBytes + 1;
  try {
    if (!state.initialized) initialize(state);
    if (appendAtCurrent(state, line, writeBytes)) state.consecutiveFailures = 0;
  } catch (err) {
    fail(state, err);
  }
}

function currentPath(state: WriterState): string {
  return join(state.dir, `gateway.diagnostics.${state.pid}.jsonl`);
}

function archivePath(state: WriterState, index: number): string {
  return join(state.dir, `gateway.diagnostics.${state.pid}.${index}.jsonl`);
}

function tagFor(pid: number): string {
  return `#pid=${pid}`;
}

/**
 * 首次触达当前文件（懒创建）：首行 tag 必须等于自身 pid；缺失/空文件/无 tag/
 * 不可解析/其他 pid 一律视为 alien → 先轮转为归档，绝不向 alien 文件追加。
 * 文件不存在时不在这里创建（交由 appendAtCurrent 创建并写 tag）。
 * `rotate` 抛错时不会执行到 `initialized = true`：失败计数递增后，下次 append 会重新探测 tag。
 */
function initialize(state: WriterState): void {
  const existing = readTag(currentPath(state), state);
  if (existing === tagFor(state.pid)) {
    state.initialized = true;
    return;
  }
  if (existing !== null) rotate(state);
  state.initialized = true;
}

/** 当前文件首行的 tag（只读前 64 字节，不把近 5MB 的当前文件整体读入）；文件不存在返回 null（其他错误向上抛，计入失败）。 */
function readTag(path: string, state: WriterState): string | null {
  state.lastOp = "read-tag";
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(TAG_PROBE_BYTES);
    const bytes = readSync(fd, buffer, 0, TAG_PROBE_BYTES, 0);
    return buffer.subarray(0, bytes).toString("utf8").split("\n", 1)[0] ?? "";
  } catch (err) {
    if (isErrno(err, "ENOENT")) return null;
    throw err;
  } finally {
    closeQuietly(fd);
  }
}

/** 关闭探测 fd；没有 fd 时 no-op，关闭失败与读取失败同属一次 I/O 失败（向上抛给 fail()）。 */
function closeQuietly(fd: number | null): void {
  if (fd !== null) closeSync(fd);
}

/** 稳态路径：1 次 stat + 1 次 append；近满先轮转，缺失则新建（写 tag）。 */
function appendAtCurrent(state: WriterState, line: string, writeBytes: number): boolean {
  const current = currentPath(state);
  state.lastOp = "stat";
  let size: number;
  try {
    size = statSync(current).size;
  } catch (err) {
    if (!isErrno(err, "ENOENT")) throw err;
    return writeNewCurrent(state, line);
  }
  if (size + writeBytes > state.maxBytes) {
    rotate(state);
    return writeNewCurrent(state, line);
  }
  state.lastOp = "append";
  appendFileSync(current, `${line}\n`, { mode: 0o600 });
  return true;
}

/** 新建当前文件：pid-tag + 首条记录一次写入，0600；失败在此降级（返回 false），由调用方保留失败计数。 */
function writeNewCurrent(state: WriterState, line: string): boolean {
  state.lastOp = "append";
  try {
    writeFileSync(currentPath(state), `${tagFor(state.pid)}\n${line}\n`, { mode: 0o600 });
    return true;
  } catch (err) {
    fail(state, err);
    return false;
  }
}

/** KEEP 档轮转：删 .KEEP → 依次后移 → 当前→.1；每步 ENOENT 为 no-op。 */
function rotate(state: WriterState): void {
  state.lastOp = "unlink";
  removeIfExists(archivePath(state, state.keep));
  for (let index = state.keep - 1; index >= 1; index -= 1) {
    state.lastOp = "rename";
    renameIfExists(archivePath(state, index), archivePath(state, index + 1));
  }
  state.lastOp = "rename";
  renameIfExists(currentPath(state), archivePath(state, 1));
}

function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if (!isErrno(err, "ENOENT")) throw err;
  }
}

function renameIfExists(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if (!isErrno(err, "ENOENT")) throw err;
  }
}

/** 失败降级：每次失败一行；连续 3 次熔断（后续不再尝试 JSONL，仅 stderr）。 */
function fail(state: WriterState, err: unknown): void {
  state.consecutiveFailures += 1;
  state.stderr(`[llmveto] diagnostics_jsonl_write_failed ${state.lastOp} ${errnoOf(err)}`);
  if (state.consecutiveFailures >= BREAKER_FAILURES) {
    state.disabled = true;
    state.stderr("[llmveto] diagnostics_jsonl_disabled consecutive_failures=3");
  }
}

function errnoOf(err: unknown): string {
  const code = (err as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : "UNKNOWN";
}

function isErrno(err: unknown, code: string): boolean {
  return (err as { readonly code?: unknown } | null)?.code === code;
}
