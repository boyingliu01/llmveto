// @no-test-required: 测试在 tests/unit/scripts/changelog-section.test.ts（本文件被 tests 直接 import）
/**
 * CHANGELOG 节提取：从 CHANGELOG 文本里取某个版本的正文（`## [<version>]` 到下一个 `## `）。
 *
 * 抽成独立模块而不是留在 release-gate.mjs 里，理由是**可测性**：门禁脚本顶层有
 * `await main()`，import 即整链执行，其中的纯函数因此无法被单测触及。这段逻辑曾经
 * 带病发布过一次（heading 已含 `]` 又去检查一次 `]`，把存在的节判成缺失），而当时
 * 只有一次性的手工验证，没有可回归的断言。纯函数搬出来后，边界条件才钉得住。
 *
 * 判据必须与 .github/workflows/release.yml 的 GitHub Release 步保持同语义：那一侧用
 * awk 取同一段文本，去掉空白后为空即 fail-closed。两边的差异只有一处且本侧更严格，
 * 见 matchesHeading 的注释。
 *
 * 写成 `.ts` 而非 `.mjs`：`scripts/**\/*.ts` 在 tsconfig 的 include 内，函数签名因此
 * 受类型门约束；`.mjs` 没有声明文件，import 它的一方会退化成 any（实测 typecheck 报
 * TS7016）。release-gate.mjs 以 `node` 直接运行，而 Node 24 原生剥类型，无需构建。
 */

/**
 * 该行是否是这个版本的标题行。
 *
 * `heading` 已含收尾 `]`，所以只需确认其后是行尾或空白——**不能再检查一次 `]`**，
 * 那是把 `heading` 当成了不含 `]` 的前缀，会把 `## [0.16.3] - 2026-12-01` 判成不匹配。
 * 这个判定同时让 `## [0.16.3]` 不会吃掉 `## [0.16.30] - ...`（CI 的 awk 前缀匹配会吃，
 * 这是本地比 CI 严的唯一一处）。
 */
function matchesHeading(line: string, heading: string): boolean {
  return line.startsWith(heading) && /^(\s|$)/.test(line.slice(heading.length));
}

/**
 * 取 `version` 那一节的正文（不含标题行本身，保留行内空白与空行）。
 *
 * 找不到节、或节存在但正文为空，都返回 `""`——调用方只关心"能不能构成非空正文"，
 * 两种失败对 GitHub Release 是同一个后果（body 为空 → fail-closed）。
 *
 * @param text CHANGELOG 全文
 * @param version 不带 `v` 前缀的版本号，如 `0.16.3`
 */
export function changelogSection(text: string, version: string): string {
  const lines = String(text).split(/\r?\n/);
  const heading = `## [${version}]`;
  const out: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (!inside) {
      if (matchesHeading(line, heading)) inside = true;
      continue;
    }
    // 下一个二级标题即本节结束；三级标题（### Fixed 等）属于本节正文。
    if (line.startsWith("## ")) break;
    out.push(line);
  }
  return out.join("\n");
}

/**
 * 该节去掉所有空白后是否非空——即 GitHub Release 步的过闸判据。
 *
 * 单列一个函数是因为"节存在"与"节能用"是两件事：`## [0.16.3]` 后面若直接跟
 * `## [0.10.4]`，节存在但正文为空，CI 照样 fail-closed。
 */
export function hasReleaseBody(text: string, version: string): boolean {
  return changelogSection(text, version).replace(/\s/g, "").length > 0;
}
