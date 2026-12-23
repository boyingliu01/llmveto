import { mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCa } from "../../../src/tls/ca.ts";
import { probeTlsState } from "../../../src/tls/state.ts";

// @test REQ-V3-05
// @intent TLS 拦截的 doctor 状态机。
//
//         **这是推广时最重要的一块**：用户开了开关却不知道是否生效，
//         是最危险的"以为在保护"状态。
//
//         强制遵循（设计 D-04）：**无法判定 = FAIL**，不是 PASS。
//         宁可误报一次让用户确认，也不要给出看起来正常的绿灯。

let dirs: string[] = [];
function setup(): string {
  const d = mkdtempSync(join(tmpdir(), "tls-state-"));
  dirs.push(d);
  return join(d, "tls");
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** 断言 CA 生成成功；失败时带上 ensureCa 的状态与 detail，避免后续断言只剩误导性的 ca_missing。 */
function makeCa(d: string): void {
  const r = ensureCa(d);
  expect(r.status, `CA 生成失败：${r.status}${r.detail === undefined ? "" : `（${r.detail}）`}`).toBe("ok");
}

const base = { allowlist: ["api.example.com"] as readonly string[] };

/**
 * Windows 没有 POSIX 权限位：`lstat().mode` 恒为 0666 左右，与 ACL 无关。
 * `checkPerms` 在那边如实跳过（见 src/tls/ca.ts），所以"权限过宽 → ca_bad_perms"
 * 这条断言在 Windows 上**测不到**——跳过的是不可测量的平台，不是放宽结论。
 */
const WIN = process.platform === "win32";

describe("未启用（SKIP）", () => {
  it("开关关闭 → not_enabled", () => {
    const r = probeTlsState({ ...base, enabled: false, caDir: setup(), env: {} });
    expect(r.status).toBe("not_enabled");
    expect(r.severity).toBe("skip");
  });

  it("开关开但白名单空 → not_configured", () => {
    const r = probeTlsState({ enabled: true, allowlist: [], caDir: setup(), env: {} });
    expect(r.status).toBe("not_configured");
    expect(r.severity).toBe("skip");
  });

  it("CA 不存在时优先报 ca_missing（先告诉用户去生成，而不是先报依赖缺失）", () => {
    const r = probeTlsState({ ...base, enabled: true, caDir: setup(), env: {}, opensslPath: "/nope/openssl" });
    expect(r.status).toBe("ca_missing");
    expect(r.severity).toBe("skip");
  });

  it("CA 已存在但 openssl 缺失 → openssl_missing（SKIP，带原因）", () => {
    const d = setup();
    makeCa(d);
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: {}, opensslPath: "/nope/openssl" });
    expect(r.status).toBe("openssl_missing");
    expect(r.severity).toBe("skip");
  });

  it("CA 未生成 → ca_missing（SKIP + 引导命令）", () => {
    const r = probeTlsState({ ...base, enabled: true, caDir: setup(), env: {} });
    expect(r.status).toBe("ca_missing");
    expect(r.severity).toBe("skip");
    expect(r.detail).toContain("llmveto tls init");
  });
});

describe("CA 有问题（FAIL）", () => {
  it.skipIf(WIN)("权限过宽 → ca_bad_perms FAIL（安全风险，不是跳过）", () => {
    const d = setup();
    makeCa(d);
    chmodSync(join(d, "ca.key"), 0o644);
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: {} });
    expect(r.status).toBe("ca_bad_perms");
    expect(r.severity).toBe("fail");
  });
});

describe("信任状态（关键：无法判定必须 FAIL）", () => {
  it("NODE_EXTRA_CA_CERTS 未设置 → trust_unknown FAIL（不是 PASS）", () => {
    const d = setup();
    makeCa(d);
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: {} });
    expect(r.status).toBe("trust_unknown");
    expect(r.severity).toBe("fail");
  });

  it("NODE_EXTRA_CA_CERTS 指向别的文件 → not_trusted FAIL", () => {
    const d = setup();
    makeCa(d);
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: { NODE_EXTRA_CA_CERTS: "/some/other.pem" } });
    expect(r.status).toBe("not_trusted");
    expect(r.severity).toBe("fail");
  });

  it("NODE_EXTRA_CA_CERTS 精确指向我们的 CA → active PASS", () => {
    const d = setup();
    makeCa(d);
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: { NODE_EXTRA_CA_CERTS: join(d, "ca.crt") } });
    expect(r.status).toBe("active");
    expect(r.severity).toBe("pass");
  });

  it("指向上级目录/软路径也要能匹配（用 realpath 比较）", () => {
    const d = setup();
    makeCa(d);
    // 带冗余路径段的等价写法
    const envPath = join(d, ".", "ca.crt");
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: { NODE_EXTRA_CA_CERTS: envPath } });
    expect(r.status).toBe("active");
  });
});

describe("诊断信息（D-04a：禁止静默）", () => {
  it("trust_unknown 给出期望值与实际值", () => {
    const d = setup();
    makeCa(d);
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: {} });
    expect(r.detail).toContain("NODE_EXTRA_CA_CERTS");
    expect(r.detail).toContain("未设置");
  });

  it("not_trusted 给出实际指向", () => {
    const d = setup();
    makeCa(d);
    const r = probeTlsState({ ...base, enabled: true, caDir: d, env: { NODE_EXTRA_CA_CERTS: "/wrong.pem" } });
    expect(r.detail).toContain("/wrong.pem");
  });

  it("每个非 active 状态都有 detail（不允许空说明）", () => {
    const d = setup();
    makeCa(d);
    for (const env of [{}, { NODE_EXTRA_CA_CERTS: "/x" }]) {
      const r = probeTlsState({ ...base, enabled: true, caDir: d, env });
      expect(r.detail.length).toBeGreaterThan(0);
    }
  });
});

describe("fail-closed：非 active 不监听（设计 D-04）", () => {
  it("只有 active 才 shouldListen", () => {
    const d = setup();
    makeCa(d);
    const active = probeTlsState({ ...base, enabled: true, caDir: d, env: { NODE_EXTRA_CA_CERTS: join(d, "ca.crt") } });
    expect(active.shouldListen).toBe(true);

    const unknown = probeTlsState({ ...base, enabled: true, caDir: d, env: {} });
    expect(unknown.shouldListen).toBe(false);
  });
});
