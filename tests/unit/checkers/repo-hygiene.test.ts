import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { egressSecretScan } from "../../../src/checkers/egress-secret-scan.ts";

// @test REQ-VETO-012
// @intent 仓库里不得再出现任何“可被本网关检测到”的静态凭据字面量（包括测试夹具）。
//         开发/讨论本项目的会话只要读到这种串，历史上下文就会在后续每轮请求里
//         触发阻断。正样本由 tests/utils/synthetic-secrets.ts 在运行时生成。
//         （历史已登记的合成夹具摘要由扫描器精确白名单兼容，本守卫仍会拦住新加入的串。）
describe("repo hygiene: no reportable static credential fixtures", () => {
  it("all tracked text files are clean for egress-secret-scan", () => {
    const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);
    const reportable: string[] = [];
    for (const file of files) {
      if (/^(dist|coverage|node_modules|\.worktrees)\//.test(file)) continue;
      let buf: Buffer;
      try {
        buf = readFileSync(file);
      } catch {
        continue;
      }
      if (buf.length > 4_000_000 || buf.includes(0)) continue;
      const text = buf.toString("utf8");
      const scan = egressSecretScan({ direction: "request", transport: "non-stream", text, meta: {} });
      if (scan.verdict !== "finding") continue;
      for (const ev of scan.evidence) {
        reportable.push(`${file} (${ev.rule_id}, len=${ev.hit?.len ?? "?"})`);
      }
    }
    expect(reportable).toStrictEqual([]);
  });
});
