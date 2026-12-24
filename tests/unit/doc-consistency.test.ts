import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { V1_MAPPING } from "../../src/policy/mapping.ts";

/**
 * S-DOCS（v2a 切片 SL-15）：文档订正的 grep 型守卫（AC-V2a-15 / AC-V2a-16①-⑦ +
 * 拍板项同批订正 #B/#C/#D/#G + AC-V2a-17 头名占位名订正）。
 *
 * 权威依据 = 冻结契约 `docs/plans/2026-09-27-v2a-requirements.md`：
 *   - 第 238 行 AC-V2a-15 —— REQ 登记表 T2c 行"缺口理由"须逐字包含
 *     `tool-call 参数路径 v1 实际未覆盖，v2a 起覆盖`，由本文件把守；
 *   - 第 239 行 AC-V2a-16 —— 七处订正（①-⑦）各有断言，由本文件把守，防表述漂移；
 *   - 第 240 行 AC-V2a-17 —— `x-llveto-session` 是占位名，定案头名复用既有
 *     `x-llmveto-session-id`（v2a 设计 D-06），订正并入本断言域 [R2 T-m1]；
 *   - 第 7 行设计批准记录 —— 拍板项 #B/#C/#G 的规约同批订正已随冻结契约落盘，本文件
 *     守其不被回退；#D（doctor 封闭枚举 4→6 的 v1 文字订正）属 BUILD 期 doc-consistency
 *     断言域，订正文本以 v2a 设计 D-03 / D-08 / D-12 / D-14 定案为准。
 *
 * @test REQ-V2a-10
 * @covers AC-V2a-15
 * @intent 文档订正的 grep 型守卫：把冻结契约里拍板的逐字短语钉住，防止后续改文档时表述漂移悄悄回退（只守"短语在不在"，不冒充语义评审）。
 * 断言风格与 `backlog-integrity.test.ts` 同族：读文件 → 断言包含/不包含。
 * 每条断言的失败信息点名"哪一处订正漂移了"（订正点编号 + 文件 + 期望短语）。
 *
 * 能力边界（成文优于假装覆盖）：本文件只守"逐字短语在不在"，不守语义真伪——
 * 把文档措辞改写并同时改本测试可以绕过，那类改动属切片契约变更，必须走显式 diff、
 * 走查可见；字符串检查不冒充语义评审。
 *
 * 落点说明（SL-15 切片契约的 file_budget=6）：⑥⑦ 的"REQ 登记表加注"落
 * `docs/issues/5-roadmap.md`（切片契约显式点名）；AC-V2a-15 短语双落点（需求文档 §7
 * T2c 行 + ROADMAP 加注节）。`docs/issues/1-req-threat-model.md`（登记表本体）不在
 * 本切片 file_budget 内，本文件不对它断言——见切片报告 concerns。
 */

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const REQ_REL = "docs/plans/2026-09-27-v2a-requirements.md";
const DESIGN_V1_REL = "docs/issues/2-design-v1.md";
const TEST_REL = "docs/issues/4-test-validation.md";
const ROADMAP_REL = "docs/issues/5-roadmap.md";
const README_REL = "README.md";

const read = (rel: string): string => readFileSync(`${REPO_ROOT}${rel}`, "utf8");

/** 全部短语都须出现；缺任何一个即红，红句点名缺的是哪个短语。 */
function expectContains(doc: string, phrases: readonly string[], drift: string): void {
  const missing = phrases.filter((p) => !doc.includes(p));
  expect(
    missing,
    `${drift} 漂移：以下逐字短语缺失（措辞被改写/删除即判红，订正文本不得意译）：\n  ${missing.join("\n  ")}`,
  ).toEqual([]);
}

/** 全部短语都不得出现；出现即红（旧表述回潮/占位名残留的探测方向）。 */
function expectNotContains(doc: string, phrases: readonly string[], drift: string): void {
  const present = phrases.filter((p) => doc.includes(p));
  expect(
    present,
    `${drift} 漂移：以下旧表述/占位名不得再出现（订正被回退或只改了一半）：\n  ${present.join("\n  ")}`,
  ).toEqual([]);
}

describe("doc-consistency（S-DOCS：AC-V2a-15/16 七处 + 拍板项同批订正的 grep 守卫）", () => {
  it("权威依据在位：需求文档 AC-V2a-15/16/17 三行与本守卫的指名未被移除（守卫自身的前提检查）", () => {
    expectContains(
      read(REQ_REL),
      [
        "AC-V2a-15",
        "AC-V2a-16",
        "AC-V2a-17",
        "tests/unit/doc-consistency.test.ts",
      ],
      "权威依据（需求文档 §6 第 238-240 行）",
    );
  });

  it("AC-V2a-15：REQ 登记表 T2c 行缺口理由含逐字短语（需求文档 §7 T2c 行 + ROADMAP 加注节双落点）", () => {
    const phrase = "tool-call 参数路径 v1 实际未覆盖，v2a 起覆盖";
    expectContains(
      read(REQ_REL),
      [phrase],
      "需求文档 §7 残余风险登记表申报变更表 T2c 行（AC-V2a-15）",
    );
    expectContains(
      read(ROADMAP_REL),
      [phrase],
      "docs/issues/5-roadmap.md 的 T2c 行缺口理由加注（AC-V2a-15）",
    );
  });

  it("① TEST 契约 #4 action_taken 行：degraded_observational 的可达性表述由 v1 fixture 不覆盖 订正为 v2a 起覆盖", () => {
    const doc = read(TEST_REL);
    expectContains(
      doc,
      ["verify schema 须允许该枚举但 v2a 起覆盖"],
      "① TEST 契约 #4 action_taken 行（degraded_observational 订正为 v2a 起覆盖）",
    );
    expectNotContains(
      doc,
      ["v1 fixture 不覆盖"],
      "① TEST 契约 #4 action_taken 行（旧表述 v1 fixture 不覆盖 须已被替换）",
    );
  });

  it("② TEST 契约 #4 action_taken 行：枚举可达性断言更新为 v1 记录集内仍为 0", () => {
    expectContains(
      read(TEST_REL),
      ["v1 记录集内仍为 0"],
      "② TEST 契约 #4 action_taken 行（v1 记录集内仍为 0）",
    );
  });

  it("③ TEST 契约 #4 canary 字段：保留位加注（v2a 起仍恒 null，命中写 findings[]）", () => {
    expectContains(
      read(TEST_REL),
      ["保留位（v2a 起仍恒 null，命中写 `findings[]`）"],
      "③ TEST 契约 #4 canary 字段（保留位加注）",
    );
  });

  it("④ README §CLI：列出全部命令（含 canary rotate 与 v3 新增），doctor 封闭枚举同步", () => {
    // v0.13 文档重写：原先守的是「command set 5→6」这句 v2a 时期的措辞，
    // 那锁死的是**当时的写法**而不是**当时的约定**。现在守约定本身：
    // README 的 CLI 章节必须列出用户实际可用的命令。
    const doc = read(README_REL);
    expectContains(
      doc,
      [
        "llmveto canary rotate",
        "llmveto fingerprint",
        "llmveto audit",
        "llmveto tls init",
        "doctor.canary-registry",
        "doctor.coverage-counters",
      ],
      "④ README §CLI（命令清单 + doctor 封闭枚举同步）",
    );
    expectNotContains(
      doc,
      ["v1 is frozen at 5 commands", "`canary rotate` (canary rotation) belong to v2"],
      "④ README §CLI（旧的 5 命令冻结表述与 canary rotate 属 v2 的旧句须已被替换）",
    );
  });

  it("④ README 覆盖表：T2b 明确未覆盖，且『部分』覆盖必须带边界说明", () => {
    // v0.13 文档重写：原文按版本分段，现改为按威胁列表。
    // 守的约定不变——文档必须说清**没覆盖什么**，且「部分覆盖」不能只给标签不给边界。
    const doc = read(README_REL);
    expectContains(
      doc,
      [
        "T2b",
        "Not covered",
        "Partial",
      ],
      "④ README 覆盖表（T2b 未覆盖 + 部分覆盖需边界）",
    );
    // 「部分」的每一行都要在下方有对应的边界解释，不能只给标签
    expectContains(
      doc,
      ["documented boundary", "cannot detect exfiltration"],
      "④ README『部分』覆盖必须给出具体边界，不能只贴标签",
    );
  });

  it("⑤ TEST 契约 #4 latency 行 + reason 行：背离登记加注（标量 total_ms 语义 / 可选位自 v2a 实装）", () => {
    expectContains(
      read(TEST_REL),
      [
        "v1 实现为标量 `total_ms` 语义，`{ttft_ms, request_gate_ms, scan_ms}` 四元组未实装（背离，排期未定）",
        "v1 契约有此可选位、实现自 v2a 起实装，词汇表 = §4.5 六值",
      ],
      "⑤ TEST 契约 #4（latency 行 + reason 行背离加注）",
    );
  });

  it("⑥ ROADMAP：REQ 登记表 T4a 行加注（链内不落上游自报 usage / cache_reported 原值）", () => {
    expectContains(
      read(ROADMAP_REL),
      ["链内不落上游自报 `usage` / `cache_reported` 原值（契约 #4 可选位未实装），v2a 判定仅取 `ScanUnit.meta.usage`"],
      "⑥ docs/issues/5-roadmap.md 的 T4a 行加注（AC-V2a-16⑥）",
    );
  });

  it("⑦ ROADMAP：REQ 登记表 T2c 行能力边界加注（流式 findings[].offsets 在 v1 不可用）", () => {
    expectContains(
      read(ROADMAP_REL),
      ["流式命中在 v1 的 `findings[].offsets` 不可用（网关侧游标双重推进，§5 第四处），v2a 修复后方可作定位取证"],
      "⑦ docs/issues/5-roadmap.md 的 T2c 行能力边界加注（AC-V2a-16⑦）",
    );
  });

  it("#B 需求文档 §4.3：离线轮换许可按 D-03 窄化（标记文件 canary-rotate.request 零字节哨兵，网关启动序消费）", () => {
    expectContains(
      read(REQ_REL),
      ["canary-rotate.request", "零字节哨兵", "由网关下次启动时消费并执行轮换"],
      "#B 需求文档 §4.3 registry 唯一写者行（离线轮换窄化为标记文件）",
    );
  });

  it("#C 需求文档 §7 P4 第⑦条：无声明 tools 即漏检（只扩披露不扩能力；已随设计批准落盘，本条守其不被回退）", () => {
    expectContains(
      read(REQ_REL),
      ["⑦ [设计批准 2026-09-29 #C]", "请求未声明任何 `tools` 时", "属漏检"],
      "#C 需求文档 §7 P4 漏检族第⑦条",
    );
  });

  it("#D v1 DESIGN：doctor 封闭枚举 4→6 文字订正（新增 canary-registry 与 coverage-counters，AC-VETO-008-02 同批）", () => {
    expectContains(
      read(DESIGN_V1_REL),
      [
        "doctor.canary-registry",
        "doctor.coverage-counters",
        "由 v1 的 4 项扩为 6 项",
        "AC-VETO-008-02 文字同批订正",
      ],
      "#D docs/issues/2-design-v1.md 的 doctor 检查项封闭枚举（AC-VETO-008-02 同批订正）",
    );
  });

  it("#G 需求文档 AC-V2a-25：offsets 计量单位钉死为 UTF-16 code unit index（已随设计批准落盘，本条守其不被回退）", () => {
    expectContains(
      read(REQ_REL),
      ["计量单位钉死 [设计批准 2026-09-29 #G]", "UTF-16 code unit index"],
      "#G 需求文档 AC-V2a-25（offsets 计量单位）",
    );
  });

  it("AC-V2a-17：占位头名 x-llveto-session 已订正为 x-llmveto-session-id（需求文档与 README 无残留）", () => {
    const req = read(REQ_REL);
    const readme = read(README_REL);
    expectContains(
      req,
      ["x-llmveto-session-id"],
      "AC-V2a-17 需求文档（定案头名 x-llmveto-session-id，v2a 设计 D-06）",
    );
    expectNotContains(
      req,
      ["x-llveto-session"],
      "AC-V2a-17 需求文档（占位名 x-llveto-session 须全部订正，含 §4.3 / AC-V2a-17 / §10.1-10）",
    );
    expectNotContains(
      readme,
      ["x-llveto-session"],
      "AC-V2a-17 README（占位名不得引入；docs 里如有同占位名一并订正的守卫方向）",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// v2b-A（SPEC-V2BA-001）文档守卫：REQ-V2bA-13(b) / REQ-V2bA-12 / REQ-V2bA-17
// ─────────────────────────────────────────────────────────────────────────────

describe("v2b-A 文档守卫（REQ-V2bA-13b / REQ-V2bA-12）", () => {
  const read = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

  it("能力矩阵存在，且逐字写明两种新协议上金丝雀不注入（AC-V2bA-13b）", () => {
    const matrix = read("docs/protocol-capability-matrix.md");
    // 三列线格式都必须在场
    for (const col of ["Chat Completions", "Anthropic Messages", "OpenAI Responses"]) expect(matrix).toContain(col);
    // "失去的能力"必须逐条列，不是一句"部分支持"
    expect(matrix).toContain("失去");
    expect(matrix).toContain("显式不注入");
  });

  it("KNOWN-ISSUES 登记了 T1a 在两种新协议上的缺口（AC-V2bA-13c）", () => {
    const issues = read("docs/KNOWN-ISSUES.md");
    expect(issues).toContain("canary injection is chat-only");
    expect(issues).toContain("inject_skipped");
    expect(issues).toContain("protocol-capability-matrix.md");
  });

  it("KNOWN-ISSUES 登记了三条出境通道的边界（body / URL / 头 / 压缩）", () => {
    const issues = read("docs/KNOWN-ISSUES.md");
    expect(issues).toContain("Real HTTP headers are outside the scan surface");
    expect(issues).toContain("Transport-compressed bodies are rejected");
  });

  it("KNOWN-ISSUES 登记了未知形态 fail-closed 的作用域边界", () => {
    const issues = read("docs/KNOWN-ISSUES.md");
    expect(issues).toContain("shape_unrecognized");
    expect(issues).toContain("unmanaged");
  });

  it("可追溯表存在，且每个受管字段都有文档出处（AC-V2bA-12a）", () => {
    const prov = read("docs/protocol-field-provenance.md");
    for (const field of ["ANTHROPIC_BASE_URL", "model_providers", "apiBaseUrl"]) expect(prov).toContain(field);
    // 每条必须带核对日期与原文摘录，而不是只有链接
    expect(prov).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(prov).toContain("原文");
  });

  it("smol-toml 的许可与版本进了台账（AC-V2bA-12b）", () => {
    const licenses = read("docs/licenses.md");
    expect(licenses).toContain("smol-toml");
    expect(licenses).toContain("BSD-3-Clause");
    expect(licenses).toContain("1.9.1");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 能力表与策略映射的一致性（issue #7）：README 的 "What it does" 表说漏了
// `tool-call-shape`（v2a 加的 block 类 checker），且全文没写「8 个里 3 个能阻断」。
// 这条守卫把 README 里点名的 block checker 集合钉到 `V1_MAPPING` 上——改映射就得改文档。
// ─────────────────────────────────────────────────────────────────────────────

describe("README 能力表与 V1_MAPPING 一致（issue #7 防再漂移）", () => {
  const readRel = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");
  /** V1_MAPPING 里 finding === "block" 的 checker 集合（唯一权威来源）。 */
  const blockCheckers = (): string[] =>
    Object.entries(V1_MAPPING)
      .filter(([, m]) => m.finding === "block")
      .map(([id]) => id);
  /**
   * 取 "What it does" / "它做什么" 那一节（到下一个 `## ` 之前）。
   * 断言必须限定在这一节里：checker 名字在威胁矩阵里也出现过，全文 grep 会在
   * "表里根本没写" 的情况下通过——那就不是守这个约定。
   */
  const abilitySection = (doc: string, heading: string): string => {
    const text = readRel(doc);
    const start = text.indexOf(`## ${heading}`);
    if (start < 0) throw new Error(`${doc} 缺 '## ${heading}' 节`);
    const rest = text.slice(start + heading.length + 3);
    const next = rest.indexOf("\n## ");
    return next < 0 ? rest : rest.slice(0, next);
  };

  it("三处能阻断的 checker 都在 V1_MAPPING 里，且两份 README 的能力节里点名了它们", () => {
    const blocked = blockCheckers();
    expect(blocked.length, "V1_MAPPING 的 finding→block checker 数变了，README 的能力表要跟着改").toBe(3);
    for (const [doc, heading] of [
      ["README.md", "What it does"],
      ["README.zh-CN.md", "它做什么"],
    ] as const) {
      const section = abilitySection(doc, heading);
      for (const id of blocked) {
        expect(section, `${doc} 的「${heading}」节里没有点名能阻断的 checker ${id}`).toContain(id);
      }
    }
  });

  it("两份 README 都写了「8 个里 3 个能阻断」", () => {
    expect(readRel("README.md")).toMatch(/3 of the 8 checkers can block/);
    expect(readRel("README.zh-CN.md")).toMatch(/8 个 checker 里有 3 个/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// issue #13：docs/FEEDBACK.md 让用户"选一个模板"，但 .github/ 下没有 ISSUE_TEMPLATE/。
// 指引指向不存在的模板 —— 与 #9 的 SECURITY.md 0.2.x 同型。这里把两者钉在一起。
// ─────────────────────────────────────────────────────────────────────────────

describe("FEEDBACK.md 提到的 issue 模板真的存在（issue #13）", () => {
  const REPO = fileURLToPath(new URL("../../", import.meta.url));
  const exists = (rel: string): boolean => existsSync(`${REPO}${rel}`);

  it("FEEDBACK.md 说的三类模板都有对应文件", () => {
    const feedback = readFileSync(`${REPO}docs/FEEDBACK.md`, "utf8");
    expect(feedback).toContain("Select the appropriate template (Bug Report / Feature Request / Question)");
    for (const file of ["bug_report.md", "feature_request.md", "question.md"]) {
      expect(exists(`.github/ISSUE_TEMPLATE/${file}`), `缺 .github/ISSUE_TEMPLATE/${file}`).toBe(true);
    }
  });

  it("每个模板都有 GitHub 认的 front matter：name 与 about（issue 形式是 name/description）", () => {
    for (const file of ["bug_report.md", "feature_request.md", "question.md"]) {
      const text = readFileSync(`${REPO}.github/ISSUE_TEMPLATE/${file}`, "utf8");
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
      expect(fm, `${file} 没有 YAML front matter`).not.toBeNull();
      expect(fm?.[1]).toMatch(/^name:\s*\S/m);
      expect(fm?.[1]).toMatch(/^about:\s*\S/m);
    }
  });

  it("config.yml 存在且是合法 YAML（安全报告指向私密渠道，不是公开 issue）", () => {
    const cfg = readFileSync(`${REPO}.github/ISSUE_TEMPLATE/config.yml`, "utf8");
    expect(cfg).toMatch(/^blank_issues_enabled:\s*(true|false)/m);
    expect(cfg).toContain("security/advisories/new");
    expect(cfg).toContain("SECURITY.md");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// issue #10：CHANGELOG 里有节、npm 上没有那个版本。读者照 CHANGELOG 去
// `npm i llmveto@0.17.33` 会 ETARGET。这里把「说明段还在」和「列出的版本确实
// 在 CHANGELOG 里有节」钉住——不联网，联网的对照是 release.yml 的 post-publish 步。
// ─────────────────────────────────────────────────────────────────────────────

describe("CHANGELOG 顶部说明了「不在 npm 上的版本」（issue #10）", () => {
  const REPO = fileURLToPath(new URL("../../", import.meta.url));
  const changelog = readFileSync(`${REPO}CHANGELOG.md`, "utf8");

  it("有一节叫 Coverage gaps and versions that are not on npm", () => {
    expect(changelog).toMatch(/^## Coverage gaps and versions that are not on npm/m);
  });

  it("被列为未发布的版本号，在 CHANGELOG 里都真的有节", () => {
    // 只取"从未发布"那一条：第二条 bullet 列的是「npm 有、CHANGELOG 无」的版本，
    // 它们的号在 CHANGELOG 里本来就没节 —— 把它也扫进来会永远红。
    const neverLine = /versions that were never published[\s\S]*?(?=\n- \*\*)/i.exec(changelog)?.[0] ?? "";
    const ids = [...neverLine.matchAll(/`(\d+\.\d+\.\d+)`/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(changelog.includes(`## [${id}]`), `CHANGELOG 没有 ${id} 的节`).toBe(true);
    }
  });

  it("写明 npm i 会 ETARGET，并给出与 npm 上不同的那一侧（有节无 npm）", () => {
    expect(changelog).toContain("ETARGET");
    expect(changelog).toContain("0.17.12");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// issue #12：仓库里没有一个数字来自真实中转站，读者也没有一条可跟随的验证路径。
// 这里守两件事：① 两份 README 都有「如何自己验证」这一节，并点出三条各自独立的
// 验证入口；② 这一节必须自己承认"全部是自证"——否则它就是又一个读起来像
// 第三方实测的段落。判据守**约定**（这一节存在并自我披露边界），不守措辞。
// ─────────────────────────────────────────────────────────────────────────────

describe("README 有可跟随的「如何自己验证」一节（issue #12）", () => {
  const README_EN = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
  const README_ZH = readFileSync(fileURLToPath(new URL("../../README.zh-CN.md", import.meta.url)), "utf8");
  /** 取某个 H2 节（到下一个 `## ` 之前）——纯字符串切片，不碰 IO。 */
  const h2Section = (text: string, doc: string, heading: string): string => {
    const start = text.indexOf(`## ${heading}\n`);
    if (start < 0) throw new Error(`${doc} 缺 '## ${heading}' 节`);
    const rest = text.slice(start + heading.length + 4);
    const next = rest.indexOf("\n## ");
    return next < 0 ? rest : rest.slice(0, next);
  };

  for (const [doc, text, heading] of [
    ["README.md", README_EN, "How to verify yourself"],
    ["README.zh-CN.md", README_ZH, "如何自己验证"],
  ] as const) {
    it(`${doc} 的「${heading}」节同时给出 relay 矩阵与真实上游 bench 的入口`, () => {
      const section = h2Section(text, doc, heading);
      // 两条入口各自独立：一条把 nightly 才跑的 13 对手矩阵显式打开，
      // 一条是唯一需要真实 key 的真实网络基准。
      expect(section, `${doc} 没给出 RELAY_MATRIX=1 的入口`).toContain("RELAY_MATRIX=1");
      expect(section, `${doc} 没给出真实上游 bench 的入口`).toContain("http-harness-real.ts");
      expect(section, `${doc} 没给出真实上游需要的环境变量`).toContain("LLMVETO_BENCH_REAL_UPSTREAM");
    });
  }

  it("两份 README 都区分自证与真实流量证据，并给出可复现的离线回放入口（#12/#30）", () => {
    for (const doc of [README_EN, README_ZH]) {
      expect(doc).toMatch(/self-verification|自证/i);
      expect(doc).toContain("audit tool-shape --from-dsh");
      expect(doc).toContain("issue #27");
      expect(doc).not.toMatch(/nobody has done that yet|没有任何人跑过/);
    }
  });
});
