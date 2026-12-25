# P15 实现计划：413 关闭交接 / 测试端端口竞争与额度隔离 / 9084 上游非 JSON

- 日期：2026-12-25｜批次 P15｜工作树 `.worktrees/feat-p15-20251225`（分支 `feat/p15-20251225`）｜基线 `51f71f3`
- 全程离线、不打真实上游；同一时间只有这一条批次在跑。

## 步骤

### 0. 复现与只读盘点
- 4 路并发跑契约矩阵复现 `[9080 × openai × body-too-large-413] read ECONNRESET`（命中 1 次）。
- 只读核对 `src/body-limit.js` / `src/server.js` / `src/web-gateway.js` / `src/keys.js` / `src/key-quota.js`。
- 8 路并发 freePort 探针：3200 次分配 833 次重复；定向探针复现 B 的第一发 429「今日请求数 2/1」。

### 1. P15-1 413 关闭交接（TDD）
1. 新增 `test/unit/p15-413-close.test.js`：源码守卫 + 9080 慢尾巴 2MB + 24 路并发 1.1MB。
2. 先红：旧源码跑 → 守卫 12 个裸调用、并发出现 `0:read ECONNRESET`。
3. 改 `src/body-limit.js`（end/error/aborted 清 drainTimer）、`src/server.js`（`sendBodyTooLarge`
   兜底 res.req/url；12 处调用传 req；Google embed 413 走统一出口；readBodyBuffer 清计时器）。
4. 后绿：确认三项全过。

### 2. P15-2 端口竞争与额度隔离（TDD）
1. 新增 `test/helpers/start-gateway.js`（随机端口 + 子进程退出检测 + role 校验 + settle + 重试）。
2. `test/contract-matrix.test.js` 的 `startEntry` 改用它。
3. 新增 `test/unit/p15-gateway-start-quota.test.js`（FILE 路径 / 端口诱饵重试 / 并发双 9084 额度 1/1）。
4. 跑通三组新测试；矩阵默认 + STRICT 138/138。

### 3. P15-3 9084 上游非 JSON 误判成功（TDD）
1. 新增 `test/unit/p15-invalid-upstream-json.test.js`（三协议 502 封套 + 合法 JSON 不误伤）。
2. 先红：旧源码 OpenAI 返回 `200 null`。
3. 改 `src/web-gateway.js`：`hasUsableUpstreamJson` / `sendUpstreamInvalidJson`，三个 handler 接入。
4. 后绿。

### 4. 验证与收尾
- `node --test` 新增三文件（8 项）。
- 契约矩阵默认 + `CONTRACT_MATRIX_STRICT=1` 各 138/138。
- 并发压测：4 路 × 3 批 = 12 次矩阵运行，413 格 72/72 通过。
- `node test/run-all.js` 连续三次全绿；`node test/verify-release-hygiene.js` 6/6。
- 写 `docs/superpowers/specs|plans/2026-12-25-p15-*.md`、`docs/LANDING-2026-12-25-P15.md`；
  回写 `docs/BACKLOG.md` / `docs/TEST-INDEX.md` / `CHANGELOG.md`。
- 清理临时脚本；提交 → rebase develop → 主目录 `git merge --ff-only`；不 push、不发版、不打 tag、不改版本/锁。
