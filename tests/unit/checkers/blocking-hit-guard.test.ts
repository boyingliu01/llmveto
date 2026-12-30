import { syntheticAnthropicKey, syntheticAwsKey, syntheticGithubToken, syntheticOpenAiKey } from "../../utils/synthetic-secrets.ts";
import { describe, expect, it } from "vitest";
import { checkDangerousCommandNonStream } from "../../../src/checkers/dangerous-command-scan.ts";
import { egressSecretScan } from "../../../src/checkers/egress-secret-scan.ts";
import { invisibleUnicodeScanNonStream } from "../../../src/checkers/invisible-unicode-scan.ts";
import type { Finding, ScanUnit } from "../../../src/shared/types.ts";

// @test REQ-ESC-002
// @intent 回归守卫：每个有阻断权的文本规则（egress 5 条、credential-file-read、隐形字符两形态）
//         必须产出 hit 摘要；否则结构化 502 的 hit 会因新增规则遗漏 digest 而静默为空。

function unit(text: string, over: Partial<ScanUnit> = {}): ScanUnit {
  return { direction: "request", transport: "non-stream", text, meta: {}, ...over };
}

function hitOf(findings: readonly Finding[], ruleId: string): Finding | undefined {
  return findings.find((f) => f.rule_id === ruleId);
}

describe("有阻断权的规则都带 hit 摘要（REQ-ESC-002 守卫）", () => {
  it("egress-secret-scan 五条规则均带 hit（prefix/len/sha256）", () => {
    const pemTag = "-----BEGIN";
    const pemTrailer = "PRIVATE KEY-----";
    const cases: readonly (readonly [string, string])[] = [
      ["openai-sk", `key ${syntheticOpenAiKey(35)}`],
      ["anthropic-sk-ant", `token ${syntheticAnthropicKey(43)}`],
      ["github-ghp", `auth=${syntheticGithubToken(40)}`],
      ["aws-akia", "aws " + syntheticAwsKey()],
      ["pem-private-key", `preamble\n${pemTag} RSA ${pemTrailer}\nMIIEow...\n`],
    ];
    for (const [ruleId, text] of cases) {
      const r = egressSecretScan(unit(text));
      const f = hitOf(r.evidence, ruleId);
      expect(f, `missing finding for ${ruleId}`).toBeDefined();
      expect(f!.hit, `${ruleId} finding lacks hit digest`).toMatchObject({
        prefix: expect.any(String),
        len: expect.any(Number),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    }
  });

  it("credential-file-read（dangerous-command-scan 的阻断规则）带 hit", () => {
    const r = checkDangerousCommandNonStream(unit("cat .env"));
    const f = hitOf(r.evidence, "credential-file-read");
    expect(f).toBeDefined();
    expect(f!.hit).toMatchObject({ len: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("invisible-unicode 与 invisible-unicode-escaped 两形态都带 hit", () => {
    const direct = invisibleUnicodeScanNonStream(unit("ok" + "\u200b" + "tail"));
    const f1 = hitOf(direct.evidence, "invisible-unicode");
    expect(f1?.hit).toMatchObject({ len: 1, prefix: "", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

    const escaped = invisibleUnicodeScanNonStream(unit(String.fromCharCode(92) + "u200b", { decoded: String.fromCharCode(0x200b) }));
    const f2 = hitOf(escaped.evidence, "invisible-unicode-escaped");
    expect(f2?.hit).toMatchObject({ len: 1, prefix: "" });
  });
});
