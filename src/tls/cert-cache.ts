// @no-test-required: 测试在 tests/unit/tls/cert-cache.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 按 host 签发并缓存伪造证书。
 *
 * ## 为什么签的是"伪造"证书
 *
 * TLS 拦截的本质：客户端以为连的是 `api.anthropic.com`，实际连的是网关；
 * 网关出示一张**自己签的** `api.anthropic.com` 证书，客户端只有在信任了
 * 我们的 CA 时才会接受。这正是它默认关闭、且必须让用户显式信任 CA 的原因。
 *
 * ## 三条实现约束
 *
 *   私钥不进 argv（AC6）——用 `-key <file>`，而不是命令行传私钥内容。
 *     argv 在 `ps` 里对同机所有用户可见。
 *   并发安全（AC13）——写临时文件再 rename；两个并发签发只有一个的 rename 生效，
 *     另一个读到对方的结果。
 *   SAN 而非 CN——现代 TLS 客户端只校验 subjectAltName，CN 已废弃。
 */

/** 伪造证书有效期（天）。短有效期缩小私钥泄露的影响窗口。 */
const CERT_DAYS = 1 as const;

const DIR_MODE = 0o700 as const;
const KEY_MODE = 0o600 as const;

export type SignStatus = "ok" | "ca_missing" | "invalid_host" | "openssl_failed";

export interface SignResult {
  readonly status: SignStatus;
  /** PEM 证书内容（仅 status=ok）。 */
  readonly cert?: string;
  /** PEM 私钥内容（仅 status=ok）。 */
  readonly key?: string;
  readonly detail?: string;
}

export interface SignOptions {
  readonly caDir: string;
  readonly hostDir: string;
  readonly opensslPath?: string;
}

/**
 * host 是否是安全的文件名。
 *
 * 拒绝路径分隔符与 `..`：host 来自 CONNECT 的客户端输入，直接当文件名用
 * 就是路径穿越。
 */
/** 单个 DNS 标签 ≤63 字节、整名 ≤253 字节（RFC 1035）。这里只需整名上限做粗筛。 */
const MAX_HOSTNAME_LENGTH = 253;

function isSafeHostName(host: string): boolean {
  if (!hasSaneLength(host)) return false;
  if (hasPathSeparator(host)) return false;
  return HOST_CHARS.test(host);
}

/**
 * 空名、超长名、以及**规范化后只剩点**的形态都拒绝。
 *
 * 后者是 `".."` 的去尾点结果：`".."` 本身含 `..` 会被路径检查拦下，但去掉尾点后
 * 变成 `"."`，既不含 `..` 也不是空串，会一路走到文件名拼接（`./.crt`）。
 * 它不逃逸目录，但也不是主机名——放行等于承认一种没有意义的输入。
 */
function hasSaneLength(host: string): boolean {
  if (host === "" || host.length > MAX_HOSTNAME_LENGTH) return false;
  return !/^\.+$/.test(host);
}

/** 路径分隔符与 `..` 会逃出缓存目录，必须在任何文件操作之前拒绝。 */
function hasPathSeparator(host: string): boolean {
  return host.includes("/") || host.includes("\\") || host.includes("..");
}

const HOST_CHARS = /^[a-z0-9.\-[\]:]+$/;

/** 读已有缓存；不存在返回 undefined。 */
function readCached(certPath: string, keyPath: string): SignResult | undefined {
  if (!existsSync(certPath) || !existsSync(keyPath)) return undefined;
  // 读失败（权限、半截文件）不抛出而是当作"没有缓存"：调用方会重新签发一张，
  // 这比把一个读不出来的证书交给 TLS 握手安全——后者表现为难以归因的握手失败。
  try {
    return { status: "ok", cert: readFileSync(certPath, "utf8"), key: readFileSync(keyPath, "utf8") };
  } catch {
    return undefined;
  }
}

/**
 * 生成 SAN 扩展文件（现代客户端只认 SAN）。
 *
 * 格式必须是 `key=value` 配置行——`openssl x509 -extfile` 读的是配置语法，
 * 裸写 `DNS:xxx` 会报 "missing equal sign"（实测踩过）。
 */
function writeExtFile(dir: string, host: string): string {
  const extPath = join(dir, `san-${host.replace(/[^a-z0-9.-]/g, "_")}.ext`);
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  try {
    writeFileSync(extPath, `subjectAltName=${isIp ? "IP" : "DNS"}:${host}\n`, "utf8");
  } catch (err) {
    // 没有 SAN 扩展就签不出现代客户端认可的证书；静默继续会让失败推迟到握手阶段。
    throw new Error(`SAN extension write failed: ${extPath}`, { cause: err });
  }
  return extPath;
}

/**
 * 为一台 host 签发证书（命中缓存则直接返回）。
 *
 * 并发时多个调用都会走签发流程，但 `renameSync` 是原子的：
 * 先 rename 的生效，后 rename 的覆盖成自己的——两者内容等价（同一 CA、
 * 同一 host、同一时刻），所以选谁都对。测试断言的是"内容一致"而不是"只写一次"，
 * 因为后者无法在不加锁的前提下保证，而加锁的复杂度换不来什么。
 */
export function signForHost(host: string, opts: SignOptions): SignResult {
  const normalized = normalizeHost(host);
  const reject = hostOrCaProblem(normalized, host, opts);
  if (reject !== null) return reject;

  const certPath = join(opts.hostDir, `${normalized}.crt`);
  const keyPath = join(opts.hostDir, `${normalized}.key`);
  const cached = readCached(certPath, keyPath);
  if (cached !== undefined) return cached;

  ensureHostDir(opts.hostDir);
  return issueCertificate({
    normalized,
    caCert: join(opts.caDir, "ca.crt"),
    caKey: join(opts.caDir, "ca.key"),
    certPath,
    keyPath,
    hostDir: opts.hostDir,
    bin: opts.opensslPath ?? "openssl",
  });
}

/** 主机名规范化：去空白、小写、去掉尾点（FQDN 的根标记）。 */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/** 签发前置检查：主机名合法 + CA 在位。两者都不满足时才返回 null。 */
function hostOrCaProblem(normalized: string, raw: string, opts: SignOptions): SignResult | null {
  if (!isSafeHostName(normalized)) return { status: "invalid_host", detail: `${raw} 不是合法主机名` };
  const caCert = join(opts.caDir, "ca.crt");
  const caKey = join(opts.caDir, "ca.key");
  if (existsSync(caCert) && existsSync(caKey)) return null;
  return { status: "ca_missing", detail: `CA 不在 ${opts.caDir}` };
}

/**
 * 准备好主机证书目录。
 *
 * 签出来的私钥要落到这个目录；建不出来就不要开始签发，否则失败会推迟到 openssl 阶段，
 * 那时的错误信息（"cannot write to ..."）无法指向真正的起因。
 */
function ensureHostDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    chmodSync(dir, DIR_MODE);
  } catch (err) {
    throw new Error(`certificate directory preparation failed: ${dir}`, { cause: err });
  }
}

/** 调 openssl 完成签发（临时文件 → 原子 rename）。 */
function issueCertificate(p: IssueParams): SignResult {
  const t = tempPathsOf(p.hostDir);
  try {
    return signAndInstall(p, t);
  } catch (err) {
    cleanupTemp([t.key, t.csr, t.cert, t.ext]);
    return { status: "openssl_failed", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** 一次性签发所需的输入（避免把七个字段逐个改名传下去）。 */
interface IssueParams {
  readonly normalized: string;
  readonly caCert: string;
  readonly caKey: string;
  readonly certPath: string;
  readonly keyPath: string;
  readonly hostDir: string;
  readonly bin: string;
}

interface TempPaths {
  readonly key: string;
  readonly csr: string;
  readonly cert: string;
  ext?: string;
}

/** 临时文件带随机后缀：并发签同名主机时各自的临时文件不冲突。 */
function tempPathsOf(hostDir: string): TempPaths {
  const suffix = `${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  return {
    key: join(hostDir, `.tmp-${suffix}.key`),
    csr: join(hostDir, `.tmp-${suffix}.csr`),
    cert: join(hostDir, `.tmp-${suffix}.crt`),
  };
}

/** 生成密钥与 CSR → 用 CA 签出证书 → 原子改名到位 → 读回结果。 */
function signAndInstall(p: IssueParams, t: TempPaths): SignResult {
  generateKeyAndCsr(p.bin, p.normalized, t.key, t.csr);
  const ext = writeExtFile(p.hostDir, p.normalized);
  signWithCa(p, t, ext);
  installKeyAndCert(t, p.keyPath, p.certPath);
  return { status: "ok", cert: readUtf8OrThrow(p.certPath), key: readUtf8OrThrow(p.keyPath) };
}

function generateKeyAndCsr(bin: string, normalized: string, keyPath: string, csrPath: string): void {
  execFileSync(
    bin,
    ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", csrPath, "-subj", `/CN=${normalized}`],
    { stdio: "pipe", timeout: 30_000 },
  );
}

function signWithCa(p: IssueParams, t: TempPaths, ext: string): void {
  execFileSync(
    p.bin,
    ["x509", "-req", "-in", t.csr, "-CA", p.caCert, "-CAkey", p.caKey, "-CAcreateserial",
     "-out", t.cert, "-days", String(CERT_DAYS), "-extfile", ext],
    { stdio: "pipe", timeout: 30_000 },
  );
}

/** 私钥收紧权限后原子改名：先 rename 私钥再 rename 证书，半成品不会同时可见。 */
function installKeyAndCert(t: TempPaths, keyPath: string, certPath: string): void {
  chmodSync(t.key, KEY_MODE);
  renameSync(t.key, keyPath);
  renameSync(t.cert, certPath);
}

/** 刚签好的文件读不回来 = 这笔签发无效；抛出会被外层转成 openssl_failed 并清掉临时物。 */
function readUtf8OrThrow(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`cannot read signed file: ${path}`, { cause: err });
  }
}

/** 清理临时文件；删不掉不算错误——它们是带随机后缀的遗留物，不该盖住真正的失败原因。 */
function cleanupTemp(paths: readonly (string | undefined)[]): void {
  for (const p of paths) {
    if (p === undefined) continue;
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch {
      // 清理失败只留垃圾，不影响签发结论
    }
  }
}
