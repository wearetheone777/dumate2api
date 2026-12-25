# P24 计划稿：三条目的执行顺序（2026-12-25）

> 与设计稿配对：docs/superpowers/specs/2026-12-25-p24-flake-and-usage-design.md
> 工作树 .worktrees/feat-p24-20251225，分支 feat/p24-20251225（基于 79c7397）。

## 步骤

1. **只读盘点**（不改代码）
   - 读 test/run-all.js（确认它「失败才打印尾部 30 行」→ 不可能靠它取证）、
     src/admin/routes/reqlogs.js、src/reqlog.js、src/key-usage.js、src/key-quota.js、src/sse-write.js。
   - 三个候选（容量文案 0MB / /v1/usage 失败判据 / rotated_file 反斜杠）按「最多扫 3 个就定题」收口。

2. **条目① 取证先行（与条目②③并行做，互不阻塞）**
   - 写 /tmp/p24/loop.sh：8 轮 ×（run-all + 单测全量 + 顶层单测全量），每轮三份日志落盘 + 退出码矩阵。
   - 后台跑（约 2 分钟/轮），期间做条目②③的实现。
   - 分析：先看 summary.txt 的退出码矩阵，再对红的日志做「哪个文件 / 哪个用例 / 首条失败输出」定位。

3. **条目② 先复现判据，再定改法**
   - 直接执行算式确认数值（32 而非 0）→ 原判据不成立，写进记录。
   - 改法收窄为「防漂移」：reqlog 导出 MAX_BYTES → note 从常量派生 + 补字节数。
   - 回归 test/unit/p24-reqlogs-capacity-note.test.js：先红（改前断言 MAX_BYTES 派生会失败？

     注意：改前 note 的字面量恰好等于 32，所以「数值相等」那条改前也是绿的——**红必须来自
     不变量②**：把 MAX_BYTES 与文案的绑定做成可验证（改前通过文本提取也能算对）。
     因此本条的「红」用另一条不变量取证：改前文案不含字节数、且内部算式不是常量派生
     （静态断言 source 里不出现 `32 * 1024 * 1024` 的字面抄写）→ 先红后绿。

4. **条目③ 先红后绿（TDD）**
   - 写 test/unit/p24-key-usage-status0.test.js：4 行（200 / 500 / 0 / 499），断言 failed=2、
     requests - failed - cancelled = 1；再写一条**跨页一致性**用例：同一批行驱动管理端
     `?status=err`，断言两个实现的失败条数相等。
   - 跑红（预期 failed=1，实际拿到 1）；改 src/key-usage.js 的 failed 判据 → 转绿；
     并回归 p22-key-usage-cancel / key-usage-endpoint / key-usage-quota-exempt。

5. **验收**
   - node test/run-all.js 连续三次；node test/verify-release-hygiene.js；契约矩阵默认 + STRICT。
   - git rebase develop → 主目录 git merge --ff-only。
   - 文档三处回写（BACKLOG / TEST-INDEX / CHANGELOG 的 Unreleased）+ LANDING 落地记录。
   - 清 /tmp/p24 与会话 artifacts 下的暂存目录。

## 风险与回退

- 条目②只动文案与一个导出，不动轮转行为；条目③只加一个 `=== 0` 分支。
- 若 8 轮里抓到偶发失败：先定位再决定是否修；修则必须先写出可复现的最小用例（不许盲改）。
