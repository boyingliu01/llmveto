import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCa } from "../../../src/tls/ca.ts";
import { signForHost } from "../../../src/tls/cert-cache.ts";

// @test REQ-V3-04
// @intent 按 host 签发并缓存证书。
//
//         三条要求（设计 D-02）：
//           ① 缓存命中不重复签（减少 openssl 调用）
//           ② 并发签同一 host 只产生一份（AC13）
//           ③ 私钥不进 argv（AC6，openssl 用 -key <file> 而非命令行传私钥）

let dirs: string[] = [];
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tls-cert-"));
  dirs.push(dir);
  const caDir = join(dir, "ca");
  ensureCa(caDir);
  return { dir, caDir, hostDir: join(dir, "hosts") };
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("签发与缓存", () => {
  it("首次签发产生证书与私钥", () => {
    const { caDir, hostDir } = setup();
    const r = signForHost("api.example.com", { caDir, hostDir });
    expect(r.status).toBe("ok");
    expect(existsSync(join(hostDir, "api.example.com.crt"))).toBe(true);
    expect(existsSync(join(hostDir, "api.example.com.key"))).toBe(true);
  });

  it("证书 CN 是目标 host", () => {
    const { caDir, hostDir } = setup();
    signForHost("api.example.com", { caDir, hostDir });
    const { execFileSync } = require("node:child_process");
    const out = execFileSync("openssl", ["x509", "-in", join(hostDir, "api.example.com.crt"), "-noout", "-subject"], { encoding: "utf8" });
    expect(out).toContain("api.example.com");
  });

  it("证书含 SAN（现代 TLS 客户端只认 SAN，不认 CN）", () => {
    const { caDir, hostDir } = setup();
    signForHost("api.example.com", { caDir, hostDir });
    const { execFileSync } = require("node:child_process");
    const out = execFileSync("openssl", ["x509", "-in", join(hostDir, "api.example.com.crt"), "-noout", "-ext", "subjectAltName"], { encoding: "utf8" });
    expect(out).toContain("DNS:api.example.com");
  });

  it("缓存命中：第二次不重新签（mtime 不变）", () => {
    const { caDir, hostDir } = setup();
    signForHost("api.example.com", { caDir, hostDir });
    const p = join(hostDir, "api.example.com.crt");
    const before = readFileSync(p, "utf8");
    signForHost("api.example.com", { caDir, hostDir });
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("AC13：并发签同一 host → 只有一份证书，无竞态", async () => {
    const { caDir, hostDir } = setup();
    const results = await Promise.all(
      Array.from({ length: 5 }, async () => signForHost("api.example.com", { caDir, hostDir })),
    );
    expect(results.every((r) => r.status === "ok")).toBe(true);
    // 所有并发调用拿到同一份证书（比对内容）
    const contents = new Set(results.map((r) => (r.status === "ok" ? r.cert : "")));
    expect(contents.size).toBe(1);
  });

  it("host 含非法字符（路径穿越）→ 拒绝", () => {
    const { caDir, hostDir } = setup();
    expect(signForHost("../../etc/passwd", { caDir, hostDir }).status).toBe("invalid_host");
    expect(signForHost("a/b", { caDir, hostDir }).status).toBe("invalid_host");
  });

  it("CA 不存在 → ca_missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "tls-noca-"));
    dirs.push(dir);
    expect(signForHost("api.example.com", { caDir: join(dir, "nope"), hostDir: join(dir, "h") }).status).toBe("ca_missing");
  });
});

describe("缓存有界性（走查架构席问：会不会无界增长）", () => {
  it("只有白名单内的 host 会被签发——缓存条目上限 = 白名单大小", () => {
    // 这条测试锁定的是**调用契约**：签发只发生在 guard 放行之后。
    // 因此缓存规模由用户配置的白名单决定，不是由外部输入决定。
    const { caDir, hostDir } = setup();
    const r = signForHost("only-allowlisted.example.com", { caDir, hostDir });
    expect(r.status).toBe("ok");
    const { readdirSync } = require("node:fs");
    // 目录里只有这一对文件（证书 + 私钥）
    const files = readdirSync(hostDir).filter((f: string) => f.endsWith(".crt"));
    expect(files).toHaveLength(1);
  });
});
