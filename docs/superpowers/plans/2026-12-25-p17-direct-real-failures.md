# P17 执行计划：直连真实失败路径 / 两端口对照表 / 一处稳健性

> 每一步「先写测试 → 跑红 → 改实现 → 跑绿」，不跳步。全程离线。
> 设计稿：`docs/superpowers/specs/2026-12-25-p17-direct-real-failures-design.md`

## Step 0 准备

1. `git worktree add .worktrees/feat-p17-20251225 -b feat/p17-20251225 74313bc`（已建）。
2. 基线：`node test/run-all.js` 一次（67 项通过 / 0 失败，275 unit + 21 顶层 + 46 verify）。
3. 探针脚本只放在工作树外（`test/p17-probe-*.js`），收尾全部删除。

## Step 1 条目①：直连真实失败路径（TDD）

1. 新增 `test/p17-direct-real-failures.test.js`：
   - `startGateway` 起 9080，`DUMATE_ADMIN_DATA` 临时目录、**不设** `DUMATE_DIRECT_FAIL_INJECT`。
   - 用例 A「没有账号」：`traework/`、`qoder/`、`workbuddy/`、`qwen/` × 三协议 → 断言状态码与封套形状（`traework/qoder/workbuddy` 503、`qwen` 见 B）。
   - 用例 B「账号齐全 + 全部软冷却」：四份 `*-accounts.json` 各一条 + `pool-state.json` 写 `cooldown:{kind:'soft',until:+45s}`。
2. 先跑 → **红**：`qoder` 回 502 `opts is not defined`；`workbuddy` 回 502「没有可用账号」。
3. 修：
   - `src/qoder/index.js` `noAccountError(usable, model)` 内读 `opts.key` 但 `opts` 不在作用域 → 传 `opts`（或不用 `opts`），恢复软冷却 429 + `retryAfterMs`。
   - `src/workbuddy/index.js`：`pickCandidate` 连续 null 且候选非空 → 503「全部处于冷却/禁用/在途满」，保留 `noRegionAccountError` 只给「真的没账号」。
4. 重跑 → 绿；同一文件连跑 10 次（压测）→ 100% 通过。

## Step 2 条目②：五类失败 × 三协议 × 两端口（TDD）

1. 新增 `test/helpers/p17-web-pool-stub.js`（仅测试预载桩，`NODE_OPTIONS=--require`）：
   按 `P17_SCENARIO` 把 `web-pool.callWithFailover/getToken` 换成**池真实返回形状**的五类结果。
2. 新增 `test/unit/p17-upstream-failure-matrix.test.js`：30 格表驱动 + 2 格 `status:0` 守卫 + 1 条「透传口径未变」守卫。
3. 先跑 → **红**：`9080|openai|nonjson` 是 200 + HTML（期望 502）；`9080|openai|timeout/reset` 缺 `code`（期望 `upstream_error`）。
4. 修 `src/fallback-web.js`：
   - 非流式成功但 `r.json == null`（非 JSON）→ 502 `upstream_error` 封套；
   - 无上游错误体时自拼的失败体带上稳定 `code`（复用 `protocol-error.upstreamFailureCode`）。
   不动「有上游错误体时原样透传」。
5. 重跑 → 绿；连跑 10 次 → 100%。

## Step 3 条目③：上游 200 + 缺关键字段 = 误判成功（TDD）

1. 新增 `test/unit/p17-upstream-shape.test.js`：`usableChatJson/usableResponsesJson/usableAnthropicJson/usableGoogleJson` 纯函数矩阵（现在模块不存在 → **红**），
   外加 `web-gateway` 三 handler 与 `fallback-web` 非流式分支在 `{}` 下必须 502。
2. 实现 `src/upstream-shape.js` 并接到两端口四个调用点。
3. 重跑 → 绿；连跑 10 次 → 100%。

## Step 4 文档

- `docs/LANDING-2026-12-25-P17.md`：三条目证据、对照表、修了哪几格、「只能人工验」清单、测试数字、SHA。
- `docs/BACKLOG.md` 回写 P17 条目状态与新增待办；`docs/TEST-INDEX.md` 登记三个新测试；`CHANGELOG.md` 加一条。

## Step 5 验收

`node test/run-all.js` × 3、`node test/verify-release-hygiene.js`、
`node --test test/contract-matrix.test.js` 与 `CONTRACT_MATRIX_STRICT=1` 同一条。

## Step 6 合回

`git rebase develop` → 主目录 `git merge --ff-only feat/p17-20251225`；只提交本地，不 push。
收尾删除 `test/p17-probe-*.js`、`test/p17-upstream-stub.js`（探针版）与 stage 暂存。
