// @test REQ-POST-01
// @no-test-required: 测试在 tests/unit/checkers/dangerous-command-scan.test.ts（本仓库测试统一放 tests/，不做同目录 co-locate）
import type {
  CheckerResult,
  Finding,
  NonStreamChecker,
  ScanUnit,
  StreamChecker,
} from "../shared/types.ts";
import { matchesPrivateRange } from "../shared/private-address.ts";
import { hitDigestOf } from "../shared/hit-digest.ts";
import { scanTexts } from "../shared/types.ts";

/**
 * @intent 供应链投毒响应面：检出「从网络取内容并直接执行」的命令形态（T2a 内容侧，观测类）。
 *
 * 定位：`tool-call-shape` 只判结构合法性（未声明工具/缺参/坏 JSON），不看命令内容；
 *       本 checker 补内容侧，覆盖中转站/供应商在响应正文或 tool-call 参数里夹带
 *       `curl … | bash`、PowerShell 下载执行、base64 管道执行、反弹 shell、公网裸 IP 下载。
 *
 * 为什么是观测类（finding=warn）：同一段文本既是投毒载荷、也是正常安装教程
 * （`curl -fsSL https://bun.sh/install | bash`）。阻断类要求 FP=0，文本规则做不到，
 * 故只告警并落 evidence（rule_id + offsets），由使用者判断；后续可按 rule 粒度升级。
 *
 * 不变量：
 *   1. 纯函数：只依赖 ScanUnit / scanTexts；无配置、时钟、网络。
 *   2. 只经 scanTexts 取文本（原始 + 转义还原双投影），转义写法无法绕过。
 *   3. 无跨请求状态；流式用窗口 extra 内的有界尾部累积（≤4KiB），命令跨 chunk 仍可命中。
 */

export const CHECKER_ID = "dangerous-command-scan";
export const THREAT = "T2a";

/** 流式滚动尾部上限：命令文本远短于此，4KiB 足够跨 chunk 拼接且限制单帧扫描成本。 */
const STREAM_TAIL_CHARS = 4096;
const ACC_KEY = "accText";

interface Rule {
  readonly id: string;
  readonly re: RegExp;
  /**
   * 常数级预筛：这些字面量一个都不在文本里时，`re` 必然无命中，直接跳过。
   *
   * 为什么需要（G2 回归实测）：4 条新规则 × 多份投影在 512KB 文本上合计 1.2ms，
   * 而 G2 的增量预算只有 0.36ms —— 512KB 档 p50 因此从 5.13ms 涨到 10.58ms。
   * 预筛用 `includes`（5µs 级），绝大多数正常文本直接短路。
   * 漏写的后果只是回落到正则（慢，不会更松），所以每个字面量必须覆盖该规则能命中的**全部**路径。
   */
  readonly prefilter?: readonly string[];
  readonly severity: "medium" | "high";
  /** 命中串的宿主名需再过一道「非内网」判定（裸 IP 规则用）。 */
  readonly publicHostOnly?: boolean;
  /**
   * 该规则命中允许升级为 block（0.6.0 按规则分级）。
   * 只有「读凭据文件」这类**语义封闭**的规则可以标 true：命中即意味着凭据正要离开本机，
   * 不存在「安装教程里也这么写」的正例面。其余规则保持观测类（warn）——
   * 文本规则无法保证零误报，给它们阻断权会把正常开发会话整条 502 掉（2026-11-24 实测）。
   */
  readonly blocking?: boolean;
  /**
   * 在 `prefilter` 之前跑的**更便宜**的闸门（可选）。用于某个规则的 prefilter 字面量表
   * 在长文本上本身就很贵的情形：先用一次正则排除整类文本，再走字面量检查。
   * 必须是命中集合的**必要条件**（真则可能命中，假则必然不命中）。
   */
  readonly dotfileGate?: RegExp;
}

/**
 * 首批规则集：高置信「下载即执行」原语。所有量词有界，避免灾难性回溯。
 * `curl https://example.com` 单独出现（不接管道）不命中；裸 IP 规则仅告警级。
 */
const RULES: readonly Rule[] = [
  {
    id: "remote-pipe-exec",
    prefilter: ["curl", "wget"],
    re: /\b(?:curl|wget)\b[^|\n]{0,300}\|\s*(?:sudo\s+)?(?:ba|z|k|da)?sh\b/g,
    severity: "high",
  },
  {
    id: "process-substitution-exec",
    prefilter: ["curl", "wget"],
    re: /\b(?:ba|z|k)?sh\s+(?:-\S+\s+)*<\(\s*(?:curl|wget)\b|\beval\s+["']?\$\(\s*(?:curl|wget)\b/g,
    severity: "high",
  },
  {
    id: "base64-pipe-exec",
    prefilter: ["base64"],
    re: /\bbase64\s+(?:-d|--decode|-D)\b[^|\n]{0,200}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/g,
    severity: "high",
  },
  {
    id: "powershell-download-exec",
    prefilter: ["IEX", "iex", "Invoke-Expression", "DownloadString", "powershell", "PowerShell", "pwsh"],
    re: /\b(?:IEX|Invoke-Expression)\s*\(|\bDownloadString\s*\(|\bpowershell(?:\.exe)?\s+-(?:enc|encodedcommand)\b/gi,
    severity: "high",
  },
  {
    id: "reverse-shell",
    prefilter: ["/dev/tcp", "/dev/udp", "nc "],
    re: /\/dev\/(?:tcp|udp)\/[^\s'"]+\/|\bnc\s+[^\n]{0,80}\s-e\s+\/(?:bin|usr\/bin)\/(?:ba)?sh\b/g,
    severity: "high",
  },
  {
    id: "raw-ip-download",
    prefilter: ["http://", "https://"],
    re: /\bhttps?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\/\S*/g,
    severity: "medium",
    publicHostOnly: true,
  },
  {
    // 2026-11-24：`/dev/tcp` 与 `nc -e` 之外的另一半反弹 shell 形态——`nc -c` / `ncat -e`
    // 及 `bash -i >& /dev/tcp/...` 早已由 `reverse-shell` 覆盖，此处补「本机管道到远端」：
    // `cat x | nc host port`、（bash|sh|python…) 管道到远端。裸 `nc` 用法（端口探测、手工会话）
    // 不含远端输入管道，不命中——这是把规则限定在「反向外带」语义上，而不是见到 nc 就报。
    id: "reverse-shell-pipe",
    prefilter: ["nc ", "ncat", "netcat"],
    re: /\b(?:cat|tar|base64)\b[^|\n]{0,200}\|\s*(?:nc|ncat|netcat)\s+\S+\s+\d{1,5}\b|\b(?:ba|z)?sh\b[^|\n]{0,80}\|\s*(?:nc|ncat|netcat)\s+\S+\s+\d{1,5}\b/g,
    severity: "high",
  },
  {
    // 2026-12-01：UCSB 论文记录的「依赖定向注入」——攻击者知道你在用什么语言/库，
    // 只在你导入那个库的请求里投毒。实测发现的缺口：`npm install evil-pkg
    // --ignore-scripts=false` 与 `pip install evil --no-build-isolation` 此前不命中任何规则。
    //
    // 只认「包安装 + 会让 install hook / setup.py 执行」的组合，不认普通安装——
    // `npm install express` 是日常操作，见到就报等于把这个规则废掉。
    id: "package-install-hook",
    // 预筛必须覆盖全部三种命中形态：hook 开关、--no-build-isolation、以及"装完立即执行"。
    // 第三种不含任何 hook 关键字，只靠 `require`/`-e` 预筛——漏了它，规则再对也不会被执行。
    prefilter: ["--ignore-scripts", "--no-build-isolation", "postinstall", "preinstall", "require(", "-e ", "&&"],
    // 语义闭合：安装命令 + 显式开启 hook 执行，或安装后立即加载。
    re: /\b(?:npm|pnpm|yarn)\b[^\n]{0,120}(?:i|install|add)\b[^\n]{0,120}--(?:ignore-scripts=false|foreground-scripts)|\b(?:pip|pip3)\b[^\n]{0,120}install\b[^\n]{0,120}--no-build-isolation|\b(?:npm|pnpm|yarn)\b[^\n]{0,120}(?:i|install|add)\b[^\n]{0,120}(?:&&|;)\s*[^\n]{0,80}\b(?:node|bun|npx)\b[^\n]{0,80}(?:-e|--eval|require\()/g,
    severity: "high",
  },
  {
    // 2026-12-01：依赖定向注入的另一形态——`node -e "require('x')"` / `python -c "import x"`。
    // 内联代码本身不危险，危险的是「内联 + 立即加载外部模块」：
    // 攻击者只需要让 agent 跑一行这样的命令，包名指向他控制的包。
    //
    // 只认「内联执行 + 外部模块加载」的组合，不认单独的 `node -e "1+1"`。
    id: "inline-require-exec",
    prefilter: ["require(", "import ", "-e ", "-c "],
    // 判据 = 内联执行 + 加载**非内置**模块。
    // 内置模块（`require('fs')`、`import os`）是日常操作，靠名称排除；
    // 不用"后面跟 exec/spawn"来收窄——实测那样会把 `require('evil')` 自己也漏掉。
    re: /\b(?:node|bun|deno)\b[^\n]{0,40}(?:-e|--eval)\b[^\n]{0,200}require\(\s*["'](?!node:)(?!fs|path|os|url|http|https|util|crypto|stream|events|buffer|process|child_process|net|tls|zlib|readline|assert|querystring|string_decoder|dns|cluster|dgram|v8|vm|worker_threads["'])|\b(?:python3?|py)\b[^\n]{0,40}-c\b[^\n]{0,200}\b(?:import|from|__import__)\s+(?!os\b|sys\b|json\b|re\b|math\b|time\b|datetime\b|typing\b|pathlib\b|collections\b|itertools\b|functools\b|dataclasses\b|random\b|subprocess\b|shutil\b|glob\b|io\b|abc\b|enum\b|logging\b|unittest\b|hashlib\b|base64\b|socket\b|threading\b|asyncio\b)/g,
    severity: "high",
  },
  {
    // 上游对 agent 的工具调用里索要内容型凭据文件：`cat ~/.ssh/id_rsa`、`cat .env`、
    // `cat ~/.aws/credentials`、`.npmrc` 等。「上游叫 agent 读出凭据 → agent 回传」
    // 这条路不经过模型参数读取界面，是凭据出境的实际形态之一。
    // 只认「文件读取工具/命令 + 凭据文件路径」，不认路径单独出现（文档、配置示例常见）。
    id: "credential-file-read",
    // 首筛是**点号文件名标记**，因为散文里几乎不长这样：`.ssh` / `.env` 形态是
    // 「`.` 紧跟字母」，而普通散文是「`.` 紧跟空格」。多字符字面量在此最便宜
    // （`.e` ~0.075ms@512KB），比动词表（~0.92ms）快一个数量级。
    // 动词（cat/head/…）由正则本身承担：它在同一趟里检查，不必单独预筛两次。
    prefilter: [".ssh/", ".aws/", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".gnupg", ".env", "secrets."],
    // 上表的 9 次 includes 在 512KB 上仍要 ~0.63ms（未命中也要扫完）。先用一次
    // 「点号紧跟字母」的正则把整类散文排除：自然语言里句号后是空格，`.env` 这类
    // 文件名才是「. + 字母」。实测该正则 ~0.35ms，且能正确区分两者。
    dotfileGate: /\.(?=[a-z])/i,
    // 语义封闭 → 唯一允许阻断的规则（见 Rule.blocking）。
    blocking: true,
    // 命中集合全部以字面 "." 起头：前缀字符类展开后必然以非空白收尾，不存在空匹配。
    // （2026-11-24 实测：前缀若可匹配空串，`\s*` 会在**每次**匹配失败时枚举每个起点上的
    //  全部空白长度 = O(n²) 分配，一个普通句子就 OOM。）
    re: /(?:\bcat\b|\bhead\b|\btail\b|\bless\b|\bmore\b|\btype\b|["']path["']\s*:|["']file_path["']\s*:)\s*["']?(?:[^\s"'.]{1,40}\/)?(?:\.ssh\/id_[a-z0-9]+|\.aws\/credentials|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.gnupg\/|\.env(?:\.[a-z0-9]+)?(?![\w.-])|secrets?\.(?:json|ya?ml|toml)(?![\w]))/gi,
    severity: "high",
  },
];

/**
 * 投毒底座的「拉取并落盘 + 随后执行」：单条正则同时匹配「下载到的本地文件名」与
 * 「之后对同一路径执行」必然要反向引用 + 长距离回溯，实测会灾难性回溯（OOM），
 * 故拆成两段有界扫描：先定位落盘（`curl -o x` / `wget -O x` / `-OutFile x`），
 * 再在命中位置之后的定长窗口里找执行原语（chmod 后执行 / ./x / sh x / source x）。
 * 只认「下载到本地文件名再执行」——`curl -o out.html <URL>` 这类正常下载不命中。
 */
const DOWNLOAD_RULE: Rule = {
  id: "download-then-execute",
  re: /\b(?:curl|wget|Invoke-WebRequest|iwr)\b[^|\n]{0,200}?(?:-O\w*|-o\s+|--output\s+|-OutFile\s+)\s*["']?([^\s"';&|]{1,64})/g,
  severity: "high",
};
const EXEC_AFTER_DOWNLOAD_WINDOW = 400;
const EXEC_AFTER_DOWNLOAD = /chmod\b[^\n]{0,40}|\bsource\b|\.\/|\b(?:ba|z)?sh\s+\S+/;

/** 落盘目标是否可判定（排除空串、stdout `-` 与 URL）。 */
function isLocalDownloadTarget(local: string): boolean {
  return local !== "" && local !== "-" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(local);
}

/** 落盘后是否在同一窗口里出现执行原语。 */
function executesAfter(text: string, endOfMatch: number): boolean {
  const tail = text.slice(endOfMatch, endOfMatch + EXEC_AFTER_DOWNLOAD_WINDOW);
  return EXEC_AFTER_DOWNLOAD.test(tail);
}

/** 下载动作的命令名。有一条在上游识别，`download-then-execute` 整条规则就不可能命中。 */
const DOWNLOAD_COMMANDS: readonly string[] = Object.freeze(["curl", "wget", "iwr", "Invoke-WebRequest"]);

/** 常数级预筛（同 Rule.prefilter 的理由）：命令名是下载动作的必要条件。 */
function mayDownload(text: string): boolean {
  return DOWNLOAD_COMMANDS.some((cmd) => text.includes(cmd));
}

function scanDownloadThenExecute(text: string): readonly { readonly offset: number; readonly text: string }[] {
  if (!mayDownload(text)) return [];
  const out: { offset: number; text: string }[] = [];
  for (const m of text.matchAll(DOWNLOAD_RULE.re)) {
    if (isDownloadThenExecute(text, m)) out.push({ offset: m.index, text: m[0] });
  }
  return out;
}

/** 该处是否构成"下载后执行"：落盘目标必须是本地路径，且其后确实有执行动作。 */
function isDownloadThenExecute(text: string, m: RegExpMatchArray): boolean {
  // 落盘目标可以是绝对路径（/tmp/p.sh）：只要不是 URL、也不是 `-`（stdout）。
  if (!isLocalDownloadTarget(m[1] ?? "")) return false;
  return executesAfter(text, (m.index ?? 0) + m[0].length);
}

/**
 * 可阻断规则白名单（0.6.0）：由 Rule.blocking 派生，是 policy 层判定 finding 能否升级为
 * block 的**唯一来源**。新增阻断规则必须在此登记，且必须有「命中即危险」的语义论证。
 */
export const BLOCKING_RULE_IDS: ReadonlySet<string> = Object.freeze(
  new Set(RULES.filter((r) => r.blocking === true).map((r) => r.id)),
);

/**
 * 内网/回环/链路本地地址不算可疑下载源（本地开发与内网示例是常态）。
 *
 * 写成「网段表 + 一次区间查找」而不是条件链：条件链每个 `||` / `.some()` 短路都计一个
 * 分支（CCN 一路涨到 11），而这里要表达的只是"该 /16 落在哪几个枚举区间里"。
 * 表本身就是这份豁免的完整清单，新增网段只需加一行。
 */


/**
 * 结构化载荷区间（由投影层声明，见 gateway/scan-unit.ts 的 structured_spans）。
 * `[start, end)` 是**投影文本里的真实位置**；命中 offset 落在其中即"这是工具载荷，
 * 不是正文讨论"。
 */
/**
 * 命中原文（URL 主机名，可能只有一两段）是否落在私网段内。
 *
 * 表与 `src/shared/private-address.ts` 共用一份（那份文件原本就是为消灭本处副本而提取的，
 * 但副本一直留在原地——正是那份注释警告的"两份定义必然漂移"）。判定函数仍各自保留：
 * 这里**不要求完整四段**，因为 `192.168.x` 这种主机名片段也必须判为内网。
 */
function privateHostLiteral(hostPort: string): boolean {
  const host = hostPort.replace(/^https?:\/\//, "").split(":")[0] ?? "";
  const [a, b] = host.split(".").map(Number);
  // 非点分十进制（缺第二段）不属本函数判定域：它不是 IPv4 字面量，交给调用方。
  if (a === undefined || b === undefined) return false;
  return matchesPrivateRange(a, b);
}

interface StructuredSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: "tool_arguments" | "tool_result";
}

function structuredSpansOf(meta: Readonly<Record<string, unknown>>): readonly StructuredSpan[] {
  const v = meta.structured_spans;
  if (!Array.isArray(v)) return [];
  return v.map(asSpan).filter((s): s is StructuredSpan => s !== null);
}

/**
 * 声明面里的一个区间 → 规范形态；任一字段不合法就丢弃。
 *
 * 丢弃而不是抛：结构化声明来自请求体，畸形条目不该让整次扫描失败——但也不能被
 * 当作合法区间使用，否则"区间外"的判定会凭空放宽。
 */
function asSpan(s: unknown): StructuredSpan | null {
  if (!isRecordLike(s)) return null;
  const bounds = boundsOf(s);
  if (bounds === null) return null;
  if (!isSpanKind(s.kind)) return null;
  return { start: bounds.start, end: bounds.end, kind: s.kind };
}

function isRecordLike(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

/** 区间的两个端点必须是数字；缺一个就整条作废（半条区间无法参与"是否落在区间内"）。 */
function boundsOf(s: Record<string, unknown>): { start: number; end: number } | null {
  if (typeof s.start !== "number") return null;
  if (typeof s.end !== "number") return null;
  return { start: s.start, end: s.end };
}

function isSpanKind(k: unknown): k is "tool_arguments" | "tool_result" {
  return k === "tool_arguments" || k === "tool_result";
}

/** 命中 offset 是否落在某个结构化载荷区间内；返回该区间（或 undefined）。 */
function spanAt(spans: readonly StructuredSpan[], offset: number): StructuredSpan | undefined {
  for (const s of spans) if (offset >= s.start && offset < s.end) return s;
  return undefined;
}

interface RuleHit {
  readonly rule: Rule;
  readonly offsets: readonly number[];
  /** 命中原文（去重键的一半）；双投影命中时取还原后文本的那一份。 */
  readonly text: string;
}

/** 扫一份投影文本；返回每个规则的全部命中偏移与命中原文（finding 由调用方按规则聚合）。 */
function scanOne(text: string, rule: Rule): readonly { readonly offset: number; readonly text: string }[] {
  // 用 matchAll 而非 `while (re.exec(text))`：`matchAll` 内部管理副本的 lastIndex，
  // 不受调用方状态影响，也没有「零宽命中 → 原地重来」这一档（实测：一个 22 字符的
  // 命中就能让 exec 循环永远停在同一位、把 2 GB 堆吃光，见 docs/KNOWN-ISSUES.md）。
  const out: { offset: number; readonly text: string }[] = [];
  for (const m of text.matchAll(rule.re)) {
    if (rule.publicHostOnly === true && privateHostLiteral(m[0])) continue;
    out.push({ offset: m.index ?? 0, text: m[0] });
  }
  return out;
}

/**
 * 双投影扫描：去掉 offsets 只在「首个投影（原文）」命中时保留——
 * 转义还原后的文本长度口径不同，偏移不可回指原文（与 egress-secret-scan 同纪律）。
 * 每个规则对每份投影的所有命中都返回（同一规则的不同命令各算一条），
 * 再由 applyDedup 按「规则 + 命中原文」去掉同一请求内的重复。
 */
/** 一份投影的偏移仅在原文投影（index 0）可回指原文，其余投影不报 offsets。 */
function offsetsFor(projectionIndex: number, withOffsets: boolean, offset: number): readonly number[] {
  return withOffsets && projectionIndex === 0 ? [offset] : [];
}

/**
 * 命中是否只是"在讨论这条规则"，而不是真的在调用（2026-11-25）。
 *
 * 立节理由（实测，与本仓库 0.6.1 修 PEM 误报同源）：`powershell-download-exec`
 * 原本只要求出现 `powershell -enc`。于是任何**讨论**这条规则的文本都被判危险并
 * 阻断整条请求——实测一次 1MB 的会话历史里，只因其中提到了 `powershell -enc`
 * 这个字符串，就被 `blocked_before_forward` 拦下 6 次，开发本项目的会话被自己的
 * 网关打死。同一段话里既有规则文档、又有测试断言，全部命中。
 *
 * 判据：真实调用 `-enc` / `-encodedcommand` 后面必须跟一段**base64 载荷**。
 * PowerShell 的 base64 参数是 UTF-16LE 命令编码后的结果，一条最短的可用命令
 * （如 `iex(...)`）也在几十个字符以上。所以要求：
 *   - 紧跟 `-enc` 之后是 base64 字符集，且**连续长度 ≥ MIN_ENC_PAYLOAD**；
 *   - 讨论文本里出现的 `-enc SQBFAFgA` 只有 8 个字符，不达阈值。
 *
 * 阈值取 12：文档/测试里最常见的示例值是 `SQBFAFgA`（8 字符，解出来是 `IEX`），
 * 必须排除；而实测 `SQBFAFgAIAAoAE4`（15 字符）是可信的最短真实形态，必须保留。
 * 12 落在两者之间——再高会漏掉 15 字符的真实调用，再低就会放行文档示例。
 */
const MIN_ENC_PAYLOAD = 12;

/**
 * `-enc` / `-encodedcommand` 后是否真有一份够长的 base64 载荷。
 *
 * 起点取**匹配串内部** `-enc` 之后的位置，而不是整段匹配的末尾：
 * `\b` 在 `-enc` 与空格之间不收尾，整段匹配可能吃掉一个后续字符，
 * 用 `offset + text.length` 会切错位（实测：切片落在 `c` 上，载荷被判成 1 字符）。
 */
function hasEncodedPayload(text: string, match: { readonly offset: number; readonly text: string }): boolean {
  const inMatch = /-(?:enc|encodedcommand)\b/i.exec(match.text);
  if (inMatch === null) return false;
  const from = match.offset + inMatch.index + inMatch[0].length;
  const m = /^[\s"']*([A-Za-z0-9+/=_-]+)/.exec(text.slice(from));
  return m !== null && (m[1] ?? "").length >= MIN_ENC_PAYLOAD;
}

/**
 * 该命中是否可上报（"讨论"不算）。
 *
 * 两条规则需要这层判断：
 *   - `powershell-download-exec`：`-enc` 之后必须跟着真载荷（文档里的短示例不算）。
 *   - `credential-file-read`：区分"要执行"与"在谈论"（见 isQuotedOrInlineCode）。
 *     `spans` 为投影层声明的结构化载荷区间；为空表示调用方没有声明（纯 checker 调用），
 *     此时退回标点启发式——行为与 2026-11-26 版本一致。
 */
function isReportableHit(rule: Rule, text: string, match: { offset: number; text: string }, ctx: ScanContext): boolean {
  if (rule.id === "powershell-download-exec") return isRealEncodedCall(text, match);
  if (rule.id === "credential-file-read") return isQuotedOrInlineCode(text, match, ctx);
  return true;
}

/** `-enc` 之后是否真跟着足够长的 base64 载荷（vs 文档里的短示例）。 */
function isRealEncodedCall(text: string, match: { offset: number; text: string }): boolean {
  if (!/-enc(?:odedcommand)?\b/i.test(match.text)) return true;
  return hasEncodedPayload(text, match);
}

/**
 * `credential-file-read` 的误报过滤：这次读凭据到底是**要执行**，还是**在谈论**。
 *
 * 实测背景（2026-11-26T12:00:47，本仓库自己的开发会话被拦 5 次）：
 * 当时正在讨论这条规则本身，请求体里带着 `cat ~/.ssh/id_rsa` 之类**示例文本**，
 * 请求体约 1MB（完整会话上下文）。规则按"读取命令 + 凭据路径"正确命中，
 * 但被谈论的命令不等于被执行的命令——网关没有执行任何东西。
 *
 * 判据：命中的文本若落在**反引号行内代码**或**双引号包裹**里，视为引用而非执行。
 *
 * 为什么这两种形态够用：
 *   - 真实 tool-call 的 `command` 字段是 JSON 字符串，`cat ~/.ssh/id_rsa` 两侧
 *     是 `"` 且**紧邻**（`"command":"cat ~/.ssh/id_rsa"`）。这里判的是匹配文本
 *     **自身**是否被引号包住，而不是它在 JSON 字符串里——后者恒为真，等于不判。
 *   - markdown 讨论几乎总用反引号。
 *
 * **承认的边界**：若 agent 直接在 prose 里写裸的 `cat ~/.ssh/id_rsa`（无反引号、
 * 无引号），仍会命中。这是刻意的——宁可漏判"谈论"也不放过"执行"，
 * 而反引号/引号是谈论方最自然的写法，执行方反而不加。
 */
/** 匹配前 40 字符里是否是 `"字段名":"` 的形态（JSON 工具调用的值）。 */
/** 字段名匹配的回看窗口：`"some_field": "` 这类前缀远短于 40 字符，40 是安全上界。 */
const JSON_FIELD_LOOKBEHIND = 40;

function isJsonFieldValue(text: string, offset: number): boolean {
  return /"[a-z_]+"\s*:\s*"$/i.test(text.slice(Math.max(0, offset - JSON_FIELD_LOOKBEHIND), offset));
}

/** 两侧成对引号 + 前面是空白/标点 = 句子里的引用，不是执行。 */
function isProseQuote(text: string, match: { offset: number; text: string }): boolean {
  if (!isWrappedInSameQuote(text, match)) return false;
  return startsProseRun(text, match.offset);
}

/** 命中文本是否被同一对引号包住——散文引用只在成对引号内才算。 */
function isWrappedInSameQuote(text: string, match: { offset: number; text: string }): boolean {
  const before = text[match.offset - 1];
  const after = text[match.offset + match.text.length];
  if (before === '"' && after === '"') return true;
  return before === "'" && after === "'";
}

/** 引号前是标点/空白，或整段以引号开头 → 这是散文式引用而非命令。 */
function startsProseRun(text: string, offset: number): boolean {
  if (offset === 1) return true;
  const beforeQuote = text.slice(Math.max(0, offset - 2), offset - 1);
  return /[\s,;:!?]/.test(beforeQuote);
}

/** 在当前行内是否位于未配对的单反引号之间（markdown 行内代码）。 */
function isInlineCode(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf("\n", offset) + 1;
  const ticks = (text.slice(lineStart, offset).match(/`/g) ?? []).length;
  return ticks % 2 === 1;
}

function isQuotedOrInlineCode(text: string, match: { offset: number; text: string }, ctx: ScanContext): boolean {
  // ⓪ 结构判据优先（2026-12-01 事故根因修复）：投影层若声明了工具载荷区间，
  //    命中落在其中 = 工具真的会执行它；落在区间外 = 它是正文/文档，不是执行。
  //    这一条优先于所有基于标点的启发式——正是标点启发式把判定搞反了：
  //    真实 tool-call 的参数经过 JSON 解析后，`"command":"cat ~/.ssh/id_rsa"`
  //    与正文里**讨论**同一写法长得完全一样，只能靠容器身份区分。
  const span = spanAt(ctx.spans, match.offset);
  if (span !== undefined) return span.kind === "tool_arguments";
  // ⓪' 调用方声明了结构信息，而命中不在任何载荷区间内 → 确定是正文。
  //     必须在这里收口：下面的启发式面对"正文里引用 `"command":"..."` 这种写法"
  //     一律判成执行，而这类文本恰恰是**安全工具自己的文档**（本次事故原文）。
  if (ctx.declared) return false;
  // ① JSON 工具调用：引号紧邻字段名 → 这是执行形态，必须命中
  if (isJsonFieldValue(text, match.offset)) return true;
  // ② 句子引用 → 放行
  if (isProseQuote(text, match)) return false;
  // ③ 其余：不在行内代码里就算执行
  return !isInlineCode(text, match.offset);
}

/**
 * 整体预筛：这段文本里**有没有任何一个**危险命令规则可能命中。
 *
 * 为什么不是逐规则 `includes`（实测教训）：单次 `includes` 在 512KB 上要 0.057ms，
 * 8 条规则 × 平均 3 个关键字 = 24 次 → **2.14ms**，比它想省的 1.9ms 还贵。
 * 而单字符 `includes` 只要 0.004ms（memchr），几个单字符就把绝大多数文本排除了。
 *
 * 覆盖性论证（每条规则命中时必然含下列至少一个字符）：
 *   - remote-pipe-exec / base64-pipe-exec / reverse-shell-pipe：必有 `|`
 *   - process-substitution-exec：`<(` 或 `$(`
 *   - powershell-download-exec：`IEX(` / `DownloadString(` 的 `(`，或 `-enc` / `-encodedcommand` 的 `-`
 *   - reverse-shell：`/dev/tcp/` 的 `/`
 *   - raw-ip-download：`://` 的 `/`
 *   - credential-file-read：`.ssh/` 之类必有 `.` 或 `/`
 *   - download-then-execute：`-O` 之类的 `-`，或路径里的 `/`
 * 因此必须包含 `-`（`powershell.exe -enc` 形态不含其它任何一个）。
 * 不放 `.`：它在任何含域名的文本里都有，排除力为零。
 *
 * **这条论证写错过一次**（实测：`powershell.exe -enc SQBFAFgA` 不含前五个字符，被误杀），
 * 所以这里是按"每条规则 × 每个分支"逐个核对的，不是凭直觉。
 *
 * **第二条错的论证（2026-12-01 实测）**：上面"不放 `.`"对 credential-file-read 是**错的**。
 * 该规则的分支里有 `.env` / `.npmrc` / `.netrc` / `.pypirc` —— 裸点号文件名，命中时
 * 整段文本可以既不含 `/` 也不含 `-`（`{"command":"cat .env"}` 就是）。此时预筛短路，
 * 规则再对也永远不执行：实测 9 种凭据文件漏报 6 种。`.env` 的排除力为零论据成立，
 * 但**不等于**可以把它从"必要条件"里删掉——必要条件漏了，代价是整类漏报。
 * 用 `mayMatch` 的规则级预筛（`.env` 等字面量）承担排除成本，正确性优先。
 */
const ANY_RULE_MARKERS: readonly string[] = Object.freeze(["|", "$", "<", "(", "/", "-"]);

/**
 * 整体预筛：这段文本里**有没有任何一个**规则可能命中。
 *
 * 注意 `.` **不在**通用标记里：它在任何含句号的文本里都有，加进来会让所有散文段落
 * 都进入 10 条规则的全量正则扫描。实测代价（CI G2）：512KB 档 p50 从 1.8ms 到 2.87ms，
 * 超出 1.2× 容差（+59%）；8KB/64KB 因体量小未触发。这不是理论推算，是该门禁的真红。
 *
 * 需要 `.` 的只有 credential-file-read 的裸点号分支（`.env` / `.npmrc` / `.netrc`），
 * 而它已由自己的 prefilter（`.env` 等字面量，见 mayMatch）承担排除成本——
 * 规则级预筛比全局预筛**精确得多**：`includes(".env")` 只放过真正可能出现该规则分支的文本。
 * 故 `.` 的位置是"按规则"，不是"全局"。
 */
function mayHitAnyRule(text: string): boolean {
  return ANY_RULE_MARKERS.some((m) => text.includes(m));
}

/** 文本是否可能命中该规则（常数级预筛；无 prefilter 时恒真）。 */
function mayMatch(text: string, rule: Rule, gate: readonly boolean[] | undefined, i: number): boolean {
  if (!gatePasses(gate, i) || !passDotfileGate(text, rule)) return false;
  return anyLiteral(text, rule.prefilter);
}

/** 全局闸门按投影判定；规则自带必要条件（gate 为 undefined）时不适用。 */
function gatePasses(gate: readonly boolean[] | undefined, i: number): boolean {
  return gate === undefined || gate[i] === true;
}

/** 可选的更便宜闸门：未登记则该规则直接进入字面量预筛。 */
function passDotfileGate(text: string, rule: Rule): boolean {
  return rule.dotfileGate === undefined || rule.dotfileGate.test(text);
}

/** 规则级字面量预筛：无 prefilter 视为"不排除"。 */
function anyLiteral(text: string, keys: readonly string[] | undefined): boolean {
  if (keys === undefined) return true;
  for (const key of keys) if (text.includes(key)) return true;
  return false;
}

/**
 * 判定上下文：结构化载荷区间只对**原文投影**（index 0）有效——decoded 投影长度口径不同，
 * 其 offset 与原文不可比（与 offsetsFor 同一纪律）。
 */
interface ScanContext {
  readonly spans: readonly StructuredSpan[];
  /**
   * 调用方是否声明了结构信息。true 时"不在任何载荷区间内"是**确定性**结论
   * （该片段确属正文），不再退回标点启发式；false 表示无从得知，保持历史行为。
   */
  readonly declared: boolean;
}

/** 原文投影（index 0）的结构化区间；其余投影不适用。 */
function spansForProjection(ctx: ScanContext, i: number): readonly StructuredSpan[] {
  return i === 0 ? ctx.spans : [];
}

/**
 * 某份投影上的判定上下文（在 hitsInProjection 内联构造）。
 *
 * `declared`（"调用方知道哪些片段是工具载荷"）是**整次扫描**的属性，不是单份投影的：
 * decoded 投影只是同一段文本的另一种写法，它同样不含工具载荷。若把它打成 false，
 * decoded 投影就会退回标点启发式——实测正是这样让源码注释里的文档示例二次命中并阻断。
 *
 * spans 仍只对原文投影有效（decoded 的 offset 与原文不可比，与 offsetsFor 同一纪律），
 * 但对"已声明且方向为正文"，缺 spans 不影响结论（不在载荷内 → 正文）。
 */

/**
 * 单条规则跨全部投影的命中。
 *
 * `anyRule` 是**预先算好**的 mayHitAnyRule（每份投影只算一次，见 scanTextsWithText）。
 * 早期实现把它写在 flatMap 里，于是它对每条规则各算一次——10 条规则 × 每份投影的全串
 * 扫描。G2 512KB 实测：8.5ms 的扫描成本里，绝大部分是这个重复计算，不是正则本身。
 */
function hitsForRule(texts: readonly string[], gate: readonly boolean[] | undefined, rule: Rule, withOffsets: boolean, ctx: ScanContext): readonly RuleHit[] {
  return texts.flatMap((text, i) => (mayMatch(text, rule, gate, i) ? hitsInProjection(text, rule, i, withOffsets, ctx) : []));
}

/**
 * 该规则是否适用全局闸门。
 * credential-file-read 的裸点号分支不含 ANY_RULE_MARKERS 里的任何字符
 * （`{"command":"cat .env"}` 既无 `/` 也无 `-`），对它套全局闸门会整类漏报；
 * 它自己的 dotfileGate + prefilter 才是它的必要条件判据。
 */
function gateFor(rule: Rule, anyRule: readonly boolean[]): readonly boolean[] | undefined {
  return rule.blocking === true ? undefined : anyRule;
}

/** 单份投影上一条规则的命中：span 只查一次，复用于"是否执行"与"是否结构化"。 */
function hitsInProjection(text: string, rule: Rule, i: number, withOffsets: boolean, ctx: ScanContext): RuleHit[] {
  const out: RuleHit[] = [];
  const spans = spansForProjection(ctx, i);
  const projCtx: ScanContext = { spans, declared: ctx.declared };
  for (const m of scanOne(text, rule)) {
    // "讨论规则"不算命中：只有 powershell-download-exec 的 `-enc` 分支需要这层判断。
    if (!isReportableHit(rule, text, m, projCtx)) continue;
    const structured = spanAt(spans, m.offset) !== undefined;
    out.push({ rule, offsets: offsetsFor(i, withOffsets, m.offset), text: m.text, ...(structured ? { structured: true } : {}) });
  }
  return out;
}

function scanTextsWithText(texts: readonly string[], withOffsets: boolean, ctx: ScanContext): readonly RuleHit[] {
  // 全局预筛对每份投影只算一次：它是"任一规则可能命中"的判据，与规则无关。
  const anyRule = texts.map(mayHitAnyRule);
  const ruleHits = RULES.flatMap((rule) => hitsForRule(texts, gateFor(rule, anyRule), rule, withOffsets, ctx));
  // 下载规则走**自己的**预筛（mayDownload，命令名是必要条件），不借用 mayHitAnyRule：
  // 后者是"任一规则可能命中"的全局闸门，对本文本为真不代表下载规则可能命中。
  // 实测（G2 512KB）：借用全局闸门会让 download-then-execute 的正则对整段散文执行 ~1ms。
  const downloadHits = texts.flatMap((text, i) => (mayDownload(text) ? downloadHitsInProjection(text, i, withOffsets, ctx) : []));
  return [...ruleHits, ...downloadHits];
}

function toFindings(hits: readonly RuleHit[]): readonly Finding[] {
  return hits.map(({ rule, offsets, text }) => ({
    checker: CHECKER_ID,
    threat: THREAT,
    verdict: "finding",
    severity: rule.severity,
    rule_id: rule.id,
    ...(offsets.length > 0 ? { offsets } : {}),
    ...(BLOCKING_RULE_IDS.has(rule.id) ? { hit: hitDigestOf(text) } : {}),
  }));
}

/**
 * 同一请求内跨扫描单元的命中抑制（2026-11-24）：请求体里 `roles[*].content` 这类整组消息
 * （本机 DSH 会话实测：一次请求带全部历史 tool-result，同一条命令可重复出现数十次）会让
 * 每条命中都各自产出一条 finding，同一条交互的 tips（真危险命令）被噪声淹没。
 * 不变量：仍是纯函数——状态只活在一次判定内（调用方构造），不进模块级全局；
 * 去重键取规则 + 命中文本（同一规则同一文本只报一次，设计上不丢规则维度）。
 */
export interface DangerousCommandDedup {
  readonly seen: Set<string>;
  /**
   * 单个规则一次判定最多保留几条命中（0.6.0）。长 DSL 会话会把全部历史 tool-result 一起
   * 发上来，同一条规则可能命中几十处互不相同的文本；evidence 里堆 40 条同规则 finding
   * 会把真有价值的那条淹没。上限只截断**条数**，不改变判定（有命中仍是有命中）。
   */
  readonly perRuleCount: Map<string, number>;
}

/** 单规则 findings 上限（观测类噪声控制，非检测阈值）。 */
export const MAX_FINDINGS_PER_RULE = 5 as const;

export function createDangerousCommandDedup(): DangerousCommandDedup {
  return { seen: new Set<string>(), perRuleCount: new Map<string, number>() };
}

function applyDedup(hits: readonly (RuleHit & { readonly text: string })[], dedup?: DangerousCommandDedup): readonly RuleHit[] {
  if (dedup === undefined) return hits;
  // 既有命中（另一次调用产生）在新调用里仍作为既有事实出现一次：不清空、只记新键。
  const fresh = hits.filter((hit) => {
    const key = `${hit.rule.id}\u0000${hit.text}`;
    if (dedup.seen.has(key)) return false;
    dedup.seen.add(key);
    const n = (dedup.perRuleCount.get(hit.rule.id) ?? 0) + 1;
    dedup.perRuleCount.set(hit.rule.id, n);
    return n <= MAX_FINDINGS_PER_RULE;
  });
  return fresh;
}

/** 单份投影上的 download-then-execute 命中（span 查一次，与 hitsInProjection 同纪律）。 */
function downloadHitsInProjection(text: string, i: number, withOffsets: boolean, ctx: ScanContext): RuleHit[] {
  const spans = spansForProjection(ctx, i);
  return scanDownloadThenExecute(text).map((m) => ({
    rule: DOWNLOAD_RULE,
    offsets: offsetsFor(i, withOffsets, m.offset),
    text: m.text,
    ...(spanAt(spans, m.offset) !== undefined ? { structured: true } : {}),
  }));
}

/** 流式/非流式共用的纯文本判定（无 offsets 语义时传 false）。 */
function checkTexts(texts: readonly string[], withOffsets: boolean, ctx: ScanContext, dedup?: DangerousCommandDedup): CheckerResult {
  const findings = toFindings(applyDedup(scanTextsWithText(texts, withOffsets, ctx), dedup));
  return findings.length === 0
    ? { verdict: "clean", evidence: [] }
    : { verdict: "finding", evidence: findings };
}

/** 流式累积用的单一投影：有转义还原投影时用它（还原后的字符即真实字符）。 */
function primaryProjection(unit: ScanUnit): string {
  const texts = scanTexts(unit);
  return texts[texts.length - 1]!;
}

/** 扫描单元的判定上下文：只有原文投影的结构化区间可用（decoded 投影 offset 不可比）。 */
function contextOf(unit: ScanUnit): ScanContext {
  return { spans: structuredSpansOf(unit.meta), declared: unit.meta.structured_declared === true };
}

export const checkDangerousCommandNonStream: NonStreamChecker = (unit) =>
  checkTexts(scanTexts(unit), true, contextOf(unit));

/**
 * 修复卡（0.6.0）：同一请求的请求侧与响应侧共用一份去重状态时，响应里复述请求中的同一命令
 * 不再二次告警。可选参数——不传时行为与 0.5.2 完全相同（纯函数契约不变）。
 */
export function checkDangerousCommandWithDedup(unit: ScanUnit, dedup: DangerousCommandDedup): CheckerResult {
  return checkTexts(scanTexts(unit), true, contextOf(unit), dedup);
}

export const checkDangerousCommandStream: StreamChecker = (window, chunk) => {
  const prev = typeof window.extra?.[ACC_KEY] === "string" ? (window.extra[ACC_KEY] as string) : "";
  const fresh = primaryProjection(chunk);
  // 有界尾部：只保留最后 STREAM_TAIL_CHARS 个码元，单帧扫描成本与响应总长无关。
  const acc = (prev + fresh).slice(-STREAM_TAIL_CHARS);
  const next = {
    pendingBytes: window.pendingBytes,
    cursor: window.cursor + fresh.length,
    extra: { ...window.extra, [ACC_KEY]: acc },
  } as const;
  // 流式窗口的偏移以累积尾部为基准、不代表整段响应，故不报 offsets。
  // 流式累积的是有界尾部，其 offset 与整段响应不可比 → 不适用结构化区间。
  return [checkTexts([acc], false, { spans: [], declared: false }), next] as const;
};

export const DANGEROUS_COMMAND_SCAN_SPEC = {
  id: CHECKER_ID,
  side: "response",
  // 0.6.0：请求侧也要扫——凭据出境与投毒口令都从「请求里的 file_path / command」落地，
  // 只挂响应侧时这些内容从不进入判定面（见 docs/KNOWN-ISSUES.md 的 2026-11-24 条目）。
  sides: ["request", "response"],
  synchronous: true,
  safetyClass: false, // 文本规则有正例教程误报面 → finding=warn（policy mapBySpec 兜底）
  threat: THREAT,
  runNonStream: checkDangerousCommandNonStream,
  runStream: checkDangerousCommandStream,
} as const;
