# Emergent Issues — sprint-20261222-85（coverage_gap 滚动诊断日志）

**验收日期**: 2026-12-22
**验收对象**: llmveto v0.20.0（commit `8066700e`；npm `llmveto@0.20.0`）
**验收人**: 用户（授权以"最新版本的安装部署"作为验收）

## 验收步骤与结果

| 步骤 | 结果 |
|---|---|
| `npm i -g llmveto@0.20.0` | 成功，全局 CLI 0.20.0 |
| 以安装包启动网关：127.0.0.1:8787，上游 `dsh/whalecloud`，`LLMVETO_COVERAGE_DIAGNOSTICS=1` | 成功（pid 7524，node 运行安装包的 `dist/cli/index.js`） |
| 发送覆盖缺口测试请求（`metadata.note` 含合成 `sk-ant` 串） | 502 `coverage_gap`，未转发上游 |
| 检查 `~/.llmveto/gateway.diagnostics.7524.jsonl` 与 stderr | 记录含 `rule_id`/`hit_prefix`/`hit_sha256`/`json_path` 等字段；stderr 行正确；无完整密钥 |
| `llmveto status` | `running pid=7524 url=http://127.0.0.1:8787` |

## 发现的问题（本 Sprint 交付范围）

### Critical
无。

### Major
无。

### Minor
无。

## 观察项（既有问题，非本 Sprint 引入）

- `docs/QUICKSTART.md` 的连通性测试建议 `curl http://127.0.0.1:8787/health`，但网关没有 `/health`
  路由（返回 `llmveto:no-upstream-route`）。可用 `llmveto status` 或覆盖缺口测试请求验证。
  该问题在部署验证时发现，已登记为 [#31](https://github.com/boyingliu01/llmveto/issues/31)。

## 验收结论

- [x] ✅ 验收通过，进入 CLEANUP
- [ ] ⚠️ 发现问题需 Sprint 2 迭代

**emergent_issues_count = 0**（本 Sprint 交付范围）→ sprint 正常结束，不触发 Sprint 2。
