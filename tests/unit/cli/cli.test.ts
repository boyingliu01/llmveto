import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMANDS, assertNoV2Stubs, isDirectRun, runCli } from "../../../src/cli/index.ts";
import { EvidenceWriter } from "../../../src/evidence/writer.ts";
import { opencodeAdapter } from "../../../src/adapters/opencode.ts";

// @test REQ-VETO-008
// @intent CLI 冻结 5 命令集合（无 stub）+ doctor 4 检查项 + verify 三种失败模式
// @covers AC-VETO-008-01 AC-VETO-008-02 AC-VETO-008-03 AC-VETO-008-04

const CAN_SYMLINK = (() => {
  const d = mkdtempSync(join(tmpdir(), "llmveto-symlink-probe-"));
  try {
    writeFileSync(join(d, "t"), "");
    symlinkSync(join(d, "t"), join(d, "l"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();

describe("SL-11 CLI (REQ-VETO-008)", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "llmveto-cli-")); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it("AC-01 命令集合封闭枚举：+ audit + tls（v3 扩展 9→10）+ evidence（10→11）", () => {
    // `evidence archive`（2026-12-11, issue #6）是轮转证据链的唯一安全入口：
    // 直接截断会让 seq 归零、链断裂，verify 判 chain_broken 且 doctor 持续 DEGRADED。
    expect([...COMMANDS].sort()).toEqual(["allow-once", "audit", "canary", "doctor", "evidence", "fingerprint", "policy", "start", "status", "stop", "tls", "verify"]);
    expect(() => assertNoV2Stubs()).not.toThrow();
  });

  it("AC-01 未注册命令 → exit=2", async () => {
    const r = await runCli("report", { stateDir: dir });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("unknown command");
  });

  it("AC-02 doctor 4 检查项：漂移 FAIL（枚举内条目未受管）", async () => {
    // doctor 经 ctx.env ?? process.env 解析受管配置路径；不传 env 会读到开发机真实配置，
    // 在"真实配置已受管 + 网关在跑"的机器上漂移为 0 → 误报。指向临时目录的缺失文件 → {} → 全漂移。
    const r = await runCli("doctor", {
      stateDir: dir,
      env: {
        LLMVETO_OPENCODE_CONFIG: join(dir, "absent-opencode.json"),
        LLMVETO_DELPHI_CONFIG: join(dir, "absent-delphi.json"),
      },
    });
    expect(r.stdout).toContain("doctor.config-drift");
    expect(r.stdout).toContain("doctor.port-reachable");
    expect(r.stdout).toContain("doctor.evidence-chain");
    // 空配置 → 所有受管项都算漂移 → FAIL
    const last = r.stdout.split("\n").filter(Boolean).map((l) => l.split(" ")[0]);
    expect(r.exitCode).toBe(1);
    expect(last.some((s) => s === "[FAIL]")).toBe(true);
  });

  it("AC-03 --write-managed-config 触发第 3 检查项；写入失败仅告警", async () => {
    // 同 AC-02：写路径必须落到临时目录，否则每次跑套件都会覆写开发机真实用户配置。
    const r = await runCli("doctor", {
      stateDir: dir,
      args: ["--write-managed-config"],
      env: {
        LLMVETO_CONFIRM_MANAGED_WRITE: "1",
        LLMVETO_OPENCODE_CONFIG: join(dir, "absent-opencode.json"),
        LLMVETO_DELPHI_CONFIG: join(dir, "absent-delphi.json"),
      },
    });
    expect(r.stdout).toContain("doctor.write-managed-config");
    // 该项永远 PASS（best-effort）
    const line = r.stdout.split("\n").find((l) => l.includes("doctor.write-managed-config"))!;
    expect(line).toContain("[PASS]");
  });

  it("--write-managed-config 未获确认 → 不写盘、该项报 SKIP 并说明原因（2026-12-03 起）", async () => {
    // 背景：网关测试期间用户会手工把 provider 改回直连用于排障，任何隐式写盘都会把它改回去。
    // 失败方向必须是"不写"——文件不存在即证明没有落盘。
    const ocPath = join(dir, "unconfirmed-opencode.json");
    const r = await runCli("doctor", {
      stateDir: dir,
      args: ["--write-managed-config"],
      env: {
        LLMVETO_OPENCODE_CONFIG: ocPath,
        LLMVETO_DELPHI_CONFIG: join(dir, "unconfirmed-delphi.json"),
        LLMVETO_CLAUDE_SETTINGS: join(dir, "unconfirmed-claude.json"),
        LLMVETO_CODEX_CONFIG: join(dir, "unconfirmed-codex.toml"),
        LLMVETO_PROMPTFOO_CONFIG: join(dir, "unconfirmed-promptfoo.yaml"),
      },
    });
    expect(existsSync(ocPath)).toBe(false);
    const line = r.stdout.split("\n").find((l) => l.includes("doctor.write-managed-config"))!;
    expect(line).toContain("[SKIP]");
    expect(line).toContain("LLMVETO_CONFIRM_MANAGED_WRITE=1");
    // 未写造成的漂移仍由 config-drift 如实报 FAIL，SKIP 不掩盖它
    const drift = r.stdout.split("\n").find((l) => l.startsWith("[") && l.includes(" doctor.config-drift:"))!;
    expect(drift).toContain("[FAIL]");
  });

  it("适配器层自身拒绝未确认写入（不只是 CLI 调用点）", () => {
    // 守卫必须落在适配器内部：否则将来新增的写盘调用方漏接一个 if 就绕过了确认。
    const p = join(dir, "adapter-guard.json");
    expect(() =>
      opencodeAdapter.applyManagedConfig({ LLMVETO_OPENCODE_CONFIG: p }, "http://127.0.0.1:8787"),
    ).toThrow(/LLMVETO_CONFIRM_MANAGED_WRITE=1/);
    expect(existsSync(p)).toBe(false);
  });

  it("AC-04 v1 不放恒空的 TLS 检查项；v3 引入的 TLS 项必须有实质状态", async () => {
    const r = await runCli("doctor", { stateDir: dir });
    // v1 的约定是"不放恒 not-applicable 的空转检查项"。
    // v3 实现了 TLS 拦截，检查项随之引入（DESIGN v1 §组件5 的原文约定），
    // 但它必须给出**具体状态**而不是空转。
    const tlsLine = r.stdout.split("\n").find((l) => l.includes("doctor.tls-intercept"));
    expect(tlsLine).toBeDefined();
    expect(tlsLine).toMatch(/not_enabled|not_configured|trust_unknown|not_trusted|active|ca_/);
    expect(r.stdout.toLowerCase()).not.toContain("ca-bundle");
  });

  it("verify：无文件 → no_file", async () => {
    const r = await runCli("verify", { stateDir: dir, args: ["-f", join(dir, "nonexistent.jsonl")] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("no file");
  });

  it("verify：正常链 → ok", async () => {
    const p = join(dir, "ok.jsonl");
    const w = new EvidenceWriter(p);
    w.append({
      session_id: "s", turn_id: "t", request_id: "r",
      client: "opencode", provider_id: "openai", endpoint_host: "x",
      model_requested: "a", model_responded: "a",
      transport: "non-stream", request_bytes: 1, response_bytes: 1, chunk_count: 1, latency: 1,
      findings: [], action_taken: "allowed",
      response_delivered: { partial: false, delivered_chunks: 1 },
      request_body_sha256: "a".repeat(64), response_body_sha256: "b".repeat(64),
      body_capture: "metadata_only",
    });
    const r = await runCli("verify", { stateDir: dir, args: ["-f", p] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("ok: 1 records");
  });

  it("verify：篡改 → first_bad_seq", async () => {
    const p = join(dir, "tampered.jsonl");
    const w = new EvidenceWriter(p);
    const sample = {
      session_id: "s", turn_id: "t",
      client: "opencode", provider_id: "openai", endpoint_host: "x",
      model_requested: "a", model_responded: "a",
      transport: "non-stream" as const, request_bytes: 1, response_bytes: 1, chunk_count: 1, latency: 1,
      findings: [], action_taken: "allowed" as const,
      response_delivered: { partial: false, delivered_chunks: 1 },
      request_body_sha256: "a".repeat(64), response_body_sha256: "b".repeat(64),
      body_capture: "metadata_only" as const,
    };
    w.append({ ...sample, request_id: "r1" });
    w.append({ ...sample, request_id: "r2" });
    const { readFileSync } = await import("node:fs");
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    const r1 = JSON.parse(lines[1]!); r1.client = "evil";
    lines[1] = JSON.stringify(r1);
    writeFileSync(p, lines.join("\n") + "\n", "utf8");
    const r = await runCli("verify", { stateDir: dir, args: ["-f", p] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("first_bad_seq=1");
  });

  // PWR1-A-m2：verify 新增的 empty_chain / seq_position_mismatch 两个 reason 须有 CLI 呈现面的
  // 直接断言（改前 cmdVerify 的 chain_broken 分支只被 first_bad_seq 用例间接覆盖，新串无测试钉住）。
  it("verify：空文件 → chain_broken (empty_chain)；行序错位 → chain_broken (seq_position_mismatch)", async () => {
    const empty = join(dir, "empty.jsonl");
    writeFileSync(empty, "", "utf8");
    const rEmpty = await runCli("verify", { stateDir: dir, args: ["-f", empty] });
    expect(rEmpty.exitCode).toBe(1);
    expect(rEmpty.stderr).toContain("first_bad_seq=0 (empty_chain)");

    const p = join(dir, "swapped.jsonl");
    const w = new EvidenceWriter(p);
    const sample = {
      session_id: "s", turn_id: "t",
      client: "opencode", provider_id: "openai", endpoint_host: "x",
      model_requested: "a", model_responded: "a",
      transport: "non-stream" as const, request_bytes: 1, response_bytes: 1, chunk_count: 1, latency: 1,
      findings: [], action_taken: "allowed" as const,
      response_delivered: { partial: false, delivered_chunks: 1 },
      request_body_sha256: "a".repeat(64), response_body_sha256: "b".repeat(64),
      body_capture: "metadata_only" as const,
    };
    w.append({ ...sample, request_id: "r1" });
    w.append({ ...sample, request_id: "r2" });
    const { readFileSync } = await import("node:fs");
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    // 整行对调：行 0 变成 seq=1 的记录 ⇒ seq !== 行号 先于 hash 校验触发，两串呈现路径各自可达
    writeFileSync(p, [lines[1], lines[0]].join("\n") + "\n", "utf8");
    const rSwap = await runCli("verify", { stateDir: dir, args: ["-f", p] });
    expect(rSwap.exitCode).toBe(1);
    expect(rSwap.stderr).toContain("(seq_position_mismatch)");
  });

  it("verify：evidence_version ≠ 1 → unsupported_version 分支", async () => {
    const p = join(dir, "badver.jsonl");
    writeFileSync(p, JSON.stringify({ evidence_version: 2 }) + "\n", "utf8");
    const r = await runCli("verify", { stateDir: dir, args: ["-f", p] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("unsupported evidence_version");
  });

  it("verify：schema 违约 → schema_violation 分支（缺必填 client）", async () => {
    const p = join(dir, "badschema.jsonl");
    // evidence_version=1 但缺必填字段 → validateEvidence 报 schema_violation
    writeFileSync(p, JSON.stringify({ evidence_version: 1, seq: 0 }) + "\n", "utf8");
    const r = await runCli("verify", { stateDir: dir, args: ["-f", p] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/schema violation at seq=\d+/);
  });

  it("status：未运行（pid 文件缺失）→ exit=1 'not running'", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "llmveto-status-idle-"));
    const r = await runCli("status", { stateDir: emptyDir });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("not running\n");
    rmSync(emptyDir, { recursive: true, force: true });
  });

  it("status：运行中（存活 pid + url）→ exit=0 'running pid=... url=...'", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-status-run-"));
    writeFileSync(join(d, "gateway.pid"), String(process.pid), "utf8"); // 本 worker 进程必然存活
    writeFileSync(join(d, "gateway.url"), "http://127.0.0.1:9999", "utf8");
    const r = await runCli("status", { stateDir: d });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(`running pid=${process.pid}`);
    expect(r.stdout).toContain("url=http://127.0.0.1:9999");
    rmSync(d, { recursive: true, force: true });
  });

  it("status：pid 存在但 url 缺失 → url=unknown 分支", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-status-nourl-"));
    writeFileSync(join(d, "gateway.pid"), String(process.pid), "utf8");
    const r = await runCli("status", { stateDir: d });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("url=unknown");
    rmSync(d, { recursive: true, force: true });
  });

  it("status：pid 文件存在但进程已死（僵尸文件）→ 如实报 stale + exit=1", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-status-stale-"));
    writeFileSync(join(d, "gateway.pid"), "999999", "utf8"); // 基本不可能存活的 pid
    writeFileSync(join(d, "gateway.url"), "http://127.0.0.1:8787", "utf8");
    const r = await runCli("status", { stateDir: d });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toContain("stale pid file");
    rmSync(d, { recursive: true, force: true });
  });

  it("start：存活 pid + url → 幂等返回 already running（不派生第二个 daemon）", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-start-idem-"));
    writeFileSync(join(d, "gateway.pid"), String(process.pid), "utf8"); // 本 worker 进程必然存活
    writeFileSync(join(d, "gateway.url"), "http://127.0.0.1:8787", "utf8");
    const r = await runCli("start", { stateDir: d });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(`already running (pid=${process.pid})`);
    expect(r.stdout).toContain("http://127.0.0.1:8787");
    rmSync(d, { recursive: true, force: true });
  });

  it("stop：无 pid 文件 → exit=1 如实报告未运行（禁止 stub 式假成功）", async () => {
    const r = await runCli("stop", { stateDir: dir });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("not running");
  });

  it("stop：stale pid 文件 → kill 失败但清理文件，exit=1 如实报告", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-stop-"));
    writeFileSync(join(d, "gateway.pid"), "999999", "utf8");
    writeFileSync(join(d, "gateway.url"), "http://127.0.0.1:1", "utf8");
    const r = await runCli("stop", { stateDir: d });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("stale pid");
    expect(existsSync(join(d, "gateway.pid"))).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });

  it("status/stop：pid 文件内容非法（非整数）→ 按僵尸处理，不投递信号", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-badpid-"));
    writeFileSync(join(d, "gateway.pid"), "not-a-pid", "utf8");
    const s = await runCli("status", { stateDir: d });
    expect(s.exitCode).toBe(1);
    expect(s.stdout).toContain("stale pid file");
    const t = await runCli("stop", { stateDir: d });
    expect(t.exitCode).toBe(1);
    expect(t.stderr).toContain("not found");
    expect(existsSync(join(d, "gateway.pid"))).toBe(false); // 仍须清理
    rmSync(d, { recursive: true, force: true });
  });

  it("start(daemon 子)：LLMVETO_UPSTREAMS 为 JSON 数组 → fail-fast 拒绝，不静默降级", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-uparr-"));
    const r = await runCli("start", { stateDir: d, env: { LLMVETO_DAEMON_CHILD: "1", LLMVETO_UPSTREAMS: "[1,2]" } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("invalid LLMVETO_UPSTREAMS");
    expect(r.stderr).toContain("must be a JSON object");
    rmSync(d, { recursive: true, force: true });
  });

  it("start(daemon 子)：LLMVETO_UPSTREAMS 非法 JSON → 解析异常同样 fail-fast", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-upbad-"));
    const r = await runCli("start", { stateDir: d, env: { LLMVETO_DAEMON_CHILD: "1", LLMVETO_UPSTREAMS: "{oops" } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("invalid LLMVETO_UPSTREAMS");
    rmSync(d, { recursive: true, force: true });
  });

  it("doctor --write-managed-config：适配器写盘失败 → 该项仍 PASS 但消息带 WARN 失败计数（AC-VETO-008-03）", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-doctor-warn-"));
    const blocker = join(d, "blocker");
    writeFileSync(blocker, "x", "utf8"); // 文件冒充目录 → 写配置必失败
    const r = await runCli("doctor", {
      stateDir: d,
      args: ["--write-managed-config"],
      env: {
        LLMVETO_CONFIRM_MANAGED_WRITE: "1",
        LLMVETO_OPENCODE_CONFIG: join(blocker, "nested", "opencode.json"),
        LLMVETO_DELPHI_CONFIG: join(blocker, "nested", ".delphi-config.json"),
        // v2b-A 新增两个适配器：同样钉到不可写路径，否则它们会去写用户的家目录。
        // 计数分母随之从 2 变 4——断言写"分母随枚举走"，不写死数字。
        LLMVETO_CLAUDE_SETTINGS: join(blocker, "nested", "settings.json"),
        LLMVETO_CODEX_CONFIG: join(blocker, "nested", "config.toml"),
        // promptfoo 是项目级文件：默认不写，必须显式 opt-in 才会走到写盘
        LLMVETO_PROMPTFOO_CONFIG: join(blocker, "nested", "promptfooconfig.yaml"),
        LLMVETO_INCLUDE_PROJECT_CONFIG: "1",
        // dsh 同样钉到不可写路径：否则它会去读开发机真实 profile，该项就不失败了。
        // 另需声明白名单——未声明时 dsh 按设计"什么都不写"并如实说明，那不算写失败。
        LLMVETO_DSH_PROFILE: join(blocker, "nested", "cordis.patch.yml"),
        LLMVETO_DSH_MANAGED_PROVIDERS: "任何名字",
      },
    });
    const line = r.stdout.split("\n").find((l) => l.includes("doctor.write-managed-config"))!;
    expect(line).toContain("[PASS]");
    // 六个适配器全部尝试写入、全部失败，分母随枚举走（断言不写死具体数字）
    expect(line).toContain("[WARN: 6/6 write failed");
    rmSync(d, { recursive: true, force: true });
  });

  it("doctor：evidence 链损坏 → evidence-chain 项 FAIL 且非零退出（检查项④的真实拒绝面）", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-doctor-ev-"));
    writeFileSync(join(d, "evidence.jsonl"), "{ broken\n", "utf8");
    const r = await runCli("doctor", { stateDir: d });
    const line = r.stdout.split("\n").find((l) => l.includes("doctor.evidence-chain"))!;
    expect(line).toContain("[FAIL]");
    expect(r.exitCode).toBe(1);
    rmSync(d, { recursive: true, force: true });
  });

  it("start(daemon 子)：端口配置非法 → 异常被 runCli 兜底收敛为 exit=1（错误不逃逸出 CLI）", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-portbad-"));
    const r = await runCli("start", { stateDir: d, env: { LLMVETO_DAEMON_CHILD: "1", LLMVETO_PORT: "not-a-port" } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/^error: /);
    rmSync(d, { recursive: true, force: true });
  });

  it("isDirectRun：直跑 URL 匹配 → true；argv1 缺失 / 非法 URL → false（不抛）", () => {
    expect(isDirectRun(pathToFileURL(process.argv[1]!).href, process.argv[1])).toBe(true);
    expect(isDirectRun("file:///somewhere/else/cli.ts", undefined)).toBe(false);
    expect(isDirectRun("not-a-url", process.argv[1])).toBe(false);
  });

  // npm 在 POSIX 上把 bin 装成符号链接（.bin/llmveto → dist/cli/index.js）。只比对字面路径会让
  // 入口判定为 false，CLI 静默 exit 0 —— v0.3.0 的 release-gate smoke 即因此失败。
  it.skipIf(!CAN_SYMLINK)("isDirectRun：argv1 是解析到本模块的符号链接 → true（解析真实路径）", () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-binlink-"));
    const real = join(d, "index.js");
    const link = join(d, "llmveto");
    writeFileSync(real, "");
    symlinkSync(real, link, "file");
    expect(isDirectRun(pathToFileURL(real).href, link)).toBe(true);
    rmSync(d, { recursive: true, force: true });
  });
});

describe("audit 子命令（REQ-V3-02 / 设计 D-04、D-06）", () => {
  let auditDir: string;
  beforeAll(() => {
    auditDir = mkdtempSync(join(tmpdir(), "llmveto-audit-state-"));
  });
  afterAll(() => {
    rmSync(auditDir, { recursive: true, force: true });
  });

  function withWatchList(content: string | null): { readonly path: string; readonly cleanup: () => void } {
    const d = mkdtempSync(join(tmpdir(), "llmveto-audit-"));
    const path = join(d, "watched.json");
    if (content !== null) writeFileSync(path, content, "utf8");
    const prev = process.env.LLMVETO_WATCHED_JSON;
    process.env.LLMVETO_WATCHED_JSON = path;
    return {
      path,
      cleanup: () => {
        if (prev === undefined) delete process.env.LLMVETO_WATCHED_JSON;
        else process.env.LLMVETO_WATCHED_JSON = prev;
        rmSync(d, { recursive: true, force: true });
      },
    };
  }

  it("清单不存在 → exit 0（未启用不是错误）并提示如何启用", async () => {
    const w = withWatchList(null);
    try {
      const r = await runCli("audit", { stateDir: auditDir });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain("未启用");
    } finally {
      w.cleanup();
    }
  });

  it("清单损坏 → exit 1（命令失败），不是 2（检出遗漏）", async () => {
    const w = withWatchList("{ not json");
    try {
      const r = await runCli("audit", { stateDir: auditDir });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("无法解析");
    } finally {
      w.cleanup();
    }
  });

  it("清单为空 → exit 0", async () => {
    const w = withWatchList(JSON.stringify({ schema_version: 1, agents: [] }));
    try {
      expect((await runCli("audit", { stateDir: auditDir })).exitCode).toBe(0);
    } finally {
      w.cleanup();
    }
  });

  it("声明了但无流量 → exit 2（检出遗漏）", async () => {
    const w = withWatchList(JSON.stringify({ schema_version: 1, agents: ["never-used"] }));
    try {
      const r = await runCli("audit", { stateDir: auditDir });
      expect(r.exitCode).toBe(2);
      expect(r.stdout).toContain("missing");
      expect(r.stdout).toContain("known clients in evidence");
    } finally {
      w.cleanup();
    }
  });

  it("doctor 在清单缺失时报 SKIP（不是 PASS）", async () => {
    const w = withWatchList(null);
    try {
      const r = await runCli("doctor", { stateDir: auditDir });
      expect(r.stdout).toContain("doctor.audit-watch");
      expect(r.stdout).toContain("SKIP");
    } finally {
      w.cleanup();
    }
  });
});

describe("policy：risk acceptance 的降级、续期与可见性（REQ-V3-01）", () => {
  let policyDir: string;
  beforeAll(() => { policyDir = mkdtempSync(join(tmpdir(), "llmveto-policy-cli-")); });
  afterAll(() => { rmSync(policyDir, { recursive: true, force: true }); });

  function withPolicy(content: string | null): () => void {
    const path = join(policyDir, "policy.json");
    if (content === null) rmSync(path, { force: true });
    else writeFileSync(path, content, "utf8");
    const prev = process.env.LLMVETO_POLICY_JSON;
    process.env.LLMVETO_POLICY_JSON = path;
    return () => {
      if (prev === undefined) delete process.env.LLMVETO_POLICY_JSON;
      else process.env.LLMVETO_POLICY_JSON = prev;
    };
  }

  it("无子命令 → exit 2 + 用法", async () => {
    const r = await runCli("policy", { stateDir: policyDir });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("policy renew");
  });

  it("缺 --rule → exit 2", async () => {
    const restore = withPolicy(null);
    try {
      expect((await runCli("policy", { stateDir: policyDir, args: ["renew", "--days", "30"] })).exitCode).toBe(2);
    } finally { restore(); }
  });

  it("--days 非数字 → exit 2", async () => {
    const restore = withPolicy(null);
    try {
      const r = await runCli("policy", { stateDir: policyDir, args: ["renew", "--rule", "x", "--days", "abc"] });
      expect(r.exitCode).toBe(2);
    } finally { restore(); }
  });

  it("续期一个不存在的 rule → exit 1", async () => {
    const restore = withPolicy(JSON.stringify({ schema_version: 1, overrides: [], acknowledged_risks: [] }));
    try {
      const r = await runCli("policy", { stateDir: policyDir, args: ["renew", "--rule", "nope", "--days", "10"] });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("renew failed");
    } finally { restore(); }
  });
});

describe("tls：CA 管理（REQ-V3-04）", () => {
  it("无子命令 → exit 2 + 用法", async () => {
    const d = mkdtempSync(join(tmpdir(), "llmveto-tls-cli-"));
    const r = await runCli("tls", { stateDir: d });
    rmSync(d, { recursive: true, force: true });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("tls init");
  });
});
