# P25 设计稿：轮转路径的平台分隔符、额度视图的跨进程读数、reqlogs 参数解码

日期：2026-12-25　批次：P25（迭代批次十八）　基线：`develop` @ `28efbf3`

## 0. 本批的起点

P24 在落地记录里明确登记了两条「确认存在、但按只修一处的纪律未修」的缺陷，本批条目
①②就是它们；条目③是本批按同一纪律新挑的一处。

| 条目 | 一句话 | 现状判定 | 严重度 |
| --- | --- | --- | --- |
| ① | `reqlogs` 的 `rotated_file` 硬编码反斜杠 | Linux/WSL 下展示 `data\requests.jsonl.1`，既非 POSIX 也不是磁盘真实路径 | 展示错（低危、必错） |
| ② | `/v1/usage` 额度视图读本进程内存桶 | 9080 与 9084 两进程各一份桶，另一个端口看到「偏低」用量 | 展示错/口径错（中危） |
| ③ | `reqlogs` 查询串的非法百分号编码 → 500 | `?limit=%zz` 抛 URIError，冒到管理端通用 500 封套 | 返回不稳定结构（中低危） |

## 1. 条目①：轮转路径的平台分隔符

### 事实

`src/admin/routes/reqlogs.js:201`：

```js
rotated_file: `${reqlog.LOG_DIR}\\requests.jsonl.1`,
```

而磁盘上的真实落位由 `src/reqlog.js` 决定：归档路径是 `path.join(LOG_DIR, `${FILE}.1`)`
（`jsonl.append(file, line, MAX_BYTES, '.1')` 在同目录下按 `.1` 后缀轮转）。也就是说
**展示用的是写死的反斜杠，落位用的是主机规则**——两者在 Windows 上碰巧一致，在
Linux/WSL 上必然分叉。

复现（当前分支，Linux 主机）：

```
rotated_file = /home/zhou/code/claude/demo/dumate2api/data\requests.jsonl.1
```

那个字符串里既有 `/` 又有 `\\`，且 `fs.existsSync` 为 false。

### 决定

- 新增纯函数 `rotatedPathOf(logDir, pathMod = path)`，返回 `pathMod.join(logDir, FILE + '.1')`；
  列表页用 `rotatedPathOf(reqlog.LOG_DIR)`。
- `pathMod` 只为测试注入：Windows 的拼接规则无法在 POSIX 主机上原生构造，注入 `path.win32`
  才能把「两种平台分隔符」都覆盖到（否则测的永远只是当前主机那一种）。
- 归档文件名本身**从 `reqlog.FILE` 派生**（本条唯一一处跨文件改动：把已存在的 `FILE` 常量
  加进 `reqlog` 的导出表，零行为变化）。硬编码 `'requests.jsonl.1'` 等于把文件名抄第二遍，
  改名时展示就会指向一个不存在的文件——这正是本条目要消灭的那类漂移。
- **不动轮转逻辑、不动实际文件名、不动 `MAX_BYTES` 与清理策略。**

### 判据

`rotated_file` 必须等于 `path.join(reqlog.LOG_DIR, reqlog.FILE + '.1')`，且在临时数据目录里
预先放一个 `.1` 文件后，该字符串 `fs.existsSync` 必须为 true（展示即落位）。

## 2. 条目②：额度视图的跨进程读数

### 只读确认（谁写、谁读、桶在哪）

| 进程 | 是否写桶 | 读什么 |
| --- | --- | --- |
| 9080 `src/server.js` | 写：`keys.validate` → `key-quota.check()`；`reqlog.record` → `addTokens()` | `/v1/usage` 读**本进程内存**（`evaluate` 缺省 `todayOf`） |
| 9084 `src/web-gateway.js` | 同上（共享模块） | 同上 |
| 管理端 `src/admin/server.js` | 不写（不经过 `keys.validate`） | `admin/routes/keys.js:140` 读**磁盘** `readTodayFromDisk()` |

桶的持久化**已经存在**：`data/key-quota.json`，结构 `{day, buckets:{keyId:{requests,tokens}}}`，
网关每 5 秒防抖落盘，落盘走 `filelock.withLock` 的**增量合并**（P8-B）——两个网关进程并发写
是合并而不是后写者整份覆盖。所以这份文件天然就是「跨进程合并视图」，缺的只是
`/v1/usage` 没去读它。

### 实测口径（两端口）

同一 `DUMATE_ADMIN_DATA` 起 9080 与 9084，key 带 `daily_limit.requests = 1000`，两边各打流量
（9080 三发、9084 一发；都是「鉴权通过但路由不存在」的 GET —— validate 先跑，所以每次都计配额），
真值 = 4：

| 观测点 | 修前 | 修后 |
| --- | --- | --- |
| 9080 的 `/v1/usage` → `quota.requests.used` | 3 | 4 |
| 9084 的 `/v1/usage` → `quota.requests.used` | 1 | 4 |
| 账本 `data/key-quota.json`（防抖落盘后） | 4 | 4 |

修前两个端口各报自己那一份（3 与 1）——同一把 key、同一时刻两个数，且都不是真值。
修前代码上的失败原文（`test/unit/p25-usage-two-ports.test.js`）：

```
AssertionError: 9080 必须看到全家用量 4（只看到自己那 3 发即为偏低），实际 3
```

补充观测：若只让 9080 有流量，修前 9084 读到的是 **0**（那个端口的桶是空的），但该读数
对读盘时机敏感；回归测试因此改成「两边各打一份」，让两个断言各自独立成立，不依赖时序。

### 决定（优先复用已有落盘文件，不新造存储）

`key-quota` 新增 `readTodayMerged(keyId)`：

```
merged = 磁盘当日桶 + 本进程尚未落盘的 pending 增量
读回   = 逐维 max(该值, todayOf(keyId))
```

两处细节是本条能「不改坏单进程口径」的全部原因：

1. **磁盘 + pending 就是全量**。`state.buckets` = 启动快照 + 本进程全部增量；磁盘 = 启动快照 +
   两进程已落盘增量；`pending` = 本进程未落盘增量。三者相减，`磁盘 + pending` 恰好等于
   本进程内存 + 另一进程已落盘的量。整段是同步代码，不存在「写完盘还没清 pending」的窗口。
2. **逐维 max 是防倒退的保险**。`key-quota.json` 若在运行期被人删掉，`磁盘 + pending` 会低于
   内存真值；取 max 就退回改动前的数字，而不是把一个更小的数报出去。

`src/key-usage.js` 的 `keyQuotaView` 把 `used` / `familyUsed` 换成 `readTodayMerged`；
读失败（异常）时传 `undefined`，`evaluate` 内部仍回落到 `todayOf`——与既有的「自查不能因
额度面故障而 500」同一条 fail-open 口径。

`quota_note` 改成说真话：数字来自 `key-quota.json`（两进程共用账本），另一进程最近 5 秒内
未落盘的计数可能未计入。前缀「当日额度（本地零点重置）」保持不变，既有断言不受影响。

**为什么不改管理端 keys 视图**：管理端进程从不写桶（pending 恒空），`readTodayFromDisk` 与
`readTodayMerged` 在它那里结果逐字相同。按「只修一处、不动无差别路径」的纪律不动它。

**残余缺口（如实写进界面，不假装合并了）**：另一进程最近 5 秒内还没落盘的增量看不到，
上限就是一个防抖周期。要彻底消除得让两个进程共用共享内存/实时 IPC，收益远小于引入的
复杂度与故障面——本批不做，登记进 BACKLOG。

### 判据

- 两端口实测：9084 的 `used` 与 9080 相同（在同一份磁盘账本上）。
- 单进程不变：同一进程内 `evaluate(..., {used: todayOf(id)})` 与
  `evaluate(..., {used: readTodayMerged(id)})` 的 `JSON.stringify` 逐字相同（落盘前/落盘后各测一次）。
- 另一进程写入后用合并读能看见；未落盘的 pending 也不会被漏掉。

## 3. 条目③：reqlogs 查询串的非法百分号编码

### 事实

`reqlogs.js` 的每个 handler 都这么取参：

```js
const q = (k) => (req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1];
... clampInt(q('limit') && decodeURIComponent(q('limit')), 50, 1, 500)
```

`decodeURIComponent` 对 `%zz`、`%` 这类残缺编码抛 `URIError: URI malformed`。handler 里没接，
冒到 `src/admin/router.js` 的 `handle`（`hit.route.handler(...)` 裸调用），再被
`src/admin/server.js` 的 `.catch` 收成：

```
500 {"error":"internal_error"}
```

实测（本机，WSL）：

```
/?limit=%zz => THREW URIError: URI malformed
/           => ok, bodyLen= 242
```

即**一个客户端输入错误被报成服务端内部错误**，响应结构从「列表页信封」变成通用错误封套，
日志里还留一条 `route error`。展示型端点被一个错字打成 500，页面上是「服务异常」而不是
「参数不对」。

### 决定

`reqlogs.js` 内加一个 `decodeParam(raw)`：解码失败返回 `null`（视同该参数没给），
三个 handler 的取值一律改走它，并顺带把重复的 `decodeURIComponent` 收敛掉。

选「当没给」而不是「回 400」的理由：这是分页展示端点，参数只是筛选/分页；坏值回落到缺省值
能让页面照常渲染（用户看到的是默认 50 条，而不是整页报错）。回 400 需要每个调用点各写一份
错误文案，收益只有「更严格」。

**不改** `admin/router.js` 的路径参数解码（`find()` 里的 `m.slice(1).map(decodeURIComponent)`）：
同一类问题，但按「只修一处」的纪律本批不碰，登记进 BACKLOG。

### 判据

- `?limit=%zz`、`?days=%`、`?session=%zz` 均返回 200 且落在缺省值上。
- 合法值行为逐字不变（`?limit=7` 仍为 7，`?status=err` 仍只筛失败行）。

## 4. 查证但不成立（写清楚，避免下批重扫）

1. **`/sessions` 的 `s.tokens += r.total_tokens || 0` 会字符串拼接**：若某行 `total_tokens` 是字符串，
   求和会变成拼接（同文件的 `key-usage.js` 用 `Number(...) || 0` 是安全的）。查了真实账本
   `data/requests.jsonl`（39 KB，含历史行）：`"total_tokens":"` 命中 **0** 次、`"ms":"` 命中 **0** 次，
   两处写入路径（`reqlog.pickUsage` 与 9080 `logRequest`）都经 `Number()`。**未复现，不改**。
2. **`/v1/usage` 的 quotaExempt 是否会烧配额**（会让视图自己污染自己）：`keys.js:341` 是
   `if ((childLim || parentLim) && !(opts && opts.quotaExempt))`，豁免时**根本不进 `check()`**，
   既有测试 `p22/web-gateway-usage` 也已锁「连查 3 次 used 不变」。**不成立**。
3. **`sendJSON` 在已发头后静默 return 导致挂起**：仍是 BACKLOG 里的已知项，且当前不可达；
   不在本批范围内，不改。

## 5. 不做的事

- 不 push、不发版、不打 tag、不改版本号与依赖锁、不改 CI。
- 不改 `DUMATE_INFO_KEEPALIVE_NONSTREAM` 默认值。
- 不为「跨进程偏低」新造存储或 IPC：复用 `key-quota.json`。
- 不重做 P24 的盘点结论（8 轮 24 次采样、`failed` 补 status 0、reqlogs 容量文案派生）。
