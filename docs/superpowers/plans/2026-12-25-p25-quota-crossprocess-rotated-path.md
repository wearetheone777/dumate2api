# P25 计划稿：三条目落地顺序与验收

日期：2026-12-25　分支：`feat/p25-20251225`（工作树 `.worktrees/feat-p25-20251225`，基线 `28efbf3`）

设计稿：`docs/superpowers/specs/2026-12-25-p25-quota-crossprocess-rotated-path-design.md`

## 纪律

- TDD：每个条目先写会红的测试（复现真实输出），再改实现，红→绿都留证据。
- 只修一处：条目③只动 `reqlogs.js` 的参数解码；条目①②各只动必要的那一处。
- 不动轮转逻辑与实际文件名；不动单进程判额口径。
- 临时脚本只放 `/tmp` 与会话 artifacts。

## 步骤

### S1 条目① 轮转路径（红 → 绿）

1. 红：`test/unit/p25-rotated-path.test.js`
   - 临时 `DUMATE_ADMIN_DATA` 里放一个 `requests.jsonl.1`，调列表 handler；
   - 断言 `rotated_file === path.join(reqlog.LOG_DIR, reqlog.FILE + '.1')`；
   - 断言该路径 `fs.existsSync === true`（展示即落位）；
   - 断言 `rotatedPathOf('/srv/app/data', path.posix)` 与
     `rotatedPathOf('C:\\app\\data', path.win32)` 分别得到两种平台分隔符，
     且 POSIX 结果不含反斜杠。
   预期红：当前输出是 `...\data\\requests.jsonl.1`，`existsSync` false。
2. 绿：`rotatedPathOf` + `reqlog` 导出 `FILE` + 列表页改用它。

### S2 条目② 跨进程合并读数（红 → 绿）

1. 红（单进程不变）：同进程 `check()` 若干次（落盘前/后各一次），比对
   `evaluate(...,{used: todayOf()})` 与 `evaluate(...,{used: readTodayMerged()})` 的
   `JSON.stringify`——此刻 `readTodayMerged` 还不存在，测试直接红。
2. 红（跨进程）：子进程 A 写桶并 `flushNow` 退出，本进程读 `readTodayMerged` 应看得见；
   当前只有 `readTodayFromDisk`，看不到另一个进程未落盘的增量。
3. 绿：`readTodayMerged`（磁盘 + pending，逐维 max 保底）+ `keyQuotaView` 传入
   `used`/`familyUsed` + `quota_note` 改口径。
4. 两端口实测（`test/unit/p25-usage-two-ports.test.js`，用 `test/helpers/start-gateway.js`）：
   同 `DUMATE_ADMIN_DATA` 起 9080 与 9084，只让请求打 9080（`GET /v1/models` 每次都计配额），
   然后两个端口的 `/v1/usage` 的 `quota.requests.used` 必须相同且 ≥ 打过的次数。

### S3 条目③ 参数解码（红 → 绿）

1. 红：`test/unit/p25-reqlogs-bad-percent.test.js`——`?limit=%zz` 调 handler 不应抛错，
   且回落到缺省 50/`days` 7；合法值不变。当前直接 `URIError`。
2. 绿：`decodeParam` 收敛三处 `decodeURIComponent`。

### S4 文档与回写

- `docs/LANDING-2026-12-25-P25.md`（复现前后输出、两端口实测、单进程不变证据、测试数字、提交）
- `docs/BACKLOG.md`（新增：另一进程 5 秒窗口残余缺口；`admin/router.js` 路径参数解码同类问题）
- `docs/TEST-INDEX.md`（3 个新测试）
- `CHANGELOG.md`（只进 Unreleased）

### S5 验收

1. `node test/run-all.js` 连续 **3** 次全绿（每轮完整落盘到 `/tmp/p25-runN.log`）。
2. `node test/verify-release-hygiene.js` 全绿。
3. `node --test test/contract-matrix.test.js` 默认与 `CONTRACT_MATRIX_STRICT=1` 均 138/138。
4. 展示/口径类改动压测：两端口测试连跑 **10** 轮 100% 通过。
5. `git rebase develop` → 主目录 `git merge --ff-only`；只提交本地。
6. 新增文件模式 644；清掉临时脚本与临时目录。

## 风险

| 风险 | 处置 |
| --- | --- |
| 合并读数把单进程数字改小 | 逐维 `max(merged, todayOf)` 兜底；测试锁逐字相同 |
| 每查一次多读一个文件 | 端点低频；`readTodayFromDisk` 早已是同步读，量级不变 |
| `path.win32` 注入被看成「为测试改生产签名」 | 第二个参数有默认值，调用点不传；仅为无法在 POSIX 上构造的分隔符 |
| 改 `quota_note` 打破既有断言 | 只改说明后半句，保留「当日额度（本地零点重置）」前缀 |
