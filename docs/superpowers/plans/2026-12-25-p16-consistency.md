# P16 执行计划：直连错误封套 / 两端口一致性 / 一处稳健性

> 每一步都是「先写测试 → 跑红 → 改实现 → 跑绿」，不跳步。全程离线。

## Step 0 准备

1. `git worktree add -b feat/p16-20251225 .worktrees/feat-p16-20251225 b61c61d`（已建）。
2. 新增设计稿 `docs/superpowers/specs/2026-12-25-p16-consistency-design.md`（本批）。
3. 基线：`node test/run-all.js` 先跑一次，确认从干净绿开始。

## Step 1 条目①（TDD）

1. 新增 `test/unit/p16-direct-error.test.js`：
   - 直接 require `src/direct-error.js`（此时模块不存在 → **红**）。
   - 断言 3 协议封套与 `Retry-After`。
2. 新增 `test/p16-direct-inject.test.js`：
   - `startGateway` 起 9080，env：`DUMATE_DUMATE_SOURCE=auto`（跳过网页账号可用性判）、
     `DUMATE_DIRECT_FAIL_INJECT={"match":"inject-fail",...}`。
   - 3 协议请求 `qianfan/inject-fail`，断言 429 / 500 的形状。
   - 当前实现返回 OpenAI 形状 → Anthropic / Google 格 **红**。
3. 写 `src/direct-error.js` + `src/direct-fail-inject.js`，改 `server.js` 的
   `respondDirectError` 与 `handleDirectChannel` 注入点。
4. 重跑两个测试 → 绿。

## Step 2 条目②（TDD）

1. 新增 `test/unit/p16-upstream-envelope-parity.test.js`：
   - 纯函数矩阵（`upstreamErrorBody` × 3 协议 × 4 状态）。
   - 源码守卫：扫 `src/server.js` / `src/web-gateway.js`，要求每个 `parse_error` 分支
     与上游失败出口都调 `upstreamErrorBody`，不得手写 `{ error: { message: ..., type: 'api_error' } }`。
   - 先跑 → **红**（9080 三处手写体）。
2. 改 `server.js` 三处 parse error 与 Google 上游失败出口 → 绿。
3. 确认 9080 chat 的 4xx/5xx 透传分支**未被改动**（gtree diff 人工核对）。

## Step 3 条目③（TDD）

1. `test/unit/p16-direct-error.test.js` 加用例：假 `res{headersSent:true}` + 会抛
   `ERR_HTTP_HEADERS_SENT` 的 `sendJSON` → 要求 `safeSendErrorJSON` 不抛且 `end()` 被调。
   先跑 → **红**（函数不存在 / 抛错）。
2. 实现 `safeSendErrorJSON`，`respondDirectError` 用它 → 绿。

## Step 4 全量验证

1. `node test/run-all.js` **连续三次**。
2. `node test/verify-release-hygiene.js`。
3. `node --test test/contract-matrix.test.js`；`CONTRACT_MATRIX_STRICT=1 node --test test/contract-matrix.test.js`。
4. 三条新测试各自单跑，确认不是靠并发侥幸。

## Step 5 合回

1. `git add` 全部改动 + 新增文档，本地提交（不 push、不打 tag、不改版本号）。
2. `git rebase develop`（在 worktree 内），再在**主目录** `git merge --ff-only feat/p16-20251225`。
3. 删临时脚本与 `.tmp` 暂存目录；`git worktree` 保留（与 P12-P15 一致，便于回查）。

## 回滚点

每个 Step 结束后 `git stash` / `git reset --hard HEAD` 可回到上一个绿点；
条目②③只改 `server.js` 的两处与新增模块，回滚不影响条目①。
