import { describe, expect, it } from "vitest";
import { changelogSection, hasReleaseBody } from "../../../scripts/changelog-section.ts";

// @intent CHANGELOG 节提取同时服务于两处：本地 release:gate 的拦截，与 CI
//         .github/workflows/release.yml 里 awk 生成的 GitHub Release 正文。判据一旦
//         与 CI 不一致，本地放行而 CI 失败——而那一步跑在 tag 推送之后，tag 不可变。
//
//         这个文件存在的原因是一次真实的回归：v0.16.3 收紧 CHANGELOG 后，我为它写的
//         第一版门禁在 heading 已含 `]` 的情况下又检查了一次 `]`，把**存在的**节判成缺失。
//         当时只做了手工验证，没有断言可以回归；补这一批测试就是为了让同样的边界
//         下次直接变红，而不是靠人记得跑一次临时脚本。

/** 构造一段 CHANGELOG 文本：`## [ver]` 标题 + 正文，节之间用空行分隔。 */
function changelog(...sections: readonly string[]): string {
  return ["# Changelog", "", ...sections].join("\n");
}

describe("changelogSection：取出正确的那一节", () => {
  const text = changelog(
    "## [0.16.3] - 2026-12-01",
    "",
    "### Fixed",
    "",
    "- 私钥写到攻击者路径的问题已修",
    "",
    "## [0.10.4] - 2026-11-26",
    "",
    "### Added",
    "",
    "- 孤儿导出门禁",
  );

  it("只返回目标节，不含下一个标题及其内容", () => {
    const body = changelogSection(text, "0.16.3");
    expect(body).toContain("私钥写到攻击者路径的问题已修");
    expect(body).not.toContain("孤儿导出门禁");
    expect(body).not.toContain("## [0.10.4]");
  });

  it("不返回标题行本身（调用方自己拼标题）", () => {
    expect(changelogSection(text, "0.16.3").trimStart().startsWith("### Fixed")).toBe(true);
  });

  it("三级标题属于正文，不会被当作节边界", () => {
    expect(changelogSection(text, "0.16.3")).toContain("### Fixed");
  });

  it("能取出中间与最后一节", () => {
    expect(changelogSection(text, "0.10.4")).toContain("孤儿导出门禁");
    const tail = "## [0.1.0] - 2026-01-01\n\n- 最后一节";
    expect(changelogSection(tail, "0.1.0")).toContain("最后一节");
  });

  it("容忍 CRLF 换行（Windows checkout / 编辑器改写）", () => {
    const crlf = "## [0.16.3] - 2026-12-01\r\n\r\n- 正文\r\n\r\n## [0.10.4]\r\n\r\n- 别的\r\n";
    expect(changelogSection(crlf, "0.16.3")).toContain("正文");
    expect(changelogSection(crlf, "0.16.3")).not.toContain("别的");
  });
});

describe("changelogSection：版本号必须是精确匹配", () => {
  // 这是本侧比 CI 更严的唯一一处。CI 的 awk 用 `index($0, sec) == 1` 做纯前缀匹配，
  // 查 0.16.3 时会把 `## [0.16.30]` 那行也当成命中——本地不能跟着错。
  it("0.16.3 不会命中 0.16.30 的节", () => {
    const text = changelog("## [0.16.30] - 2026-12-02", "", "- 三十号的内容");
    expect(changelogSection(text, "0.16.3")).toBe("");
  });

  it("标题后无日期也认（`## [0.16.3]` 行尾即结束）", () => {
    const text = changelog("## [0.16.3]", "", "- 正文");
    expect(changelogSection(text, "0.16.3")).toContain("正文");
  });

  it("不把 0.16.3 的节当成 0.16 的节", () => {
    const text = changelog("## [0.16.3] - 2026-12-01", "", "- 正文");
    expect(changelogSection(text, "0.16")).toBe("");
  });
});

describe("hasReleaseBody：与 CI 的过闸判据同语义", () => {
  it("有正文 → true", () => {
    expect(hasReleaseBody(changelog("## [0.16.3] - 2026-12-01", "", "- 正文"), "0.16.3")).toBe(true);
  });

  it("版本不存在 → false", () => {
    expect(hasReleaseBody(changelog("## [0.16.3] - 2026-12-01", "", "- 正文"), "9.9.9")).toBe(false);
  });

  it("节存在但正文是空白 → false（节存在 ≠ 节能用）", () => {
    expect(hasReleaseBody(changelog("## [0.16.3] - 2026-12-01", "", "   ", "## [0.10.4]"), "0.16.3")).toBe(false);
  });

  it("节存在但紧接下一个标题 → false", () => {
    expect(hasReleaseBody(changelog("## [0.16.3] - 2026-12-01", "## [0.10.4] - 2026-11-26"), "0.16.3")).toBe(false);
  });

  it("空文件 → false（不抛异常：CHANGELOG 被误删时门禁要报 FAIL 而非崩溃）", () => {
    expect(hasReleaseBody("", "0.16.3")).toBe(false);
  });
});

describe("与真实仓库状态一致（防止门禁与 CHANGELOG 实况脱节）", () => {
  it("当前 package.json 的版本在 CHANGELOG 里有非空正文", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(import.meta.dirname, "..", "..", "..");
    // 读取失败要让失败原因自己说话（"文件不在" vs "节没写"），否则断言失败时
    // 看到的只是一个不相关的解析错误。
    const read = (name: string): string => {
      try {
        return readFileSync(join(root, name), "utf8");
      } catch (err) {
        throw new Error(`读取仓库文件失败：${name}（root=${root}）：${err instanceof Error ? err.message : String(err)}`);
      }
    };
    const version = JSON.parse(read("package.json")).version as string;
    // 这条断言的实际价值：改版本号却忘写 CHANGELOG 时，本地测试就红，
    // 不必等到 release:gate 或 tag 之后的 CI。
    expect(hasReleaseBody(read("CHANGELOG.md"), version)).toBe(true);
  });
});
