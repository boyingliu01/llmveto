import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCa, inspectCa } from "../../../src/tls/ca.ts";

// @test REQ-V3-04
// @intent CA 生成与校验。
//
//         **CA 私钥泄露即可冒充任意 HTTPS 站点**——这是本功能最大的风险面。
//         三条硬要求（delphi 需求 R3 / 设计 D-02）：
//           ① 目录 0700、私钥 0600
//           ② 拒绝符号链接（防 TOCTOU 替换）
//           ③ openssl 缺失时明确报错，不静默降级

let dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tls-ca-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/**
 * Windows 上这些断言**无法成立**，不是代码坏了：
 *   - `mode` 位没有 POSIX 语义（`lstat().mode` 恒为 0666 左右，与 ACL 无关），
 *     0600/0700 断言与 `checkPerms` 的 bad_perms 分支在那边没有意义；
 *   - `symlinkSync` 需要开发者模式或管理员权限，否则直接 EPERM。
 * 这些用例在 Linux/macOS 上照常执行——跳过的是"该平台无法测量"，不是放宽检查。
 */
const WIN = process.platform === "win32";

describe("CA 生成（AC5）", () => {
  it("首次调用生成 ca.crt 与 ca.key", () => {
    const dir = tempDir();
    const r = ensureCa(dir);
    expect(r.status).toBe("ok");
    expect(statSync(join(dir, "ca.crt")).isFile()).toBe(true);
    expect(statSync(join(dir, "ca.key")).isFile()).toBe(true);
  });

  it.skipIf(WIN)("私钥权限 0600（组/其他不可读）", () => {
    const dir = tempDir();
    ensureCa(dir);
    const mode = statSync(join(dir, "ca.key")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it.skipIf(WIN)("目录权限 0700", () => {
    const dir = tempDir();
    const sub = join(dir, "tls");
    ensureCa(sub);
    expect(statSync(sub).mode & 0o777).toBe(0o700);
  });

  it("幂等：第二次调用复用已有 CA，不覆盖", () => {
    const dir = tempDir();
    const first = ensureCa(dir);
    const fingerprintOfFirst = first.status === "ok" ? first.fingerprint : "";
    const second = ensureCa(dir);
    expect(second.status).toBe("ok");
    if (second.status === "ok") expect(second.fingerprint).toBe(fingerprintOfFirst);
  });
});

describe("inspectCa（权限与符号链接检查）", () => {
  it("未生成 → absent", () => {
    expect(inspectCa(tempDir()).status).toBe("absent");
  });

  it("已生成且权限正确 → ok", () => {
    const dir = tempDir();
    ensureCa(dir);
    expect(inspectCa(dir).status).toBe("ok");
  });

  it.skipIf(WIN)("私钥权限过宽 → bad_perms（FAIL，不是跳过）", () => {
    const dir = tempDir();
    ensureCa(dir);
    const keyPath = join(dir, "ca.key");
    // 故意放宽权限
    require("node:fs").chmodSync(keyPath, 0o644);
    const r = inspectCa(dir);
    expect(r.status).toBe("bad_perms");
  });

  it.skipIf(WIN)("私钥是符号链接 → symlink（拒绝，防 TOCTOU 替换）", () => {
    const dir = tempDir();
    ensureCa(dir);
    const keyPath = join(dir, "ca.key");
    const realPath = join(dir, "real.key");
    // 移到外部再建符号链接指回来
    require("node:fs").renameSync(keyPath, realPath);
    symlinkSync(realPath, keyPath);
    expect(inspectCa(dir).status).toBe("symlink");
  });

  it("ca.crt 损坏（非 PEM）→ invalid", () => {
    const dir = tempDir();
    ensureCa(dir);
    writeFileSync(join(dir, "ca.crt"), "not a certificate", "utf8");
    expect(inspectCa(dir).status).toBe("invalid");
  });
});

describe("openssl 缺失（AC8）", () => {
  it("探测不到 openssl → status=openssl_missing（不是静默失败）", () => {
    const r = ensureCa(tempDir(), { opensslPath: "/nonexistent/openssl" });
    expect(r.status).toBe("openssl_missing");
  });

  it("同一输入下 ensureCa 与 inspectCa 的优先级有意不同：生成先判依赖，探测先判 CA", () => {
    const dir = tempDir();
    const opts = { opensslPath: "/nonexistent/openssl" };
    // ensureCa 要生成/复用 CA，openssl 缺失时无法完成，先报依赖缺失（带可行动作）
    expect(ensureCa(dir, opts).status).toBe("openssl_missing");
    // inspectCa/doctor 只读判定：CA 不存在先引导用户去生成，而不是先报依赖缺失
    expect(inspectCa(dir, opts).status).toBe("absent");
  });
});

describe("目录符号链接漏洞（2026-11-30 走查发现，已修）", () => {
  it.skipIf(WIN)("CA 目录本身是符号链接 → 拒绝，私钥不写进链接目标", () => {
    const d = tempDir();
    const attackerDir = join(d, "attacker");
    require("node:fs").mkdirSync(attackerDir);
    const tlsDir = join(d, "tls");
    symlinkSync(attackerDir, tlsDir);

    const r = ensureCa(tlsDir);
    expect(r.status).toBe("symlink");
    // 关键断言：私钥没有落入攻击者控制的目录
    expect(existsSync(join(attackerDir, "ca.key"))).toBe(false);
  });

  it.skipIf(WIN)("inspectCa 对目录符号链接也报 symlink", () => {
    const d = tempDir();
    const attackerDir = join(d, "attacker");
    require("node:fs").mkdirSync(attackerDir);
    const tlsDir = join(d, "tls");
    symlinkSync(attackerDir, tlsDir);
    expect(inspectCa(tlsDir).status).toBe("symlink");
  });
});
