# Sprint Decisions — sprint-20260914-49

## Decision DR-001
- **Phase**: 1/6 PREP
- **Question**: 测试运行器选 vitest 还是 bun test（DESIGN issue 写的技术栈是 "TypeScript + Bun"）
- **Options**: (a) `bun test`；(b) vitest（+ `@vitest/coverage-v8`）；(c) 双跑
- **Choice**: **(b) vitest**；Bun 退居包管理 + daemon 运行时 + 单二进制编译目标
- **Rationale**: 全局 xp-gate pre-commit 钩子对 TypeScript 项目固定执行 `npx vitest run --coverage`，并读取 `coverage/coverage-summary.json` 判 80% 阈值——用 `bun test` 会本地绿、提交红（首次提交即被此因阻断）。附带收益：测试跑在真实 Node 上，直接验证"兼容 Node ≥ 18"这条设计约束；因此运行时代码必须以 Node API（`node:http`/`node:crypto`/Web Streams）为准，Bun-only API 禁用
- **Timestamp**: 2026-09-14T11:20:00+08:00

## Decision DR-002
- **Phase**: 1/6 PREP
- **Question**: 保护分支 main 上如何隔离 sprint 工作
- **Options**: (a) `git worktree` 隔离；(b) in-place 分支；(c) `--no-isolate`
- **Choice**: **(b) in-place 分支** `sprint/2026-09-14-01`
- **Rationale**: 仓库零提交（unborn HEAD），`git worktree add` 无 base commit 可用而失败。分支本身仍满足隔离意图：main 未被写入任何提交，sprint 全部工作经 PR 首次合入 main
- **Timestamp**: 2026-09-14T11:21:00+08:00

## Decision DR-003
- **Phase**: 1/6 PREP
- **Question**: AUTO-ESTIMATE 规模分类
- **Options**: lightweight / standard / complex
- **Choice**: **complex**（用户已确认，见 DR-005 的 AskUserQuestion 三项决策）
- **Rationale**: 绿地系统、6 个分层、流式零缓冲网络 I/O、密码学哈希链、daemon 生命周期、fail-closed 安全语义、p95<5ms 性能预算、正负 fixture 双矩阵、跨真实客户端 E2E
- **Timestamp**: 2026-09-14T11:22:00+08:00

## Decision DR-004
- **Phase**: 1/6 PREP
- **Question**: pre-commit Gate 6 要求架构约束文件，如何满足
- **Options**: (a) `.architecture-skip` 豁免文件；(b) `archlint init` 生成配置；(c) 生成配置 + 手写分层契约
- **Choice**: **(c)** — `.archlint.yaml`（异味检测配置）+ `architecture.yaml`（7 层依赖方向契约）
- **Rationale**: (a) 是绕过门禁，与项目"安全检查失败不放行"的立身原则自相矛盾，拒绝。(b) 只覆盖异味，不覆盖依赖方向；而"checker 必须是纯函数、不得 import 网关"是可测试性契约 #2，属核心不变量，需显式成文并在 BUILD 期由 `architecture-boundaries.test.ts` 断言执行
- **Timestamp**: 2026-09-14T11:23:00+08:00

## Decision DR-005
- **Phase**: 2/6 DESIGN（进入 Phase 2 前）
- **Question**: 规模分类 / 本期范围 / DESIGN 强度
- **Options**: 规模 {lightweight|standard|complex}；范围 {仅 v1 MVP | v1+v2 | 全量}；DESIGN {评审批准式 | 直接产出 spec}
- **Choice**: **complex** / **仅 v1 MVP** / **评审批准式**（三项均为用户选择的推荐项）
- **Rationale**: 用户显式确认；评审批准式要求 R1 需求评审 + R2 delphi-review 双通过后才进 BUILD
- **Timestamp**: 2026-09-14T14:05:00+08:00

## Decision DR-006 — 流式阻断语义：零缓冲 + 终止流（不引入缓冲窗口）
- **Phase**: 2/6 DESIGN / R1 修订
- **Question**: SSE 零缓冲与 fail-closed 阻断物理冲突时如何取舍（三专家 3/3 命中，P-01）
- **Options**: (a) 保留零缓冲，流式命中=终止流 + 明文声明"已转发字节不可撤回"；(b) 引入 1-chunk（或 N-chunk）缓冲窗口后再判定，换取真字节级阻断；(c) 流式路径不做阻断，仅告警
- **Choice**: **(a)**，并把该取舍写成 REQ §行为矩阵 场景 4 的明文承诺 + fixture `expected.observables` 可断言字段
- **Rationale**: 本项目威胁模型认定"网关变慢 → 用户绕过网关"是比"半截字节泄漏"更高概率的失效路径（性能即安全属性，DESIGN 原论证）。(c) 会让 T2c 的"可阻断"主张整体失效，与立项理由冲突。取舍必须成文而非隐含：v1 的"阻断"粒度是响应级不是字节级，且 agent 若在终止前已执行半截 tool-call 属未覆盖范围（登记表 T2a 行）
- **影响**: REQ §行为矩阵 / §`redact` 期次声明；TEST 契约 #3 `expected.observables`；ROADMAP v1 验收第 4 条
- **Timestamp**: 2026-09-14T15:10:00+08:00

## Decision DR-007 — 术语定案：verdict（checker）与 action（policy）两层分离
- **Phase**: 2/6 DESIGN / R1 修订
- **Question**: `verdict` 与 `action` 在 4 处文档混用同一枚举，fixture `expected.verdict: block` 与"checker 不做策略决策"不变量冲突（P-06）
- **Options**: (a) 统一为单层 verdict；(b) 两层分离：checker 出 `verdict ∈ clean|finding|error`，policy 出 `action ∈ allow|warn|redact|block`；(c) 保留混用但在 fixture 加注释
- **Choice**: **(b)**，并连带定案 `verdict=error → action=block`（fail-closed）、`redact` 移出 v1（流式物理不可执行）、v1 策略映射为**内置固定表**（可配置性属 v3）
- **Rationale**: (a) 会让 checkers 层承担策略知识，直接摧毁可测试性契约 #2 与 architecture.yaml 的 import 边界；(c) 无法消除 CI 断言歧义。ROADMAP 原文"v3 才有 per-checker 动作"与"v1 要求 block E2E"矛盾，故澄清为：v1 已有不可配置的 action 映射，v3 交付的是可配置化
- **Timestamp**: 2026-09-14T15:12:00+08:00

## Decision DR-008 — "全部流量过闸"降级为受管配置封闭枚举
- **Phase**: 2/6 DESIGN / R1 修订
- **Question**: v1 首要验收"doctor 可证明 OpenCode 全部 provider 流量过闸"是不可证伪全称命题（P-03，3/3 命中）
- **Options**: (a) 保留原文，靠 nightly 人工抽查；(b) 改为封闭枚举断言（配置覆写 + 探测过闸 + 旁路清单声明）；(c) 把流量级 100% 过闸整体推到 v3
- **Choice**: **(b)**：适配器必须导出 `MANAGED_CONFIG_IDS`（受版本控制契约），doctor 遍历该枚举逐条断言 + 每路径回放探测请求并在 evidence 中命中；同时 (c) 的一部分并入——文档明示"v1 不具备发现旁路的能力"（审计缺口检测属 v3）
- **Rationale**: 硬验收里写不可证伪命题等于没有门槛，且会永远"差一点达标"。封闭枚举把命题变成可 CI 断言的形式；枚举本身可版本化、可扩展，v2 新增客户端即新增枚举项，承诺强度与实际能力始终对齐
- **Timestamp**: 2026-09-14T15:15:00+08:00

## Decision DR-009 — v1 自带 mock-upstream，evil-relay 明确归 v2
- **Phase**: 2/6 DESIGN / R1 修订
- **Question**: v1 验收的 fixture/E2E 依赖 evil-relay（ROADMAP 排 v2）与金丝雀（v2）→ v1 无法独立验收（P-04，3/3 命中）
- **Options**: (a) evil-relay 提前进 v1；(b) v1 只做最小 mock-upstream，E2E 载体换成它，evil-relay 留 v2；(c) v1 取消 E2E 验收
- **Choice**: **(b)**：v1 交付纯 TS 声明式 `mock-upstream`（可按 fixture 逐 chunk 吐出、可注入自定义 chunk 边界以构造跨切分对抗样本）；evil-relay 定位为"v2 全量 9 对手 + 双矩阵"。(c) 不可接受——fail-closed 是项目立身主张，无 E2E 即未验证
- **Rationale**: (a) 会把 fpverify 的 Python 运行时与 docker 依赖拖进 v1 关键路径（见 REUSE 与 G-FP 门）。mock-upstream 同时解决了另一问题：跨 chunk 切分样本必须能**控制 chunk 边界**，evil-relay 作为整体模拟器不提供该粒度
- **Timestamp**: 2026-09-14T15:18:00+08:00

## Decision DR-010 — 安全类 checker 超时 = 拒绝，且性能预算拆为三台门
- **Phase**: 2/6 DESIGN / R1 修订
- **Question**: DESIGN 原"checker 超预算 → 降级异步、绝不阻塞流"对 `egress-secret-scan` 等价 fail-open，直接违反 REQ 目标#3；TTFT 口径不含请求侧扫描耗时（P-02，3/3 命中）
- **Options**: (a) 保留降级条款，靠文档提醒；(b) 区分安全类/观测类：安全类强制同步 + **超时=block**，观测类可降级；预算拆成 G1 TTFT / G2 请求侧增量（按 body 分档）/ G3 扫描超时三台独立门
- **Choice**: **(b)**，并定 G1 p95<5ms & p99<12ms、G2 ≤8KB:3ms / ≤64KB:10ms / ≤512KB:40ms、G3 50ms；实测不达标须走 ADR 修订并公开记录，禁止静默放宽
- **Rationale**: "安全检查失败不放行"是本项目区别于质量门禁 SKIP 语义的唯一硬差异，超时是失败的一种，不能例外。G2 阈值是**承诺值而非实测值**，故显式挂 G-BENCH 前置门逼 BUILD 期先实测——这一诚实标注本身是 R1 要求消除"不可证明承诺"的一部分
- **Timestamp**: 2026-09-14T15:20:00+08:00


## Decision DR-011 — v2 走完整 Sprint Flow（复杂级）
- **Phase**: 1/6 PREP / AUTO-ESTIMATE
- **Question**: AUTO-ESTIMATE 实测 18 处触点、跨 7 个 src 目录、新增 export >5、预估 >10 文件 / >500 LOC（超复杂阈值 2 倍），是否接受"复杂 → 完整 6 阶段"流程
- **Options**: (a) 接受复杂/完整流程；(b) 降级标准流程；(c) 先只跑 DESIGN 看完设计再定
- **Choice**: **(a)** 接受复杂 / 完整 Sprint Flow
- **Rationale**: 客观指标全部落在复杂区间，且 v2 触碰 evidence schema 冻结契约（见 DR-012），降级会低估回归面
- **Timestamp**: 2026-09-27T17:40:00+08:00

## Decision DR-012 — v2 拆两刀：v2a 检测核心 / v2b 运营面
- **Phase**: 1/6 PREP / 范围切分
- **Question**: roadmap §v2 有 7 条相互独立的交付线（4 checker、金丝雀、指纹巡检、计费对账+report、evil-relay 双矩阵 CI、3 个新接入、CI 化），超过单 sprint 常规预算，如何切
- **Options**: (a) 全量 v2 单 sprint；(b) 拆两刀 v2a 检测核心 + v2b 运营面；(c) 拆三刀只做 4 checker + 金丝雀
- **Choice**: **(b)** 拆两刀。本 sprint = **v2a**：evidence schema 扩版决策 + 4 个新 checker（thinking-signature-presence / tool-call-shape / usage-reconcile / fingerprint-probe）+ 金丝雀引擎与 `canary rotate` CLI + evil-relay 模拟器与双矩阵 CI 化。**v2b** 顺延：周期性指纹巡检 + provider 信任分、计费对账与 `report` CLI、Claude Code / Codex / promptfoo 接入扩展
- **Rationale**: v2a 的判据是"能被 evidence 与 CI 证明"——4 个 checker 与金丝雀都落在同一条过闸/取证链上，且共享同一处 schema 契约变更，拆开会造成 schema 改两次。v2b 三条线是纯运营面（巡检调度 / 出报告 / 多客户端覆写），与检测语义正交，可独立验收。v1 已有教训：走查在大批次文档上不收敛（见 [[r10-batch-pending]]），砍范围优于砍深度
- **Timestamp**: 2026-09-27T17:42:00+08:00

## Decision DR-012a — 订正 DR-012 的 v2a checker 清单（fingerprint-probe 移出）
- **Phase**: 2/6 DESIGN / R1 访谈 Q5
- **Question**: DR-012 把 `fingerprint-probe` 写进 v2a 的 4 个新 checker。它该留在 v2a 还是并入 v2b 巡检
- **Options**: (i) 留 v2a；(ii) 移出 v2a，与 v2b 周期性巡检合并
- **Choice**: **(ii)** 移出。v2a 新增 checker 实为 **4 个**：`tool-call-shape` / `thinking-signature-presence` / `usage-reconcile` / `canary-return-scan`（§4.1 分类归属总表为准）
- **Rationale**: `fingerprint-probe` 的判定内核是序贯检验，其消费者是 v2b 的周期巡检与 provider 信任分；单独在 v2a 落地等于交付一个无消费者的探测器。且"探针"要求网关主动向上游发已知 prompt，与 T1a 的"最小暴露"承诺顶牛。ROADMAP §v2 原列 5 类，减此项后与 §4.1 四行一致
- **Timestamp**: 2026-09-28T08:00:00+08:00

## Decision DR-013 — 金丝雀不扩 evidence schema，命中写成 findings 条目
- **Phase**: 2/6 DESIGN / R1 访谈 Q1
- **Question**: canary 命中要不要给 evidence 加字段？TEST 契约 #4 的 `evidence_version: 1` 字段表已冻结，`src/evidence/schema.ts` 里 `canary` 恒 `null`（AC-VETO-007-05）
- **Options**: (a) 加 `canary` 字段并升 `evidence_version`；(b) 同 version 下形状分叉；(c) 不动 schema，命中落 `findings[]`（`checker:"canary-return-scan"`, `rule_id:"canary-<id>"`），`canary` 字段永久恒 `null` 成为**保留位**，轮换状态入 state 目录不进链
- **Choice**: **(c)**
- **Rationale**: (a) 会让同一 `evidence_version` 下新旧链字段形状不同，v3 的 Gate LS 要背双版本断言；(b) 直接破坏"版本号即形状契约"。(c) 的代价是"有 canary 字段但没有内容"的观感误导，故必须把它显式定义为**保留位**并写进 CONTEXT.md，防止后来者拿字段存在当能力证据
- **Timestamp**: 2026-09-28T08:02:00+08:00

## Decision DR-014 — canary 由网关注入，位置固定末条 message 尾部，按 session 轮换
- **Phase**: 2/6 DESIGN / R1 访谈 Q2
- **Question**: 谁注入、注入在哪、多久换
- **Options**: (a) 网关注入 + 末条 message content 尾部 + session 级轮换；(b) 注入 `system`；(c) 客户端自管
- **Choice**: **(a)**，不碰 `system`
- **Rationale**: `system` 是对话的语义骨架且常被上游单独处理，注入它等于改变请求的类别；末条尾部是纯追加，可用"既有字节逐字节不变"证伪。(c) 把防护能力交给被防护对象，与网关定位矛盾。注入是**新增**字节，因此不属于 `redact`、不受"改写属 v3"的限制——这条区分写进 CONTEXT.md 防混用
- **Timestamp**: 2026-09-28T08:04:00+08:00

## Decision DR-015 — 金丝雀只做跨会话串流，单请求内复述判为不命中
- **Phase**: 2/6 DESIGN / R1 访谈 Q3
- **Question**: canary 命中形态是什么？同一请求里模型复述 canary 算不算
- **Options**: (a) 只做跨会话串流，匹配域为有界的最近 N 个活跃 session；(b) 也算单请求复述
- **Choice**: **(a)**，N=64 / TTL 24h（先到为准）
- **Rationale**: 单请求内复述在 benign 场景下同样高频发生（模型回显用户输入），把它算命中会直接摧毁"告警可信"。匹配域必须有上界，否则网关在本机攒出一座可匹配的历史 prompt 库，把 T1a 的防护变成 T1a 的暴露面——这是新增 P4 登记行的由来
- **Timestamp**: 2026-09-28T08:06:00+08:00

## Decision DR-016 — T2b 移出 v2 验收并订正 ROADMAP，拒绝无 FP 门槛的文本规则
- **Phase**: 2/6 DESIGN / R1 访谈 Q4
- **Question**: ROADMAP:57 要求 v2 结束时 T2b 状态提升，但 §v2 交付清单里没有任何检测 T2b 的组件——验收条目引用了不存在的交付物
- **Options**: (i) 订正 ROADMAP，T2b 期次 v2→v3；(ii) 塞一条响应侧文本规则 checker 凑验收
- **Choice**: **(i)** 订正文档
- **Rationale**: (ii) 正是 v1 R1 已否决过的做法：没有 FP 门槛的注入文本规则会把误报变成常态告警疲劳。v1 的纪律是"验收条目只能引用本期交付物"（期次纪律），宁可改文档也不造空转检查项
- **Timestamp**: 2026-09-28T08:08:00+08:00

## Decision DR-017 — 响应扫描单元补齐 tool-call 参数，并回头订正 REQ 登记表
- **Phase**: 2/6 DESIGN / R1 访谈 Q6（v1 规格—实现背离）
- **Question**: DESIGN §扫描单元定义宣称响应侧含 `tool_calls[*].arguments`，实测 `buildResponseScanUnit` 从不提取，`tool_calls` 在 `src/` 与 `tests/` 出现 0 次 ⇒ 阻断类 checker 宣称覆盖而实际未覆盖，v1 验收第 3 条"检出率 100%"是在不覆盖该扫描面的 fixture 集上达成的
- **Options**: (a) 修公共扫描单元 + 订正 REQ 登记表 T2c 行；(b) 只在 v2a 新 checker 内部自行解析 tool_calls；(c) 视为已知限制不处理
- **Choice**: **(a)**
- **Rationale**: (b) 会让"扫描单元覆盖面"这件事在各 checker 里重复实现一遍，正是 v1 定 §扫描单元定义 想消除的分叉源。(c) 不可接受——已转发的漏检声明必须回到登记表，否则残余风险表在说谎。附带代价：v1 的验收表述需要公开订正（AC-V2a-15/16 把守）
- **Timestamp**: 2026-09-28T08:10:00+08:00

## Decision DR-018 — 流式 tool_call 参数累积按 ScanWindow 语义延伸，出 ADR-0003 + G-WINDOW 门
- **Phase**: 2/6 DESIGN / R1 访谈 Q7
- **Question**: `tool-call-shape` 要判 `arguments` 的 JSON 完整性，必须跨 chunk 累积；这与冻结的"零缓冲 = 不持有 >1 chunk"定义顶牛
- **Options**: (a) 当作 `ScanWindow` 既有语义延伸（未闭合 `arguments` 与未决 UTF-8 尾字节同类，由 `ScanWindow.extra` 承载），定义文字不改只加注脚；(b) 放宽零缓冲定义；(c) 只在完成帧判定，放弃流式检出
- **Choice**: **(a)**
- **Rationale**: (b) 破坏 v1 对客户端的对外承诺（已转发字节不可撤回）；(c) 让攻击者用"把违规藏在流中段"就能绕过。(a) 之所以不是自欺：`ScanWindow` 本来的定义就是"当前判定单元不完整"的暂存态，UTF-8 未决尾字节已在 v1 如此处理。但 (a) 引入了新的资源上界与内存风险，故必须**显式入 §2 范围 + 新门 G-WINDOW + AC-V2a-14 + ADR-0003 公开记录**，不得静默放宽——这正是 R1 Round 1 的 A-CRIT1 抓出来的治理缺口
- **Timestamp**: 2026-09-28T08:12:00+08:00

## Decision DR-019 — checker 分级：2 安全类 + 2 观测类
- **Phase**: 2/6 DESIGN / R1 访谈（分类归属）
- **Question**: v2a 四个新 checker 各自映射为 `block` 还是 `warn`
- **Options**: (a) 全安全类；(b) 全观测类；(c) 分级：`tool-call-shape` + `canary-return-scan` 安全类，`thinking-signature-presence` + `usage-reconcile` 观测类
- **Choice**: **(c)**
- **Rationale**: `thinking-signature-presence` 是**证伪信号**（能否决声称，不能确认身份），`usage-reconcile` 只有本地估算误差带——两者都不足以承担阻断的代价，误报即伤人。前两者判据是确定性的（未声明工具 / 非法结构 / 别的会话的串出现），可以 block。这也是 `degraded_observational` 枚举自 v1 占位后在 v2a 首次可达的来源（AC-V2a-11）
- **Timestamp**: 2026-09-28T08:14:00+08:00

## Decision DR-020: 实装 TEST 契约 #4 的可选 `reason` 位，并把 v1 背离由一处登记为三处

- 日期：2026-09-28
- 阶段：Phase 2 / R1 Round 5 批准后自查
- 决策：v2a 实装 `EvidenceRecord` 的**可选** `reason` 顶层位（契约 #4 早有其行、必填列为 ❌，v1 实现整体缺席），`CheckerResult.reason` 联合扩为四值（新增 `window_overflow`），并修 `flattenFindings` 使 error 裁决同时产出 `findings[]` 内 `verdict="error"` 条目；`REQUIRED_FIELDS` 26 项必填表不变。`registry_unavailable` / `inject_skipped` 只进该描述位、**不进** `findings[]` 裁决位。
- 备选与否决：(a) 只借 `findings[].rule_id` 承载——否决，因契约的 `findings` 项无 reason 语义且 error 分支现状 `evidence: []`，等于把"哪个 checker 因何阻断"写成一条业务命中，混淆 verdict 语义；(b) 新增顶层必填字段——否决，破 DR-013 的"不动 schema"且需要 `evidence_version` 升版；(c) 不修、只把 AC 措辞降级为"不断言 reason"——否决，那等于用改测试来迁就实现，正撞本项目"禁止静默放宽"的纪律。
- 连带：`docs/plans/2026-09-27-v2a-requirements.md` §5 由"一处背离"扩为三处（第三处 = fail-closed 的 error→block 在链上不留 per-checker 痕迹，是 v1 验收"超时=拒绝"在取证面的真实缺口）；新增 REQ-V2a-12/13/14、AC-V2a-23/24；文档订正由四处升为六处（AC-V2a-16）。`usage` / `cache_reported` 与 `latency` 四元组 **v2a 不实装**，但必须在契约文本与 REQ 登记表留下可 grep 的背离记录。
- 未决与复核义务：本决策发生在 Round 5 给出 3/3 APPROVED **之后**，5 轮预算已用尽，故 §5 三处背离版本文**未经评审轮独立确认**；Phase 4 的测试-规格对齐报告与 code-walkthrough 必须把 §4.5 双层落点、§5 第二/第三处列为专门复核项。详见该文档 §14.4。

## Decision DR-021: 流式窗口按 checkerId 分持、游标由网关权威推进一次（第四处 v1 背离）

- 日期：2026-09-28
- 阶段：Phase 2 / Step 3 设计文档定位接缝时的自查
- 决策：网关为每个有状态流式 checker 各持一份 `ScanWindow`（`pendingBytes`/`cursor` 为网关侧共享事实，`extra` 为 checker 私有且跨片保留）；`cursor` 由网关以 `unit.text.length` **推进且只推进一次**，checker 回传的 `cursor` 被忽略、回传的 `extra` 被保留。TEST 契约 #2 的两态签名与 checker 侧实现、既有 fixture **均不改**。已落链的失真 `offsets` 不回填不重算，只在 REQ 登记表 T2c 行标注能力边界。
- 触发事实：`core.ts:97` 在进 checker 循环前先加一次 `unit.text.length`（checker 内部再加一次 → 每片双重推进），且重建 `nextWindow` 时丢弃 `extra`。三片流式实测：隐形字符真实全局偏移 22 / 33，链上 `offsets` 报 **49 / 71**。既有 `tests/unit/checkers/invisible-unicode-scan.test.ts:50-69` 把窗口语义钉死却一直绿，因为它直接调 checker、绕过网关；网关路径对 `offsets` 零断言。
- 备选与否决：(a) 串行共享单窗口 + 要求每个 checker 记得透传 `extra`——否决，正确性寄托在礼貌上，且 offsets 依赖调用顺序；(b) 改契约 #2 让 checker 不回传 cursor——否决，破 v1 冻结的可测试性契约，本项目明写该契约"不可事后补"；(c) tool-call 累积窗口另立于网关侧——否决，与 ADR-0003 冲突且出现两套跨片状态口径；(d) 保留缺陷只改 AC 措辞——否决，test-follows-implementation，撞"禁止静默放宽"。
- 连带：`docs/plans/2026-09-27-v2a-requirements.md` §5 由三处背离扩为**四处**；新增 REQ-V2a-15、AC-V2a-25、AC-V2a-26；文档订正点数由六处升为**七处**（AC-V2a-16⑦，T2c 行能力边界加注）。ADR-0005 承载形态与否决理由。
- 必要性（不是可选清洁）：`tool-call-shape` 是第二个有状态流式 checker，窗口不跨片存活 ⇒ ADR-0003 的 256 KiB 单笔上界与 AC-V2a-14 的"总留存字节"无可信计量点 ⇒ G-WINDOW 关不掉。本条不实现，已批准需求失去可判定性。
- 未决与复核义务：与 DR-020 同形——本决策发生在 Round 5 给出 3/3 APPROVED **之后**，5 轮预算已用尽，故 **REQ-V2a-15 / AC-V2a-25 / AC-V2a-26 未经任何评审轮独立确认**；Phase 4 必须与 §4.5 双层落点、§5 第二/第三处并列专门复核。影响面限于取证（`offsets`），不改 `verdict`/`action`，故不构成 v1 验收回退、不触发 G1/G2/G3 阈值修订。详见该文档 §14.5。

## Decision DR-022: 设计文档 Step 4 批准 + 17 个拍板项锁定默认值（Step 6 batch 决策记录）

- 日期：2026-09-29
- 阶段：Phase 2 / Step 4 HARD-GATE（兼作 Step 6 的批量决策产物，见"路由说明"）
- 决策：用户批准 `docs/plans/2026-09-27-v2a-design.md`——候选 **A（网关编排 + `src/canary/**` 新域）**、D-01~D-14 全部 14 项设计决策，以及 §8 的 **17 个拍板项全部按文档默认值锁定**：§10.1 十项（控制通道=loopback HTTP、§4.2 定值维持、回退键 sha256 前 16 字符、13 对手仅 nightly、发 `0.2.0`、verify 兼容采纳 R4 F-MINOR1 显式流程改判、文档订正单独 S-DOCS slice、nightly 30min/4-way、G-RELAY 分支 pending、session 头名复用 `x-llmveto-session-id`）+ 新增 #A~#G（`request_body_sha256` 记注入后体 / 离线轮换标记文件 / 无声明 tools 漏检登记 §7 P4⑦ / doctor 封闭枚举 4→6 / G-CANARY 录制来源待用户提供 / LOC 修正 1500/1900/120 / offsets 钉 UTF-16 code-unit）。
- 触发事实：Step 5 路由读取 sprint-state 发现 `auto_estimate` 只有 `"complex"`、无显式 `change_type` 字段，按路由表"缺失 → 标准路径（Step 6 batch-grill-me）"。但 Step 4 的批准问题本身已按 batch-grill-me 的形态交付（编号列全 + 每项推荐答案 + 用户一轮确认），再次执行等于把同一批问题重问一遍。
- 路由说明：本条即 Step 6 的批量决策产物——frontier 已空（设计 §8 无未决分支），用户确认"批准，全部按默认"；差异仅在确认发生在 Step 4 的门上而非独立的 Step 6 会话。R2（Step 7）不受影响，照跑。
- 连带：需求文档同批订正三处（§4.3 唯一写者行 #B、§7 P4 第⑦条 #C、AC-V2a-25 计量单位 #G），均标注"设计批准 2026-09-29"并经用户直接批准，非代理放宽；#D（doctor 枚举 4→6）与 #A（sha 语义）不改正文，属 BUILD 期实现 + `doc-consistency` 断言域；设计文档状态行更新为 APPROVED（Step 7 未跑）。
- 未决与复核义务：**批准不替代评审**。设计文档及其依据的 §14.4/§14.5 增补义务仍无独立评审读者；Step 7 R2 必须把"D-03 窄化 §4.3 许可 / D-04 sha 语义 / D-09 首次接门的可用性风险 / D-12 无声明漏检 / LOC +111% 偏差"列为优先核查面。#E（G-CANARY 的 10 条真实会话录制）仍待用户提供，G-CANARY 关闭前不得注入上线。

## Decision DR-023: R2 Round 1 执行与处置 + A 槽模型因 undici 300s 流超时换 flashx

- 日期：2026-09-29
- 阶段：Phase 2 / Step 7 R2 设计评审，Round 1
- 决策一（评审执行环境）：A 槽模型由 `g-glm-5.3-flash` 换为同厂 `g-glm-5.3-flashx`（expected_echo `glm-5.3-flash`）。触发事实：flash 在 max_tokens=20000、~180KB 卷包下生成需 ~570s，超过 Node undici（执行器 fetch 的 HTTP/2 栈）默认 stream timeout 300s，两次执行均在 300.1s 处报 `fetch failed`（cause 被执行器吞掉：`InformationalError: HTTP/2 "stream timeout after 300000"`，undici probe 实测复现）；curl 无此限制故能通，不构成"执行器可用"证据。flashx 同任务 55.7s 完成（finish=stop）。厂别不变，三厂约束（智谱/DeepSeek/Qwen 本地）保持。降 max_tokens 不可救：flash 在 8000 档下 16782 字符 reasoning 即撑爆预算、content 为空。小载荷探针（19 token）能通 ≠ 全载荷能通，诊断顺序已记入项目记忆。
- 决策二（Round 1 缺口处置）：结果 = feasibility APPROVED / architecture+technical REQUEST_CHANGES，共识 2/3 未达 90%；缺口 1C/8M/12m 全部处置（设计文档 §10 对账表）。两条按**需求原文**订正设计（非放宽）：T-C1 → D-10 顶层 reason 优先序反转为网关侧描述值（`registry_unavailable` > `inject_skipped`）优先于 checker error——§4.3/AC-V2a-19① 的承诺本就无条件，checker reason 经 findings 条目全额保全；A-M1/T-m3 → D-11 撤销观测类落链抑制，全部 checker error 同走 REQ-V2a-13(c) 双位（AC-V2a-24② 无分类限定）。其余修复：D-04 取证边界披露、D-09 回退阶梯（调档→规约变更回用户拍板，禁静默降级 warn）、D-12 两类 FP=0 负样本、#E 责任时点钉死（Step 8 前，未交付则 BUILD 不启动）、canary 模块改名 `store.ts`、`deriveSessionKey` 改名、标记文件生命周期、doctor `[DEGRADED]` 标记等。T-M4/T-m4/F-m2 三条"已闭合（事实性）"（所引缺口与现状不符：#F 已批、DoD-4 已含、§8 已含回填义务）。
- 备选与否决（T-C1 的另一方向）：给 registry_unavailable 加第二顶层可选字段——否决，动契约 #4 冻结域，需 ADR+改断言，重于把设计对齐需求原文；写 findings 条目——否决，§4.5 已论证会被 mapBySpec 消费而改 action。
- 连带：设计文档 §10 新增（21 项处置对账表）；`var/delphi-v2a/.delphi-config.json` A 槽换模型（gitignored，但其决策记录于此）。
- 未决与复核义务：Round 2 对账（A2 附录 = r2-round1-gaps.md 逐字导出）进行中；R2 共识未达前不进 Step 8 切片。#E（10 条真实会话录制）仍待用户提供。

## Decision DR-024: R2 Round 2 处置 —— A-M1 证实 D-07 推进点写错位置（冻结语义冲突）

- 日期：2026-09-29
- 阶段：Phase 2 / Step 7 R2 设计评审，Round 2
- 决策：Round 2 结果 = technical + feasibility APPROVED、architecture REQUEST_CHANGES（共识 2/3 < 90%）；Round 1 的 21 项缺口被三家全部判定闭合/事实性闭合（含 T-C1 与 A-M1/T-m3 两处本轮修订的自洽性确认）。新缺口 0C/2M/8m 全部处置，其中 **A-M1 为真 Major 并按需求原文修复**：D-07 时序 2 原稿把网关的 cursor 推进点写在"进入 checker 循环前"，照字面实现会让 checker 收到已含本片的 cursor —— 与 AC-VETO-004-02 冻结语义（`window.cursor` = 本片之前的已消费码点数，权威声明 `tests/unit/checkers/invisible-unicode-scan.test.ts:50-69`）直接冲突，等于把 v1 双重推进 bug（DR-021/§5 第四处）镜像搬回网关侧，AC-V2a-25 的 offsets 等值断言将系统性判红。修复 = 推进点移至 checker **返回后**的窗口重组处（旧值+len、消费之后下一片之前），§3 时序 2 与 D-07 双处改写。其余：T-M1（D-10 平局序位权威 = REGISTRY 常量声明序 + 与 canary 存储澄清）、A-m1（allowed_imports 按架构惯例不自指订正：canary=[shared]、gateway 扩列）、A-m2（标记文件改零字节哨兵，schema 漂移面归零）、A-m3/T-m2/T-m3/F-m1/F-m2/T-m1 各自落点见设计 §10.1。
- 备选与否决（A-M1 的另一方向）：改 AC-VETO-004-02 的冻结语义以迁就"循环前推进"——否决，v1 契约明写"不可事后补"，且 checker 权威测试是既有验收面；那是 test-follows-implementation。
- 教训登记：D-07 在 R1 稿同时写对了意图（网关推进一次）与写错了次序（循环前），Round 1 三家（含跨跑复现的 deepseek）都没抓到，Round 2 才由 flashx 抓出——多轮评审对"次序型"缺陷的检出价值实证。
- 未决与复核义务：Round 3 对账（A2 附录 = r2-round2-gaps.md）进行中；共识 ≥90% 前不进 Step 8。#E 仍待用户。

## Decision DR-025: R2 Round 3 共识达成（3/3 APPROVED）—— R2 评审链闭合

- 日期：2026-09-29
- 阶段：Phase 2 / Step 7 R2 设计评审，Round 3（第 3 轮 / 预算 5）
- 决策：Round 3 结果 = architecture / technical / feasibility **全部 APPROVED（各 conf 8）**，共识 3/3 = 100% ≥ 90%，**R2 评审链闭合**。Round 2 的 10 项被三家一致判定全部闭合（architecture 对两处重点复核的原文结论："经冻结语义与附录代码核验为真消解"）。本轮残留 0C/1M/6m 按七行对账表处置（设计文档 §10.2）：**唯一 Major（technical M-1）补钉 D-10**——多 checker error 并发时顶层单值与 findings 多条目的对应关系钉为"按同一固定序 + 平局规则重放选取，唯一确定胜者条目"，取证反推无须额外字段；6 Minor = 登记 2（A-m1 durable 计数遮蔽语义、F-m1 G-CANARY 两段式预案列为 Step 8 拍板项且默认不采纳）+ 补钉 3（T-m1 checker_timeout 词汇归属与时序无关、T-m2 标记文件告警计数口径、T-m3 [DEGRADED] 断言形式）+ 修复 1（A-m2 evil-relay 载体路径改回需求 §4.2 定值字面 `testkit/evil-relay.ts`——A-m2 是本轮唯一按需求原文订正项，R1 稿误写 tests/utils/ 属设计对需求的无授权偏离，必须改回）。
- 备选与否决（F-m1 的另一方向）：直接采纳两段式降级（mock benign 先跑形式判据、录制到位后补人工复核）——否决为默认，因其变更 G-CANARY 门判据协议属规约变更，只能由用户拍板；登记而不采纳。
- 收链产物：`.sprint-state/delphi-reviewed.json` 更新为 design mode 记录（reviewed_head_commit=ab08cc1、三轮账、残留处置）；`.sprint-state/review/v2a-r2-design-consensus.md` 新增（人读共识报告，含 attempt1/2 作废执行审计）；设计文档头部状态行更新为"R2 评审链已闭合，进入 Step 8 切片"。
- 未决与复核义务：① #E（10 条真实会话录制）仍待用户提供，G-CANARY 未关闭前不注入上线、录制不交付则 BUILD 不启动（F-m1 预案不改变此默认）；② 设计文档自身尚有"批准后由评审引发的多处订正未再经评审"——与需求文档 §14.4/§14.5 同性质的诚实边界，Phase 4 VERIFY 复核义务清单在 §4.5 双层落点、§5 第二/三/四/五处、REQ-V2a-15、AC-V2a-25/26/27 之外，追加 **D-10 网关值优先序 + D-11 全量双层落链 + D-07 推进点次序**三处评审修订面的实现符合性；③ Phase 2 收口 = Step 8 切片（slices-manifest 含 #E 提醒节点与 S-BUDGET 关键路径）→ Step 9 specification.yaml → phase-transition 2 completed。

## Decision DR-026: G-RELAY 关闭 —— fpverify 核实为 MIT，SL-13 定可复用分支

- 日期：2026-09-29
- 阶段：Phase 3 BUILD 启动前置（manifest `build_entry_gates.G-RELAY`：允许"BUILD 第一切片前"关闭、零代码依赖，是 #E 之外唯一可先行的门）
- 决策：核实 fpverify（https://github.com/Mohamed7415/fpverify）上游许可 = **MIT**（GitHub API `repos/Mohamed7415/fpverify` 端点 `license.spdx_id=MIT` + LICENSE 原文逐行核对，版权行 `Copyright (c) 2026 Mohamed7415 and fpverify contributors`，核实日 2026-09-29）。G-RELAY 二选一判为**可复用**：SL-13 对手集 = fpverify 9 对手（honest / drift / quantized / swap / pin / filter_en / true_random / cache / partial_mimic）行为移植为 TS 模板 + 自补 4 类 T2 对手（合计 13，对齐设计 §8.3 清单）；not_reusable 分支（按论文自建 13 对手 + README 覆盖面声明）不触发。落点：`docs/licenses.md` 新增「v2a G-RELAY 结论（2026-09-29）」节并订正台账第 3 行；manifest `build_entry_gates.G-RELAY.status` pending→closed（附 conclusion 字段）、SL-13 `estimate.chosen` pending→reusable。
- 义务：移植产物（对手模板及派生 fixture）随仓库分发须保留上游 MIT 归属（版权行 + licenses.md 链接）；移植对象是行为语义与对抗策略、非运行时依赖——零 Python 约束（REUSE §fpverify，v1 G-FP 已闭）不变；自补 4 类 T2 对手为原创，无上游义务。
- 备选与否决：无分支争议——许可证核实为事实判定（MIT 属 OSI 认证、允许行为移植），唯一判断点在"移植行为语义是否构成衍生作品须带归属"，按 MIT 条款保守处置（带归属）即无缺口。
- 未决与复核义务：**#E（10 条真实 agent 会话录制）仍待用户交付**——用户 2026-09-29 拍板"维持原判据"（F-m1 两段式降级预案不采纳），G-CANARY 未关闭则 BUILD 不启动。BUILD 切片执行在 #E 交付前保持阻塞；G-RELAY 至此关闭，agent 侧已无其他可执行的前置工作，下一步动作权在用户。

## Decision DR-027: 接管 DeepSeek harness 断点 —— BUILD 前同源 merge main@73e28fa + 交付 #E 切分校验工具

- 日期：2026-10-05
- 阶段：Phase 3 BUILD 启动前置（接管断点核查）。用户拍板两项：G-CANARY 走"我录，你先把前置备好"（不采纳 F-m1 两段式降级，原判据维持）；main@73e28fa 以 merge 方式同源。
- 决策 1（同源）：`git merge main` 进 `sprint/2026-09-27-01`，继承 73e28fa 的 4 处安全内核修复（`src/gateway/scan-unit.ts`、`src/gateway/server.ts`、`src/evidence/verify.ts`、`egress-secret-scan.ts`/`invisible-unicode-scan.ts`、`src/shared/types.ts` + 三个新测试文件）。理由：SL-01/02/03/07 的改动面与该提交的重叠面是同一批文件，不同源即把已修缺陷镜像搬回。sprint 分支自 d5b9be8 起对 `src|tests` 零改动（已核 `git diff --name-only d5b9be8..HEAD -- src tests` 为空），故 ort 三方合并无冲突；`.sprint-state/delphi-reviewed.json` 两侧 blob 一致，自动消解。**合并后基线实测 = 35 files / 296 passed | 3 skipped，`tsc --noEmit` 0 错、`oxlint src tests` 0/0** —— 订正 `sprint-state.json.outputs.baseline_tests` 的 v1 期申报值 277/3/34（该字段不手改，以本条为权威）。
- 决策 2（#E 工具）：交付 `var/canary-split.ts`（`raw-exchanges.jsonl` → `session-NN.json` + 三门判据核对清单 + `--check` 门关退出码），并给 `.sprint-state/g-canary-recording-spec.md` 补"采集执行手册"节。两处事实订正：① 9-30 落的那条记录是 `GET /gateway/v1/models`（129KB 模型清单，非会话），切分脚本按非 chat 请求丢弃 → **有效录制 0/10，而非 1/10**；② 规格原文"opencode/delphi → 代理 → v1 网关"只对 opencode 成立，delphi 的 `base_url` 是 `https://internal-gateway.invalid/redacted` **直连不经网关** → 采集须按客户端分两趟（代理 `--upstream` 不同），且禁止两代理实例并发 append 同一 jsonl。
- 验证：切分/归组/流式终止帧/拒绝样本以合成语料自测（3 轮上下文增长会话正确归为 1 条、delphi 三专家单轮各自成会话、429 保留为判据② 样本、Anthropic `stop_reason` 与 OpenAI `finish_reason` 双形态可解）；代理→落盘→切分用本地假上游端到端烟测（`Authorization` 记录内为 `[STRIPPED]`、中文正文原样、客户端所得流与不经代理一致）；自测与烟测产物均已删除，`raw-exchanges.jsonl` 未被改写。
- 义务：#E 交付后须以 `node var/canary-split.ts --require 10` 产文件、以 `--check` 的退出码作为 G-CANARY 关闭的可 grep 证据；`client` 判为 `unknown` 的会话须由录制方用 `--client` 标注后再入门判据（规格要求 opencode|delphi 二值）。
- 备选与否决：改 `specification.yaml`/manifest 门判据以提前解锁 BUILD —— 否决（用户拍板维持原判据，属规约变更须单独走）；把切分逻辑写进 `src/` —— 否决（一次性 gate 工具，`var/*.ts` 白名单惯例，同 capture-proxy.ts）。
- 未决与复核义务：① **G-CANARY 仍 `pending_user`，BUILD 仍未启动**，15 切片全 pending、`src/canary/` 尚不存在——DR-026 末句"agent 侧已无其他可执行的前置工作"仅指门内工作，接管核查发现同源与工具两项可执行前置，本条予以订正；② 登记一处跨工作树污染：main@73e28fa 把 v2a 的 `.sprint-state/delphi-reviewed.json` 写进了主仓根（内容与 worktree 副本逐字一致，属误落盘；主仓 `sprint-state.json` 仍是 v1 sprint-20260914-49 的旧文件）——清理动作权在用户，未经拍板不动主仓已提交内容；③ 主仓另有未跟踪残留 `var/probe-linux-r11.ts` 与 worktree 未跟踪 `.sprint-history/`（两个 sprint-state 快照），归属处置待用户拍板；④ 登记一处冻结件漂移待复核：设计 §6 G-CANARY 写的提醒节点是"与无依赖切片 **S-DOCS/S-CI** 并行"，manifest `reminder_nodes` 落成了"**SL-15/SL-01**"——SL-14=S-CI 被换成 SL-01（tracer），而 SL-01 本身受本门阻塞，措辞自相矛盾。属文档订正类（不改判据），按纪律待 BUILD 期 SL-15/S-DOCS 切片随批订正，不在此静默改冻结件。

## Decision DR-028: 用户侧 opencode 会话消失的根因诊断（宿主机 MCE，非录制链路）+ capture-proxy 抗中断加固

- 日期：2026-10-05
- 阶段：Phase 3 BUILD 启动前置（#E 采集链路可靠性）。用户报告"OpenCode 开发中整个退出、两个终端都没了"，并要求判定是 WSL 内存不足还是本次交付的录制脚本所致。
- 诊断（证据链闭合）：**既非 WSL 内存不足，也非录制链路**。① `%TEMP%\wsl-crashes\kernel-panic-1791211633-*.txt`（落盘 22:47:13）末三行 = `mce: [Hardware Error]: Machine check: Processor context corrupt` → `Kernel panic - not syncing: Fatal machine check`，CPU 签名 `PROCESSOR 0:90675`（Alder Lake），APIC 在各次间漂移（0/1/2/3）；② 时间线咬合：WSL 22:21:40 启动 → 内核时间 1532s 处 panic（22:47:13）→ `uptime -s` 实测 22:50:52 重启，而 WSL 侧 opencode 日志停在 22:46:50；③ 同一签名近 10 天内共 5 次（9-27 16:20、9-30 18:03、10-3 14:20、10-3 14:53、10-5 22:47）——用户所说"前面好像也发生过"与此对应，且 10-3 那两次即 harness 会话中断的时刻；④ 排除内存：WSL 内 `free` 有 7.7GB 空闲、`journalctl -k` 无 OOM、`/var/crash` 空，panic 正文是 MCE 而非 OOM 路径；⑤ 排除录制链路：崩的是 **WSL 里的 opencode**（项目 industrial-code-quality-platform），其 provider=xiaomi 直连 `token-plan-cn.xiaomimimo.com`，WSL 那份配置无 8787/8790；Windows 侧 opencode.log 最后写入停在 9-30（今天 Windows 端未跑）；代理与网关此刻均无监听、`raw-exchanges.jsonl` 自 9-30 未增一行、`proxy.log` 未更新——今天零流量经过采集链路。
- 附带缺陷（与本次崩溃无关，但会毁掉 #E 录制，已修）：旧 `var/capture-proxy.ts` 无 `upRes`/`res` 错误处理与客户端断开处理。实测复现两种失效：**上游中途断链 → 代理把客户端永久挂住**（客户端 12s/60s 无 end 无 error，且该交换完全不落盘，旧版 jsonl 0 行）；**客户端硬断 → 该交换被当作完整记录落盘**（旧版记 `455B`、无截断标记），会让 #E 判据把半截会话计入 finish_reason 分布。修复：`res.on('error')`/`req.on('error')`/`upRes.on('error')`/`res.on('close')` + 写前判 `writableEnded|destroyed` + 上游错误时销毁并落 `truncated: true` 部分记录 + `uncaughtException|unhandledRejection` 记日志不退出（多小时采集的单点，静默停录比崩更坏）。同批给 `var/canary-split.ts` 加坏行剔除（整机硬切留半行）与 `truncated` 交换剔除。
- 验证（同场景新旧对照）：客户端硬断——旧版把中断交换记为完整（truncated=false, 455B），新版正确记 `#1 … [TRUNCATED]`(48B) 且代理存活、后续请求照常；上游断链——旧版客户端挂住且 0 落盘，新版打 `上游响应流中断: aborted` + 落 `[TRUNCATED]` + 客户端正常收到流结束；切分端对"1 截断 + 1 完整 + 1 半行"的混合输入报 `坏行剔除: 1 行`、`丢弃: 1 条（客户端中断/截断，不计入判据）`、交换数只计完整那条。测试脚本与产物（`var/_*.cjs`、`var/canary-sessions/_*`、`Temp/old-cap.ts`）已全部删除，用户的 `raw-exchanges.jsonl` 未被改写（141482B / 9-30 mtime 原样）。
- 登记（不在本 sprint 职责内，交用户处置）：宿主机侧风险面 —— Windows `Microsoft-Windows-Kernel-WHEA/Errors` 通道 14 天内无记录（错误目前只注入 guest，未升级成宿主 BSOD），但 5 次同签名 MCE 指向 CPU/供电/内存超频/散热层面的不稳定；页面文件被设为固定 2048MB（`AutomaticManagedPagefile=False`，commit 上限 25.7GB 而此刻仅剩 2.9GB）、`.wslconfig` 给 WSL 上限 12GB，且 `dsh-wsl-keeper.vbs` 对应的 `wsl --exec sleep infinity` 保活进程此刻未运行（仅剩 wslservice.exe）。这些都不解释本次 panic（panic 正文是 MCE），但会放大整机随机硬切的后果：**未提交的工作会随 panic 丢失**。
- 义务：① #E 录制期间每录 2-3 个会话即跑 `node var/canary-split.ts --require 10 --dry-run` 早暴露，被 panic 打断的会话重录，采集文件不放 WSL 侧路径；② 鉴于本机 panic 频发，worktree 内的未完成产物应**频繁提交**、勿长驻工作区（本条落地时 `var/canary-split.ts`、`var/capture-proxy.ts`、`.sprint-state/*` 三处文档改动仍未提交，待用户拍板）；③ 硬件侧排查（BIOS 微码 / 关 XMP / memtest / 散热）属用户机器运维，不在 v2a 范围内，已作为事实登记供后续会话引用。

## Decision DR-029: v2b 只做线 A（多客户端接入），B/C 另开 sprint

- 日期：2026-11-24
- 阶段：1/6 PREP / 范围切分（延续 DR-012 / DR-012a 的"砍范围不砍深度"纪律）
- **Question**：v2b 三件互相独立的交付线（A 多客户端接入 / B 计费对账 `report` CLI / C 指纹巡检 + provider 信任分）如何拆
- **Options**：(a) 只做 A；(b) A+B；(c) A+B+C 全量；(d) 只做 C
- **Choice**：**(a) 只做 A**（用户 2026-11-24 拍板）。B、C 顺延为独立 sprint。
- **Rationale（均实测，非主观）**：
  - A 的验收面与其他两条不相交：`MANAGED_CONFIG_IDS` 扩枚举 + doctor 漂移断言 + 真实 adapter 产物驱动的过闸探测，全部可判定且不触碰 evidence schema。
  - B 需实装 TEST 契约 #4 的 `usage` / `cache_reported` 两个可选位（v2a §5 第二处背离），且**官价基准数据源至今空白**——"官方价 × usage"没有可信输入，对账结果无判定基准；不先定数据源就开工必然中途漂移。
  - C 有两个未关的前置门：① `llm-fingerprint-detector` 许可**至今未核实**（`docs/licenses.md` 第 2 行；G-LIC 规则"未核实 = 不引入运行时依赖"）；② 探针要向**上游主动发已知 prompt**，与 T1a 的"最小暴露"承诺正面冲突（DR-012a 已因此把 `fingerprint-probe` 移出 v2a）。这两条属需求级取舍，不是 BUILD 能补的细节。
- **备选与否决**：把 A+B 并作一 sprint（会重演 v2a 的评审卷宗膨胀）；只做 C（在 G-LIC 未关的前提下开工 = 违反 G-LIC 门）。

## Decision DR-030: delphi 评审走 external 通道，席位由"三厂家真实可调"决定

- 日期：2026-11-24
- 阶段：1/6 PREP（DESIGN 前置，用户要求"先修好面板再进 DESIGN"）
- **Question**：R1/R2 的三专家评审用什么通道、什么模型
- **Options**：(a) whalecloud（`opencode.json` 的 provider，3 个 g-* 模型）；(b) CodeBuddy CLI（`--model` 可选 16 个，含 DeepSeek/智谱/月之暗面/字节等多家厂商）；(c) Qoder CLI；(d) DSH native subagent 选模型
- **Choice**：**(b) CodeBuddy 的 `hy4std` / `hy4flash` / `space-bunny` 三席**，写入项目根 `.delphi-config.json`（gitignore 已覆盖：本文件含内部端点与个人模型选择）。
- **实测依据（逐条本机验证，非推断）**：
  | 候选 | 实测结果 | 结论 |
  |---|---|---|
  | whalecloud | `OPENCODE_WHALECLOUD_API_KEY` 在本机**任何进程环境里都不存在**（`/proc/<dsh-pid>/environ` 为 0 个 `*_API_KEY`；`~/.config/llmveto/env` 只有 `LLMVETO_*`）；实测请求返回 `HTTP 401 未提供有效的API-KEY` | ❌ 缺凭据 |
  | Qoder CLI | `--model` 只有 `auto` 可用；`lite`/`qwen3-coder-plus`/`glm-5.2` 全部回落 `auto`（CLI 原话：`Model "…" is not available right now; using "auto" instead`） | ❌ 三席会变成同一模型 |
  | DSH native | `list_subagent_models` 只返回**唯一 1 条**（`ailb/s-deepseek-v4.1-flash`），且 `provider/ailb` 只列 1 个模型 | ❌ 不满足"三席互异" |
  | CodeBuddy | `hy4std`/`hy4flash`/`hy4flash-free`/`space-bunny`/`deepseek-v4.1-flash`/`glm-5.3-flash` 全部实测返回预期文本 | ✅ 可用 |
- **为何选这三个**：`hy4std` / `hy4flash` / `space-bunny` 是 CLI 自带的默认档位名，**不是**中转站模型别名；另外两个快速席位（`deepseek-v4.1-flash` / `glm-5.3-flash`）正是本项目反复实测过的**中转站模型**——让它同时当被审对象和评审员，会把"中转站有没有偷换"这个问题带进评审结论。**实测代价如实记录**：这三个档位背后的真实厂商无法从本机证明（`model.request` 日志只写模型 ID），与 v2a 时代 `example-provider/g-*` 的做法属于同一类"自报≠证据"风险，只能靠三席结论互异做间接检验（见 `.sprint-state/review/delphi-panel-v2b.md`）。
- **通道判据**：delphi-review skill 的允许通道只有 native `subagent` 与 external 两种，其余扇出机制一律禁止；本机两者都不合规（native 见上表，external 因 key 缺失不可用）。因此评审执行层用 **`codebuddy -p --model <seat>`** 直跑三席（等价于 external provider、每席一个不同可执行模型 ID），并把每席**实际命令行**写进评审记录作为凭据。
- **副作用**：本机 opencode 的 `delphi-reviewer-technical` 与 `delphi-reviewer-feasibility` 两席同指 `whalecloud/g-glm-5.3-flash`（用户级配置，不在本仓库）；本轮已用上游 CLI 回避，**但那是用户机器级配置缺陷，登记不改**。

## Decision DR-031: 设计批准 + 两项用户拍板改变设计

- 日期：2026-11-24
- 阶段：2/6 DESIGN（Phase 2 出口硬闸）
- **Question**：(1) 设计文档 `docs/plans/2026-11-24-v2b-a-design.md` 是否批准；(2) 新协议线"认不出的形态"默认阻断怎么落地；(3) 验收用的凭据探针怎么造
- **Choice**（用户 2026-11-24 拍板）：
  1. **批准设计，进 BUILD**（13 切片）；
  2. **直接 fail-closed**（不采用"观察模式先验证"）；
  3. **复用仓库已有 fixture 值**作凭据探针（不新造可匹配串）。
- **第 2 项对设计的影响（必须替换、不得保留）**：
  设计 §5 风险 2 与需求文档 R8 的 (c) 条"fail-closed 以观察模式上线、先跑通一次真实客户端会话"**作废**。
  该条原本是"识别器误判会直接拿真实流量试错"的唯一缓冲。作废后，风险转移到**识别器本身的正确性举证**上，
  因此必须由 (b) 条独立承担，且强度提高：
  - 每种格式的**每种特征形态**各一条正样本 + 一条"差一个特征键"的负样本（不是每格式一条）；
  - "歧义即 unknown" 必须有**构造性用例**（同时含 `messages` 与 `input` 的 body）；
  - 本机 1916 条真实语料只用于证 Chat 零误判（该结论成立，但覆盖面止于 Chat，不得外推）；
  - **BUILD 期间不得以本 sprint 的 fail-closed 版本接管用户日常流量**；网关由 systemd 托管运行的是
    `main` 的 dist，sprint 分支的产物只在测试进程中跑，直到 SHIP 合入。
- **第 3 项对设计的影响**：
  需求 §5.4 的探针**不新造** `sk-` 串，改为引用 `tests/fixtures/threats/T1b/secrets.yaml` 与
  `tests/unit/checkers/egress-secret-scan.test.ts` 中**已存在且已登记进 `.secrets.baseline`** 的值。
  验收断言不变（必须 `blocked_before_forward` 且上游 0 请求），只是值来源改变。
  若现有 fixture 值不足以覆盖三种协议线的新字段路径，优先**复用同一值**放进不同字段，而不是新造值。
- **备选与否决**：观察模式（用户否决，理由未陈述，按纪律接受）；新造探针串（用户否决：会污染对话历史，
  2026-11-24 已有前例——见 `docs/TODO-PLAN-2026-11-23.md` §8 与 `docs/KNOWN-ISSUES.md` 的
  "Discussing credential formats conflicts with blocking-class secret scanning"）。

## Decision DR-032: 设计修订（R2 评审后）——识别改路由权威、覆盖改两轴、切片 13→15

- 日期：2026-11-24
- 阶段：2/6 DESIGN（R2 评审后修订）
- **背景**：用户已批准的初版设计经 R2 两席评审，均判 `REQUEST_CHANGES`，两席独立命中同一 CRITICAL。
- **修订 1（识别）**：初版用"特征键"让 `chat` 与 `anthropic-messages` 互相竞争。实测证明：
  ```
  Chat 标准请求      chat=true anthropic=true → 歧义 → unknown → BLOCK
  Claude(带 system)  chat=true anthropic=true → 歧义 → unknown → BLOCK
  Claude(无 system)  chat=true anthropic=true → 歧义 → unknown → BLOCK
  ```
  在 DR-031（直接 fail-closed）下这会阻断目标客户端**自己的全部流量**。根因是 Claude 的"无 system + 纯文本"
  请求与 Chat 请求结构相同，纯内容识别必然误判。改为**路由权威 + 内容吻合**：前缀决定线格式，内容识别只在无权威前缀时使用。
- **修订 2（覆盖）**：初版 `shape_partial_coverage` 只能由投影器自证（漏投影仍判 projected），`known_but_empty` 不可达。
  改为**协议声明 `CoverageSpec` 权威清单**，判定分两轴：轴1 识别（known/unknown）、轴2 覆盖（full/partial/vacuous），
  `partial = present \ handled` 由两个独立来源求得，与文本量无关。
- **修订 3（切片）**：13 → **15**。新增 SL-07（`shared` 层客户端线格式声明，解决 adapters 不得 import gateway 的分层问题）
  与 SL-13（四段全链 E2E）。SL-04 依赖改 SL-02+SL-03；SL-05 依赖改 SL-01+SL-02+SL-03；SL-13 必须在适配器之后
  （REQ-00 要求"真实 adapter 产物"）。
- **修订 4（SHIP 缓冲）**：DR-031 作废观察模式后，"BUILD 不接管流量"只是把风险推迟到 SHIP。新增
  `LLMVETO_PROTOCOL_STRICT` 运维开关（env，非 v3 的配置面）：SHIP 后先置 0 观察一次真实会话，再置 1。
  命名与放置位置在 Phase 5 定稿，此处只锁定"必须存在一个有回归能力的灰度入口"。
- **用户拍板状态**：DR-031 的三项决定（批准进 BUILD / 直接 fail-closed / 复用 fixture 探针）**不变**；
  本修订是对已批准设计的**内部一致性修正**（其中"路由权威"与"两轴"改变的是识别与覆盖判据，不改变三条拍板）。
  §7.4 记录：用户已批准"进 BUILD"，本修订在 BUILD 前完成。
- **落地**：`docs/plans/2026-11-24-v2b-a-design.md`（§2.3/§2.4/D-02/D-03/D-04~D-07/§4 切片/§5 风险）、
  `specification.yaml`（REQ-03/14/15/15a 与 AC 同步）、`.sprint-state/slices-manifest.json`（15 切片、拓扑校验、21/21 REQ 覆盖）、
  `.sprint-state/review/r1-requirements-r3draft.md`（同批同步）、`.sprint-state/review/r2-consensus.md`。

## Decision DR-001
- **Phase**: 1/6 PREP
- **Question**: v2b-B（计费对账）的官价数据源空白，怎么处置？
- **Options**: 内置官价表只做成本估算 / 连账单对比一起做 / 跳过
- **Choice**: **跳过**
- **Rationale**: 官价表需要定期维护，内置会过期；维护成本高于价值。用户判断不值得做。
- **Timestamp**: 2026-11-26T11:56:00+08:00

## Decision DR-002
- **Phase**: 1/6 PREP
- **Question**: v2b-C 的"主动探针与最小暴露承诺冲突"怎么解？
- **Options**: 被动指纹（从 evidence 推导）/ 只在手动命令时探针 / 周期+手动都做 / 跳过
- **Choice**: **周期探针 + 手动探针都做**
- **Rationale**: 用户选择完整实现。这意味着**接受"最小暴露"承诺的例外**——设计阶段必须
  明确探针发出什么内容、频率上限、是否会泄露用户数据，并写进能力矩阵。
  不能假装这条冲突不存在。
- **Timestamp**: 2026-11-26T11:57:00+08:00

## Decision DR-003
- **Phase**: 2/6 DESIGN
- **Question**: 设计已完成（7 轮评审），但有三条必须承认的代价：①探针可被上游观测 ②完美时间分片识别不了 ③只 warn 不阻断。是否批准？
- **Options**: 批准进 BUILD / 只做手动探针不做周期 / 先读设计再定
- **Choice**: **批准设计，进 BUILD**
- **Rationale**: 用户接受三条已知代价。这意味着「最小暴露」承诺的例外正式生效——
  探针会周期性发往中转站，其存在本身是可被上游观测的事实。能力边界写进
  docs/fingerprint-capability.md，不掩饰。
- **Timestamp**: 2026-11-26T12:10:00+08:00

## Decision DR-004
- **Phase**: 6/6 CLOSE
- **Question**: 周期探针 `LLMVETO_FINGERPRINT_PATROL` 默认值
- **Options**: 保持默认关闭 / 现在就启用 / 先手动测几次
- **Choice**: **保持默认关闭**
- **Rationale**: 探针可被中转站识别，且最可能的对抗是"对探针返回真模型、对真实流量返回假模型"。
  在未确认该 provider 是否有问题前，不主动增加网络足迹。需要时用 `--probe` 手动触发。
- **Timestamp**: 2026-11-26T15:40:00+08:00

## Decision DR-001
- **Phase**: 2/6 DESIGN
- **Question**: 三席专家连续 3 轮一致否决 T2b 原始方案（REQUEST_CHANGES 3/3），结论为"T2b 无法在确定性验证定位内被缓解"。如何调整 sprint 范围？
- **Options**: (1) 按评审结论调整顺序 —— 先做请求级预算，T2b 降为观测类；(2) 坚持原顺序先做 T2b 观测版；(3) 只做 #3，另两项标为不做
- **Choice**: (1) 按评审结论调整顺序
- **Rationale**: 交付"观测"而称之为"缓解"会重蹈 REQ 记载的 v1 错误（用无法证明的规则换取虚假安全感）。请求级预算可彻底闭合，优先交付。
- **Timestamp**: 2026-12-09T04:10:00Z

## Decision DR-033
- **Phase**: 2/6 DESIGN
- **Question**: R2 delphi 设计评审未达 90% 共识（最后一轮 67%），剩余分歧是否阻塞进入 BUILD？
- **Options**: (1) 继续修改设计并重跑 delphi； (2) 判定剩余分歧为实现级（编译器/代码检查/单元测试可拦截），按用户规则放行进入 BUILD
- **Choice**: **(2) 放行进入 BUILD**
- **Rationale**: 用户规则（2026-12-22）：「分歧点是架构方面的问题，还是实现方面的？如果是低层级实现方面的问题，可以由编译器或者代码检查工具检测并拦截的，可以放行进入BUILD阶段，否则需要修改后继续评审。」架构级分歧（跨进程共享文件写入竞争）已通过「每进程独立文件」设计消除；最后一轮剩余项均为实现级规格精度：崩溃恢复幂等、丢失上界、归档 pid-tag、逐次 append 校验、SKIPPED 时 offset 取值、fstatSync 开销。这些由单元测试/架构边界测试固定，不涉及模块边界、依赖方向或安全默认值变更。记录为 DELPHI-GATE 的用户覆盖（sprint-flow skill 失败处理允许「用户覆盖（记录原因）」）。
- **Timestamp**: 2026-12-22T08:20:55.295Z

## Decision DR-034
- **Phase**: 2/6 DESIGN
- **Question**: R1 需求评审 10 次尝试后仍无 3/3 共识（最后一轮 technical APPROVED，architecture/feasibility REQUEST_CHANGES），是否继续评审或进入 BUILD？
- **Options**: (1) 继续逐轮修改并重跑 R1； (2) 应用用户规则与 sprint-flow 5 轮上限，完成精度修订后经审计的 `--skip-evidence` 进入 BUILD； (3) 停下等待用户
- **Choice**: **(2) 经 `--skip-evidence` 进入 BUILD，并如实披露**
- **Rationale**: R1 已远超 sprint-flow 的 5 轮上限（10 次尝试）。最后几轮的架构/可行性阻塞项为精度问题（前向兼容类型联合与运行期契约、键段脱敏范围、非 BMP AC、字段计数、route 派生、运行期不变量），均已在文本中修复；唯一无法在需求层闭环的是 FC-01「同步 I/O 无墙钟超时」——这是设计 §10.3/§11 已声明的取舍，硬超时需改异步 writer（超出本 sprint 范围），残余风险登记 KNOWN-ISSUES；FC-02 同 PID torn-write 为已声明接受风险。按用户 2026-12-22 规则与 DR-033，剩余分歧不再阻塞，且不削弱安全、不改默认、不引新依赖。`requirements-reviewed.json` 如实记录 GAPS_FOUND；不伪造 3/3 APPROVED。
- **Timestamp**: 2026-12-22T09:42:16.310Z

## Decision DR-035
- **Phase**: 2/6 DESIGN
- **Question**: 设计文档（含 502 结构化字段、同 body 重试窗口、allow-once 单次逃生与 evidence 留痕）是否获得用户批准？
- **Options**: (1) 按已批准的分析结论与计划实现；(2) 停下等待用户逐条审阅设计文档
- **Choice**: **(1) 按计划实现**
- **Rationale**: 用户已明确批准头脑风暴结论与计划（"好的，我同意你的分析结论和计划，现在启动一个sprint-flow，完成这些功能开发"）。R1/R2 评审新增项属于错误分类/状态空间细化（expired/claim_failed notes、rename 错误分类、对齐全回退），未改变默认策略、placeholder 规则、安全边界或引入新依赖。
- **Timestamp**: 2026-12-24T08:07:00Z
