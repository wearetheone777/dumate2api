# P13 批实现计划（2026-12-25）

工作树 `.worktrees/feat-p13-20251225`，分支 `feat/p13-20251225`，基线 develop `e1f3b85`。TDD：每项先写失败测试并确认红，再实现转绿，最后全量验证。

## 步骤 1：P13-1 9084 补 `GET /v1/usage`
1. 写 `test/unit/web-gateway-usage.test.js`（9084 子进程：env key 200 聚合/无泄漏、无 key 401、超限登记 key 仍可查且连查不烧配额）。先跑确认红（当前 404）。
2. 新增 `src/key-usage.js`：从 `server.js` 抽出 `handleKeyUsage` 的逻辑为 `buildKeyUsage(req) -> {status, body}`，含 `keyQuotaView`/`quotaNote`。
3. 改 `src/server.js`：`handleKeyUsage` 改调 `buildKeyUsage` 后 `sendJSON`；删除已迁走的本地函数（保持行为逐字段不变）。
4. 改 `src/web-gateway.js`：鉴权段加 `quotaExempt`；路由表加 `GET /v1/usage` 分支。
5. 改 `README.md` 9084 说明补 `/v1/usage`。跑该测试 + 既有 `key-usage-endpoint`/`key-usage-quota-exempt` 转绿。

## 步骤 2：P13-2 错误与限流语义统一
1. 写 `test/unit/upstream-failure-envelope.test.js`：helper 三协议形状、9084 三 handler 429/5xx 的 code/type/Retry-After、9080 Responses 组 503。先跑确认红。
2. 改 `src/protocol-error.js`：新增 `upstreamFailureCode`、`upstreamErrorBody`、`retryAfterHeaders` 并导出。
3. 改 `src/web-gateway.js`：OpenAI chat / Anthropic messages / Google generate 上游失败统一走 helper（OpenAI 保留 `details`，429→`rate_limit_error`；三者都带 `Retry-After`）。`require` 补齐。
4. 改 `src/server.js`：Responses 路由 503 走 `routeGroupErrorBody`；Responses 与 Anthropic 上游失败改走 `upstreamErrorBody`（Responses 提取上游 message）；`require` 补齐。
5. 跑新测试与既有 `web-gateway-anthropic-errors`/`error-envelope-transport`/`route-group-unavailable-envelope` 转绿。

## 步骤 3：P13-3 `expiring.update` 缓存污染 + RMW 加锁
1. 写 `test/unit/expiring-update-isolation.test.js`（写失败不污染缓存、两进程并发不同通道不丢、成功后缓存与磁盘一致）。先跑确认红。
2. 改 `src/expiring.js`：`update` 包 `filelock.withLock`，锁内读磁盘快照且不原地改缓存；pid 唯一 tmp + 清理陈旧 tmp + `renameAtomic`；成功后用真实 stat 刷新缓存，失败保持缓存原状。
3. 跑新测试与既有 `expiring-fefo`/`expiring-view`/`expiring-atomic-write` 转绿。

## 步骤 4：收尾
1. 跑 `node test/run-all.js` 与 `node test/verify-release-hygiene.js` 全绿；三个新测试单独 `node --test` 复跑。
2. 写 `docs/LANDING-2026-12-25-P13.md`；回写 `docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`CHANGELOG.md`。
3. 提交工作树；`git log` 核对 develop 无新变动后 rebase 到最新 develop，再 `git merge --ff-only` 合回 develop（不 push/不发版/不打 tag）。
4. 清理本地临时脚本与暂存目录；检查仓库根目录无事故产物。
