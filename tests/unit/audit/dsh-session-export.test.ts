/**
 * #30 Option A：DSH 会话离线导出器单测。
 * 断言：zstd 解压、route 跟随最近 request/header、按时间排序、明文绝不出现在导出物、
 * 坏行跳过并计数、目录缺失不崩。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportDshToolShapes } from "../../../src/audit/dsh-session-export.ts";
import { structureFingerprint } from "../../../src/audit/tool-shape-baseline.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llmveto-dsh-export-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const line = (obj: unknown): string => `${JSON.stringify(obj)}\n`;
const header = (provider: string, model: string): string =>
  line({ type: "request/header", data: { header: { config: { provider, model } } } });
const call = (name: string, args: string, time: number, seq: number): string =>
  line({ type: "tool/call", seq, time, data: { name, arguments: args } });

function writeSession(rel: string, content: string, zstd = true): void {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, zstd ? zstdCompressSync(Buffer.from(content, "utf8")) : content);
}

describe("exportDshToolShapes（#30 脱敏离线导出）", () => {
  it("解压 zstd 会话，route 取最近 header，导出仅含脱敏指纹", () => {
    const args = '{"command":"echo SECRET_MARKER","description":"d"}';
    writeSession(
      "ws/s1/session.v4.jsonl.zstd",
      header("whalecloud", "best-free") +
        call("bash", args, 1000, 1) +
        header("tokensaver", "deepseek-flash") +
        call("read", '{"file_path":"/SECRET_PATH"}', 2000, 2),
    );
    const r = exportDshToolShapes({ sessionsDir: dir });
    expect(r.files).toHaveLength(1);
    expect(r.malformedLines).toBe(0);
    expect(r.records).toHaveLength(2);
    expect(r.records).toEqual([
      { route: "whalecloud/best-free", tool: "bash", fingerprint: structureFingerprint(args) },
      { route: "tokensaver/deepseek-flash", tool: "read", fingerprint: structureFingerprint('{"file_path":"/SECRET_PATH"}') },
    ]);
    expect(JSON.stringify(r.records)).not.toContain("SECRET_MARKER");
    expect(JSON.stringify(r.records)).not.toContain("SECRET_PATH");
  });

  it("跨文件按 time 排序，跳过坏行并计数，header 前调用不导出", () => {
    writeSession(
      "ws/a/session.v4.jsonl",
      call("bash", "{}", 100, 1) + header("p", "m") + call("bash", '{"a":"x"}', 500, 2),
      false,
    );
    writeSession(
      "ws/b/session.v4.jsonl.zstd",
      header("p2", "m2") + "{bad json\n" + call("grep", '{"pattern":"x"}', 300, 3),
    );
    const r = exportDshToolShapes({ sessionsDir: dir });
    expect(r.malformedLines).toBe(1);
    expect(r.records.map((x) => [x.route, x.tool])).toEqual([
      ["p2/m2", "grep"],
      ["p/m", "bash"],
    ]);
  });

  it("多帧 zstd（DSH 逐条追加格式）全部解压", () => {
    const args = '{"command":"echo MULTIFRAME_SECRET"}';
    const frame1 = zstdCompressSync(Buffer.from(header("whalecloud", "best-free"), "utf8"));
    const frame2 = zstdCompressSync(Buffer.from(call("bash", args, 10, 1), "utf8"));
    const full = join(dir, "ws", "s1");
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, "session.v4.jsonl.zstd"), Buffer.concat([frame1, frame2]));
    const r = exportDshToolShapes({ sessionsDir: dir });
    expect(r.records).toHaveLength(1);
    expect(r.records[0]?.fingerprint).toBe(structureFingerprint(args));
    expect(JSON.stringify(r.records)).not.toContain("MULTIFRAME_SECRET");
  });

  it("目录不存在 → 空集，不抛错；DSH_HOME 覆盖生效", () => {
    expect(exportDshToolShapes({ sessionsDir: join(dir, "absent") }).records).toEqual([]);
    writeSession("sessions/ws/s1/session.v4.jsonl.zstd", header("p", "m") + call("t", "{}", 1, 1));
    expect(exportDshToolShapes({ dshHome: dir }).records).toHaveLength(1);
  });
});
