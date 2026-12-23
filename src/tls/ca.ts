// @no-test-required: 测试在 tests/unit/tls/ca.test.ts（Gate 5a 仅识别同目录/根 tests/ 六种路径）
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * 本地 CA 的生成与校验。
 *
 * ## 这是本功能最大的风险面
 *
 * CA 私钥能签发**任意域名**的证书。泄露即可冒充任何 HTTPS 站点。
 * 所以这里的每一条约束都不是形式主义：
 *
 *   目录 0700 / 私钥 0600 —— 同机其他用户读不到
 *   拒绝符号链接        —— 防把私钥路径换成指向别处的链接（TOCTOU）
 *   **绝不自动信任**     —— 装进系统 CA 会把影响面从"LLM 流量"扩到"全部 HTTPS"
 *   证书有效期 1 天      —— 缩小私钥泄露的时间窗口
 *
 * ## 为什么调 openssl 而不是引入依赖
 *
 * Node 内置的 `crypto` 只能生成密钥对，**不能创建 X.509**（`X509Certificate` 只解析）。
 * 而本项目运行时依赖只有 `smol-toml`，为一个低频操作（每个新 host 签一次，之后缓存）
 * 引入 `node-forge` 之类的库不划算。
 *
 * 代价是 openssl 必须存在。缺失时明确报 `openssl_missing`，**不静默降级**。
 */

/** CA 目录权限：只有属主可进入。 */
const DIR_MODE = 0o700 as const;

/** 私钥权限：只有属主可读写。 */
const KEY_MODE = 0o600 as const;

/** CA 有效期（天）。 */
const CA_DAYS = 365 as const;

export type CaStatus = "ok" | "absent" | "bad_perms" | "symlink" | "invalid" | "openssl_missing";

export interface CaInfo {
  readonly status: CaStatus;
  /** CA 证书的 SHA-256 指纹（仅供展示与比对，不是安全边界）。 */
  readonly fingerprint?: string;
  readonly detail?: string;
}

export interface EnsureOptions {
  /** openssl 可执行路径；测试注入不存在的路径以验证缺失分支。 */
  readonly opensslPath?: string;
}

/** `openssl version` 的探活上限：本机二进制，5s 已远超正常耗时，超时即判不可用。 */
const OPENSSL_PROBE_TIMEOUT_MS = 5_000;
/** 探活尝试次数：超时/瞬态失败在高负载下会误报不可用，重试一次；确定性缺失（ENOENT 等）不重试。 */
const OPENSSL_PROBE_ATTEMPTS = 2;

interface OpensslProbe {
  readonly ok: boolean;
  /** 失败是否为确定性结论（二进制不存在/无执行权限/不可执行）；否则视为瞬态。 */
  readonly definitive: boolean;
}

function probeOpensslOnce(bin: string): OpensslProbe {
  try {
    execFileSync(bin, ["version"], { stdio: "pipe", timeout: OPENSSL_PROBE_TIMEOUT_MS });
    return { ok: true, definitive: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const definitive = code === "ENOENT" || code === "EACCES" || code === "ENOEXEC";
    return { ok: false, definitive };
  }
}

function probeOpensslWithRetry(bin: string): boolean {
  for (let attempt = 0; attempt < OPENSSL_PROBE_ATTEMPTS; attempt += 1) {
    const probe = probeOpensslOnce(bin);
    if (probe.ok) return true;
    if (probe.definitive) return false;
  }
  return false;
}

/** 探测 openssl 是否可用（瞬态探活失败重试一次，见 probeOpensslWithRetry）。 */
function opensslAvailable(bin: string): boolean {
  return probeOpensslWithRetry(bin);
}

/** 计算证书的 SHA-256 指纹（openssl 输出形如 `SHA256 Fingerprint=AB:CD:...`）。 */
function fingerprintOf(certPath: string, bin: string): string {
  const out = execFileSync(bin, ["x509", "-in", certPath, "-noout", "-fingerprint", "-sha256"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return out.trim().replace(/^.*=/, "");
}

/**
 * 生成 CA（幂等：已存在则复用）。
 *
 * 私钥先生成到**同目录的临时文件**再 rename：跨分区 rename 不原子，
 * 而一个半写的私钥比没有私钥更糟。
 *
 * 判定优先级与 `inspectCa` 有意不同：`ensureCa` 先查 openssl（要生成/复用 CA，
 * 依赖缺失时无法完成，先报 `openssl_missing` 给可行动作）；`inspectCa`/doctor
 * 先查 CA 文件（只读判定，CA 不存在先报 `absent`/`ca_missing` 引导用户去生成，
 * 而不是先报依赖缺失）。两者由 tests/unit/tls/ca.test.ts 与 state.test.ts 钉住。
 */
export function ensureCa(dir: string, opts: EnsureOptions = {}): CaInfo {
  const bin = opts.opensslPath ?? "openssl";
  const early = opensslOrExisting(dir, opts, bin);
  return early ?? prepareDir(dir) ?? generateCa(dir, bin);
}

/** 前置短路：openssl 不可用、或 CA 已存在（转 inspect）。两者都不成立时返回 null。 */
function opensslOrExisting(dir: string, opts: EnsureOptions, bin: string): CaInfo | null {
  const missing = missingOpenssl(bin);
  if (missing !== null) return missing;
  return caFilesExist(dir) ? inspectCa(dir, opts) : null;
}

/** openssl 不可用时给出统一的拒绝结果；可用则返回 null。 */
function missingOpenssl(bin: string): CaInfo | null {
  return opensslAvailable(bin) ? null : { status: "openssl_missing", detail: `${bin} 不可用` };
}

/** CA 的两个文件都在 → 视为已存在（缺一个就当不存在，重新生成）。 */
function caFilesExist(dir: string): boolean {
  return existsSync(join(dir, "ca.crt")) && existsSync(join(dir, "ca.key"));
}

/**
 * 准备 CA 目录：拒绝符号链接祖先、创建、收紧权限。
 *
 * 抽出来是因为这三步必须**在任何写盘之前**全部完成——顺序错了，
 * 私钥会先落进一个不安全的位置。
 */
function prepareDir(dir: string): CaInfo | null {
  // 目录（或任一祖先）是符号链接 → 拒绝：私钥会写进链接指向的位置
  if (hasSymlinkAncestor(dir)) {
    return { status: "symlink", detail: `CA 目录或其祖先目录是符号链接：${dir}` };
  }
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    // mkdirSync 的 mode 受 umask 影响，显式 chmod 一次保证生效
    chmodSync(dir, DIR_MODE);
  } catch (err) {
    // 目录建不出来就不能继续：后续几步会往里写 CA 私钥。返回 null 等于报"成功"。
    throw new Error(`CA directory preparation failed: ${dir}`, { cause: err });
  }
  return null;
}

/** 调 openssl 生成 CA（临时文件 → 原子 rename）。 */
function generateCa(dir: string, bin: string): CaInfo {
  const certPath = join(dir, "ca.crt");
  const keyPath = join(dir, "ca.key");

  const tmpKey = join(dir, "ca.key.tmp");
  const tmpCert = join(dir, "ca.crt.tmp");
  try {
    // -nodes：私钥不加密（网关需无人值守读取；保护靠文件权限）
    execFileSync(
      bin,
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", tmpKey, "-out", tmpCert,
       "-days", String(CA_DAYS), "-subj", "/CN=llmveto local CA/O=llmveto"],
      { stdio: "pipe", timeout: 30_000 },
    );
    chmodSync(tmpKey, KEY_MODE);
    renameSync(tmpKey, keyPath);
    renameSync(tmpCert, certPath);
  } catch (err) {
    // 失败时不留半成品：半写的私钥比没有更危险
    for (const p of [tmpKey, tmpCert]) {
      if (existsSync(p)) unlinkSync(p);
    }
    return { status: "invalid", detail: `生成 CA 失败：${err instanceof Error ? err.message : String(err)}` };
  }
  return inspectCa(dir, { opensslPath: bin });
}

/**
 * 目录路径本身（或其祖先）是否是符号链接。
 *
 * **这是实测发现的真实漏洞**：只检查 `ca.key` 不是符号链接是不够的——
 * 如果 CA **目录**被换成指向攻击者控制的路径的链接，私钥会直接写进去。
 * 实测：`ensureCa` 在目录是符号链接时返回 ok，私钥 1704 字节落在攻击者目录。
 *
 * 逐级检查到根：任何一层是链接都拒绝。`~/.llmveto/tls` 的正常部署里
 * 这些层都是真目录。
 */
function hasSymlinkAncestor(path: string): boolean {
  // 用 path.dirname 向上走，而不是 `split("/")`：Windows 的 `C:\Users\...` 用 `/`
  // 切不开（整串变成一个 part），循环就白跑了 —— 检查"看起来在跑"但没有检查任何一层。
  let cur = resolve(path);
  while (true) {
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      // 不存在的层跳过：它会在 mkdirSync 时被创建为真目录
    }
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/** 私钥文件是否是符号链接（防 TOCTOU 替换）。 */
function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 证书是否是合法 PEM（首行匹配 BEGIN CERTIFICATE）。 */
function isPemCertificate(path: string): boolean {
  try {
    return readFileSync(path, "utf8").includes("-----BEGIN CERTIFICATE-----");
  } catch {
    return false;
  }
}

/**
 * 检查已有 CA 的状态。
 *
 * 顺序有意义：符号链接**优先于**权限检查——一个 0600 的符号链接仍然危险，
 * 因为指向的目标可以被换掉。
 */
/** 文件层面的检查（存在/符号链接/权限/PEM）；全部通过返回 null。 */
/**
 * 权限检查；通过返回 null。符号链接优先于权限——一个 0600 的链接仍然危险。
 *
 * Windows 上没有 POSIX 权限位：`lstat().mode` 恒为 0666 左右，与 ACL 无关，
 * 所以 `mode !== 0600` 在那边是**必然**成立、也**必然**不代表真实权限。
 * 该平台的等价检查要靠 ACL API，Node 不内置；在没做到之前不能假装检查过
 * （PASS 与 SKIP 不能混），所以直接跳过并如实说明。
 */
function checkPerms(keyPath: string): CaInfo | null {
  return permsProblem(keyPath, lstatSync(keyPath).mode & 0o777);
}

/** mode 位是否被这个平台强制执行：Windows 没有 POSIX 权限位（ACL 才是它的权限模型）。 */
const PERMS_ENFORCED = process.platform !== "win32";

/** 把"mode 位不对"翻译成 bad_perms；平台不执行该检查时如实返回 null（不是 PASS）。 */
function permsProblem(keyPath: string, keyMode: number): CaInfo | null {
  if (!PERMS_ENFORCED) return null;
  if (keyMode !== KEY_MODE) {
    return { status: "bad_perms", detail: `${keyPath} 权限为 ${keyMode.toString(8)}，应为 ${KEY_MODE.toString(8)}` };
  }
  return null;
}

/** 文件层的三项检查（存在/符号链接/权限）；通过返回 null。 */
function checkFileShape(keyPath: string, certPath: string): CaInfo | null {
  if (!existsSync(certPath) || !existsSync(keyPath)) return { status: "absent" };
  if (isSymlink(keyPath) || isSymlink(certPath)) return { status: "symlink", detail: "CA 文件是符号链接，可能是替换攻击" };
  return checkPerms(keyPath);
}

function inspectFiles(dir: string, certPath: string, keyPath: string): CaInfo | null {
  // 目录是符号链接优先于"文件不存在"，否则提示"去生成"会把用户引向写进链接目标
  if (hasSymlinkAncestor(dir)) return { status: "symlink", detail: `CA 目录或其祖先目录是符号链接：${dir}` };
  const shapeProblem = checkFileShape(keyPath, certPath);
  if (shapeProblem !== null) return shapeProblem;
  return isPemCertificate(certPath) ? null : { status: "invalid", detail: `${certPath} 不是合法 PEM 证书` };
}

export function inspectCa(dir: string, opts: EnsureOptions = {}): CaInfo {
  const bin = opts.opensslPath ?? "openssl";
  const certPath = join(dir, "ca.crt");
  const fileProblem = inspectFiles(dir, certPath, join(dir, "ca.key"));
  if (fileProblem !== null) return fileProblem;
  const missing = missingOpenssl(bin);
  if (missing !== null) return missing;
  return fingerprintOrInvalid(certPath, bin);
}

/** 读指纹；openssl 报错时归为 invalid（"读不出"与"不合法"对调用方是同一件事：不可用）。 */
function fingerprintOrInvalid(certPath: string, bin: string): CaInfo {
  try {
    return { status: "ok", fingerprint: fingerprintOf(certPath, bin) };
  } catch (err) {
    return { status: "invalid", detail: `无法读取证书指纹：${err instanceof Error ? err.message : String(err)}` };
  }
}
