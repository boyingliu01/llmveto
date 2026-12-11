import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { GENESIS_HASH, sealRecord } from "./chain.ts";
import { EVIDENCE_VERSION, validateEvidence, type EvidenceRecord } from "./schema.ts";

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
      let chunk = TAIL_CHUNK_BYTES;
      while (true) {
        const readSize = Math.min(chunk, size);
        const start = size - readSize;
        const { buf, got } = readChunk(fd, start, readSize);
        this.lastInitBytesRead += got;
        const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
        const found = findLastRecord(text, start > 0);
        if (found.kind === "corrupt") throw found.error;
        if (found.kind === "ok") {
          this.seq = found.record.seq + 1;
          this.lastHash = found.record.record_hash;
          return;
        }
        if (readSize >= size) return; // 读到文件头仍无可解析记录 → 空文件，从创世开始
        chunk *= 2;
      }
    } finally {
      closeSync(fd);
    }
  }

  append(input: AppendInput): EvidenceRecord {
    this.init();
    const record = sealRecord({
      prev_hash: this.lastHash,
      record: {
        evidence_version: EVIDENCE_VERSION,
        event_id: randomUUID(),
        seq: this.seq,
        ts: input.ts ?? new Date().toISOString(),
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
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        response_delivered: input.response_delivered,
        request_body_sha256: input.request_body_sha256,
        response_body_sha256: input.response_body_sha256,
        canary: null,
        body_capture: input.body_capture,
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
  const endsWithNewline = text.endsWith("\n");
  const rawLines = text.split("\n");
  const lines = endsWithNewline ? rawLines.slice(0, -1) : rawLines;
  const usable = partialStart ? lines.slice(1) : lines;
  for (let i = usable.length - 1; i >= 0; i--) {
    const line = usable[i]!;
    if (line.length === 0) continue;
    // 只有"整个文件的最后一行且无换行"才可能是崩溃残行。
    // usable 去掉首行后，末行仍是原 lines 的末行——用 lines 的下标判，不能用 usable 的。
    const isCrashTail = !endsWithNewline && (partialStart ? i === usable.length - 1 : i === lines.length - 1);
    try {
      const parsed = JSON.parse(line) as EvidenceRecord;
      if (!validateEvidence(parsed).ok) throw new Error("schema invalid");
      return { kind: "ok", record: parsed };
    } catch (e) {
      // 崩溃残留：丢弃这一行，继续往前找
      if (isCrashTail) continue;
      // 其余不合法行 = 真损坏。partialStart 时首行本来就被截断，但那行已在 usable 之外。
      return {
        kind: "corrupt",
        error: new Error(`evidence file corrupt at line ${i + 1}: ${line.slice(0, 80)}`, { cause: e }),
      };
    }
  }
  return { kind: "none" };
}
