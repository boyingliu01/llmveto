# 供应链卫生（issue #25）

llmveto 是**流量路径上的代理**：一个被投毒的运行时依赖与一个恶意中转站的能力等价——它同样能读取、改写、放行流量。2026-03 的 LiteLLM 依赖混淆事件（Datadog Security Labs，见 [Your Agent Is Mine](https://arxiv.org/abs/2604.08407) §2.3）说明这不是理论风险。因此本项目的运行时依赖刻意保持极少，并把「装到的就是源码构建出来的」做成可独立复核的动作，而不是一句承诺。

## 1. 一条可执行的检查命令

```bash
node scripts/check-supply-chain.mjs
```

它只依赖 Node 内置模块（零新增运行时依赖），在本仓库根目录运行，检查三项：

| # | 检查 | 通过的判据 | 失败时的输出 |
|---|---|---|---|
| 1 | 运行时依赖白名单 | `package.json` 的 `dependencies` 恰好是已核验集合（当前仅 `smol-toml@1.9.1`） | 列出每一个未登记或缺失的运行时依赖 |
| 2 | 依赖锁定完整性 | `bun.lock` 存在，且每个运行时依赖都有 `sha512-` 锁定条目 | 指出缺 lockfile 条目或完整性哈希的依赖 |
| 3 | 构建产物来源 | `bin.llmveto` 指向的 `dist/` 入口存在且 `dist/` 非空 | 指出未构建或缺失的入口 |

全部通过打印 `PASS: 3 supply-chain checks` 并 exit 0；任一失败打印 `FAIL: ...`、逐条列出问题并 exit 1。这条命令回答的是「**依赖有没有被偷偷加进来、有没有锁定、产物在不在**」——它不回答版本一致性或 npm 包与源码的逐字节对应，那两项见 §2 与 §3。

把这条命令接进你的 CI 或装机后检查即可；它不需要网络、不需要 bun、不需要 npm 凭据。

## 2. 依赖锁定

- **锁文件**：`bun.lock`（`lockfileVersion: 1`）记录每个依赖的精确版本、tarball URL 与 `sha512` 完整性哈希。安装必须用 `bun install --frozen-lockfile`——锁文件与 `package.json` 不一致时它会失败，而不是悄悄解析出一个新版本。
- **运行时依赖白名单**：`scripts/check-supply-chain.mjs` 顶部的 `ALLOWED_RUNTIME_DEPS` 是唯一权威。任何新增运行时依赖必须先核验下列全部条件，并同步更新该常量与本文件 §4 的核验记录，否则检查 #1 失败：
  1. 来源可信（官方 registry、维护者可查）；
  2. 锁文件里有 `sha512` 完整性哈希（检查 #2 强制）；
  3. 许可证可接受（见 `docs/licenses.md`）；
  4. 确有理由放在**运行时**而非 `devDependencies`；
  5. 代码经过人工审查（它会在流量路径上执行）。
- **devDependencies 不算运行时依赖**：构建/测试工具（TypeScript、Biome、Vitest、archlint 等）不随发布产物进入用户机器，因此不在白名单内。但它们同样通过 `bun.lock` 锁定。

## 3. 如何验证「装到的就是源码构建出来的」

这条链把 npm 上的发布产物与某个源码提交绑定。逐步可复核：

```bash
# 1) 取得发布 tarball（version 取自 npm view，与你装的版本一致）
VERSION=$(npm view llmveto version)
npm pack llmveto@${VERSION}          # 产出 llmveto-${VERSION}.tgz
tar -xzf llmveto-${VERSION}.tgz      # 解到 ./package/

# 2) 从对应源码提交构建（tag = v${VERSION}）
git clone https://github.com/boyingliu01/llmveto.git
cd llmveto && git checkout v${VERSION}
bun install --frozen-lockfile
bun run build                        # tsc -p tsconfig.build.json → dist/

# 3) 逐字节比对发布产物与源码构建
diff -r /path/to/package/dist ./dist
```

`diff` 无输出（exit 0）表示发布包里的 `dist/` 与这份源码构建出的 `dist/` 逐字节一致。配合 tag 的 commit SHA（`git rev-parse v${VERSION}`）即可确认「装到的代码来自这个提交」。

**判据边界，必须说清**：

- 逐字节比对依赖 TypeScript 构建的确定性；同一 Node/TypeScript 版本下应一致，跨大版本编译器可能有差异。出现差异时先对齐工具链版本再判定，不要直接断言「被投毒」。
- `npm pack` 需要网络与 npm 账号（只读，无需发布凭据）；`diff` 步骤本身完全离线。
- 发布流程的完整门链（install → clean → build → test → typecheck → pack → install-tarball → smoke → publish-dry-run）在 `scripts/release-gate.mjs`，维护者 runbook 在 `docs/release/publishing.md`。本节的核验是**用户侧独立复核**，不依赖维护者跑过门链。
- tag ↔ `package.json` 版本一致性由 `release:gate` 与 release workflow 硬校验，不在 `check-supply-chain.mjs` 范围内。

## 4. 决策记录：不引入未经核验的运行时依赖

以下方案都曾在威胁模型/研究报告中被提及，但**当前一律不引入为运行时依赖**。记录理由，避免后来者重复评估或误以为遗漏：

| 方案 | 为何不引入 |
|---|---|
| **sign-c**（签名验证相关工具） | 未核验其来源、签名与维护者；且它若要进流量路径就必须成为运行时依赖，直接放大被投毒面。需要签名验证时优先用 Node 内置 `crypto` 自行实现（见 `scripts/verify-evidence-standalone.mjs` 的做法），不引入外部包。 |
| **VeriRouter**（路由验证） | 同上，未核验；其能力可由本项目已有的确定性路由与 fail-closed 判定覆盖，无需新增运行时依赖。 |
| **TEE SDK**（可信执行环境 SDK） | 未核验；且 TEE 证明的正确性无法在用户侧独立复核，与本项目「可独立验证」的目标相悖。若未来引入，必须先解决「用户如何独立验证证明」这一前置问题。 |

这条决策的判据不是「这些工具不好」，而是「**在流量路径上，未经核验的运行时依赖与恶意中转站能力等价**」。核验标准见 §2 的五条清单；满足全部条件并经人工审查后才可进入 `ALLOWED_RUNTIME_DEPS`。

## 5. 已知边界

- `check-supply-chain.mjs` 只能检查**已登记**的运行时依赖白名单与 lockfile 完整性；它无法发现被篡改的 lockfile 本身（若攻击者同时改了 `package.json`、白名单常量和 lockfile）。防这一点靠 git 提交审查与 tag 签名，不靠本脚本。
- 它不验证 npm tarball 与源码的对应（§3 的人工步骤），也不验证 tag 签名（本项目当前未使用签名 tag）。
- 它不检查 devDependencies 的安全性（它们不进入用户机器，但会进入维护者的构建环境；那属于 CI 凭据与构建机卫生，见 `docs/release/publishing.md`）。
