# P20 计划稿：三个条目的执行顺序与红绿证据（2026-12-25）

配套设计稿：`docs/superpowers/specs/2026-12-25-p20-flaky-keepalive-robustness-design.md`。
工作树 `.worktrees/feat-p20-20251225`（分支 `feat/p20-20251225`，基于 `8e3cf4b`）。

## 步骤 0 先量后改（条目①）

1. 建工作树（`git worktree add .worktrees/feat-p20-20251225 -b feat/p20-20251225 8e3cf4b`）。
2. 在**未改动的工作树**上跑并行组 A/B/C（6 + 20 / 10 / 8×2 轮），记录每轮 exit code 与 `ℹ pass/fail`。
3. 对每类 flaky 风险（端口 / 临时目录 / 全局状态 / 时钟 / 定时竞速）做一次审计，
   **能被数据否证的就写进「查证但不成立」**，不为凑数改测试。
4. 结论落文档，不改代码。

**为什么排在最前**：条目②③ 会碰 `src/google.js` / `fallback-web.js` / `sse-write.js`。
先拿到"改前 44 轮 0 失败"的基线，改完再跑 10 轮，才能把任何新失败归因到本批改动。

## 步骤 1 条目③（先做，因为最简单且独立）

1. **红**：`test/p20-fallback-web-zero-stream.test.js`
   - `P20-3`：把 `web-pool.callStreamWithFailover` 换成「ok:true + 一次 onChunk 都不发」，
     断言 502 + `error.code === 'upstream_error'`。改前实测 `r.ok === true`（红）。
   - `P20-3b`：有正文帧的正常流仍 200（防误伤，改前即绿）。
2. **绿**：`src/fallback-web.js` 流式成功分支加 `if (!pushedAny) { 502 ... }`。
3. 复跑 `p18-upstream-empty-body` / `p17-upstream-shape` 确认口径一致。

## 步骤 2 条目②（协议分析先于实现）

1. 读 P18 留下的注释与 `server.js` 既有 5s ping（`DUMATE_PING_QUIET_MS`）对比两种取舍。
2. 写下协议结论：`: ping` 属响应体 ⇒ 首帧前不可发；1xx 属状态行 ⇒ 可发且不提交最终状态码。
3. **红**：`test/p20-google-keepalive.test.js`
   - `P20-2a` 首帧前必须有 1xx 且 `status === null`（改前红：`infos.length === 0`）；
   - `P20-2b` 上游首字节（不完整行）即发头、之后不再发 1xx（改前红：`headersSent === false`）；
   - `P20-2c` 零字节收尾仍 502（改前绿，用于守 P18 不回归）；
   - `P20-2d` 发头后长沉默有 `: ping`（改前红）；
   - `P20-2e` 真套接字：2×102 不抢最终 502、客户端按 `information` 收下（改前不适用，用于锁协议事实）。
4. **绿**：
   - `src/sse-write.js` 新增 `safeInfo(res, 102)`（HTTP/1.0 不发、已发头不发、异常吞掉）；
   - `src/google.js` 的 `translateStreamToGoogle` 加保活三件套：`keepaliveTick`（1xx / `: ping` 按空闲）、
     首字节 `writeHead()`、`stopKeepalive()` 挂到 `finish` / `failEmpty` / `res.once('close')`。
5. 复跑 `p18-google-stream` 3 项 + `p18-upstream-empty-body` 2 项，全绿（P18 不回归）。

## 步骤 3 全量验证（连续三次，P19 起升级的口径）

```
node test/run-all.js            # ×3，必须全绿
node test/verify-release-hygiene.js
node test/contract-matrix.js                       # 默认
CONTRACT_MATRIX_STRICT=1 node test/contract-matrix.js   # STRICT
node --test test/*.test.js      # 并行 10 轮（改后基线）
```

## 步骤 4 文档与回写

- `docs/LANDING-2026-12-25-P20.md`（新增）
- `docs/superpowers/specs|plans/2026-12-25-p20-*.md`（新增，本两份）
- `docs/BACKLOG.md`：P20 移入「已收口」，并把「本地领先远端」段落更新到本批
- `docs/TEST-INDEX.md`：新增两条定向复测索引；纠正"全量并发偶有失败"的旧口径并附本批测量
- `CHANGELOG.md`：在 `[Unreleased] → Fixed` 顶部加 P20 条目（**不得新增发布小节**：
  `verify-release-hygiene` 会拿 `package.json` 2.5.0 去比最新发布小节）

## 步骤 5 合回

1. `git rebase develop`（develop 未动，期望无冲突）；
2. 主目录 `git merge --ff-only feat/p20-20251225`；
3. `git log --oneline -3` + `git status --short` 核对；
4. 清 `/tmp` 临时脚本与暂存目录（不写 `C:\\` 根，不留 `C:\\home\\...`）。
