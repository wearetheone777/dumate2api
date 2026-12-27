# P21 计划：1xx 保活推广 + 中断埋点口径 + key-quota 丢计数

- 日期：2026-12-25
- 设计稿：`docs/superpowers/specs/2026-12-25-p21-keepalive-abort-accounting-design.md`
- 工作树：`.worktrees/feat-p21-20251225`，分支 `feat/p21-20251225`，基线 `08dd10e`
- 纪律：TDD 先红后绿；每步跑单文件；改完跑 `node test/run-all.js` 连续三次

## 步骤

1. **red-1** 新增 `test/p21-info-keepalive.test.js`：`startInfoKeepalive` 未实现 → 红。
2. **green-1** `src/sse-write.js` 加 `startInfoKeepalive`（102 周期性、headersSent/结束/失败自停、HTTP/1.0 不发）；单测转绿。
3. **red-2** 同文件加断言：网页回落等待期（server.js `forwardWithFallback`）与 9084 入口在长等待时发 102，且最终仍能回 502 封套 → 红。
4. **green-2** `server.js` `useWebFallback` 起表/停表（仅 `stream` 请求）；`web-gateway.js` 入口起表（仅流式 POST 模型端点）；转绿。
5. **red-3** `test/p21-client-cancel-accounting.test.js`：假 res 断连后 `logRequest` 仍记 200 → 红（断言必须是 499 + `client_cancelled`）。
6. **green-3** 两个服务入口挂 `res.once('close')` 置 `req._clientGone`；两个 `logRequest` 写行前归一为 499；`admin/routes/reqlogs.js` 把 499 从 ok/err 摘出单列（`type=cancel`、会话 `cancelled`）；转绿。
7. **red-4** `test/p21-key-quota-flush.test.js`：只调 `addTokens` → 等 > 防抖 → 磁盘无该计数 → 红。
8. **green-4** `key-quota.addTokens` 补 `dirty/scheduleFlush`，`FLUSH_MS` 支持 `DUMATE_KEY_QUOTA_FLUSH_MS`；转绿。
9. **压力**：流式相关通路（#2/#3）各跑 ≥10 轮 100% 通过。
10. **文档**：`docs/LANDING-2026-12-25-P21.md`，回写 `docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`CHANGELOG.md`（仅 Unreleased）。
11. **验收**：`node test/run-all.js` ×3、`verify-release-hygiene`、契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 各 138/138。
12. **合回**：工作树内提交 → `git rebase develop` → 主目录 `git merge --ff-only`；只提交本地。
