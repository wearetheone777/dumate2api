# P23 计划稿：三条目的执行顺序（2026-12-25）

> 与设计稿配对：docs/superpowers/specs/2026-12-25-p23-1xx-client-compat-design.md
> 工作树 .worktrees/feat-p23-20251225，分支 feat/p23-20251225（基于 7863569）。

## 步骤

1. **只读盘点**（不改代码）
   - 读 src/sse-write.js、src/key-usage.js、src/key-quota.js、src/admin/routes/reqlogs.js；确认 P22 的接入点与 BACKLOG 登记原文。
   - 确认三个候选缺陷（Math.max 展开、/sessions 丢 cancelled、reqlogs 文案 0MB），按「最多扫 3 个候选就定题」的纪律取前两个真问题，第三个登记不改。

2. **P23-1 先探针后固化**
   - 写 test/helpers/info-keepalive-clients.js（延迟上游桩 + 9080 + 六个客户端）。
   - 先跑 test/verify-client-1xx-compat.js 取真实结论（含 curl -v 片段、裸 socket 帧序列）。
   - 实测踩到两个坑并修：本机 127.0.0.1:7897 代理把 102 吞掉（改为 --noproxy / trust_env=False）、裸 socket 帧解析按末三字符取状态码（改为按状态行解析）。
   - 结论落到「逐客户端安全/误判」后，再写断言型测试 test/p23-client-1xx-compat.test.js。

3. **P23-1 开关 TDD**
   - 先写开关用例（关掉后 1xx 数量为 0、python 栈恢复正常、env 解析表、no-op 句柄形状）；跑出红（2 项）。
   - 再在 src/sse-write.js 加 nonStreamKeepaliveEnabled() 与 no-op 分支；复跑转绿，并回归 p22-nonstream-keepalive。

4. **P23-2 证据先行**
   - 量 V8 展开上限（三种 --stack-size × 深/浅栈），量真实账本行宽，算出可达性边界。
   - 写 test/unit/p23-key-usage-maxspread.test.js：A 机制证据、B 边界、C 20 万行回归、D 语义等价；C 先红（RangeError 精确落在 key-usage.js:88）。
   - 改 reduce，C 转绿；D 保证口径逐字不变。

5. **P23-3 先红后绿**
   - 在 test/unit/reqlogs-sessions.test.js 追加两条（499 单列、无 499 时恒 0）→ 跑红。
   - 在 /sessions 的响应映射里补 cancelled → 转绿。
   - 用「临时还原 src 再跑」的方式把红留在记录里（3 红 9 绿 → 9 绿）。

6. **验收**
   - node test/run-all.js 连续三次；node test/verify-release-hygiene.js；契约矩阵默认 + STRICT。
   - 统计口径相关测试压测 10 轮。
   - git rebase develop → 主目录 git merge --ff-only。
   - 清临时脚本（/tmp）与会话 artifacts 下的暂存目录；文档三处回写。

## 风险与回退

- 开关默认开：行为与 P22 完全一致，回退只需设 env 或回滚一个 hunk。
- reduce 改法与 Math.max 语义等价，等价性由 D 组用例与 p22-key-usage-cancel 双重守护。
- cancelled 是**新增字段**，不删不改既有字段，前端不读也不受影响。
- 新增 verify 脚本会进 run-all 的离线集合（约 15 秒），已按「纯离线、不写仓库 data/」的口径实现。
