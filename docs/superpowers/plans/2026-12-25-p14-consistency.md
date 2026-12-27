# P14 实现计划（TDD）

设计稿：docs/superpowers/specs/2026-12-25-p14-consistency-design.md

工作树：.worktrees/feat-p14-20251225（feat/p14-20251225，基于 develop 9443891）
纪律：先写红测试 → 跑红取证 → 改实现 → 跑绿 → 全量回归三连。

## 条目 1：P14-1 备份原子化（src/agent-setup.js）

- [ ] 1.1 新增 test/unit/agent-setup-backup-atomic.test.js
  - [ ] mock `fs.writeFileSync`：目标为 `.tmp` 时写半截再抛 EIO → 断言目录里没有新的非 tmp 文件、
        索引仍指旧备份、`restore()` 能读回旧内容
  - [ ] mock `fs.renameSync` 抛 EPERM → 同上
  - [ ] 预置 `<备份名>.<死pid>.tmp` → 下次 backupConfig 后该 tmp 消失；活进程（当前 pid）的 tmp 保留
  - [ ] 正常路径：备份内容等于源文件、`entry.size` 等于最终文件大小
- [ ] 1.2 跑红：`node --test test/unit/agent-setup-backup-atomic.test.js`
- [ ] 1.3 实现 `writeBackupFile` / `cleanupStaleBackupTmp`，删除兜底循环跳过 `.tmp`
- [ ] 1.4 跑绿

## 条目 2：P14-2 413 被 RST 吞掉（src/body-limit.js + server.js + web-gateway.js）

- [ ] 2.1 新增 test/unit/body-limit-413-wait.test.js（纯函数 `tooLargeWaitMs`）
- [ ] 2.2 新增 test/body-limit-413.test.js（真起 9084 子进程）
  - [ ] 慢发用例：1.1MB 分 8 片、每片间隔 40ms（总 ~320ms > 100ms）→ 必须 413 + Connection: close
  - [ ] 快发用例：一次性 1.1MB → 仍 413
- [ ] 2.3 跑红：慢发用例应 ECONNRESET / status 0
- [ ] 2.4 实现
  - [ ] `readBody` / `readBodyBuffer` 在超限点记 `req._bodyBytesRead`
  - [ ] 新增 `tooLargeWaitMs(req, opts)` 与 `waitForTooLargeDrain(req, opts)`
  - [ ] 两处 `sendBodyTooLarge` 改用它
- [ ] 2.5 跑绿 + 4 路并发 12 次复跑压测（413 格零失败）

## 条目 3：P14-3 临期快照缓存键（src/expiring.js）

- [ ] 3.1 新增 test/unit/expiring-snapshot-cache.test.js
  - [ ] 同大小 + 同 mtime（utimesSync 对齐）换 inode 后 loadSnap 必须返回新内容
  - [ ] 外部改写（自然 mtime 变化）可见
  - [ ] `update()` 后缓存与磁盘一致；文件被删后 loadSnap 返回 null 且不返回旧值
- [ ] 3.2 跑红
- [ ] 3.3 实现 `snapKey` + `readSnapWithStat` + fd 读，`update()` 复用真实读取结果
- [ ] 3.4 跑绿

## 收尾

- [ ] `node test/run-all.js` × 3 全绿
- [ ] `node test/verify-release-hygiene.js` 全绿
- [ ] 契约矩阵默认 + `CONTRACT_MATRIX_STRICT=1` 各 138/138
- [ ] docs/LANDING-2026-12-25-P14.md + BACKLOG / TEST-INDEX / CHANGELOG 回写
- [ ] 清理临时脚本与临时数据目录
- [ ] rebase 到最新 develop → fast-forward 合回（只本地提交，不 push）
