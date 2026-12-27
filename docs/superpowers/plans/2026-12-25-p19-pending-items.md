# P19 计划稿：三步落地 + 验收口径（2026-12-25）

工作树 .worktrees/feat-p19-20251225（分支 feat/p19-20251225，基于 develop dfa07de）。

## 步骤

1. 只读盘点 + 探针复现（已做）：读 protocol-error / anthropic-error / direct-error / upstream-shape /
   traework/index，写 probe-p19*.tmp.js 逐面取证；不在没证据的情况下改代码。
2. 先红：三份回归测试先写、先跑，确认失败原因是「形状/代码缺失」而不是测试自身问题。
   - test/p19-anthropic-error-shapes.test.js（14 项）
   - test/p19-anthropic-stream-failure.test.js（5 项）
   - test/unit/p19-traework-last-error.test.js（3 项）
3. 后绿：改 src/protocol-error.js（auth_error / route_group code）、src/server.js（图片 413 封套 + 返回 true、
   messages 三处 code、非流式缺字段 502、流式 error 帧与零帧）、src/traework/index.js（isAuthFailure / lastErrorOut）。
4. 全量验证：node test/run-all.js 连续三次；node test/verify-release-hygiene.js；
   契约矩阵默认与 CONTRACT_MATRIX_STRICT=1。
5. 收尾：写 LANDING / 回写 BACKLOG / TEST-INDEX / CHANGELOG；git rebase develop；主目录 merge --ff-only；只提交本地。

## 验收标准

- 三份新测试全绿；条目①对照表逐格有「修/保留」结论；
- run-all 连续三次全绿；release hygiene 全绿；矩阵默认与 STRICT 均全绿；
- 工作树干净（临时脚本删除）、无 push / 无 tag / 无版本号变更。

## 风险与对策

- 图片 413 改动波及 9080 四个协议入口：用 gatewayErrorBody 单一实现，OpenAI 分支字段与旧形状逐字段一致（含 images 明细）。
- auth_error 会改变所有通道 401/403 上游失败的 code：只有新增值，不改 429/5xx 口径；既有测试锁的是 429/500/502。
- 流式 error 事件：只在 nothingSent 时发，已出内容一律走原收尾，避免「半截正文 + 错误」。