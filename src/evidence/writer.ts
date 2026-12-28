import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { GENESIS_HASH, sealRecord } from "./chain.ts";
import { EVIDENCE_VERSION, validateEvidence, type EvidenceEscape, type EvidenceRecord } from "./schema.ts";

/**
 * @test REQ-VETO-007
 * @intent evidence 单写者 append-only JSONL + fsync best-effort + 崩溃残留半行丢弃。
 */

// AppendInput = EvidenceRecord 去掉链封存字段 + ts 可选；字段表以 schema.ts 为单一事实源，
// 防止 schema 与 writer 两处手工清单漂移（jscpd 曾报 19 行克隆）。
// reason（D-10 可选位，SL-03）经 Omit 保留其可选性：未传时落盘记录键整体缺席。
export type AppendInput = Omit<
  EvidenceRecord,
  "evidence_version" | "event_id" | "seq" | "ts" | "prev_hash" | "record_hash" | "canary" | "reason"
> & {
  readonly ts?: string;
  /** D-10 可选位：显式 undefined 视同缺席（writer 侧键不落盘），故类型允许 undefined。 */
  readonly reason?: string | undefined;
};


export class EvidenceWriter {
  private seq = 0;
  private lastHash: string = GENESIS_HASH;
  private initialized = false;

  constructor(readonly path: string) {}

  /** 最近一次 `init()` 从磁盘读取的字节数（回归断言用，证明成本与历史规模无关）。 */
  lastInitBytesRead = 0;

  /**
   * 启动时读取已有 JSONL 的**尾部** → 恢复 seq + last_hash；末行残半 → 丢弃。
   *
   * 只读尾部而不是全量重放（2026-12-11，issue #5）：恢复链头只需要最后一条记录的
   * `seq` 与 `record_hash`，与历史有多长无关。全量重放的代价随历史线性增长，
   * 且发生在网关写入第一条证据之前——历史越大，启动越慢、越容易被 OOM 杀掉。
   * 本机实测 305M/10311 条：重放 1274ms、RSS 增量 629MB。
   *
   * 链的完整性校验仍由 `verify` 全量负责，那是它的职责，本方法不承担。
   */
  init(): void {
    if (this.initialized) return;
    this.lastInitBytesRead = 0;
    if (existsSync(this.path)) this.resumeFromTail();
    this.initialized = true;
  }

  /**
   * 从文件尾部反向寻找最后一条**可解析且 schema 合法**的记录。
   *
   * 从 `TAIL_CHUNK_BYTES` 起按块扩大，直到凑够完整一行或读完整个文件
   * （极小概率：单条记录异常巨大时退化为全量，但那是病态输入，不是常规路径）。
   */
  private resumeFromTail(): void {
    const size = statSync(this.path).size;
    if (size === 0) return;
    const fd = openSync(this.path, "r");
    try {
      this.scanBackwards(fd, size);
    } finally {
      closeSync(fd);
    }
  }

  /** 从尾向前按块扩大，直到找到一条记录或走完整个文件。 */
  private scanBackwards(fd: number, size: number): void {
    let chunk = TAIL_CHUNK_BYTES;
    // 必须至少读一次：小文件的 size 可能小于初始块大小。
    // 一旦这次读取已覆盖整个文件且仍未取到记录，就没有更早的内容可找了。
    while (true) {
      const coversWholeFile = chunk >= size;
      if (this.tryChunk(fd, size, chunk)) return;
      if (coversWholeFile) return;
      chunk *= 2;
    }
  }

  /** 读一块并尝试取记录；成功恢复状态并返回 true，否则返回 false（调用方扩大块）。 */
  private tryChunk(fd: number, size: number, chunk: number): boolean {
    const readSize = Math.min(chunk, size);
    const start = size - readSize;
    const { buf, got } = readChunk(fd, start, readSize);
    this.lastInitBytesRead += got;
    const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
    const found = findLastRecord(text, start > 0);
    if (found.kind === "corrupt") throw found.error;
    if (found.kind === "none") return false;
    this.seq = found.record.seq + 1;
    this.lastHash = found.record.record_hash;
    return true;
  }

  append(input: AppendInput): EvidenceRecord {
    this.init();
    const record = sealRecord({
      prev_hash: this.lastHash,
      record: {
        evidence_version: EVIDENCE_VERSION,
        event_id: randomUUID(),
        seq: this.seq,
        ts: timestampOf(input),
        session_id: input.session_id,
        turn_id: input.turn_id,
        request_id: input.request_id,
        client: input.client,
        provider_id: input.provider_id,
        endpoint_host: input.endpoint_host,
        model_requested: input.model_requested,
        model_responded: input.model_responded,
        transport: input.transport,
        request_bytes: input.request_bytes,
        response_bytes: input.response_bytes,
        chunk_count: input.chunk_count,
        latency: input.latency,
        findings: input.findings,
        action_taken: input.action_taken,
        // D-10：reason 可选位 —— 未传时键整体缺席（§14.4-4），v1 记录形状零扰动。
        ...optionalReason(input.reason),
        response_delivered: input.response_delivered,
        request_body_sha256: input.request_body_sha256,
        response_body_sha256: input.response_body_sha256,
        canary: null,
        body_capture: input.body_capture,
        ...optionalEscape(input.escape),
      },
    });
    const v = validateEvidence(record);
    if (!v.ok) throw new Error(`evidence schema invalid: ${v.errors.join("; ")}`);
    try {
      appendFileSync(this.path, JSON.stringify(record) + "\n", "utf8");
    } catch (err) {
      // 写失败必须在此止住：下面的 seq/lastHash 只有在落盘成功后才能前移，否则内存链会与磁盘分叉。
      throw new Error(`evidence append failed: ${this.path} (${err instanceof Error ? err.message : String(err)})`);
    }
    this.seq += 1;
    this.lastHash = record.record_hash;
    return record;
  }
}

/** 尾部扫描的起始块大小；不够一条记录时按 2× 扩大。 */
const TAIL_CHUNK_BYTES = 8192;

/**
 * 从 `offset` 起读 `size` 字节（允许短读）；返回缓冲区与实际读到的长度。
 *
 * 缓冲区在这里分配、也只在这里分配：它是这个操作的实现细节，调用方只需要"从哪读到什么"。
 */
function readChunk(fd: number, offset: number, size: number): { readonly buf: Uint8Array; readonly got: number } {
  const raw = new Uint8Array(size);
  let off = 0;
  while (off < size) {
    const n = readSync(fd, raw, off, size - off, offset + off);
    if (n <= 0) break;
    off += n;
  }
  return { buf: raw.subarray(0, off), got: off };
}

/** 尾部扫描结果：找到最后一条记录 / 这一段没有记录（需扩大读取）/ 发现了损坏。 */
type TailScan =
  | { readonly kind: "ok"; readonly record: EvidenceRecord }
  | { readonly kind: "none" }
  | { readonly kind: "corrupt"; readonly error: Error };

/**
 * 从一段**文件尾部文本**中找最后一条完整记录。
 *
 * @param partialStart 该段是否从文件中间开始（真 ⇒ 首行被块边界截断，不可用）
 *
 * 半行语义与全量重放一致：末行无换行且不合法 ⇒ 崩溃残留，丢弃后继续往前找。
 *
 * **损坏行必须抛出，不能跳过**：在有损坏行的历史上继续追加，等于把新记录接在一个
 * 已知断裂的点后面，链从此不可校验而无人知晓。所以一旦遇到"非末行且不合法"，
 * 立即以 corrupt 结束——这与修复前全量重放的行为相同，只是不再需要读完整个历史。
 */
function findLastRecord(text: string, partialStart: boolean): TailScan {
  const { lines, endsWithNewline } = tailLines(text, partialStart);
  // 只有"整个文件的最后一行且无换行"才可能是崩溃残行
  const crashTailIndex = crashTailIndexFor(lines.length, endsWithNewline);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.length === 0) continue;
    const parsed = parseTailLine(line);
    if (parsed.ok) return { kind: "ok", record: parsed.record };
    // 崩溃残留：丢弃这一行，继续往前找；其余不合法行 = 真损坏
    if (i !== crashTailIndex) return { kind: "corrupt", error: corruptAt(line, i, parsed.error) };
  }
  return { kind: "none" };
}

/** 崩溃残行在 `lines` 里的下标；`-1` 表示没有（文件以换行结尾）。 */
function crashTailIndexFor(lineCount: number, endsWithNewline: boolean): number {
  return endsWithNewline ? -1 : lineCount - 1;
}

/** 把尾部文本切成可用于扫描的行；`partialStart` 时首行被块边界截断，丢弃。 */
function tailLines(text: string, partialStart: boolean): { lines: string[]; endsWithNewline: boolean } {
  const endsWithNewline = text.endsWith("\n");
  const raw = text.split("\n");
  const lines = endsWithNewline ? raw.slice(0, -1) : raw;
  return { lines: partialStart ? lines.slice(1) : lines, endsWithNewline };
}

/** 解析并校验单行；不合法时返回原因而不是抛出（调用方决定是丢弃还是报损坏）。 */
function parseTailLine(line: string): { ok: true; record: EvidenceRecord } | { ok: false; error: Error } {
  try {
    const parsed = JSON.parse(line) as EvidenceRecord;
    if (!validateEvidence(parsed).ok) return { ok: false, error: new Error("schema invalid") };
    return { ok: true, record: parsed };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e : new Error(String(e)) };
  }
}

function corruptAt(line: string, i: number, cause: Error): Error {
  return new Error(`evidence file corrupt at line ${i + 1}: ${line.slice(0, 80)}`, { cause });
}

/** 记录时间戳：调用方给了就用，否则取当前时刻。 */
function timestampOf(input: AppendInput): string {
  return input.ts ?? new Date().toISOString();
}

/** D-10 可选位：未传时键整体缺席（§14.4-4），v1 记录形状零扰动。 */
function optionalReason(reason: string | undefined): { reason?: string } {
  return reason === undefined ? {} : { reason };
}

function optionalEscape(app: AppendInput["escape"]): { escape?: EvidenceEscape } {
  return app === undefined ? {} : { escape: app };
}
