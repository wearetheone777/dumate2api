# P26 计划稿：三条目的落地顺序与验收

日期：2026-12-25　分支：`feat/p26-20251225`（工作树 `.worktrees/feat-p26-20251225`，基线 `a32f261`）

设计稿：`docs/superpowers/specs/2026-12-25-p26-admin-input-and-error-taxonomy-design.md`

## 纪律

- TDD：每个条目先写会红的测试（复现真实响应），再改实现，红→绿都留证据。
- 只提交本地：不 push、不发版、不打 tag、不改版本号与依赖锁、不改 CI。
- 只修一处稳健性：条目③只动 `stats.js`；不在同批顺手改 `keepalive.js` / `qwenwork.js` 的日期解析。
- 临时脚本只放 `/tmp` 与会话 artifacts；新文件模式 644。

## 步骤

### S1 条目① 逐处盘点（先出表，再动手）

1. `git grep -n 'decodeURIComponent(' a32f261 -- src/admin` 取基线**逐处行号**（51 处）。
2. 六类内置函数逐个判死/判活（判据见设计稿 1.1）；把「不是请求输入面」「已有 try/catch」「无注入面」的逐条写清理由。
3. 结论表进落地记录 §1（文件:行 / 输入 / 修前行为 / 判断）。

### S2 条目① 修法（红 → 绿）

1. 红：`test/unit/p26-admin-input-e2e.test.js`——起真管理端子进程（随机端口 + `role=admin` 校验 + 临时 data 目录 + 独立口令），断言
   `GET /api/admin/reqlogs/%zz` 与 `GET /api/admin/logs?level=%zz&keyword=%E0%A4%A&channel=%` 不是 500。
   先在 `develop`（未改动）上跑同一份用例取样：超限体先卡在 500 `internal_error`。
2. 绿：新增 `src/admin/qs.js`（`safeDecode` / `decodeParam`），`router.find` 换安全解码，18 个文件的 40 处 query/cookie 解码统一走 `safeDecode`，reqlogs 的 `decodeParam` 收口到共享实现。

### S3 条目② 分类（红 → 绿）

1. 红：`test/unit/p26-admin-request-errors.test.js`——用 `router.register` + `router.handle` 的假 res 直接断言分类：
   URIError → 400 `invalid_encoding`、未知异常 → 500 `internal_error`、超限体 → 413 `body_too_large`、坏路径段 → 交给 handler。
   此刻 `router.sendError` 还不存在，测试 TypeError 红。
2. 绿：新增 `src/admin/errors.js`（`RequestError` / `classifyError`），`router.sendError` 作为唯一出口，`server.js` 两个 catch 改调它，`readBody` 的 `new Error('body too large')` 换成 `requestError(413,'body_too_large')`。
3. 锁「其它入口不受影响」：同一条 e2e 用例里断言 401 `unauthorized`、404 `not_found`、400 `invalid_json`、日志信封形状不变。

### S4 条目③ 499 口径（红 → 绿）

1. 红：`test/unit/p26-stats-cancel.test.js`——喂 200/500/0/499 四行，断言 `summary.today.failed === 2`、`cancelled === 1`、四数自洽；三个聚合端点每个桶都单列 `cancelled`；无 499 时 `cancelled === 0` 且 `failed` 与旧口径相同；`/recent?status=499` 仍能筛。
   红点实测：`failed` 实际 3、`cancelled` 为 `undefined`。
2. 绿：`isCancelled` / `isFailed` + `summarize` 改 `rows.length - ok.length - cancelled` + 三个聚合桶加字段。

### S5 验收与合回

1. `node test/run-all.js` 连续三次全绿（每轮日志落 `/tmp/p26/run{1,2,3}.log`）。
2. `node test/verify-release-hygiene.js` 全绿。
3. `node --test test/contract-matrix.test.js` 默认与 `CONTRACT_MATRIX_STRICT=1` 都 138/138。
4. 改了错误响应口径 → 压测：分类 + e2e 两套用例连续 10 轮，10/10。
5. 工作树内提交（一个 fix、一个 docs）→ `git rebase develop` → 主目录 `git merge --ff-only`。
6. 清临时脚本（会话 `_stage` 与 `/tmp` 的对照探针）。

## 验收标准

- admin 路由里其余可能因用户输入抛错的入口**逐处核对并给对照表**，能修的修掉并配先红后绿测试；
- run-all 连续三次全绿、release hygiene 全绿、契约矩阵默认与 STRICT 全绿；
- 提交合回本地 develop，未 push、未发版。
