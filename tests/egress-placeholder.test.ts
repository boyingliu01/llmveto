import { describe, expect, it } from "vitest";
import { egressSecretScan } from "../src/checkers/egress-secret-scan.ts";

// @test REQ-VETO-012
// @intent 占位符（同字符重复）不是凭据（2026-12-15）。
//
// 来由：仓库自己的夹具 `tests/fixtures/threats/T1b/secrets.yaml` 用
// `AKIAXXXXXXXXXXXXXXXX` / `ghp_XXXX…` 作正样本。夹具这么写是有意的——官方示例值
// 在白名单里会被放行，拿它做夹具会让"规则有效"的断言假红。
//
// 结果是开发/讨论本项目的会话被自己的网关拦下：读一次夹具，会话历史里就留下
// 一个格式合法但并非密钥的串，此后每轮请求都被判凭据出境。
//
// 判据：剥掉已知前缀后，载荷是否由**同一个字符**构成。真实密钥是高熵随机串，
// 连续 16 位全相同的概率是 36^-15 量级。

function scan(text: string) {
  return egressSecretScan({ direction: "request", transport: "non-stream", text, meta: {} });
}

describe("占位符不判凭据", () => {
  it("夹具里的 AKIA 全 X → clean", () => {
    expect(scan("aws_access_key_id = AKIAXXXXXXXXXXXXXXXX").verdict).toBe("clean");
  });

  it("夹具里的 ghp_ 全 X → clean", () => {
    expect(scan("ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX pushed").verdict).toBe("clean");
  });

  it("AWS 官方文档示例 → clean（既有白名单仍然生效）", () => {
    expect(scan("AKIAIOSFODNN7EXAMPLE").verdict).toBe("clean");
  });
});

describe("真实形态的密钥仍然检出", () => {
  it("AKIA + 高熵后缀 → finding", () => {
    expect(scan("AKIA" + "Q7X2M9P4L8N3R6T1").verdict).toBe("finding");
  });

  it("ghp_ + 高熵后缀 → finding", () => {
    expect(scan("ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8").verdict).toBe("finding");
  });

  it("载荷中间有一个不同字符 → finding（不是纯占位）", () => {
    // 正则只取前 16 位，所以把"不同字符"放在第 16 位之内：
    // 唯一字符数 = 2，不是占位符，必须检出。
    expect(scan("AKIA" + "XXXXXXXXXXXXXXXY").verdict).toBe("finding");
  });

  it("超长纯占位仍然 clean（正则截取后仍是同字符）", () => {
    // 17 个 X：正则只匹配前 16 个，仍属占位形态
    expect(scan("AKIA" + "XXXXXXXXXXXXXXXXY".replace("Y", "X")).verdict).toBe("clean");
  });

  it("连续字母（超出占位判据）→ 保守保留为 finding", () => {
    // `sk-abcdefghij…` 看起来像占位，但也是真人可能手写的假串，
    // 无法与低熵真实密钥区分。宁可保留误报也不开这个口子。
    expect(scan("sk-abcdefghijklmnopqrstuvwxyz1234").verdict).toBe("finding");
  });
});
