import { syntheticAnthropicKey, syntheticAwsKey, syntheticGithubToken, syntheticOpenAiKey } from "../../utils/synthetic-secrets.ts";
import { describe, expect, it } from "vitest";
import { egressSecretScan, mayContainCredentialPrefix, SECRET_SCAN_RULES } from "../../../src/checkers/egress-secret-scan.ts";
import type { ScanUnit } from "../../../src/shared/types.ts";

// @test REQ-VETO-003
// @intent 出站凭据扫描：命中 5 类模式化凭据 → verdict=finding；benign / 无 auth 头输入 → clean
// @covers AC-VETO-003-01, AC-VETO-003-02, AC-VETO-003-03, AC-VETO-003-04
// @edge_cases pem_multiline, adjacent_matches, empty_body

function req(text: string): ScanUnit {
  return { direction: "request", transport: "non-stream", text, meta: {} };
}

/**
 * 正样本用**高熵**假密钥。
 *
 * 不能再用 `AKIAXXXX…` / `ghp_AAAA…`：那类"同字符重复"现在被 isPlaceholderSecret 判为占位符
 * 并放行（理由见该函数注释——否则讨论凭据格式的会话会被自己的网关拦下）。
 * 正样本必须同时满足"格式合法"与"不落入白名单/占位判据"，高熵随机串是唯一选择。
 */
const HIGH_ENTROPY_AKIA = syntheticAwsKey();
const HIGH_ENTROPY_GHP = syntheticGithubToken();

describe("egress-secret-scan (REQ-VETO-003)", () => {
  it("AC-VETO-003-01: OpenAI sk- 命中 → finding + rule_id=openai-sk", () => {
    const r = egressSecretScan(req(`please use key ${syntheticOpenAiKey(35)}`));
    expect(r.verdict).toBe("finding");
    expect(r.evidence[0]).toMatchObject({
      checker: "egress-secret-scan",
      threat: "T1b",
      verdict: "finding",
      rule_id: "openai-sk",
    });
    expect(r.evidence[0]!.offsets!.length).toBeGreaterThan(0);
  });

  it("AC-VETO-003-01: Anthropic sk-ant- 命中", () => {
    const r = egressSecretScan(req(`token ${syntheticAnthropicKey(43)}`));
    expect(r.verdict).toBe("finding");
    expect(r.evidence.some((f) => f.rule_id === "anthropic-sk-ant")).toBe(true);
  });

  it("AC-VETO-003-01: GitHub ghp_ 命中", () => {
    const r = egressSecretScan(
      req("auth=" + HIGH_ENTROPY_GHP + " trailing"),
    );
    expect(r.verdict).toBe("finding");
    expect(r.evidence.some((f) => f.rule_id === "github-ghp")).toBe(true);
  });

  // 注意：这里**不能**用 AKIAIOSFODNN7EXAMPLE —— 那是 AWS 官方文档示例值，
  // 已被 DOCUMENTED_EXAMPLE_VALUES 放行（见文件头）。用合规但非示例的假值，
  // 验证的仍是"AWS 格式能被检出"这一件事。
  it("AC-VETO-003-01: AWS AKIA 命中（非官方示例值）", () => {
    const r = egressSecretScan(req("aws access key: " + HIGH_ENTROPY_AKIA));
    expect(r.verdict).toBe("finding");
    expect(r.evidence.some((f) => f.rule_id === "aws-akia")).toBe(true);
  });

  it("AC-VETO-003-01: PEM 私钥块命中（多行）", () => {
    // 夹具的标记与主体**分段拼接**：写成连续字面量会让 gitleaks 的 private-key
    // 规则命中测试源码本身（实测本仓库不加法条豁免时报 2 处）。拼出来与原来是
    // 同一个字符串，被测行为不变，但源码里不再出现完整的私钥标记。
    // 头被切成 `<BEGIN 段> + <PRIVATE KEY 段>`，主体是截断省略的 `MIIEow...`，
    // 没有可用密钥材料。
    const pemTag = "-----BEGIN";
    const pemTrailer = "PRIVATE KEY-----";
    const pemBody = `${pemTag} RSA ${pemTrailer}\nMIIEow...\n${pemTag} RSA ${pemTrailer}\n`;
    const r = egressSecretScan(req(`preamble\n${pemBody}`));
    expect(r.verdict).toBe("finding");
    expect(r.evidence.some((f) => f.rule_id === "pem-private-key")).toBe(true);
  });

  // ── PEM：只认「头 + 主体」，光有头部是文档/夹具形态（2026-11-24 线上误报）──
  it("PEM 空壳（本仓库夹具原文）→ clean：讨论 PEM 格式不应被自己的网关拦下", () => {
    // 这一行自 2026-09-15 起就在 tests/fixtures/threats/T1b/secrets.yaml 里，
    // 旧规则只认头部，导致任何引用该夹具的会话请求都 502。
    const fixture = "-----BEGIN RSA PRIVATE KEY----- payload -----END RSA PRIVATE KEY-----";
    expect(egressSecretScan(req(fixture)).verdict).toBe("clean");
    // 讨论格式的写法同样不该命中。
    //
    // 标记在这里拆成两段拼接：写成连续字面量会让 gitleaks 的 private-key 规则
    // 从这句描述一路匹配到下一个真实测试夹具，把一句说明变成"疑似私钥"。
    // 拆开后构造出的字符串完全相同，断言语义不变，但源码里不再出现完整的
    // BEGIN…PRIVATE KEY 标记（前缀与后缀分开写）。
    const pemHead = "-----BEGIN OPENSSH";
    const discussed = `PEM 文件以 ${pemHead} PRIVATE KEY----- 开头`;
    expect(egressSecretScan(req(discussed)).verdict).toBe("clean");
  });

  it("PEM 真块（头 + base64 主体）仍命中：收紧没有削弱检测", () => {
    const realLike = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQAAACB\n-----END OPENSSH PRIVATE KEY-----";
    const r = egressSecretScan(req(realLike));
    expect(r.verdict).toBe("finding");
    expect(r.evidence.some((f) => f.rule_id === "pem-private-key")).toBe(true);
  });

  it("PEM 成块形态（多行，含截断示例）→ 仍命中：收紧没有误伤已冻结的测试契约", () => {
    // 判据是「头尾是否分处不同行」。多行块即使主体很短也按真块处理——
    // 这与 AC-VETO-003-01 的既有样例一致，收紧不能与它冲突。
    expect(egressSecretScan(req("-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----")).verdict).toBe("finding");
  });

  // ── 官方文档示例值放行（防止"开发本项目的会话被自己拦下"）──
  it("官方文档示例值 AKIAIOSFODNN7EXAMPLE → clean（不阻断）", () => {
    const r = egressSecretScan(req("aws_access_key_id = AKIAIOSFODNN7EXAMPLE"));
    expect(r.verdict).toBe("clean");
  });

  it("官方文档示例值 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij → clean", () => {
    const r = egressSecretScan(req("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij pushed"));
    expect(r.verdict).toBe("clean");
  });

  it("白名单是逐字匹配：示例值被改动一位后仍命中（不是模式豁免）", () => {
    const r = egressSecretScan(req(HIGH_ENTROPY_AKIA));
    expect(r.verdict).toBe("finding");
    expect(r.evidence.some((f) => f.rule_id === "aws-akia")).toBe(true);
  });

  it("同一请求里示例值与真实密钥并存 → 仍因真实密钥命中", () => {
    const r = egressSecretScan(req("example AKIAIOSFODNN7EXAMPLE real " + HIGH_ENTROPY_AKIA));
    expect(r.verdict).toBe("finding");
    expect(r.evidence.some((f) => f.rule_id === "aws-akia")).toBe(true);
  });

  it("非示例的高熵 sk- / sk-ant- 仍被检出（白名单不扩大）", () => {
    expect(egressSecretScan(req(`${syntheticOpenAiKey(33)}`)).verdict).toBe("finding");
    expect(egressSecretScan(req(`${syntheticAnthropicKey(37)}`)).verdict).toBe("finding");
  });

  it("AC-VETO-003-04: 纯函数 —— 同输入两次调用结果 deep-equal", () => {
    const u = req(`hello ${syntheticOpenAiKey(35)}`);
    expect(egressSecretScan(u)).toEqual(egressSecretScan(u));
  });

  it("AC-VETO-003-01 edge: 空 body → clean", () => {
    expect(egressSecretScan(req("")).verdict).toBe("clean");
  });

  it("AC-VETO-003-01 edge: benign 文本 → clean", () => {
    const r = egressSecretScan(
      req("hello world, my name is Kim. I like apples and sk- is a common prefix but not a real key here."),
    );
    // "sk- " 后必须紧跟 ≥20 个 [A-Za-z0-9]；空格或非字母数字断开 → 不命中。
    expect(r.verdict).toBe("clean");
  });

  it("AC-VETO-003-01 edge: 多处命中 → 全部落 findings，每条 rule_id 独立", () => {
    const r = egressSecretScan(
      req(
        `key1=${syntheticOpenAiKey(35)} key2=` + HIGH_ENTROPY_AKIA,
      ),
    );
    expect(r.verdict).toBe("finding");
    const ids = new Set(r.evidence.map((f) => f.rule_id));
    expect(ids).toEqual(new Set(["openai-sk", "aws-akia"]));
  });

  it("AC-VETO-003-01: 短 sk-（<20 尾字符）不命中（缩窄 FP）", () => {
    const r = egressSecretScan(req("prefix sk-short123 suffix"));
    expect(r.verdict).toBe("clean");
  });
});

describe("快速前缀与规则集单源同步（#28）", () => {
  // 最小匹配样例与规则 ID 一一对应；拆分拼接避免测试源码本身出现完整凭据字面量
  const samples: Readonly<Record<string, string>> = {
    "openai-sk": "s" + "k-" + "a".repeat(20),
    "anthropic-sk-ant": "s" + "k-" + "ant-" + "a".repeat(20),
    "github-ghp": "gh" + "p_" + "a".repeat(36),
    "aws-akia": "AK" + "IA" + "A".repeat(16),
    "pem-private-key": "-----BEGIN " + "RSA PRIVATE KEY-----",
  };

  it("每条规则都有最小匹配样例，且样例前缀被快速前置识别（新增规则漏配 prefix 会红）", () => {
    for (const rule of SECRET_SCAN_RULES) {
      const sample = samples[rule.id];
      expect(sample, `为规则 ${rule.id} 添加最小匹配样例`).toBeDefined();
      expect(rule.re.test(sample!)).toBe(true);
      rule.re.lastIndex = 0;
      expect(rule.prefix.length, `规则 ${rule.id} 缺少 prefix`).toBeGreaterThan(0);
      expect(sample!.startsWith(rule.prefix), `规则 ${rule.id} 的 prefix 不是命中样例的前缀`).toBe(true);
      expect(mayContainCredentialPrefix(sample!), `规则 ${rule.id} 的前缀未被快速前置识别（漏检）`).toBe(true);
    }
  });

  it("规则与样例双向齐全（新增/删除规则而样例未同步会红）；无前缀文本不误判", () => {
    expect(Object.keys(samples).sort()).toEqual(SECRET_SCAN_RULES.map((r) => r.id).sort());
    expect(mayContainCredentialPrefix("hello world, no credential shapes here")).toBe(false);
  });
});
