# P14 设计稿：备份原子化 / 413 被 RST 吞掉 / 临期快照缓存键

- 日期：2026-12-25
- 批次：迭代批次七（P14）
- 基分支：develop 9443891（P13 已合回）
- 工作树：.worktrees/feat-p14-20251225（分支 feat/p14-20251225）

## 0. 选题来源

P13 留了三条「已查证但未改」的线索，本批三条各对一条：

| 条目 | 线索 | 本批处置 |
|---|---|---|
| P14-1 | P12-C：`src/agent-setup.js` 的 `backupConfig` 未走 tmp+原子 rename（同文件 `writeIndex` 已走） | 修 |
| P14-2 | P13 记录的并发抖动：`node test/run-all.js` 在并发负载下偶发 `[9080 × openai × body-too-large-413]` ECONNRESET | 复现 → 定位 → 修 |
| P14-3 | `src/expiring.js` `loadSnap` 的缓存键（同毫秒同大小撞键）与外部改写的可见性 | 修可复现部分 |

## 1. P14-1：备份落盘原子化

### 现状（只读盘点）

`backupConfig()` 直接 `fs.writeFileSync(file, …)` 写最终文件名；同文件 `writeIndex()` 是
`index.json.tmp` + `renameSync`。两个写盘口径不一致：

- `fs.writeFileSync` 对大文件是多次 write(2)，进程在中间被杀会留下**名字合法、内容半截**的文件。
- 该目录正是 `restore()` 的回退源（`latestBackup` 读 `index.json` 的第一条并
  `fs.readFileSync(backup.file)`）。半截备份一旦被索引指到，回退会把残缺内容写回用户
  的 `~/.claude/settings.json` —— 比「没有备份」更坏：它看起来是可用备份。

### 设计

1. 新增 `writeBackupFile(file, content)`：写 `${file}.${process.pid}.tmp` → `renameSync` 到最终名；
   失败路径 `unlink` 掉 tmp 再抛（异常语义不变，调用方仍能感知失败）。
2. 新增 `cleanupStaleBackupTmp(dir)`：口径照抄 `expiring.js` 的 `cleanupStaleExpiringTmp`
   —— 只清 `<备份名>.<pid>.tmp` 且「进程已死 或 超过 10s」，避免崩溃残留无界增长。
3. 「超出 10 份」的删除兜底循环**跳过 `.tmp`**：否则并发 apply 时会把另一个进程正在写的
   tmp 删掉，让它的 rename 变 ENOENT。
4. `entry.size` 仍在 rename 之后 `statSync` 取——记录的必须是最终文件的大小。

### 不变量（测试锁）

- 写入过程抛错 ⇒ 目录里**没有**任何非 tmp 的新文件，索引不变，`latestBackup` 仍指向旧备份且可 restore。
- 崩溃残留的 `<file>.<死pid>.tmp` 在下次 backup 时被清掉；活进程的 tmp 不动。

## 2. P14-2：413 在并发负载下被 RST 吞掉

### 复现证据

4 路并发跑 `node --test test/contract-matrix.test.js`（12 次）：

- 6/12 次失败；失败格是 `[9080 × openai × body-too-large-413]`，另有 9084 quota 格（见 §4）。
- 断言原文：`AssertionError: openai/413: HTTP 状态码（body=read ECONNRESET）`
- **耗时 180.95ms**——正好越过 `sendBodyTooLarge` 里的 `waitForBodyEnd(req, 100)`。

### 根因（服务端真实竞态，不是端口/测试竞争）

链路：`readBody` 读到 >1MB 立刻 `resolve(null)` 并 `req.resume()` 后台排空 → handler
`await bodyLimit.waitForBodyEnd(req, 100)` → `sendJSON(413, Connection: close)` → `res.end()`。

- 客户端 1.1MB 一次性 `write`，环回 socket 发送缓冲装不下全部，剩余字节要等可写事件才发。
- 进程被 CPU 饥饿时，客户端把剩下的 ~100KB 推完可能 >100ms；服务端 100ms 到点就回 413 并
  按 `Connection: close` 关连接。
- 关闭时**入站缓冲还有没读走的字节** ⇒ Linux 发 RST；客户端在读到响应前就 `ECONNRESET`，
  413 被吞掉——正是 `body-limit.js` 头部引的 hub #799 那条「RST 被客户端当瞬态错误重试」
  的同一故障类。P7-C 用一个固定常数（100ms）去堵一个时间相关竞态，常数不够就复发。

端口不是原因：矩阵用 `freePort()`（listen(0) 拿临时端口）+ 每个进程独立 `tmpDir`，失败格
集中在 413 而不是随机格。

### 设计

把「固定 100ms」换成**按 Content-Length 剩余量给的预算**（`src/body-limit.js`）：

```
remaining = content-length - 已读字节（readBody 在超限点记 req._bodyBytesRead）
remaining <= 8MB  → 等请求体走完，上限 min(DUMATE_BODY_DRAIN_MS, 2500ms)
remaining  > 8MB  → 保持 100ms（客户端本来也推不完，等是白等）
无 Content-Length（chunked）→ 保持 100ms（不知道还剩多少）
```

- 「等请求体走完」= 等 `end/aborted/error/close`，即入站缓冲已排空，此时关连接不会 RST。
- 仍是有界等待：最坏 2.5s（且不超过后台排空预算），大包上传不会像修 P1-7 之前那样被拖到整个
  上传结束。
- 9080 `sendBodyTooLarge`、9084 `sendBodyTooLarge` 共用 `waitForTooLargeDrain(req)`；
  `server.js` 的 `readBodyBuffer`（音频二进制）同样记 `_bodyBytesRead`。

### 不变量（测试锁）

- 1.1MB 分片慢发（总耗时 >100ms、<2.5s）必须拿到 413 + `Connection: close`（今天红）。
- 快发 1.1MB 仍 413（不回归）。
- 预算函数：剩余 ≤8MB 且声明了 Content-Length 才给长预算；无 Content-Length / 剩余过大 / 已读
  未知时回落 100ms；上限被 drainMs 夹住。

## 3. P14-3：临期快照缓存键与外部改写可见性

### 现状

`loadSnap()` 的缓存键是 `(st.mtimeMs, st.size)`，且 `statSync(path)` 与
`readFileSync(path)` 是**两次独立路径解析**：

1. 撞键：外部写方按 tmp+rename 替换后，新文件若与旧文件**同大小且 mtime 被对齐到同一时刻**
   （备份还原、`cp -p`、容器镜像层、同秒内同一份内容长度不变的重写），缓存会一直返回旧快照。
   旧快照的 `at` 还在 TTL 内 ⇒ FEFO 会把流量导向早已不临期的账号。
2. 撕裂：stat 与 read 之间文件被 rename 替换，缓存里记的是**旧 inode 的 stat + 新 inode 的内容**，
   下一次 load 用旧 stat 比对 → 命中，返回的却是「配错键」的内容。

### 设计

- 缓存键改为 `ino:mtimeMs:size:birthtimeMs`；**打开一个 fd，先 `fstatSync(fd)` 再
  `readFileSync(fd)`**，键与内容必然来自同一个 inode，不可能撕裂。
- `update()` 落盘成功后不再用「自己写的对象 + statSync(path)」拼缓存，改为用同一个
  `readSnapWithStat()` 取回「现在磁盘上到底是什么」再入缓存——别的进程抢先写入也不会缓存错。
- 缺失/解析失败时把缓存置空，避免 inode 被复用后撞上旧键。

## 4. 查证但不成立 / 不在本批范围

- **9084 × 三协议 × quota-exceeded-429 在 4 路并发下变 400「今日请求数 2/1」**：只在
  「同一测试文件多进程并行」时出现。计数来自跨进程共享的 Key 每日额度落盘（不在
  `DUMATE_ADMIN_DATA` 下），四个并行副本互相占配额。`run-all` 一次只跑一个矩阵进程，
  不在本批修复范围；记录在此供后续批次决定（要么给额度文件加进程隔离，要么断言放宽）。
- **端口/临时目录竞争**：不成立。`freePort()` 用 listen(0)，`tmpDir()` 用 `mkdtempSync`，
  失败格集中在 413 而非随机分布。
