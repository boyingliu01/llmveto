import * as syntheticSecrets from "./utils/synthetic-secrets.ts";
import { describe, expect, it } from "vitest";
import { egressSecretScan } from "../src/checkers/egress-secret-scan.ts";

// @test REQ-VETO-012
// @intent 明显占位符不是凭据：同字符重复、连续递增/递减字母数字游程，以及历史仓库夹具的精确摘要。
//
// 来由：仓库自己的夹具/测试曾用格式合法但并非密钥的串作正样本。开发或讨论本项目的
// 会话只要读到它们，会话历史里就留下一个“凭据”，此后每轮请求都会被自己的网关拦下。
//
// 判据（2026-12 调整，响应用户反馈的高频误报）：
//   1. 剥掉已知前缀后，载荷全为同一字符（连续 ≥16 位）；
//   2. 载荷含连续 ≥8 位递增/递减字母数字（如 abcdefgh / 12345678，忽略大小写）；
//   3. 与已登记的仓库历史合成夹具完整值的 SHA-256 相等（精确字节，不做模式推断）。
// 真实高熵密钥落入前两类判据的概率可忽略；第三类是逐字白名单。
// 新测试探针必须由 tests/utils/synthetic-secrets.ts 在运行时生成，不再静态写入。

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
    expect(scan(syntheticSecrets.syntheticAwsKey()).verdict).toBe("finding");
  });

  it("ghp_ + 高熵后缀 → finding", () => {
    const token = syntheticSecrets.syntheticGithubToken();
    expect(scan(token).verdict).toBe("finding");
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

  it("顺序字母占位 → clean（2026-12 放宽，消除高频误报）", () => {
    expect(scan("sk-" + "abcdefghijklmnopqrstuvwxyz").verdict).toBe("clean");
  });

  it("顺序字母被扰动后仍检出（不是整类模式豁免）", () => {
    const disturbed = "sk-" + "abcd" + "X" + "fghi" + "Y" + "jklm" + "Z" + "nopq" + "W" + "rstu" + "V" + "vwxy";
    expect(scan(disturbed).verdict).toBe("finding");
  });

  it("历史仓库合成夹具按完整摘要豁免", () => {
    const legacy = ["ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
    expect(scan(legacy).verdict).toBe("clean");
  });
});
