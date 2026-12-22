import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDiagnosticLog } from "../../../src/gateway/diagnostic-log.ts";

// @test REQ-DIAG-004
// @covers AC-DIAG-004a AC-DIAG-004b AC-DIAG-004c AC-DIAG-004d AC-DIAG-004e AC-DIAG-004f AC-DIAG-004g AC-DIAG-004h AC-DIAG-004i AC-DIAG-004j AC-DIAG-005f
// @intent 每进程 JSONL writer：懒创建/0600/轮转 KEEP/超长跳过/alien tag 轮转/失败降级熔断。

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llmveto-diaglog-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function currentFile(dir: string, pid: number): string {
  return join(dir, `gateway.diagnostics.${pid}.jsonl`);
}

describe("createDiagnosticLog", () => {
  it("creates the pid-tagged current file lazily and appends lines", () => {
    const dir = tempDir();
    const stderr: string[] = [];
    const log = createDiagnosticLog({ dir, pid: 4242, stderr: (line) => stderr.push(line), limits: { maxBytes: 10_000 } });
    expect(readdirSync(dir)).toHaveLength(0);
    log.append('{"a":1}');
    log.append('{"a":2}');
    expect(readFileSync(currentFile(dir, 4242), "utf8")).toBe('#pid=4242\n{"a":1}\n{"a":2}\n');
    expect(stderr).toStrictEqual([]);
  });

  it.skipIf(process.platform === "win32")("creates the current file with 0600", () => {
    // Windows 上 POSIX mode 位不可靠：statSync().mode 恒为 0o666（见 tests/fix-bin-permissions.test.ts）。
    const dir = tempDir();
    const log = createDiagnosticLog({ dir, pid: 4343, stderr: () => {}, limits: { maxBytes: 10_000 } });
    log.append('{"a":1}');
    expect(statSync(currentFile(dir, 4343)).mode & 0o777).toBe(0o600);
  });

  it("rotates at maxBytes and keeps at most KEEP archives", () => {
    const dir = tempDir();
    const stderr: string[] = [];
    const log = createDiagnosticLog({ dir, pid: 1, stderr: (line) => stderr.push(line), limits: { maxBytes: 60, maxRecordBytes: 60, keep: 3 } });
    for (let i = 0; i < 20; i += 1) log.append(`line-${String(i).padStart(2, "0")}`);
    const names = readdirSync(dir);
    expect(names).toContain("gateway.diagnostics.1.1.jsonl");
    expect(names).toContain("gateway.diagnostics.1.2.jsonl");
    expect(names).toContain("gateway.diagnostics.1.3.jsonl");
    expect(names).not.toContain("gateway.diagnostics.1.4.jsonl");
    expect(statSync(currentFile(dir, 1)).size).toBeLessThanOrEqual(60);
    expect(stderr).toStrictEqual([]);
  });

  it("skips records above maxRecordBytes without rotating or failing", () => {
    const dir = tempDir();
    const stderr: string[] = [];
    const log = createDiagnosticLog({ dir, pid: 7, stderr: (line) => stderr.push(line), limits: { maxBytes: 1000, maxRecordBytes: 10, keep: 2 } });
    log.append("small");
    log.append("x".repeat(11));
    expect(readFileSync(currentFile(dir, 7), "utf8")).toBe("#pid=7\nsmall\n");
    expect(stderr).toStrictEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("skips a line above maxBytes without creating a file", () => {
    const dir = tempDir();
    const stderr: string[] = [];
    const log = createDiagnosticLog({ dir, pid: 8, stderr: (line) => stderr.push(line), limits: { maxBytes: 8, maxRecordBytes: 100 } });
    log.append("123456789");
    expect(readdirSync(dir)).toHaveLength(0);
    expect(stderr).toStrictEqual([]);
  });

  it("rotates an alien-tagged current file before writing", () => {
    const dir = tempDir();
    writeFileSync(currentFile(dir, 42), "#pid=99\nold-record\n", "utf8");
    const log = createDiagnosticLog({ dir, pid: 42, stderr: () => {}, limits: { maxBytes: 1000 } });
    log.append('{"new":1}');
    expect(readFileSync(currentFile(dir, 42), "utf8")).toBe('#pid=42\n{"new":1}\n');
    expect(readFileSync(join(dir, "gateway.diagnostics.42.1.jsonl"), "utf8")).toBe("#pid=99\nold-record\n");
  });

  it("treats an empty or untagged current file as alien", () => {
    const dir = tempDir();
    writeFileSync(currentFile(dir, 43), "", "utf8");
    const log = createDiagnosticLog({ dir, pid: 43, stderr: () => {}, limits: { maxBytes: 1000 } });
    log.append('{"new":1}');
    expect(readFileSync(currentFile(dir, 43), "utf8")).toBe('#pid=43\n{"new":1}\n');
    expect(existsSync(join(dir, "gateway.diagnostics.43.1.jsonl"))).toBe(true);
    const dir2 = tempDir();
    writeFileSync(currentFile(dir2, 44), '{"not-a-tag":1}\n', "utf8");
    const log2 = createDiagnosticLog({ dir: dir2, pid: 44, stderr: () => {}, limits: { maxBytes: 1000 } });
    log2.append('{"new":2}');
    expect(readFileSync(currentFile(dir2, 44), "utf8")).toBe('#pid=44\n{"new":2}\n');
  });

  it("tolerates inconsistent archives during rotation", () => {
    const dir = tempDir();
    writeFileSync(currentFile(dir, 9), "#pid=9\nold\n", "utf8");
    writeFileSync(join(dir, "gateway.diagnostics.9.3.jsonl"), "stale\n", "utf8");
    const log = createDiagnosticLog({ dir, pid: 9, stderr: () => {}, limits: { maxBytes: 30, maxRecordBytes: 30, keep: 3 } });
    log.append("x".repeat(20));
    expect(readFileSync(currentFile(dir, 9), "utf8")).toBe(`#pid=9\n${"x".repeat(20)}\n`);
    expect(readFileSync(join(dir, "gateway.diagnostics.9.1.jsonl"), "utf8")).toBe("#pid=9\nold\n");
    expect(existsSync(join(dir, "gateway.diagnostics.9.3.jsonl"))).toBe(false);
  });

  it("degrades to stderr and breaks after three consecutive failures", () => {
    const base = tempDir();
    const dir = join(base, "state");
    const stderr: string[] = [];
    const log = createDiagnosticLog({ dir, pid: 5, stderr: (line) => stderr.push(line) });
    log.append("a");
    log.append("b");
    expect(stderr.filter((line) => line.includes("diagnostics_jsonl_write_failed"))).toHaveLength(2);
    mkdirSync(dir);
    log.append("c");
    expect(stderr.filter((line) => line.includes("diagnostics_jsonl_write_failed"))).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "blocker");
    log.append("d");
    log.append("e");
    log.append("f");
    expect(stderr.filter((line) => line.includes("diagnostics_jsonl_write_failed"))).toHaveLength(5);
    expect(stderr.filter((line) => line.includes("[llmveto] diagnostics_jsonl_disabled consecutive_failures=3"))).toHaveLength(1);
    log.append("g");
    expect(stderr.filter((line) => line.includes("diagnostics_jsonl_write_failed"))).toHaveLength(5);
  });

  it("writes a record that exactly fills the remaining space without rotating", () => {
    const dir = tempDir();
    const stderr: string[] = [];
    const log = createDiagnosticLog({ dir, pid: 11, stderr: (line) => stderr.push(line), limits: { maxBytes: 100 } });
    log.append("12345678");
    log.append("b".repeat(82));
    expect(statSync(currentFile(dir, 11)).size).toBe(100);
    expect(existsSync(join(dir, "gateway.diagnostics.11.1.jsonl"))).toBe(false);
    log.append("z");
    expect(existsSync(join(dir, "gateway.diagnostics.11.1.jsonl"))).toBe(true);
    expect(stderr).toStrictEqual([]);
  });

  it("skips only a line longer than maxBytes (len == maxBytes is not skipped)", () => {
    const dir = tempDir();
    const stderr: string[] = [];
    const log = createDiagnosticLog({ dir, pid: 13, stderr: (line) => stderr.push(line), limits: { maxBytes: 100, maxRecordBytes: 100, keep: 2 } });
    log.append("x".repeat(101));
    expect(readdirSync(dir)).toHaveLength(0);
    log.append("y".repeat(100));
    const file = currentFile(dir, 13);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("y".repeat(100));
    expect(stderr).toStrictEqual([]);
  });

  it("resets the breaker when a fresh process log instance is created", () => {
    const base = tempDir();
    const broken = createDiagnosticLog({ dir: join(base, "missing"), pid: 12, stderr: () => {} });
    broken.append("a");
    broken.append("b");
    broken.append("c");
    const healthyDir = join(base, "healthy");
    mkdirSync(healthyDir);
    const stderr: string[] = [];
    const restarted = createDiagnosticLog({ dir: healthyDir, pid: 12, stderr: (line) => stderr.push(line) });
    restarted.append('{"ok":true}');
    expect(readFileSync(currentFile(healthyDir, 12), "utf8")).toBe('#pid=12\n{"ok":true}\n');
    expect(stderr).toStrictEqual([]);
  });

  it("uses only synchronous fs APIs", () => {
    const source = readFileSync(fileURLToPath(new URL("../../../src/gateway/diagnostic-log.ts", import.meta.url)), "utf8");
    expect(source).not.toContain("fs.promises");
    expect(source).not.toContain("createWriteStream");
    expect(source).not.toContain("setTimeout");
    expect(source).not.toContain("fsync");
    expect(source).not.toContain("retry");
    expect(source).not.toContain("await ");
  });
});
