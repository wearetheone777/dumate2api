# P22 计划：非流式保活 / 额度桶归属 / 一处 499 口径

- 日期：2026-12-25　批次：迭代批次十五　分支：`feat/p22-20251225`（工作树 `.worktrees/feat-p22-20251225`，基于 `caeb7c0`）
- 设计稿：`docs/superpowers/specs/2026-12-25-p22-pending-items-design.md`

## 0. 纪律

- 每项先红后绿（先写测试，在未修复的 `caeb7c0` 主目录跑出红灯，再在工作树里改到绿）；
- 只修条目③的**一处**；其它候选写进设计稿「查证但不成立」；
- 全程离线：上游一律本进程桩，网关用 `test/helpers/start-gateway.js`；
- 同一文件读一次就下结论；只提交本地，不 push / 不发版 / 不动版本号与依赖锁 / 不动 CI。

## 1. 条目①：非流式 1xx 保活

- [x] 1.1 量数据：`data/requests.jsonl` 49 行按 `stream` 分组算 p50/p90/max；捞出 50.6s 零字节样本
  （`ms=50641 / first_token_ms=50640 / status=200 / credential_source=web`）。结论：**补**。
- [x] 1.2 查超时预算：9080 `DUMATE_UPSTREAM_TIMEOUT_MS` 600s；9084 非流式 300s、流式 600s（Google 两态都 300s）。
- [x] 1.3 `src/sse-write.js`：给 `startInfoKeepalive` 加 `graceMs`（缺省 0 = 老行为）；
  新增 `infoKeepaliveGraceMs()`（env `DUMATE_INFO_KEEPALIVE_GRACE_MS`，默认 3000）与
  `startDeferredInfoKeepalive()`（= 带窗口的那一份）。
- [x] 1.4 接 4 处非流式分支：`web-gateway.js` × 3（OpenAI / Anthropic / Google）、`server.js` 的 `forwardWithFallback`。
- [x] 1.5 测试 `test/p22-nonstream-keepalive.test.js`：单元 grace 语义 4 项 + 源码判据 1 项 + 9080 端到端 2 项。
- [x] 1.6 先红：未修复代码下 `1a/1d/1e/1f` 红（`1b/1c/1g` 红不了，属「老行为本来就这样」的守门项）。

## 2. 条目②：中断后的额度桶归属

- [x] 2.1 读扣减路径：`keys.validate → key-quota.check`（requests +1，无回滚）；
  `reqlog.record → key-quota.addTokens`（tokens 只加，无回滚）。⇒ 多扣只能来自重复落行，漏扣只能来自没落行。
- [x] 2.2 逐链路判：9084 与 9080 非流式都「整包收完才记」，中断不影响解析 → 本来就对；
  **9080 真流式**（`upstreamRes.pipe(res)`）在 dest 关闭时只 `unpipe + pause` → `end` 永不到 → 一行不落。
- [x] 2.3 修：`src/server.js` 流式分支加 `res.once('close')` → `unpipe` + `resume()` 继续排空，
  上限 `DUMATE_CLIENT_GONE_DRAIN_MS`（默认 60000）到点 `destroy()`；两条收尾路清定时器。
- [x] 2.4 测试 `test/p22-cancel-quota.test.js`：流式中断 / 非流式中断各一项，断言
  「恰好一行 + 499 + client_cancelled + total_tokens=5 + 桶 tokens=5 + 桶 requests=1 + 上游未被掐断」。
- [x] 2.5 先红：未修复代码下 2a 红（`key-quota.json` 压根不出现 → `actual: null`），2b 绿（证明修复只动了流式那一格）。

## 3. 条目③：一处稳健性缺陷

- [x] 3.1 扫候选：`server.js` / `web-gateway.js` / `web-pool.js` / `upstream-router.js` / `key-usage.js`。
- [x] 3.2 定题：`src/key-usage.js` 用 `status >= 400` 算 `failed`，把 499（客户端主动中断）算成失败，
  与 `src/admin/routes/reqlogs.js` 的「499 单列、不进 ok 也不进 err」直接矛盾（P21 定的口径）。
- [x] 3.3 修：`failed` 排除 499 + 新增 `cancelled` 计数（其余字段不变）。
- [x] 3.4 测试 `test/unit/p22-key-usage-cancel.test.js`：两段（含 499 / 不含 499）。
- [x] 3.5 查证但不成立（不修）：`web-pool` status 0 映射、`web-gateway.hasUsableUpstreamJson`、
  `upstream-router` 选号失败出口（P17–P21 已修/无偏差，矩阵仍绿）；`key-quota` 无回滚逻辑（本项不是修回滚）。

## 4. 收尾

- [x] 4.1 `node test/run-all.js` ×3 全绿；`verify-release-hygiene.js` 全绿；契约矩阵默认 + `CONTRACT_MATRIX_STRICT=1` 各 138/138。
- [x] 4.2 压测：`p22-cancel-quota` + `p21-keepalive-cancel-9080` + `p22-nonstream-keepalive` 共 12 项 × 10 轮 100% 通过。
- [x] 4.3 文档：落地记录 `docs/LANDING-2026-12-25-P22.md`，回写 `docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`CHANGELOG.md`（只进 Unreleased）。
- [x] 4.4 `git rebase develop` → 主目录 `git merge --ff-only`；只提交本地；清临时脚本与临时目录。
