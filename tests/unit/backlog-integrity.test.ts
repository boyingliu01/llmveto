import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * R7-B2：`.sprint-state/bench-backlog.md` 是 bench 面 Minor 的唯一持久登记处，此前"ID 失联"只能靠走查
 * grep 发现——原登记文件 `.sprint-state/bench-rerecord-todo.md` 按其自述关闭条件在 `730f82e` 自毁、
 * 六个 ID 未在任何 tracked 载体承接，即该类事故。三条规格（本表要求实现前先定死）：
 *   ① 守卫放置：单测门 + CI 步骤。vitest 是 pre-commit 钩子与 `bun run test` 的必经门；R10R1-A-M1/C-M1
 *      另在 `.github/workflows/bench.yml` 的 bench job 加独立阻断步，使强制面覆盖到"绕过本地钩子直接进入
 *      main 的提交"这一升级前唯一的空档。该步由 R10R2-A-m2/B-2/C-m1 从"只跑本文件"扩为单测面，
 *      再由 R10R3-A-M1 定形为 `find` 三个根目录产出的**逐个文件路径**列表（判据公式与估计量口径的
 *      同源测试一并纳入；用例数随批次漂移故不在此写死，本机墙钟 <2s）。R10R4-B-M1 又补上该步的
 *      fail-loud 另一半：三个锚点目录任一缺失、或 find/sort 任一步非零退出，即刻 exit 1 并指名成因，
 *      不再以缩减后的文件集静默变绿。本步的文件集由 `find` 动态产出，故新增受测文件（如 R10R4-C-m4 的
 *      `bench/out-path-guard.test.ts`）自动进入 CI 阻断面，无需改本测试或改 workflow。
 *   ② 合法删除 vs 静默丢失：显式 ID 锁清单 + **超集**断言（比对表行 ID 列，不做整文件 substring 匹配，
 *      否则"行被删、ID 仍在正文他处被提及"会漏判）。本表惯例是"行不删、只改状态列"，
 *      因此锁清单等于全集；静默丢失（脚本自毁、误 revert、写截断）直接 fail，而**合法**裁剪某行必须
 *      同步下调锁清单——那是一个刻意、进 diff、走查可见的动作，守卫不阻止它也不假装能阻止。
 *   ③ 失败面：vitest 非零退出（本地 pre-commit + 任何全量测试运行 + CI bench job 的守卫步骤）。
 * 新增行无需改本测试（超集断言只增不严）。
 *
 * **能力边界**（成文优于假装覆盖，R10R1-A-N4/C-m2/B-R10-5）：
 *   - 本守卫只管"表行存在性"，**不管状态列的语义真伪**：把整列 `OPEN` 改写成 `已消化` 而实际未落地，
 *     它测不出。该面由走查（三位专家逐行核对状态列与本批落地清单）承担，不由字符串检查冒充。
 *   - ID 锁清单只覆盖表行首格的 `R…-…` 规范 ID。`OC-1`（观测待办）是正文 bullet、不在任何表行 ID 列内，
 *     故既不被收集也不被锁定——它的保全靠「R10 批次」小节的正文与本注释的点名，不属本守卫语义域。
 *   - "被 git 跟踪"一步在**环境缺件**时退化为跳过（warn）而非 fail：git 可执行文件缺失（spawn 失败），
 *     或整棵树没有 `.git`（status 128 + "not a git repository"）。两者都不是登记处丢失。与"git 在、仓在、
 *     文件未跟踪"（status 1）严格区分，后者必须 fail。
 *   - 本 parser 有两处与 GFM 的**有意偏差**，方向皆为"少认一张表 → 少一条断言"，不会造假红（R10R2-B-5
 *     成文）：分隔线单元含内部空格（`| -- -- |` 型）的 `|` 块不认作表格；`\\|`（双反斜杠紧跟竖线）被折叠进
 *     同一格，而 GFM 认作"转义反斜杠 + 列分隔符"而拆两格。两者当前登记处均无实例（`grep '^```'` = 0、
 *     分隔线一律 `|---|`），ID 丢失仍由锁清单兜底。
 *   - **断言的 fixture 不得写死受测常量的字面值**（`R11R11-SR-3`）：本文件头三条义务断言的 fixture 原先把
 *     起点标题写成 `"### R11 R10 批次（起点）"`，而那个前缀正是被检对象 `OBLIGATION_FROM` 本身。后果不是
 *     假绿而是**假红归属**：改该常量时三条一起红，其中两条红在"fixture 前提失效"，读者会误以为三条都在
 *     做真判据、进而把某一条当冗余删掉。现三处一律写成 `` `${OBLIGATION_FROM}（起点）` `` 派生，配套的红句
 *     前缀用 `"### ZZ 批次（…）"`（不以受测常量起首，故不会被误命中）。新增断言若引用某个被测常量的值构造
 *     样本，同此处理；判别力实测见登记处 `R11 R11` 节「验证」②。
 *   - **新断言与"收紧式改动"必须声明独占判红方向，且该方向须有实跑负例**（`R11R11-B-m6` 起成文）：本文件的断言条数
 *     由 vitest 的 `Tests N passed` 唯一给出（不在本注释里写死，理由同 `R10R3-A-m1`），新增一条的红面与既有条高度重叠时它的边际判别力接近零
 *     （`R11R11-SR-1` 那次宽前缀探针的
 *     实测分布 `3 failed / 10 passed` 就是这种重叠的直接证据：三条同红而只有一个成因，见登记处
 *     `R11R10-B-M2` 行的订正与 `R11 R12` 节「验证」②(b) 的复跑）。故准入口径是：**写不出"哪一支只有我会红"就不该加这条**，
 *     而"只有我会红"必须由实跑给出，不能由推理给出（`R11R11-SR-1` 即推理给出后被否证的实例）。同一口径适用于
 *     **不新增 `it()` 的收紧**：收紧只扩大既有断言的捕获面，其义务是给出"改前绿、改后红"的那一个具体样本，
 *     本批 `QUALIFIER` 由 `includes` 改正则即按此口径配了一则探针（见登记处 `R11 R12` 节「验证」②(d)）。
 *     **该通则需要区分两侧**（`R11R12-B-m3` 起成文）："改前绿"只在**真实登记处**那一侧成立；同一份改动跑到
 *     fixture 侧时，为新形态准备的 fixture 在改前就是红的（(d) 支的 A/B 两跑实况即如此）。故准确义务是
 *     "**真实文件侧改前绿、改后红**，fixture 侧给出该形态的期望值"，两缺一侧都算未兑现。
 *   - **注释与断言的落点平衡**（`R11R12-B-m6` / `B-m12` / `C-m3` 同族起成文）：上面那条准入通则的正当目的是
 *     拦住"零判别力的断言"，但它有一个被本批点名的反向后果——把"新增断言"挤出之后，"成文"就成了默认落点，
 *     而判别力讨论持续住进本注释会让注释体量盖过被守护的判据本身。契约内判据（**不引入新常数，判据对象是
 *     实例的有无**）：收紧式改动若其独占判红方向**当前零实例** ⇒ 优先成文；**若有实例** ⇒ 必须加断言，
 *     成文不构成处置。本批据此判"申报串在一批正文里出现多次"这一形态**必须加断言**——因为新门一装上就在
 *     真实登记处抓到两个既存实例（见登记处 `R11 R13` 批 `R11R13-SR-1` 行），实例存在即不适用"优先成文"那一支。
 *     同族义务：本注释引用登记处结论时**只给指针不复述论证**，复述会造出第二事实源并在跨批改写时腐坏
 *     （`R11R12-C-m3` 要的"注释与代码同步"即此；本批据此把 `QUALIFIER` 条目末尾那段"上一批只成文的理由
 *     不成立"的复述删掉，改指登记处那一处）。
 *     **占比本身不是判据，这条通则由 `R11 R15` 批成文**（Round 14 的 `B-m6` / `C-m5` 两家同题：一批里带
 *     "成文义务，非机器门"限定词的行数比例持续偏高，读者会以为有个未被兑现的装门义务）：上面那通则的判据对象
 *     只有**实例的有无**，从不包含"成文行占比"，故任何批次都不构成"比例越线须补断言"的义务，走查也不按此判红。
 *     须同时写破一支反向误读：本文件里"申报「限定词行数=N」且与实测相等"那条断言确实**数**带限定词的行数，
 *     但它数的是**某批申报值与该批实测值是否相等**，不是比例——"成文义务行不计入任何机器断言"是假陈述，
 *     真实关系是"计入那条断言的方式只有等值核对"（按标题而不按第几条指称，位次随新增断言漂移）。
 *     成文义务，非机器门（判"一句话是不是比例论证"仍是语义判断）。
 *   - **元断言须就地注明判据对象归属**（`R11R13-C-m2` 起成文）：本文件里有若干条断言的对象**不是登记处内容**
 *     而是本文件的实现约定（`QUALIFIER.flags`、fixture 前提、申报串计数式），这类**元断言**逐批累积会让
 *     用例清单读起来像在守登记处、实则有一部分只守自己。义务很轻、代价很低：**每条元断言在其紧邻注释里
 *     写明"判据对象 = X，不是登记处内容"**，使走查能按名数出元断言占比而不必重读实现。本批新加的一处
 *     （第二条断言内"等号带空格的形态红句须点名'格式不合'"那两行）即按此口径注明归属，且**不升格为独立
 *     `it()`**——用例数与批次申报脱钩的代价大于收益。残余：本义务无机器门（判"有没有注明"仍是语义判断，
 *     且注释不是可解析结构），成文义务，非机器门。
 *   - **批内自指词须钉死为批次号**（`R11R14-A-m1` / `B-m10` / `C-m4` 三家同题，自 `R11 R15` 批起为本文件的成文义务）：
 *     本文件的注释里"本批 / 上一批 / 下一轮"这类**相对时间自指**随批次累积必然腐坏——同一句里的"本批"在第 N 批
 *     写就、被第 N+3 批的读者读到即指向错误的对象，且这类腐坏**对所有门不可见**（注释不参与任何断言）。
 *     义务：**新增或改写注释时，指称某一批须写 `R11 RNN 批` 这一绝对形式**，不得新写"本批"；触碰含旧自指的
 *     注释时须顺手钉死。存量规模与抽样结果记在登记处（`R11R14-A-m1` 的落点行），不在本注释里写死数——
 *     理由同 `R10R3-A-m1`（写死计数本身是反模式）。本义务**无机器门**：判"这句自指当时对不对"是语义判断，
 *     注释也不是可解析结构；成文义务，非机器门。
 *   - 围栏识别另有两处曾在 R10R2 引入、R10R3 已按 GFM 收口的偏差（A-m2 / B-m1 / B-m2）：闭合行带 info string
 *     （` ```ts `）不再被当闭合（此前其后示例表会变成幻影表 → 多认表，正是有害方向）；缩进 >3 空格的 ` ``` `
 *     行不再开启/闭合围栏（此前 4 空格缩进的缩进代码会被当围栏，把它后面的真实登记处表吞掉 → 假红）。
 *     现实现与 GFM 一致并由 fixture 固化；残余偏差是开启行的 info string 内容不做校验（GFM 只禁 ``` 围栏的
 *     info string 含反引号），当前无实例。
 *   - 行数棘轮常量**恒等于当前实测行数**（历史 55=55、68=68），且自 `R11R8-A-m1` / `B-m2` 起断言方向由
 *     "只增不减的 `≥`"改为**恒等**：文档一直主张等号而机器只守下界，于是"多出一行"（幻影表、正文竖排段被认成表、
 *     一行被拆成两行）全都不红，而这类形态恰恰会掩护同一批悄悄删掉另一行。任何合法改动（裁行 **或** 加行）都必须
 *     同批改本常量并进 diff（与下调锁清单同一动作，走查可见）。看到"常量 = 实测"不要反射式放宽——
 *     先确认动的是哪一行、为何动（登记处「状态列约定」同步成文此惯例，R10R3-A-m3/C-m1）。
 *     **恒等断言有两条独立盲区，不是一条**（`R11R9-A-M2` / `B-M5` 成文；此前只写了第一条，会让读者以为
 *     恒等已覆盖全部"多行"场景）：① 一批内同时 `+N` 行、`−N` 行的自我抵消；② 插一张行格皆规整的幻影表
 *     **并把本常量同向上调**（常量迁就幻影）。②不可机器判——本常量就是这条断言自身的意图，任何常量都可被
 *     同批改写，给它再加一条"常量变化量须等于净增行数"的元断言只是把可改写的常量挪了个位置。机器能保证的
 *     是那批**必须改本常量才会绿**，即它必然进 diff、走查必然看得见；登记处「行数棘轮约定」按此成文。
 *   - 表结构另有两条**互补**的行级断言，各自的盲区都成文写在对应 `it` 里：`unterminatedTableLines`
 *     只拦"以 `|` 起首却不以 `|` 收尾"这一类截断（`R11R7-SR-2`），首格形状断言只拦"首格既非规范 ID 也不在
 *     `IDLESS_ROW_CELLS`"这一类异形（`R11R8-C-M1`）。两者共同的残余是"拆出的后半格数、收尾、首格形状三件全合"，
 *     那已是内容错误而非结构破损，归上面第一条「能力边界」（语义真伪由走查判）。
 *     **两维互补的强度要说准**（`R11R9-A-M3` / `B-M6`）："被拆出的后半首格**必**为散文"不成立——拆点落在
 *     ID 单元内部时（`| R11R9-` 换行 `A-m1 | … |`）后半首格仍合 `ID_TOKEN` 形状，此时**只有**行数恒等能红。
 *     故准确表述是"身份维**通常**先红、数量维恒红"；反过来一张行格皆规整的幻影表**只有**恒等能红（锁清单
 *     是超集方向、白名单不自腐，两者对幻影都无增量）。
 *   - `IDLESS_ROW_CELLS` 是首格异形行的**唯一**豁免口，扩写它的标准（`R11R9-C-m1` 成文）：仅当登记处新增一行
 *     **刻意不带** `R…-…` ID 的说明行时才可加条目，且必须同批在登记处头部「三种计数的定义体」的差值算式里
 *     数到它——该断言要求白名单长度恒等于实测无 ID 行数，单独塞一条豁免而不造出真无 ID 行会直接红。
 *   - 自 `R11R9-A-M1` / `B-M1` / `C-M2` 起，本文件还管**批内交付物**三件：起点小节及其之后每批正文须含
 *     linux 三数记号、须申报与实测相等的 `限定词行数=N`，以及管辖起点常量自身须恰命中一个批次标题
 *     （第三条自 `R11R10-A-m1` / `B-M2` / `C-m2` 起，堵的是前两件的**管辖集合**可被静默改动这一缝）。
 *     前两条都只**数串**，不判语义：前者判"记号在不在"，
 *     一批写 `滤前 0 滤后 0 @@ 0` 照样绿，数对不对由走查复跑那条 git 命令判；后者判"申报与实测是否一致"，
 *     不判"这一行该不该带限定词"。即它们把旧措辞义务里**可数**的那一半抬进了 CI 阻断面，剩下那一半仍是散文。
 *     **绿灯的语义要说满**（`R11R10-A-m2`）：本文件全绿只蕴含"这些记号与数字出现在该出现的位置"，
 *     **不**蕴含 linux 探针数据真实有效、更不蕴含那三个数是复跑得来的——把它读成后者就是本条要堵的误读。
 *     **不采"纯文档批报零值占位"（`R11R10-C-m4` 的关切成立、其形态拒绝）**：三数的定义体系是
 *     **锚点区间**而非"本批改动"，故一个零触碰判据面的文档批的真值仍可能是 `滤前 9 滤后 0 @@ 3`，写
 *     `0 0 0` 是**编造**而非占位（`R11R4-SR-1` 处罚过的同一形态）。C 指出的"为满足记号写废话"这一激励，
 *     承接方是头部那句"数的真伪由走查复跑判"与本条成文，不是放宽记号义务。
 *     两条**同守 `startFound`**（起点小节标题被改 ⇒ 两条同时红，而不是第二条静默管零批——该不对称由
 *     `R11R10-SR-2` 的一次实跑探针暴露并补齐）。第一条按**整批正文**数记号：同一记号在该批出现多次时，
 *     删其中一处不红、须全删才红，故"报在同一条 bullet 里"仍只由头部那句散文条款管（严于本断言，刻意的）。
 *     `QUALIFIER` 的**半角逗号漏数**盲区自 `R11 R12` 批起由成文改采机器修（三家同题 `R11R11-A-m2` / `B-m3` /
 *     `C-m2`）：匹配式现为 `/成文义务\s*[，,]\s*非机器门/`，全/半角逗号与逗号两侧空白均可命中，细节与该次
 *     收紧带来的新绊线见该常量自身的注释；"上一批为何只成文不修"的论证住在登记处，本注释只指过去、不复述。
 */

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BACKLOG_REL = ".sprint-state/bench-backlog.md";

/**
 * 锁清单的语义 = **该 ID 已被登记在册**，**不蕴含**它的落点已入库（`R11R14-C-m2` 要求的这一句此前缺位，
 * 于是"进了 `LOCKED_IDS`"会被读成"改动已进 tracked 面"）。落点在 gitignored 卷面的行须在该行状态列
 * 逐字写 `落点在卷外` + `终局判据`，由下面那条断言核格内措辞、由 `Round 15` 走查核卷面。
 */
const LOCKED_IDS = [
  "R6-B2",
  "R6-B1",
  "R6-C2",
  "R6-A3",
  "R6-A2",
  "R6-B4",
  "R7-A-M2",
  "R7-A-M3",
  "R7-C-R2",
  "R7-B2",
  "R8-A-M1",
  "R8-A-M2",
  "R8-B-M1",
  "R8-B-M2",
  "R8-B-M3",
  "R8-C-R1",
  "R8-C-R2",
  "R2-X-1",
  "R2-A-M2",
  "R2-C-M1",
  "R2-B-2",
  "R2-C-M2",
  "R2-B-1",
  "R2-A-M3",
  "R9-A-1",
  "R9-A-2",
  "R9-A-3",
  "R9-B-1",
  "R9-C-M1",
  "R9-B-2",
  "R9R2-A-N1",
  "R9R2-B-1",
  "R9R2-B-2",
  "R9R2-B-3",
  "R9R2-B-4",
  "R9R2-B-5",
  "R9R2-B-6",
  "R9R2-C-1",
  "R9R2-C-2",
  "R10-A-M1",
  "R10-C-M1",
  "R10-B-3",
  "R10-B-1",
  "R10-A-N1",
  "R10-B-2",
  "R10-C-m4",
  "R10-A-N2",
  "R10-A-N3",
  "R10-C-m3",
  "R10-A-N4",
  "R10-C-m2",
  "R10-A-N5",
  "R10-A-N6",
  "R10-B-4",
  "R10-C-m1",
  "R10-B-5",
  "R10-C-m5",
  "R10R2-C-M1",
  "R10R2-A-m1",
  "R10R2-B-1",
  "R10R2-A-m2",
  "R10R2-B-2",
  "R10R2-C-m1",
  "R10R2-B-3",
  "R10R2-C-m2",
  "R10R2-A-m3",
  "R10R2-B-4",
  "R10R2-B-5",
  "R10R2-C-m3",
  "R10R2-A-m4",
  "R10R3-A-M1",
  "R10R3-A-m1",
  "R10R3-A-m2",
  "R10R3-A-m3",
  "R10R3-A-m4",
  "R10R3-A-N1",
  "R10R3-B-m1",
  "R10R3-B-m2",
  "R10R3-B-m3",
  "R10R3-B-m4",
  "R10R3-C-m1",
  "R10R3-C-m2",
  "R10R3-C-m3",
  "R10R4-B-M1",
  "R10R4-A-m1",
  "R10R4-C-m2",
  "R10R4-A-m2",
  "R10R4-B-m1",
  "R10R4-B-m2",
  "R10R4-C-m1",
  "R10R4-C-m3",
  "R10R4-C-m4",
  "R11-CI-1",
  "R10R5-A-m1",
  "R10R5-B-m2",
  "R10R5-A-m2",
  "R10R5-A-m3",
  "R10R5-B-m1",
  "R10R5-B-m3",
  "R10R5-C-m1",
  "R10R5-C-m2",
  "R11-SR-1",
  "R11R1-A-M1",
  "R11R1-A-M2",
  "R11R1-A-m1",
  "R11R1-A-m2",
  "R11R1-A-m3",
  "R11R1-A-m4",
  "R11R1-A-m5",
  "R11-INC-1",
  "R11R1-A-m6",
  "R11R1-B-M1",
  "R11R1-B-M2",
  "R11R1-B-m1",
  "R11R1-B-m2",
  "R11R1-B-m3",
  "R11R1-B-m4",
  "R11R1-B-m5",
  "R11R1-C-M1",
  "R11R1-C-M2",
  "R11R2-A-m1",
  "R11R2-A-m2",
  "R11R2-A-m3",
  "R11R2-B-m1",
  "R11R2-B-m2",
  "R11R2-B-m3",
  "R11R2-C-m1",
  "R11R2-C-m2",
  "R11R3-B-m1",
  "R11R3-B-m2",
  "R11R3-C-m1",
  "R11R3-C-m2",
  "R11R4-B-m1",
  "R11R4-B-m2",
  "R11R4-C-m1",
  "R11R4-C-m2",
  "R11R4-SR-1",
  "R11R5-A-m1",
  "R11R5-B-m1",
  "R11R5-B-m2",
  "R11R5-B-m3",
  "R11R5-B-m4",
  "R11R5-B-m5",
  "R11R5-C-m1",
  "R11R5-C-m2",
  "R11R6-A-M1",
  "R11R6-A-m1",
  "R11R6-B-m1",
  "R11R6-B-m2",
  "R11R6-B-m3",
  "R11R6-B-m4",
  "R11R6-B-m5",
  "R11R6-C-M1",
  "R11R6-C-M2",
  "R11R6-C-m1",
  "R11R6-C-m2",
  "R11R7-A-M1",
  "R11R7-A-m1",
  "R11R7-A-m2",
  "R11R7-A-m3",
  "R11R7-B-M1",
  "R11R7-B-M2",
  "R11R7-B-m1",
  "R11R7-B-m2",
  "R11R7-B-m3",
  "R11R7-B-m4",
  "R11R7-B-m5",
  "R11R7-C-m1",
  "R11R7-C-m2",
  "R11R7-C-m3",
  "R11R7-C-m4",
  "R11R7-SR-1",
  "R11R7-SR-2",
  "R11R8-A-M1",
  "R11R8-B-M1",
  "R11R8-B-M2",
  "R11R8-B-M3",
  "R11R8-C-M1",
  "R11R8-A-m1",
  "R11R8-B-m2",
  "R11R8-A-m2",
  "R11R8-B-m4",
  "R11R8-C-m1",
  "R11R8-B-m1",
  "R11R8-B-m7",
  "R11R8-B-m5",
  "R11R8-B-m6",
  "R11R8-B-m3",
  "R11R8-SR-1",
  "R11R9-A-M1",
  "R11R9-B-M1",
  "R11R9-C-M2",
  "R11R9-A-M2",
  "R11R9-B-M5",
  "R11R9-A-M3",
  "R11R9-B-M6",
  "R11R9-B-M2",
  "R11R9-B-M3",
  "R11R9-B-M4",
  "R11R9-B-M7",
  "R11R9-B-M8",
  "R11R9-C-M1",
  "R11R9-A-m1",
  "R11R9-B-m2",
  "R11R9-A-m2",
  "R11R9-C-m2",
  "R11R9-B-m1",
  "R11R9-A-m4",
  "R11R9-B-m3",
  "R11R9-B-m4",
  "R11R9-A-m3",
  "R11R9-A-m5",
  "R11R9-C-m1",
  "R11R10-SR-1",
  "R11R10-SR-2",
  "R11R10-SR-3",
  "R11R10-A-m1",
  "R11R10-A-m2",
  "R11R10-B-M1",
  "R11R10-B-M2",
  "R11R10-B-M3",
  "R11R10-B-m1",
  "R11R10-B-m2",
  "R11R10-B-m3",
  "R11R10-B-m4",
  "R11R10-B-m5",
  "R11R10-B-m6",
  "R11R10-C-M1",
  "R11R10-C-m1",
  "R11R10-C-m2",
  "R11R10-C-m3",
  "R11R10-C-m4",
  "R11R11-SR-1",
  "R11R11-SR-2",
  "R11R11-SR-3",
  "R11R11-A-m1",
  "R11R11-A-m2",
  "R11R11-B-m1",
  "R11R11-B-m2",
  "R11R11-B-m3",
  "R11R11-B-m4",
  "R11R11-B-m5",
  "R11R11-B-m6",
  "R11R11-C-M1",
  "R11R11-C-M2",
  "R11R11-C-m1",
  "R11R11-C-m2",
  "R11R12-SR-1",
  "R11R12-SR-2",
  "R11R12-SR-3",
  "R11R12-SR-4",
  "R11R12-A-m1",
  "R11R12-A-m2",
  "R11R12-A-m3",
  "R11R12-A-m4",
  "R11R12-B-M1",
  "R11R12-B-M2",
  "R11R12-B-M3",
  "R11R12-B-m1",
  "R11R12-B-m2",
  "R11R12-B-m3",
  "R11R12-B-m4",
  "R11R12-B-m5",
  "R11R12-B-m6",
  "R11R12-B-m7",
  "R11R12-B-m8",
  "R11R12-B-m9",
  "R11R12-B-m10",
  "R11R12-B-m11",
  "R11R12-B-m12",
  "R11R12-C-M1",
  "R11R12-C-M2",
  "R11R12-C-m1",
  "R11R12-C-m2",
  "R11R12-C-m3",
  "R11R13-SR-1",
  "R11R13-SR-2",
  "R11R13-A-m1",
  "R11R13-A-m2",
  "R11R13-A-m3",
  "R11R13-A-m4",
  "R11R13-B-M1",
  "R11R13-B-M2",
  "R11R13-B-m1",
  "R11R13-B-m2",
  "R11R13-B-m3",
  "R11R13-B-m4",
  "R11R13-B-m5",
  "R11R13-B-m6",
  "R11R13-B-m7",
  "R11R13-B-m8",
  "R11R13-B-m9",
  "R11R13-C-M1",
  "R11R13-C-M2",
  "R11R13-C-m1",
  "R11R13-C-m2",
  "R11R13-C-m3",
  "R11R14-SR-1",
  "R11R14-SR-2",
  "R11R14-A-M1",
  "R11R14-A-M2",
  "R11R14-A-m1",
  "R11R14-A-m2",
  "R11R14-B-M1",
  "R11R14-B-M2",
  "R11R14-B-M3",
  "R11R14-B-M4",
  "R11R14-B-m1",
  "R11R14-B-m2",
  "R11R14-B-m3",
  "R11R14-B-m4",
  "R11R14-B-m5",
  "R11R14-B-m6",
  "R11R14-B-m7",
  "R11R14-B-m8",
  "R11R14-B-m9",
  "R11R14-B-m10",
  "R11R14-B-m11",
  "R11R14-B-m12",
  "R11R14-B-m13",
  "R11R14-B-m14",
  "R11R14-B-m15",
  "R11R14-C-M1",
  "R11R14-C-M2",
  "R11R14-C-m1",
  "R11R14-C-m2",
  "R11R14-C-m3",
  "R11R14-C-m4",
  "R11R14-C-m5",
  "R11R15-SR-1",
  "R11R15-SR-2",
  "R11R15-SR-3",
  "PWR1-A-M1",
  "PWR1-A-M2",
  "PWR1-A-m1",
  "PWR1-A-m2",
  "PWR1-A-m3",
  "PWR1-A-m4",
  "PWR1-B-M1",
  "PWR1-B-M2",
  "PWR1-B-M3",
  "PWR1-B-M4",
  "PWR1-B-M5",
  "PWR1-B-m1",
  "PWR1-B-m2",
  "PWR1-B-m3",
  "PWR1-B-m4",
  "PWR1-B-m5",
  "PWR1-B-m6",
  "PWR1-B-m7",
  "PWR1-B-m8",
  "PWR1-B-m9",
  "PWR1-C-M1",
  "PWR1-C-M2",
  "PWR1-C-m1",
  "PWR1-C-m2",
  "PWR1-C-m3",
  "PWR1-C-m4",
  "PWR2-A-m1",
  "PWR2-B-m1",
  "PWR2-B-m2",
  "PWR2-C-M1",
  "PWR2-C-m1",
  "PWR2-C-m2",
  "PWR3-A-m1",
  "PWR3-B-m1",
  "PWR3-B-m2",
  "PWR3-C-m1",
  "PWR3-C-m2",
  "R11R15-A-M1",
  "R11R15-A-M2",
  "R11R15-A-M3",
  "R11R15-A-m1",
  "R11R15-A-m2",
  "R11R15-A-m3",
  "R11R15-A-m4",
  "R11R15-A-m5",
  "R11R15-A-m6",
  "R11R15-B-M1",
  "R11R15-B-M2",
  "R11R15-B-M3",
  "R11R15-B-M4",
  "R11R15-B-M5",
  "R11R15-B-M6",
  "R11R15-B-m1",
  "R11R15-B-m2",
  "R11R15-B-m3",
  "R11R15-B-m4",
  "R11R15-B-m5",
  "R11R15-B-m6",
  "R11R15-B-m7",
  "R11R15-B-m8",
  "R11R15-B-m9",
  "R11R15-B-m10",
  "R11R15-C-M1",
  "R11R15-C-M2",
  "R11R15-C-m1",
  "R11R15-C-m2",
  "R11R15-C-m3",
  "R11R15-C-m4",
  "R11R15-C-m5",
  "PWR1-SR-1",
] as const;

/**
 * 规范 ID 记号；`R2-A-M2 / R2-C-M1` 型合写行按 `/` 拆开，`（并入 R8-B-M1）` 型说明格不入选。
 * `PWR[0-9]` 支 = pw1 批次按**逐字原名**登记 pw1 链 37 个 ID 时扩宽：改名换前缀会与已入库的提交信息、
 * 代码注释指称、gitignored 卷面三处产生双名漂移，故扩记号而不改 ID；头部「三种计数的定义体」②支
 * 逐字引用本正则，改动须同批同步两处（登记处 `PWR1-SR-1` 行）。
 */
const ID_TOKEN = /^(?:R[A-Za-z0-9]*|PWR[0-9])-[A-Za-z0-9-]+$/;

/**
 * ID 表里首格刻意**不写**规范 ID 的说明行（按整格全文匹配）。它就是登记处头部「三种计数的定义体」① 里
 * 那句"ID 格写成非 ID 的说明行"，也是差值算式中被减去的 `无 ID 行数`。
 * 新增这类行必须同批把整格文案登记进来 —— 与下调棘轮同型：刻意、进 diff、走查可见。每条又都被下面的
 * "白名单不自腐"断言要求仍能在文件里找到，所以删那行时漏删条目同样会红。
 * **扩写标准**（`R11R9-C-m1` 成文，防止本数组变成万能豁免口）：仅当登记处新增一行**刻意不带** `R…-…` ID 的
 * 说明行时才可加条目，且必须同批把它数进头部「三种计数的定义体」差值算式里的"无 ID 行数"——下面的
 * 长度对齐断言要求本数组长度恒等于实测无 ID 行数，所以"只想放行一条异形行"而没造出真无 ID 行，会直接红。
 */
const IDLESS_ROW_CELLS = ["（并入 R8-B-M1）"] as const;

/**
 * 拆一行表格。**转义 `\|` 不作分隔符**（R10R1-C-m1：旧实现裸 `split("|")`，一旦某格文案含 `\|`
 * 即凭空多出一格 → 格数断言假红）；行尾 `\|` 也不当收尾分隔符裁掉。
 */
function splitRow(line: string): string[] {
  const s = stripOuterPipes(line.trim());
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i] ?? "";
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

interface MarkdownTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/**
 * 以 `|` 起首却不以 `|` 收尾的行 —— GFM 表格行必须单行，末格**内部**换行会把该行从中截断。
 * 围栏内不判（示例文本里的竖排行不归表格解析管，与 `parseTables` 同一口径）。
 * 本条存在的理由见 `R11R7-SR-2`：这类截断恰好在"格数与表头一致"断言的盲区里（截断点之后的格还留着，
 * 前半仍解析成满格数），所以它需要一条独立的、按**行**而非按**格**判的断言。
 * **本条的边界**（`R11R8-B-m3` / `C-M1` 成文，勿把"能红"读成"全覆盖"）：只拦"以 `|` 起首却不以 `|` 收尾"
 * 这一类；一行被拆成两行**且两行都以 `|` 收尾**时本条为绿，那类破坏改由首格形状断言（身份维）与行数**恒等**
 * 断言（数量维）拦，三条互不冗余、共同残余见各自 `it` 内注释。
 */
/** 去掉首尾的表格竖线；末尾若是转义竖线（`\|`）则保留。 */
function stripOuterPipes(trimmed: string): string {
  return trimTrailingPipe(startsWithPipeRemoved(trimmed));
}

function startsWithPipeRemoved(s: string): string {
  return s.startsWith("|") ? s.slice(1) : s;
}

/** 去掉末尾竖线；末尾是转义竖线（`\|`）时保留——那是单元格内容，不是表格边界。 */
function trimTrailingPipe(s: string): string {
  if (!s.endsWith("|") || s.endsWith("\\|")) return s;
  return s.slice(0, -1);
}
type Fence = { readonly ch: string; readonly len: number } | null;
type FenceStep = { readonly kind: "consumed"; readonly fence: Fence } | { readonly kind: "code" };

/**
 * 围栏状态机的一次推进。
 *
 * `consumed` 表示这一行属于围栏（开启/闭合/围栏内内容），调用方跳过它；
 * `code` 表示这是普通 Markdown 正文，应照常检查。
 */
function advanceFence(fence: Fence, line: string): FenceStep {
  if (fence === null) return openOrCode(fenceMarker(line, "open"));
  return { kind: "consumed", fence: closeIfMatched(fence, line) };
}

/** 闭合成功返回 null（离开围栏），否则保持原围栏。 */
function closeIfMatched(fence: NonNullable<Fence>, line: string): Fence {
  return closesFence(fence, fenceMarker(line, "close")) ? null : fence;
}

/** 不在围栏内时：看到标记就开启，否则是普通正文。 */
function openOrCode(marker: string | null): FenceStep {
  if (marker === null) return { kind: "code" };
  return { kind: "consumed", fence: fenceOf(marker) };
}

function fenceOf(marker: string): NonNullable<Fence> {
  return { ch: marker[0] ?? "`", len: marker.length };
}
/** 闭合围栏要求同字符且长度不短于开启标记（GFM 规则）。 */
function closesFence(fence: Fence, marker: string | null): boolean {
  if (fence === null || marker === null) return false;
  return marker[0] === fence.ch && marker.length >= fence.len;
}

function unterminatedTableLines(md: string): string[] {
  const bad: string[] = [];
  let fence: { readonly ch: string; readonly len: number } | null = null;
  const lines = md.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const step = advanceFence(fence, line);
    if (step.kind === "consumed") {
      fence = step.fence;
      continue;
    }
    const t = line.trim();
    if (t.startsWith("|") && !t.endsWith("|")) bad.push(`${String(i + 1)}: ${t.slice(0, 40)}`);
  }
  return bad;
}

/**
 * 取一行的围栏标记（` ``` ` / `~~~` 前缀），按 GFM 判该行的**角色**（开启 or 闭合），不匹配返回 null。
 * 两条 GFM 规则是 R10R2 inFence 的欠账、R10R3 收口（A-m2 / B-m1 / B-m2）：
 *   - 缩进 >3 空格（tab 记 4）的 ` ``` ` 行是**缩进代码内容**，既不开启围栏也不闭合它；
 *   - 闭合行**不得带 info string** —— ` ```ts ` 在 GFM 里只是围栏内的一行文本，把它当闭合会让其后的
 *     示例表格变成幻影表（多认表 = 有害方向，正是 R10R2-A-m1 要堵的类）。
 */
function fenceMarker(raw: string, role: "open" | "close"): string | null {
  const marker = parseMarker(raw);
  if (marker === null) return null;
  if (!mayClose(raw, role)) return null;
  return marker;
}
/** 缩进合规且以 3+ 个反引号/波浪号开头时取出 marker。 */
function parseMarker(raw: string): string | null {
  if (!hasFenceIndent(raw)) return null;
  const m = /^(`{3,}|~{3,})/.exec(raw.trim());
  return m === null ? null : m[0];
}
/** 开启行总是合法；闭合行要求**整行**只有围栏字符（带 info string 的 ```` ```js ```` 是开启）。 */
function mayClose(raw: string, role: "open" | "close"): boolean {
  if (role === "open") return true;
  return isUniform(raw.trim());
}/** 缩进 >3 空格（tab 记 4）的行是缩进代码内容，不开启也不闭合围栏。 */
function hasFenceIndent(raw: string): boolean {
  const lead = /^[ \t]*/.exec(raw)?.[0] ?? "";
  return lead.replace(/\t/g, "    ").length <= 3;
}

/** 整行必须全为同一字符（带 info string 或混合字符都不算闭合行）。 */
function isUniform(trimmed: string): boolean {
  return new Set(trimmed).size === 1;
}
/**
 * 按块解析 markdown 表格：连续 `|` 开头行构成一块，且第二行必须是全 `-`/`:` 分隔线，否则不视为表格
 * （正文里以 `|` 起始的引用行、ASCII 竖排段都不入表）。**代码围栏内的 `|` 行一律不入表**
 * （R10R2-A-m1/R10R2-B-1：文档示例表格会虚增棘轮行数——幻影行可掩护真实行被删，还会把缺「状态」列的
 * 示例表变成假红源）。围栏按 GFM：开启/闭合行的缩进均限 ≤3 空格（tab 记 4），闭合行须为同字符、
 * 不小于开启长度的**纯**标记串（带 info string 的行按 GFM 只是内容，R10R3-A-m2/B-m1/B-m2 收口）。
 */
function parseTables(md: string): MarkdownTable[] {
  const tables: MarkdownTable[] = [];
  let block: string[] = [];
  const flush = (): void => {
    if (block.length >= 2) {
      const header = splitRow(block[0] ?? "");
      const sep = splitRow(block[1] ?? "");
      if (sep.length > 0 && sep.every((c) => /^:?-+:?$/.test(c))) {
        tables.push({ header, rows: block.slice(2).map(splitRow) });
      }
    }
    block = [];
  };
  let fence: { readonly ch: string; readonly len: number } | null = null;
  for (const line of md.split(/\r?\n/)) {
    const t = line.trim();
    const marker = fenceMarker(line, fence === null ? "open" : "close");
    if (fence !== null) {
      if (marker !== null && marker[0] === fence.ch && marker.length >= fence.len) fence = null;
      flush();
      continue;
    }
    if (marker !== null) {
      fence = { ch: marker[0] ?? "`", len: marker.length };
      flush();
      continue;
    }
    if (t.startsWith("|")) block.push(t);
    else flush();
  }
  flush();
  return tables;
}

/**
 * 登记处的**backlog 表** = 表头首格为 `ID` 的表。列数与「状态」列位置一律**由表头推导**，不硬编码
 * （R10R1-A-N6：旧实现把 5 格写死，改表结构即假红）；无 `ID` 表头的表整体不参与断言。
 */
function backlogTables(md: string): MarkdownTable[] {
  return parseTables(md).filter((t) => (t.header[0] ?? "").trim() === "ID");
}

function idColumn(md: string): Set<string> {
  const out = new Set<string>();
  const tables = backlogTables(md);
  for (const t of tables) collectIdsFromRows(t.rows, out);
  return out;
}
/** 收集一张表里所有行首格声明的 ID。 */
function collectIdsFromRows(rows: readonly (readonly string[])[], out: Set<string>): void {
  for (const row of rows) collectIds(row[0] ?? "", out);
}
/** 首列可能写 `1/2/3` 形式的多 id，逐个清洗后收进集合。 */
function collectIds(cell: string, out: Set<string>): void {
  const parts = cell.split("/").map(cleanIdToken);
  for (const q of parts) if (ID_TOKEN.test(q)) out.add(q);
}
/** 去掉反引号与空白，得到裸 id。 */
function cleanIdToken(part: string): string {
  return part.replace(/`/g, "").trim();
}function allRows(md: string): { readonly table: MarkdownTable; readonly row: readonly string[] }[] {
  return backlogTables(md).flatMap((table) => table.rows.map((row) => ({ table, row })));
}

/**
 * ID 表里"看不出这是一条登记行"的首格：既不合 `ID_TOKEN` 形状（按 `/` 拆开后逐段判），也不在
 * `IDLESS_ROW_CELLS` 白名单内。空首格**不在本函数管辖**——那由「格数与 ID/状态非空」那条断言报，
 * 一处破坏只留一处红，归属才清楚（R11R8-C-M1 / B-m3 / A-m1）。
 */
function nonIdFirstCells(md: string): string[] {
  return allRows(md).flatMap(({ row }) => idProblemOf(row[0] ?? ""));
}

/** 批次小节标题：`### …… 批次（……）`——登记处每一批的正文以此为界（`## 备注` 级不算）。 */
const BATCH_HEADING = /^### .+批次（/;

/**
 * 一条义务从哪一批起受下面**两条义务断言**管辖；该常量自身另由第三条断言核（它不再只被引用、也被判）。
 * **本常量是本批之后唯一的新旋钮，三个方向的判红归属要写破**（`R11R10-A-m1` / `B-M2` / `C-m2`）：
 *   - 改成**宽前缀**（如 `"### "`）⇒ 会命中所有批次标题，"起点之前不受管辖"这一支（第一条断言的
 *     `before` fixture 明确验过的形态）永不再被检验。**实测订正**（本批探针，红句见登记处 `R11 R11` 节
 *     「验证」②）：这一支**三条断言同时红**，故 `R11R10-B-M2` 那句"常量放宽这件事本身没有任何一条断言会
 *     变红"在当前登记处状态下**不成立**（旧批缺记号 ⇒ 第一条红、未申报 ⇒ 第二条红）。本条的增量不在
 *     "唯一会红"，而在**红得能指名成因**：前两条给出的是 19 条"某批缺记号 / 未申报"的红，读者要自己
 *     反推"是管辖集合被放大了"；本条直接报"命中 21 个标题，契约要求恰为 1"（两个数皆为本批实跑值）。
 *   - **前移**到更早的批 ⇒ 扩大管辖面，那是**加严**方向；旧批缺记号会直接被第一条断言判红，故自罚、无需另立断言。
 *   - **后移**到更晚但确实存在的批 ⇒ 缩小管辖面（历史批退出机读）。**本批实测**（探针 = 把常量改成
 *     `"### R11 R11 批次"`）：**只有本条红**（`1 failed / 12 passed`，红句点名被甩掉的批）。这一支在
 *     fixture 派生前**不是**这样——原先前两条断言的 fixture 里写死了起点标题字面，改常量会让它们以
 *     "前提失效"的形态一起红，读者分不清哪条在做真判据（`R11R11-SR-3`）。派生后归属才成立。
 *     第二条断言申报的 `限定词行数=` 只在起点之后必报，于是"把已申报过的批甩到起点之前"没有别的判据。
 *     自本批起登记处已有起点之后的批，这一支在**真实文件**里也可判（上面那次探针就是真判，不只靠 fixture）。
 *   - 改成**不存在的**标题 ⇒ `startFound` 红（两条都守，见 `R11R10-SR-2`）。
 */
const OBLIGATION_FROM = "### R11 R10 批次";

/**
 * linux 重跑义务的**三数记号**（`R11R9-A-M1` / `B-M1` / `C-M2` 三家同题的机器化）。
 * 旧判据的前件是"某批**宣布**本批无需重跑"——那是个需要读者识别的言语动作，"不宣布"（沉默、
 * 或改用"本批不涉及判据代码"这类同义说法）就在判据之外，是第五代逃逸。本条把判据换成
 * **该批正文里有没有这三个记号**：不再识别动作，只数串在不在。起点按**文档顺序**取，
 * 于是任何新批次自动落入管辖，无需自报"我是起算批"（那正是 `R11R8-SR-1` 起算批补丁的自指面，
 * 由 `R11R9-B-M2` 报出）。
 */
const LINUX_NUMBER_TOKENS = ["滤前", "滤后", "@@"] as const;

/**
 * 状态列限定词（登记处「状态列约定」`R11R4-C-m1` 起）：纯措辞义务必须显式声明它不是机器门。
 * **逗号形态两支都认**（`R11R11-A-m2` / `B-m3` / `C-m2` 三家同题，本批由"成文盲区"改采"直接修"）：
 * 匹配式是 `/成文义务\s*[，,]\s*非机器门/`，全角 `，` 与半角 `,` 均可命中，且允许逗号两侧空白。
 * 上一批的处置只写成文盲区（`R11R10-B-m2` / `C-m3`），理由是"要判红就得再立一个'该带限定词的行'事实源"
 * ——**该理由不成立**：正则只扩大**同一份**状态列文本的捕获面，不引入第二事实源，故方向是**收紧**、
 * 不违反 §2.2 只增拒绝。修改后新出现的可判形态：某行原以半角逗号写限定词而申报者按全角数 ⇒ 改前两侧同降
 * 而绿，改后实测 > 申报 ⇒ 红。这一支是**收紧带来的新绊线**，成文在此供读者复核。
 * 残余（不由本常量承接）：本式仍只判"带没带限定词"，**不判**"这一行该不该带"——那一半仍归走查。
 */
const QUALIFIER = /成文义务\s*[，,]\s*非机器门/;

interface BatchSection {
  readonly heading: string;
  readonly body: string;
}

/** 按 `### …… 批次（` 切批：返回每批的标题行与该批正文（到下一批标题或下一个 `## ` 小节为止）。 */
function batchSections(md: string): BatchSection[] {
  const out: { heading: string; body: string[] }[] = [];
  let cur: { heading: string; body: string[] } | null = null;
  for (const line of md.split(/\r?\n/)) {
    if (BATCH_HEADING.test(line)) {
      cur = { heading: line.trim(), body: [] };
      out.push(cur);
      continue;
    }
    if (/^##(?!#)/.test(line)) {
      cur = null;
      continue;
    }
    if (cur !== null) cur.body.push(line);
  }
  return out.map((s) => ({ heading: s.heading, body: s.body.join("\n") }));
}

/** 起点及其之后的所有批次小节；`startFound=false` 时由调用方判红，不静默返回空集。 */
function managedSections(md: string): ManagedSections {
  const all = batchSections(md);
  const at = startIndexOf(all);
  return { startFound: at >= 0, managed: fromIndex(all, at) };
}

interface ManagedSections {
  readonly startFound: boolean;
  readonly managed: readonly BatchSection[];
}

/** 受管段的起始下标；没找到返回 -1。 */
function startIndexOf(all: readonly BatchSection[]): number {
  return all.findIndex((s) => s.heading.startsWith(OBLIGATION_FROM));
}

/** 从起点截取到末尾；起点无效时返回空（不返回整个列表——那会把未受管段也算进去）。 */
function fromIndex(all: readonly BatchSection[], at: number): readonly BatchSection[] {
  if (at < 0) return [];
  return all.slice(at);
}
/** 一批正文里 linux 三数记号的缺项（空数组 = 该批齐）。 */
function missingLinuxTokens(section: BatchSection): string[] {
  return LINUX_NUMBER_TOKENS.filter((t) => !section.body.includes(t));
}

/** 该批各 ID 表里状态列含限定词的行数（状态列位置按表头推导，不硬编码格号）。 */
/** 首格问题：空、全为规范 ID、或明确允许的无 ID 行都不报；其余报出来。 */
function idProblemOf(cell: string): string[] {
  const first = cell.trim();
  if (isAcceptableIdCell(first)) return [];
  return [`首格既非规范 ID 也不在 IDLESS_ROW_CELLS：[${first.slice(0, 46)}]`];
}

/** 空、全为规范 ID、或明确允许的无 ID 行都接受。 */
function isAcceptableIdCell(first: string): boolean {
  if (first === "") return true;
  if (allCanonicalIds(first)) return true;
  return isAllowedIdless(first);
}
/** 明确允许没有 ID 的行（如分组标题行）。 */
function isAllowedIdless(first: string): boolean {
  return (IDLESS_ROW_CELLS as readonly string[]).includes(first);
}
/** `1/2/3` 形式的首格里，每一段都是规范 ID。 */
function allCanonicalIds(first: string): boolean {
  return first.split("/").map((p) => p.replace(/`/g, "").trim()).every((p) => ID_TOKEN.test(p));
}

function qualifiedRows(body: string): number {
  return backlogTables(body).reduce((n, table) => n + qualifiedIn(table), 0);
}

/** 该表里带限定词的行数；没有「状态」列的表不参与统计。 */
function qualifiedIn(table: MarkdownTable): number {
  const idx = statusColumn(table.header);
  if (idx < 0) return 0;
  return countQualified(table.rows, idx);
}/** 该列取值带限定词的行数。 */
function countQualified(rows: readonly (readonly string[])[], idx: number): number {
  return rows.filter((row) => QUALIFIER.test(row[idx] ?? "")).length;
}
function statusColumn(header: readonly string[]): number {
  return header.findIndex((h) => h.trim() === "状态");
}
/** 该批「裁决口径」自报的 `限定词行数=N`；未申报返回 null（`R11R9-B-m3`：自报计数与实际不符的机器化）。 */
function declaredQualifierRows(body: string): number | null {
  const m = /限定词行数=(\d+)/.exec(body);
  return m === null ? null : Number(m[1]);
}

/**
 * 一批正文里 `限定词行数=<数字>` 串的出现次数（`R11R12-B-m2` / `B-m5` 的机器化）。
 * 本函数**必须**用 `String.match` 配带 `g` 的字面正则：`match` 自带全局语义且不复用 `lastIndex`；
 * 若改成 `const RE = /…/g` 再用 `RE.test()` 循环，跨批调用会因 `lastIndex` 残留而漏数，方向是**静默变绿**。
 * 上一条 `declaredQualifierRows` 取的是**第一个**匹配，故 count > 1 时申报值读自哪一处不可从文件判——
 * 那一支的口径（其余位置须换写法）自本批起由机器守，不再靠自觉。
 * **标志位两侧的敏感度相反**（`R11R13-A-m2` 起成文，此前只在注释里点了一句）：本函数**需要** `g`（去掉即
 * `match` 只返回第一个匹配 ⇒ 恒为 1 ⇒ 唯一性判据整体静默失效，红不再出现），而 `QUALIFIER` **禁止** `g`/`y`
 * （同一条正则对象被 `qualifiedRows` 跨行反复 `test()`，带 `g` 时每次调用从上次的 `lastIndex` 续起 ⇒
 * 具体失效形态是**漏数**：跨行计数比真值小 ⇒ 直接红在"申报 ≠ 实测"；而若该批的申报值是照抄这次实测得来的，
 * 两数会一起变小、双双对上 ⇒ 红灯不响，漏数被静默吸收。后者这一支只能靠人，门管不到）。
 * 也就是说两侧各有一个"改反即失效"的方向，本文件只在后者上装了机器断言（守卫自检的 `QUALIFIER.flags` 一项），
 * 前者仍只靠本段注释——这一不对称是**已知残余**，不是遗漏；采成文而非断言的理由：守 `g` 的有无等于守一个
 * 语言特性，写法改回去时**该函数自身的语义就变了**，任何 flags 断言都只能钉住字面量而钉不住 `match` 的调用形。
 */
function qualifierDeclarationCount(body: string): number {
  return (body.match(/限定词行数=\d+/g) ?? []).length;
}

/**
 * 一批的"限定词申报"义务问题（空数组 = 合规）。断言与防空转 fixture **共用本函数**：
 * 此前 fixture 里复刻了一遍 `declared === measured` 的判据，收紧真实实现时 fixture 不会跟着收紧
 * （`R11R12-B-m5` 指的就是这种"红句被当判据读"的形态）。
 */
function qualifierObligationProblems(section: BatchSection): string[] {
  const declared = declaredQualifierRows(section.body);
  const measured = qualifiedRows(section.body);
  const occurrences = qualifierDeclarationCount(section.body);
  // 红句须同时指向两种成因（`R11R13-B-m2`）：本函数与 `declaredQualifierRows` 用的是精确式
  // `限定词行数=<数字>`，等号两侧带空白或跨行拆开的写法在这里读不到 ⇒ 旧红句只说"未申报"，会把
  // "写了但格式不合"的读者指向"漏写申报"这一错误处置对象。
  if (declared === null) {
    return [
      `${section.heading} 未申报 限定词行数=N，或申报串格式不合（须为逐字 \`限定词行数=<数字>\`，等号两侧无空白、不跨行）`,
    ];
  }
  // **本批收紧的一支**（`R11R12-B-m2`）：申报串在同批正文里出现多次时，上面那条取**第一个**匹配才碰巧
  // 读对，读者无法从绿灯判断哪个数是契约申报值。多处即红，与出现顺序无关。
  if (occurrences !== 1) {
    return [
      `${section.heading} 的申报串出现 ${String(occurrences)} 次（契约要求恰 1 次），其余位置须换写法以免歧义`,
    ];
  }
  return declared === measured ? [] : [`${section.heading} 申报 ${String(declared)} ≠ 实测 ${String(measured)}`];
}

/**
 * 卷外落点行与先例引用两支义务的机器化（`R11R14-A-M2` 判 Major、`C-M2` 判 Major，`B-m8` / `C-m2` / `B-m1`
 * 记其可读性与自指面；定义处 = 登记处头部「自查登行判据」的"卷外落点行须给终局判据"支，与
 * 「一次授权的引用义务」的 ① 登记面）。
 *
 * 两支共用同一个失效形态：一批引用了**本仓之外、随轮销毁或根本在 gitignored 一侧**的材料，却没留下
 * 可复跑的指针。此前两支都只成文，判红主体都是"收到下一份卷的那一轮"，而下一份卷由同一个出题方出
 * （`C-M2` 逐字：实际约束力趋近于零）——故 `R11 R15` 批把**能在 tracked 面判的那一半**抬进门里。
 *
 * **本条不管什么（残余，逐字写清以免读者把门读成整条义务）**：
 *   - 判"标了 `落点在卷外` 却没给 `终局判据`"，**不判**"该不该标卷外"——把已入库的行谎标为卷外反而
 *     更容易通过本条，那一半仍归走查；也判不到卷面本身是否真写了那段串（卷面不在 tracked 面）。
 *   - 判"批节正文出现 `--no-verify` 却没指 rounds.json 的裁决字段"，**判不到** commit message 与
 *     PR 描述里的援引（`core.hooksPath` 指向仓外 xp-gate，本仓无机器位）——该面已在头部逐字承认
 *     "可判性 = 0"，本条不假装覆盖。
 *   - **也不判指针的真伪**（`R11R15-A-M1` / `B-m2` 三跑复现后写破）：本条判的是"指针像样"
 *     （字面合 `r\d+_user_decision` 形），凭空编一个 `r99_user_decision` 照样过门——"可核对 ≠ 可验证"，
 *     指针是否真存在于 rounds.json 归走查，本条不引入对 rounds.json 的第二事实源读取。
 */
const OFFBOOK_MARKER = "落点在卷外";
const OFFBOOK_TERMINAL = "终局判据";
const PRECEDENT_TOKEN = "--no-verify";

/** 状态列标了「落点在卷外」却没同格给「终局判据」的行（空数组 = 合规）。 */
function offbookLandingProblems(body: string): string[] {
  const out: string[] = [];
  for (const table of backlogTables(body)) {
    const idx = table.header.findIndex((h) => h.trim() === "状态");
    if (idx < 0) continue;
    for (const row of table.rows) {
      const cell = row[idx] ?? "";
      if (cell.includes(OFFBOOK_MARKER) && !cell.includes(OFFBOOK_TERMINAL)) {
        out.push(
          `${(row[0] ?? "").trim()} 状态列标了「${OFFBOOK_MARKER}」却没给「${OFFBOOK_TERMINAL}」：` +
            `卷外落点的行在 tracked 面只剩一个 ID，读者无从判它是否已落地，须同行写明下一份卷里可逐字 grep 的那一段`,
        );
      }
    }
  }
  return out;
}

/** 援引了 `--no-verify` 先例却没指向 rounds.json 裁决字段（`rNN_user_decision`）的批节问题。 */
/** 援引了先例却未给出裁决记录字段指针——缺指针的先例会被后续批次读成常态授权。 */
function citesPrecedentWithoutPointer(body: string): boolean {
  return body.includes(PRECEDENT_TOKEN) && !/r\d+_user_decision/.test(body);
}

function precedentCitationProblems(section: BatchSection): string[] {
  if (!citesPrecedentWithoutPointer(section.body)) return [];
  return [precedentProblemText(section.heading)];
}

/**
 * 缺指针的措辞。
 *
 * 单独成函数是为了避开一个已知的解析器弱点：跨行 `+` 拼接的模板字符串会让
 * lizard 把后续代码并进本函数的 span（实测 CCN 8 而实际只有 1 个分支）。
 */
function precedentProblemText(heading: string): string {
  return heading + PRECEDENT_PROBLEM_SUFFIX;
}

/** 缺指针的措辞（不含标题）。做成模块级常量，避免函数体里出现跨行 `+` 拼接。 */
const PRECEDENT_PROBLEM_SUFFIX =
  " 正文出现「" + PRECEDENT_TOKEN + "」（即援引那一次 Gate MW 豁免）但未出现 " +
  "`rNN_user_decision` 字段名指针：豁免是一次性授权，援引必须先指到 " +
  "`var/delphi-r11/rounds.json` 里那条真实的裁决记录字段，否则后续批次可把先例读成常态授权";
/** 删去某个 ID 的表行（按解析后的首格匹配，不按字面 `| ID |` 前缀——空格/转义变体同样要能删中）。 */
function dropRowWithId(md: string, id: string): string {
  return md.split(/\r?\n/).filter((line) => !isRowOfId(line, id)).join("\n");
}

/** 该行是否是目标 ID 的表行（按解析后的首格匹配，不按字面 `| ID |` 前缀）。 */
function isRowOfId(line: string, id: string): boolean {
  if (!line.trim().startsWith("|")) return false;
  return (splitRow(line)[0] ?? "").trim() === id;
}
describe("bench backlog 登记处完整性（R7-B2 机器守卫）", () => {
  const path = REPO_ROOT + BACKLOG_REL;

  it("登记处文件实存且非空（拦截按自毁条款删除整文件的事故形态）", () => {
    expect(existsSync(path), `${BACKLOG_REL} 必须存在`).toBe(true);
    expect(readFileSync(path, "utf8").trim().length).toBeGreaterThan(0);
  });

  it("登记处文件被 git 跟踪（拦截 `git rm` 后磁盘留档的半丢失形态）", () => {
    const r = spawnSync("git", ["-C", REPO_ROOT, "ls-files", "--error-unmatch", BACKLOG_REL], {
      encoding: "utf8",
    });
    // 三种"非丢失"红必须与真丢失区分（R10R1-A-N5）：git 可执行文件缺失（spawn 失败 → status null）、
    // 树无 .git（status 128 + "not a git repository"）皆为环境缺件 → warn 后跳过；
    // 而 git 在、仓在、文件未跟踪 → status 1，落下面的断言 fail（这才是本步要拦的形态）。
    const stderr = r.stderr ?? "";
    if (r.status === null || (r.status === 128 && /not a git repository/i.test(stderr))) {
      const why = r.status === null ? (r.error instanceof Error ? r.error.message : "spawn failed") : "not a repository";
      console.warn(`[backlog-integrity] git unavailable (${why}); tracked-check skipped`);
      return;
    }
    expect(r.status, `git ls-files 失败（status=${String(r.status)}）：${stderr.trim()}`).toBe(0);
  });

  it("锁清单中每个 ID 仍在登记处的 ID 列内（缺 ID 即 fail-loud）", () => {
    const ids = idColumn(readFileSync(path, "utf8"));
    const missing = LOCKED_IDS.filter((id) => !ids.has(id));
    expect(missing, `以下 backlog ID 已从 ${BACKLOG_REL} 的表行 ID 列消失；合法裁剪须同步下调 LOCKED_IDS`).toEqual([]);
  });

  it("每条数据行的格数与该表表头一致，且 ID/状态两格非空（拦截写截断与半行覆盖）", () => {
    const rows = allRows(readFileSync(path, "utf8"));
    // 行数棘轮：自 R11R8-A-m1/B-m2 起取**恒等**而非下界（常量名保留 `MIN_` 前缀是历史名，登记处多批按此名引用，
    // 改名会造出第二处口径）。登记处「行数棘轮约定」一直成文的是"常量**恒等于**实测"，而机器只守了 `≥`：
    // 于是"多出一行"（幻影表、把正文竖排段认成表、一行被拆成两行）全都不红，而这类形态恰恰会掩护
    // "同一批悄悄删掉另一行"。取等号后那条文档主张第一次有机读的那一半；剩余额度 = 登记处同条 bullet 里
    // 写明的**两条**已知盲区（`R11R9-A-M2` / `B-M5` 起由"仅剩一条"改写为并列两条）：① 一批内 `+N` 与 `−N`
    // 自我抵消（行数净变化为零）；② 常量迁就幻影表（同批插一张规整幻影表并把本常量同向上调）。
    // ② 不可由元断言承接：机器读的"常量"与"实测"是同一个表达式，同向上调恒绿，另立事实源即造第二数。
    // 两条都进 diff、由走查可见，不由本断言假装能拦。
    // 下界**恒取实测行数**（历史 55=55、68=68，其后各批同样恒等，见下一行注释）：这不是假红，而是设计（"合法裁剪必须同批
    // 改常量"的机器化）；见文件头「能力边界」末条与登记处「状态列约定」（R10R3-A-m3/C-m1 成文）。
    // 171 = R11 R8 批次后的实测数据行数（19 张 ID 表，该批新增 17 行 = `R11R7-A-*` 4 + `R11R7-B-*` 7 +
    // `R11R7-C-*` 4 + `R11R7-SR-*` 2；3 Major + 12 Minor + 自查 2）。
    // 187 = R11 R9 批次后的实测数据行数（20 张 ID 表，本批新增 16 行 = `R11R8-A-*` 3 + `R11R8-B-*` 10 +
    // `R11R8-C-*` 2 + `R11R8-SR-*` 1；5 Major + 10 Minor + 自查 1）。
    // 214 = R11 R10 批次后的实测数据行数（21 张 ID 表，本批新增 27 行 = `R11R9-A-*` 8 + `R11R9-B-*` 12 +
    // `R11R9-C-*` 4 + `R11R10-SR-*` 3；13 Major + 11 Minor + 自查 3）。
    // 233 = R11 R11 批次后的实测数据行数（22 张 ID 表，本批新增 19 行 = `R11R10-A-*` 2 + `R11R10-B-*` 9 +
    // `R11R10-C-*` 5 + `R11R11-SR-*` 3；4 Major + 12 Minor + 自查 3）。
    // 249 = R11 R12 批次后的实测数据行数（23 张 ID 表，本批新增 16 行 = `R11R11-A-*` 2 + `R11R11-B-*` 6 +
    // `R11R11-C-*` 4 + `R11R12-SR-*` 4；2 Major + 10 Minor + 自查 4）。
    // 注：行数 ≠ ID 数（249 行 / 251 ID），算式定义在登记处头部「三种计数的定义体」，此处只引不算第二源。
    // 275 = R11 R13 批次后的实测数据行数（24 张 ID 表，本批新增 26 行 = `R11R12-A-*` 4 + `R11R12-B-*` 15 +
    // `R11R12-C-*` 5 + `R11R13-SR-*` 2；5 Major + 19 Minor + 自查 2）。
    // 297 = R11 R14 批次后的实测数据行数（25 张 ID 表，本批新增 22 行 = `R11R13-A-*` 4 + `R11R13-B-*` 11 +
    // `R11R13-C-*` 5 + `R11R14-SR-*` 2；4 Major + 16 Minor + 自查 2）。
    // 330 = R11 R15 批次后的实测数据行数（26 张 ID 表，本批新增 33 行 = `R11R14-*` 30 + `R11R15-SR-*` 3；
    // 8 Major + 22 Minor + 自查 3）。
    // 400 = pw1 批次后的实测数据行数（27 张 ID 表，本批新增 70 行 = `PWR1-*` 26 + `PWR2-*` 6 + `PWR3-*` 5 +
    // `R11R15-A-*` 9 + `R11R15-B-*` 16 + `R11R15-C-*` 7 + `PWR1-SR-*` 1；21 Major + 49 Minor，全部 1:1 单行）。
    const MIN_BACKLOG_ROWS = 400;
    expect(
      rows.length,
      `${BACKLOG_REL} 表行数 ≠ 棘轮常量 ${String(MIN_BACKLOG_ROWS)}（当前 ${String(rows.length)}）：` +
        `少行 = 静默丢失或合法裁剪未同批下调常量；多行 = 幻影表 / 竖排段被认成表 / 一行被拆成两行`,
    ).toBe(MIN_BACKLOG_ROWS);
    const malformed = rows.flatMap(({ table, row }) => {
      const problems: string[] = [];
      if (row.length !== table.header.length) {
        problems.push(`格数 ${String(row.length)} ≠ 表头 ${String(table.header.length)}：${row[0] ?? ""}`);
      }
      if ((row[0] ?? "").trim() === "") problems.push("ID 列为空");
      const statusIdx = table.header.findIndex((h) => h.trim() === "状态");
      if (statusIdx < 0) problems.push(`表头缺「状态」列：${table.header.join(",")}`);
      else if ((row[statusIdx] ?? "").trim() === "") problems.push(`状态列为空：${row[0] ?? ""}`);
      return problems;
    });
    expect(malformed, `表行结构不合该表表头契约`).toEqual([]);
  });

  it("表格行单行契约：以 `|` 起首的行须以 `|` 收尾（R11R7-SR-2，拦末格内换行的静默截断）", () => {
    const md = readFileSync(path, "utf8");
    const bad = unterminatedTableLines(md);
    expect(bad, `被换行截断的表行（尾部文字会脱离表格、不进入任何断言）：\n  ${bad.join("\n  ")}`).toEqual([]);
    // 防空转，并固化"为什么上一条断言不够"：把一条真表行的收尾 `|` 去掉，本条必须转红，而**格数不变**
    // ——即截断点之后的格仍在，上一条按格数判据看不见它（R11 R7 批落地时实测 `malformed=none`）。
    const lines = md.split(/\r?\n/);
    const target = lines.findIndex((l) => l.trim().startsWith("| R11R7-A-M1 "));
    expect(target, "自检前提失效：登记处里找不到 `R11R7-A-M1` 的表行").toBeGreaterThanOrEqual(0);
    const row = lines[target] ?? "";
    const cut = row.replace(/\|\s*$/, "");
    expect(cut.length, "自检前提失效：该行不以 `|` 收尾，fixture 无截断可造").toBeLessThan(row.length);
    expect(splitRow(cut).length, "截断后格数应仍等于截断前，否则上一条断言已覆盖本条、本条冗余").toBe(
      splitRow(row).length,
    );
    expect(unterminatedTableLines(md.replace(row, cut))).toHaveLength(1);
  });

  it("ID 表每行首格须合规范 ID 形状，或整格命中 IDLESS_ROW_CELLS（R11R8-C-M1 / B-m3 / A-m1）", () => {
    const md = readFileSync(path, "utf8");
    expect(nonIdFirstCells(md), "登记处出现无法识别为登记行的表行").toEqual([]);
    const rows = allRows(md);
    // 白名单不自腐：条目若已不在文件里（那行被合法裁掉却忘了同批删条目），本条转红。
    const stale = IDLESS_ROW_CELLS.filter((c) => !rows.some(({ row }) => (row[0] ?? "").trim() === c));
    expect(stale, `IDLESS_ROW_CELLS 有条目已不在登记处：${stale.join(", ")}`).toEqual([]);
    // 长度与「三种计数的定义体」的差值算式对齐：本数组长度 = 算式里的 `无 ID 行数`。
    // 判"有无 ID"只看首格 `/` 前的那一段（合写行 `R2-A-M2 / R2-C-M1` 的首段是规范 ID，不算无 ID 行）。
    const idlessRows = rows.filter(({ row }) => {
      const head = ((row[0] ?? "").trim().split("/")[0] ?? "").replace(/`/g, "").trim();
      return !ID_TOKEN.test(head);
    });
    expect(idlessRows.length, "无 ID 说明行数与 IDLESS_ROW_CELLS 长度不等").toBe(IDLESS_ROW_CELLS.length);

    // 防空转，并固化"本条与 SR-2 那条、与行数恒等那条**三者互不冗余**"：一条真行被换行**拆成两行**、两行都以
    // `|` 收尾且格数仍等于表头时，SR-2 那条（按行判收尾）与「格数与非空」那条**皆为绿**——本条从"身份"这一维
    // 红（拆出的后半首格是散文），行数恒等那条从"数量"那一维红（`+1` 行）。**"本条先红"不是恒真**
    // （`R11R9-A-M3` / `B-M6`）：拆点落在 ID 单元内部时（`| R11R9-` 换行 `A-m1 | … |`）后半首格仍合
    // `ID_TOKEN` 形状，本条为绿，只有恒等那条红。准确的分工是"身份维**通常**先红、数量维**恒**红"；
    // 反向一张行格皆规整的幻影表则**只有**恒等能红（锁清单超集方向与白名单不自腐对幻影都无增量）。
    // fixture 即前者的形态等价物（格数与表头一致、两行都以 `|` 收尾、行数变化不在本 fixture 的判据内）。
    const fixture = [
      "| ID | 位置 | 内容 | 来源 | 状态 |",
      "|---|---|---|---|---|",
      "| R9-Z-9 | bench/x.ts | 真行 | R9 A | 已消化 |",
      "| （被拆出的后半，首格是散文） | bench/x.ts | 补记 | R9 A | 已消化 |",
    ].join("\n");
    expect(nonIdFirstCells(fixture), "自检前提失效：fixture 里的散文首格没被判为异形").toHaveLength(1);
    expect(unterminatedTableLines(fixture), "本条要拦的正是 SR-2 那条看不见的形态，故此处必须为空").toEqual([]);
    expect(
      allRows(fixture).every(({ table, row }) => row.length === table.header.length),
      "同上：格数那条也看不见它，故 fixture 每行格数须仍等于表头",
    ).toBe(true);
    // **残余**（成文，不假装覆盖）：若拆出的后半同时满足"格数等于表头 + 以 `|` 收尾 + 首格形似规范 ID"，
    // 本条与 SR-2 那条都为绿。那已经不是一个**结构**破损而是一条**内容**错误（两行各自都像合法登记行），
    // 落在本文件头「能力边界」第一条（状态列语义真伪由走查判）的语义域内，不由字符串检查冒充。
  });

  it("自起点起的每一批正文须含 linux 义务三数记号（R11R9-A-M1 / B-M1 / C-M2 的机器化）", () => {
    const md = readFileSync(path, "utf8");
    const { startFound, managed } = managedSections(md);
    // 起点未命中 = 本条会静默管零批 → 必须红，且指名要改的是本常量而不是小节标题。
    expect(startFound, `登记处找不到起点小节「${OBLIGATION_FROM}…」；改标题须同批改本常量`).toBe(true);
    expect(managed.length, "起点之后零批次小节 = 本条空转").toBeGreaterThanOrEqual(1);
    const missing = managed.flatMap((s) => {
      const miss = missingLinuxTokens(s);
      return miss.length === 0 ? [] : [`${s.heading} 缺记号：${miss.join("、")}`];
    });
    expect(
      missing,
      `${BACKLOG_REL} 里起点之后的某批未交付 linux 三数（\`滤前\`/\`滤后\`/\`@@\`）——` +
        `本条把"有没有报"从**识别言语动作**改成**数串在不在**，故沉默、同义改写、报在他条 bullet 都拦得住。\n` +
        `**读红句时不要把"绿"当成"数是真的"**：本条只蕴含记号出现过，不蕴含那三个数是复跑结果；` +
        ` linux 探针是否真不需重跑、数字对不对，一律由走查复跑头部那条 git 命令判（` +
        `见文件头「能力边界」的"批内交付物"条与 \`R11R10-A-m2\`）`,
    ).toEqual([]);

    // 防空转：起点后第二批缺 `@@` 必须红，补齐必须绿；且证明"起点之前不受管辖"这一支是真的。
    // **fixture 的起点标题由本常量派生**（`R11R11-SR-3`）：原先这里写死 `"### R11 R10 批次（起点）"`，
    // 于是改动 `OBLIGATION_FROM` 会让 fixture 自身崩掉（`startFound` 为假），报出的红看着像"本条检测到
    // 管辖变形"、其实只是前提失效——三条断言同时红时读者分不清哪条在做真判据。派生后：改常量时只有
    // 「管辖起点常量须恰命中一个批次标题」那条红（它判真实登记处），本条与「每一批正文须含 linux 义务
    // 三数记号」那条仍绿。前缀字面仍由本条的 `before` 承担判别力。
    // （指称形式订正 = `R11R15-B-M1` / `A-m2` / `C-m2` 三家同题：原句写作"第十三条红"是按位次指称，
    // 而 `R11R14-A-m1` 行新立的口径要求按标题指称，且本文件新增 `it()` 后位次已漂移。）
    const startHeading = `${OBLIGATION_FROM}（起点）`;
    const nextHeading = "### ZZ 批次（起点之后的下一批）";
    const before = ["### ZZ 批次（起点之前的旧批，不受管辖）", "正文只有 滤前 与 滤后。", ""].join("\n");
    const gap = `${before}${startHeading}\n滤前 9 滤后 0。\n\n${nextHeading}\n滤前 9 滤后 0 @@ 3。\n`;
    const fixed = gap.replace("滤前 9 滤后 0。\n", "滤前 9 滤后 0 @@ 3。\n");
    const gapManaged = managedSections(gap);
    expect(gapManaged.startFound, "fixture 前提失效：没命中起点").toBe(true);
    expect(gapManaged.managed.map((s) => s.heading), "起点之前那批不该入管辖").toEqual([
      startHeading,
      nextHeading,
    ]);
    expect(gapManaged.managed.flatMap(missingLinuxTokens), "缺 `@@` 的那批必须被点名").toEqual(["@@"]);
    expect(managedSections(fixed).managed.flatMap(missingLinuxTokens), "补齐后必须为绿").toEqual([]);
    // **残余**（成文，不假装覆盖）：本条只判**记号在不在**，不判**数对不对**——一批写 `滤前 0 滤后 0 @@ 0`
    // 也绿。数的真伪由走查复跑那条 git 命令判（与文件头「能力边界」第一条同一语义域）。
  });

  it("自起点起的每一批须申报「限定词行数=N」且与实测相等（R11R9-B-m3 的机器化）", () => {
    const md = readFileSync(path, "utf8");
    const { startFound, managed } = managedSections(md);
    // 与上一条同一形状：起点未命中 = 本条静默管零批。两条都要守，缺一条就是半套（`R11R10-SR-2` 的实跑发现）。
    expect(startFound, `登记处找不到起点小节「${OBLIGATION_FROM}…」；改标题须同批改本常量`).toBe(true);
    const problems = managed.flatMap(qualifierObligationProblems);
    expect(
      problems,
      `${BACKLOG_REL} 的该批自报状态列限定词行数与实测不符或未申报——本条堵的是"自报计数靠自觉"` +
        `（Round 9 出卷方自报 9、评审员数出 15、实测 8，三个数只有本条能判谁对）`,
    ).toEqual([]);

    // 防空转：三类形态（相等 / 不等 / 未申报）各验一次，且状态列位置由表头推导（此处故意把状态放第 3 列）。
    // **注**：`QUALIFIER` 现为 RegExp，故 fixture 里的限定词**必须写成字面文本**——用 `${QUALIFIER}` 插值
    // 会把正则源码塞进单元格，那样数出的 0 看起来像"断言失效"而实为 fixture 失效（`R11R12-SR-1`）。
    const head = "| ID | 状态 | 位置 |\n|---|---|---|\n";
    const two = `| R9-Q-1 | 已消化（成文义务，非机器门） | bench/a.ts |\n| R9-Q-2 | 已消化（机器改动） | bench/b.ts |\n`;
    const sec = (decl: string): string => `${OBLIGATION_FROM}（起点）\n${head}${two}${decl}\n`;
    expect(qualifiedRows(`${head}${two}`), "fixture 前提失效：状态列第 2 列应数出 1 行").toBe(1);
    // **本批收紧的一支**（`R11R11-A-m2` / `B-m3` / `C-m2` 三家同题）：半角逗号与带空格的写法都须命中。
    // 上一批该盲区只成文不修，理由（"要判红就得再立事实源"）不成立，故本批改为直接放宽匹配式。
    expect(
      [
        "| R9-Q-3 | 已消化（成文义务, 非机器门） | bench/c.ts |",
        "| R9-Q-4 | 已消化（成文义务， 非机器门） | bench/d.ts |",
        "| R9-Q-5 | 已消化（成文义务 ,非机器门） | bench/e.ts |",
      ]
        .map((row) => `${head}${row}\n`)
        .map((md) => qualifiedRows(md)),
      "半角逗号/逗号两侧带空格的三种写法都应被数出（改前均为 0，即上一批成文的漏数盲区）",
    ).toEqual([1, 1, 1]);
    expect(declaredQualifierRows(sec("限定词行数=1")), "同上：申报值应可读").toBe(1);
    // fixture 走真实判据函数，不再复刻 `declared === measured`（收紧实现时 fixture 会跟着收紧）。
    const reds = (decl: string): string[] =>
      managedSections(sec(decl)).managed.flatMap((s) => (qualifierObligationProblems(s).length === 0 ? [] : ["red"]));
    expect(reds("限定词行数=1")).toEqual([]);
    expect(reds("限定词行数=7")).toEqual(["red"]);
    expect(reds("")).toEqual(["red"]);
    // **`R11 R13` 批收紧的一支的判别力**（原写"本批"且句内无绝对锚，抽样核该处时判为真腐坏，按文件头
// 「能力边界」的批内自指条钉死）：申报串出现两次即歧义，即使两次的值都等于实测（改前该形态全绿）。
    const twice = "限定词行数=1 另一处又写一次 限定词行数=1";
    expect(qualifierDeclarationCount(sec(twice)), "fixture 前提：两次申报").toBe(2);
    expect(qualifierDeclarationCount(sec("限定词行数=1")), "fixture 前提：单串时计数不得把标题行也算进去").toBe(1);
    expect(reds(twice)).toEqual(["red"]);
    expect(managedSections(sec(twice)).managed.flatMap(qualifierObligationProblems)).toEqual([
      `${OBLIGATION_FROM}（起点） 的申报串出现 2 次（契约要求恰 1 次），其余位置须换写法以免歧义`,
    ]);
    // **等号带空格的写法（`R11R13-B-m2`）**：`declaredQualifierRows` 与本函数的计数式都是精确式，
    // `限定词行数 = 1` 两侧都读不到 ⇒ 走 `declared === null` 支。行为上必须仍红（下面 `reds` 一支），
    // 而红句**不得只说"未申报"**——那会把"写了但格式不合"的读者指向"补一个申报"这一错误处置对象。
    // 末行是本文件的一条**元断言**（判据对象 = 红句文本，不是登记处内容）：按 `R11R13-C-m2` 要求的
    // "再加元断言须注明归属"在此注明，且不升格为独立 `it()`（并入上一条同批，避免用例数与本批申报脱钩）。
    expect(reds("限定词行数 = 1"), "等号带空格必须红（格式不合也算未申报）").toEqual(["red"]);
    expect(managedSections(sec("限定词行数 = 1")).managed.flatMap(qualifierObligationProblems)[0]).toMatch(
      /格式不合/,
    );
    // **残余**：本条判"申报与实测是否一致"，**不判"该行该不该带限定词"**——后者是语义判断，仍归走查。
  });

  it("管辖起点常量须恰命中一个批次标题，且起点之前不得有已申报批（R11R10-A-m1 / B-M2 / C-m2）", () => {
    const md = readFileSync(path, "utf8");
    const all = batchSections(md);
    const hits = all.filter((s) => s.heading.startsWith(OBLIGATION_FROM));
    expect(
      hits.length,
      `OBLIGATION_FROM =「${OBLIGATION_FROM}」命中 ${String(hits.length)} 个批次标题，契约要求**恰为 1**：` +
        `命中 0 ⇒ 前两条断言靠 startFound 红；命中 >1 ⇒ 前缀被放宽（如 "### "），管辖面静默覆盖全部批，` +
        `"起点之前不受管辖"那一支（第一条断言的 before fixture 明确验过的形态）永不再被检验`,
    ).toBe(1);
    // 后移方向：起点之前不得存在**已按该口径申报过**的批次——那种批原本在管辖内，把起点抬到它之后就退出了
    // 机读，而前两条断言**都为绿**（管辖集合仍非空、仍申报），故只有本条判得出。
    // **本条自身的残余**（`R11R11-B-m1`）：`skipped` 的判据对象是 `declaredQualifierRows(...) !== null`，
    // 而该函数只看 `限定词行数=(\d+)` 这一串、不看有没有 ID 表。于是一支申报 `限定词行数=0` 且**不含任何表**
    // 的批，`declared` 与 `qualifiedRows` **同为 0**、第二条绿，`skipped` 也认它是"已申报"——即本条能认出
    // "被甩掉的批"，但**认不出"那批其实什么都没申报、0 是空集而非事实"**。下面 `moved` fixture 里
    // `${OBLIGATION_FROM}（起点）` 那一格写的正是 `限定词行数=0`，就是这一形态的可核对样例。
    // 不补这一支的理由：要判"0 申报是否为空集搪塞"须另立"该批应有几行带限定词"的事实源，
    // 那正是 `R11-CI-1` 根因 ② 处罚过的第二事实源；且登记处头部已把该批的**行**与**裁决口径**分列，
    // 空申报在 diff 里可见。故归走查，成文义务，非机器门。
    // 同理另一支：申报串若写在**批次标题之前**（文件头或上一批正文里），`batchSections` 会把它算进
    // **上一批**的 body——申报仍在机读集合内，只是挂错批。这一支本条与第二条都判不出"挂错"，亦归走查。
    // **同族第三支（本批实跑撞到，不是推理）**：`declaredQualifierRows` 取该批正文里**第一个**匹配，故同一批
    // 内出现两处该字面形时后写的申报会被先写的 incidental 引用抢掉（登记处 `R11 R12 批次` 的 `B-m1` 行内
    // 一处引用即造出"申报 0 ≠ 实测 10"）。红向是**申报侧变严**、不造假绿，故不为其补判据；成文的口径是
    // "每批申报串只出现一次"，落点在登记处该行。
    const at = all.findIndex((s) => s.heading.startsWith(OBLIGATION_FROM));
    const skipped = all.slice(0, Math.max(at, 0)).filter((s) => declaredQualifierRows(s.body) !== null);
    expect(
      skipped.map((s) => s.heading),
      "起点被后移、甩掉了已申报 `限定词行数=` 的批次：这些批退出机读而前两条断言皆绿，故由本条拦",
    ).toEqual([]);

    // 防空转（本条的判别力对象确实存在，不是恒真）：宽前缀 `"### "` 在本登记处命中的批次数必须 >1，
    // 否则上面那条 `toBe(1)` 判不出任何东西（例如登记处只剩一批时，任何前缀都命中 1）。
    const widened = all.filter((s) => s.heading.startsWith("### "));
    expect(widened.length, "自检前提失效：批次标题不足 2 个，宽前缀探针没有判别力").toBeGreaterThan(1);
    // **后移方向的判别力 fixture**（真实文件当前判不出：起点已是最后一批，抬到"更晚"即命中 0）。
    // 这张表的构造要求是：起点批**自身两条义务都齐**（含三记号、申报值与实测相等），故前两条断言皆绿；
    // 而它之前那批**已申报过** `限定词行数=` ⇒ 只有本条的 `skipped` 支红。二者缺一即退化成冗余。
    // 起点标题同样由 `OBLIGATION_FROM` 派生（`R11R11-SR-3`，理由见第一条断言 fixture 处那段）。
    const skippedHeading = "### ZZ 批次（被后移的起点甩在管辖之外）";
    const moved = [
      skippedHeading,
      "限定词行数=1。",
      "",
      `${OBLIGATION_FROM}（起点）`,
      "滤前 9 滤后 0 @@ 3。限定词行数=0。",
      "",
    ].join("\n");
    const movedSections = batchSections(moved);
    const movedAt = movedSections.findIndex((s) => s.heading.startsWith(OBLIGATION_FROM));
    expect(movedAt, "fixture 前提失效：起点没命中，那由 startFound 判，不是本条的管辖对象").toBe(1);
    expect(
      movedSections.slice(movedAt).flatMap(missingLinuxTokens),
      "fixture 前提失效：起点批缺记号 ⇒ 第一条断言也会红，本 fixture 就证不出'只有本条红'",
    ).toEqual([]);
    expect(
      movedSections.slice(movedAt).filter((s) => declaredQualifierRows(s.body) !== qualifiedRows(s.body)),
      "fixture 前提失效：起点批申报与实测不等 ⇒ 第二条断言也会红",
    ).toEqual([]);
    expect(
      movedSections.slice(0, movedAt).filter((s) => declaredQualifierRows(s.body) !== null).map((s) => s.heading),
      "本条的增量对象：被甩出管辖的那批必须能被 `skipped` 支点名",
    ).toEqual([skippedHeading]);
    // **三支的分工**（宽前缀与后移两支均按本批实跑订正，勿再凭推理写归属）：改**不存在的**标题 = 前两条靠
    // `startFound` 红、本条按命中 0 红；**前移** = 第一条按旧批缺记号红（自罚）；**宽前缀 `"### "`** =
    // 实跑 `3 failed / 10 passed`，三条同时红，本条是唯一直接报"命中 21 个标题、契约要求恰为 1"这一成因的；
    // **后移到存在的批（`"### R11 R11 批次"`）** = 实跑 `1 failed / 12 passed`，**只有本条红**——这一支
    // 在 fixture 写死起点字面时曾被误记成"三条同红"，派生（`R11R11-SR-3`）后归属才与实测一致。
  });

  it("卷外落点行须带终局判据、援引先例的批节须指向裁决字段（R11R14-A-M2 / C-M2 的机器化）", () => {
    const md = readFileSync(path, "utf8");
    const { startFound, managed } = managedSections(md);
    expect(startFound, `登记处找不到起点小节「${OBLIGATION_FROM}…」；改标题须同批改本常量`).toBe(true);
    expect(managed.length, "本条管辖集合为空 = 起点被改到最后一批之后，本条会静默管零批").toBeGreaterThan(0);
    expect(
      managed.flatMap((s) => [...offbookLandingProblems(s.body), ...precedentCitationProblems(s)]),
      `${BACKLOG_REL} 的某批出现"标了卷外却没给终局判据"或"援引 \`--no-verify\` 却没指到 rounds.json 的裁决字段"` +
        `——两支同族：引用了不可复核的材料却不留可复跑的指针`,
    ).toEqual([]);
    // **判别力前提（真实文件侧）**：两支若在当前登记处管零个对象，上面的 `toEqual([])` 就是恒真。
    // 不装这个前提的形态本系列已处罚过（`R11R12-A-m1`：某门"今天零实例"须写明，否则绿无含义）。
    expect(
      managed.filter((s) => s.body.includes(OFFBOOK_MARKER)).length,
      `本条的门必须管到至少一个含「${OFFBOOK_MARKER}」的批节，否则第一支恒绿`,
    ).toBeGreaterThan(0);
    expect(
      managed.filter((s) => s.body.includes(PRECEDENT_TOKEN)).length,
      `同上：至少有一个受管批节含「${PRECEDENT_TOKEN}」，否则第二支恒绿`,
    ).toBeGreaterThan(0);

    // 防空转 fixture：两支各验"红 / 绿 / 不误红"三态，且一律走真实判据函数（`R11R12-B-m5` 的口径——
    // fixture 里不复刻判据，收紧实现时 fixture 会跟着收紧）。
    const head = "| ID | 状态 | 位置 |\n|---|---|---|\n";
    const off = (rows: string): string[] => offbookLandingProblems(`${head}${rows}`);
    expect(off(`| R9-OFF-1 | 已消化（落点在卷外） | bench/a.ts |\n`), "标卷外却没给终局判据 ⇒ 必须点名那一行").toEqual([
      expect.stringMatching(/R9-OFF-1/),
    ]);
    expect(
      off(`| R9-OFF-2 | 已消化（落点在卷外；终局判据 = 下一份卷 §6 须逐字含"两型分写"） | bench/b.ts |\n`),
      "同一格给了终局判据即绿",
    ).toEqual([]);
    expect(
      off("| R9-OFF-3 | 已消化（本批改 bench/c.ts 一行） | bench/c.ts |\n"),
      "没标卷外的普通行不得误红（本条不管「该不该标卷外」那一半）",
    ).toEqual([]);
    const cite = (body: string): string[] =>
      precedentCitationProblems({ heading: "### ZZ 批次（fixture）", body });
    expect(cite("本批用了 `--no-verify`。"), "援引先例却没指裁决字段 ⇒ 红").toEqual([
      expect.stringMatching(/rNN_user_decision/),
    ]);
    expect(
      cite("本批用了 `--no-verify`，裁决逐字记在 rounds.json 的 r12_user_decision 字段。"),
      "指到真实字段名即绿",
    ).toEqual([]);
    expect(cite("本批与推送无关。"), "不含该记号的批节不得误红").toEqual([]);
  });

  it("守卫自检（防空转）：ID 列覆盖锁清单，且人为删行形态确会被拦", () => {
    const md = readFileSync(path, "utf8");
    const ids = idColumn(md);
    // 超集方向：新增行无需改本测试；只拦"锁清单里的 ID 不见了"。
    expect(ids.size).toBeGreaterThanOrEqual(LOCKED_IDS.length);
    const victim = LOCKED_IDS[0] ?? "";
    const stripped = dropRowWithId(md, victim);
    expect(stripped.length, `未找到 ${victim} 的表行，自检前提失效`).toBeLessThan(md.length);
    expect(idColumn(stripped).has(victim)).toBe(false);
    expect(LOCKED_IDS.filter((id) => !idColumn(stripped).has(id))).toContain(victim);
    // **`R11R12-A-m1` / `C-M1` 的落点**：`QUALIFIER` 一旦被加 `g` 标志，`qualifiedRows` 里那个跨行
    // `.test()` 循环会因 `lastIndex` 残留而**漏数**，方向是静默变绿（少数行 ⇒ 申报与实测更容易"相等"）。
    // 该形态今天零实例，但它是"只增拒绝"的对偶面被破的一扇门，故钉 flags 而不是只写注释。
    expect(QUALIFIER.flags, "QUALIFIER 不得带 g/y 标志：.test() 带全局性会推进 lastIndex，跨行计数会静默漏数").not.toMatch(/[gy]/);
  });

  it("解析器自检（防空转）：转义 `\\|` 不增格、非表格竖排行不入表", () => {
    // 直接在内存 fixture 上验，不依赖真实文件将来是否含 `\|`——C-m1 的假红形态由此固化。
    const fixture = [
      "| ID | 位置 | 内容 | 来源 | 状态 |",
      "|---|---|---|---|---|",
      "| R9-Z-1 | bench/x.ts | 文案含转义 `a \\| b` 与 `c\\|d` | R9 A | OPEN |",
      "",
      "正文里以 | 起始但不是表格的行 | 不该入表 |",
    ].join("\n");
    expect(splitRow("| a \\| b |")).toEqual(["a | b"]);
    const tables = backlogTables(fixture);
    expect(tables.length).toBe(1);
    expect(tables[0]?.rows.length).toBe(1);
    expect(tables[0]?.rows[0]?.[2]).toBe("文案含转义 `a | b` 与 `c|d`");
    expect(idColumn(fixture)).toEqual(new Set(["R9-Z-1"]));
  });

  it("解析器自检（防空转）：代码围栏内的示例表格不入表（R10R2-A-m1/R10R2-B-1）", () => {
    const fixture = [
      "文档里举的表示例（不是登记处行，不该计入棘轮）：",
      "```md",
      "| ID | 状态 |",
      "|---|---|",
      "| R9-FAKE-1 | OPEN |",
      "```",
      "| ID | 位置 | 内容 | 来源 | 状态 |",
      "|---|---|---|---|---|",
      "| R9-Z-2 | bench/y.ts | 真行 | R9 B | OPEN |",
      "```",
      "| ID | 状态 |",
      "|---|---|",
      "| R9-FAKE-2 | OPEN |",
    ].join("\n");
    const tables = backlogTables(fixture);
    expect(tables.length).toBe(1);
    expect(tables[0]?.rows.map((r) => r[0])).toEqual(["R9-Z-2"]);
    expect(idColumn(fixture)).toEqual(new Set(["R9-Z-2"]));
    // 未闭合围栏把其后内容一并排除（保守方向：少认表）——真实文件若被打断，行数棘轮断言会亮红，不会静默失守。
    expect(parseTables(fixture).length).toBe(1);
  });

  it("解析器自检（防空转）：围栏的 GFM 缩进与 info string 两条闭合规则（R10R3-A-m2/B-m1/B-m2）", () => {
    // ① 带 info string 的行按 GFM 只是围栏内容，不得充当闭合 → 其后的示例表**不该**入表。
    const infoString = [
      "```md",
      "```ts",
      "| ID | 状态 |",
      "|---|---|",
      "| R9-FAKE-TS | OPEN |",
      "```",
    ].join("\n");
    expect(fenceMarker("```ts", "close")).toBeNull();
    expect(fenceMarker("```", "close")).toBe("```");
    expect(parseTables(infoString).length, "闭合行带 info string → GFM 仍在围栏内，幻影表不得入表").toBe(0);
    expect(idColumn(infoString).has("R9-FAKE-TS")).toBe(false);
    // ② 4 空格缩进的 ``` 在 GFM 是缩进代码，不开启围栏 → 其后的**真实**表必须入表（少认 = 假红方向）。
    const indented = ["正文", "    ```", "| ID | 状态 |", "|---|---|", "| R9-REAL-IND | OPEN |", "    ```"].join("\n");
    expect(fenceMarker("    ```", "open")).toBeNull();
    expect(fenceMarker("   ```", "open"), "GFM 允许 ≤3 空格缩进的围栏").toBe("```");
    expect(idColumn(indented), "4 空格缩进行不该吞掉真表").toEqual(new Set(["R9-REAL-IND"]));
    // ③ 闭合的**配平**两支（同字符 + 长度 ≥ 开启长度）必须穿过 parseTables 验，不能只停在 fenceMarker
    //    的单元断言上（R10R4-B-m1：上一批此处的注释宣称"短的/异字符的闭合串不闭合"，实测把
    //    `marker[0] === fence.ch && marker.length >= fence.len` 整条删掉，①②两支与③的旧断言全部照样绿）。
    //    三组都是"开一条围栏 → 关不上 → 其后真表被吞"与"关得上 → 真表入表"的**成对**判别力。
    const after = ["| ID | 状态 |", "|---|---|", "| R9-AFTER-FENCE | OPEN |"];
    expect(fenceMarker("```", "close")).toBe("```"); // 单元层：3 反引号本身是合法闭合串，配平与否要看开启长度
    expect(parseTables(["````", "```", ...after].join("\n")).length, "3 反引号闭不了 4 反引号开启的围栏").toBe(0);
    expect(idColumn(["````", "```", "````", ...after].join("\n"))).toEqual(new Set(["R9-AFTER-FENCE"]));
    expect(parseTables(["~~~", "```", ...after].join("\n")).length, "反引号闭不了波浪号围栏").toBe(0);
    expect(idColumn(["~~~", "```", "~~~", ...after].join("\n"))).toEqual(new Set(["R9-AFTER-FENCE"]));
  });
});
