# P20 设计稿：并行测试 flaky 测量 + 直连 Google 首帧前保活 + 一处稳健性（2026-12-25）

分支 `feat/p20-20251225` / 工作树 `.worktrees/feat-p20-20251225`（基于 develop `8e3cf4b`）。
**只提交本地**：不 push、不发版、不打 tag、不改版本号与依赖锁、不改 CI。

## 0. 三个条目的问题陈述

| # | 问题 | 来源 |
|---|---|---|
| ① | `node --test test/*.test.js`（**并行**，非 run-all 的串行）多轮下是否仍有偶发失败的格 | P19 收尾时登记为 P20 候选 |
| ② | P18 为消灭「200 空体」把响应头推迟到第一帧，代价是**首帧前不再发 `: ping`**，长思考时连接可能被判僵死 | P18 条目② 的取舍 |
| ③ | `src/server.js` / `web-gateway.js` / `upstream-router.js` / `route-groups.js` / `fallback-web.js` 里仍有一处会误判成功/失败、结构不稳或丢计数 | 批常规条目 |

## 1. 条目① 并行 flaky：先测量，再决定改不改

### 为什么不能"看代码猜"

P15 已经证过一次：「并行下今日请求数 2/1」的真因不是业务逻辑，而是测试端 `freePort()`
端口竞争（8 路并发 3200 次分配里 833 次重复），修法是 `test/helpers/start-gateway.js`。
所以本批**先拿数据**：没有可复现的失败，就不许动测试代码（避免为凑数硬改）。

### 测量设计（三组，共 44 轮）

| 组 | 命令 | 轮次 | 目的 |
|---|---|---|---|
| A | `node --test test/*.test.js` | 6 + 20 = 26 | 与批次要求一致的口径（并行，366 用例） |
| B | `node --test test/*.test.js test/unit/*.test.js` | 10 | 扩大面：2557 用例，含全部单测 |
| C | 两条 A 同时跑（`&` + `wait`） | 8×2 = 16 | 人为加倍争用，专打端口/临时目录/共享全局状态 |

每轮记录 `exit code` + `ℹ pass/fail`，失败轮保留完整日志。

### 结果

**44 轮、累计 3 万余用例、0 失败。**详见落地记录的完整表。

### 逐类风险审计（"没失败"必须解释清楚，不能靠运气）

| 风险类 | 审计口径 | 结论 |
|---|---|---|
| 端口竞争 | 27 个测试文件里 8 个用 `start-gateway.js`，1 个（`body-limit-413`）自带 `freePort()` | `start-gateway` 已是随机试绑；自带 `freePort` 的那一个做了机制探针（3200 次分配 0 重复）+ 60 次 6 路并发跑 0 失败 → **不成立**，不改 |
| 共享临时目录 | `tmpdir.js` / `tmpdata.js` 都用 `fs.mkdtempSync` | 每个进程独立目录，无共享路径 → 不成立 |
| 全局状态 | `node --test` 每个 `.test.js` 一个子进程 | 文件间天然隔离；文件内换 env 走 `reload()` → 不成立 |
| 时钟依赖 | 全仓 `test/*.test.js` 只有 `pool.test.js:211` 用 `setHours`，且以固定 `T0` 为基准注入 | 确定性构造，不读挂钟 → 不成立 |
| 定时竞速 | 全仓无 `setTimeout(resolve, N)` 式的"等一会儿再看"断言 | 新加的保活用例改用**可控间隔 + 事件驱动**（`DUMATE_GOOGLE_KEEPALIVE_MS`），不引入新的时钟依赖 |

### 决策

条目①**不产生代码改动**，产出是：测量数据 + 逐类审计 + 纠正 `docs/TEST-INDEX.md` 里
"全量跑偶有并发失败"的旧口径（改为"2026-12-25 实测 44 轮 0 失败；若仍见失败按单跑复核"）。

## 2. 条目② 首帧前保活：`: ping` 做不到，1xx 做得到

### 先把约束摆清楚

- `: ping` 是 **SSE 注释行**，属于**响应体**。HTTP/1.1 要求先有最终状态行 + 头，才能写体。
  所以"首帧前发 `: ping`" 等于"首帧前就发 200"。
- 一旦发了 200，上游随后零字节收尾就**只能**是「200 + 0 字节」——P18 花一整批消灭的就是这一格
  （客户端看到"模型什么都没说"，埋点记成功）。

**结论：在"推迟发头"这条不变量下，首帧前发 `: ping` 与"失败仍可回 4xx/5xx"在协议层互斥。**
这不是实现偷懒，是 SSE 注释帧的语义位置决定的。

### 协议层还剩什么手段

HTTP/1.1 允许在最终响应之前发 **1xx 过渡响应**（`100 Continue` / `102 Processing` /
`103 Early Hints`）。它：

- 走的是**状态行**而不是响应体，不提交最终状态码（`res.headersSent` 仍为 `false`）；
- 客户端按规范忽略它（Node 客户端触发 `information` 事件；undici / Go net/http / 各 SDK 都不当最终响应）；
- 连接上确实有字节在走 → 按**空闲超时**判死的客户端与中间代理不会断。

`102 Processing` 的语义就是"服务器已收到请求、正在处理、还没有响应"，与本场景一字不差。

### 采用的设计

| 阶段 | 发什么 | 为什么 |
|---|---|---|
| 头发出前，且距上次写 ≥ keepaliveMs | `102 Processing` | 唯一合法的"最终状态码前喂字节"；零字节收尾仍可回 502 |
| 上游**第一个字节**到达 | 立刻 `writeHead(200)` | P18 注释里自己写明的判据：上游已给过字节 ⇒ 2xx 已成立，200 是安全承诺 |
| 头发出后，且距上次写 ≥ keepaliveMs | `: ping` | 此时 200 已定，注释帧安全；防"帧间长沉默"（工具调用/长思考） |
| 收尾（`finish` / `failEmpty` / `res.once('close')`） | 停表 | 不留悬挂计时器 |

- 间隔 `DUMATE_GOOGLE_KEEPALIVE_MS`（默认 5000ms，与 `server.js` 既有 5s ping 同口径）。
- 判"是否该发"用 `Date.now() - lastWriteAt`，**不是**无条件定时发——正常出帧时不产生额外字节。
- `safeInfo()` 落在 `src/sse-write.js`（与 `safeWriteHead/safeWrite/safeEnd` 同一处守卫）：
  HTTP/1.0 不发 1xx，`headersSent` 后不发，连接已结束不发。
- 计时器 `unref()`：不拖住进程退出。

### 边界（诚实交代）

1xx 保的是**空闲超时**，保不了**绝对的响应头超时**（如 undici `headersTimeout` 默认 300s）。
长思考实测 40~70s，离 300s 还远，所以本设计覆盖真实场景；若将来出现 >300s 的首字节，
那是客户端侧的绝对超时，网关无论发什么（除提前发 200）都救不了——那属于 P18 明确拒绝的取舍。

## 3. 条目③ fallback-web 流式零字节伪成功

### 缺陷

`src/fallback-web.js` 的非流式分支早就装了
「2xx 但不是 JSON → 502」（P17-2）与「2xx 但无内容载体 → 502」（P17-3），
**流式分支只有一句 `settle(200); end()`**。

而 `src/web-pool.js` 的 `streamOnce` 在上游回 **HTTP 200 + 0 字节**时
（`Content-Length: 0` / 中间层清空 / 200 空信封）走 `res.on('end')`，
`text` 与 `held` 都空 → **一次 `onChunk` 都没有** → `finish({ ok: true, status: 200 })`。

于是同一条失败：非流式 = 502，流式 = **200 + 0 字节**。客户端看到"模型什么都没说"，
埋点记成功。这正是 P17-2 / P18-3 / P19 一路在消灭的形状，只是漏在流式这一格。

### 修法

流式成功分支加一条判据：`!pushedAny`（一字节正文都没推过）⇒ 502 +
`{ error: { message: upstreamShape.MISSING_FIELDS_MESSAGE, type:'api_error', code:'upstream_error' } }`，
`finish({ ok:false, status:502 })`。与非流式分支**同 message、同 code、同状态码**。

刻意的边界：
- 只用 `pushedAny` 判，不看 `sniff` 里是否攒了半截 JSON——半截 JSON 本身不可解析，丢了比拼出来更安全；
- 正常流（有正文帧）不受影响，已有回归用例 `P20-3b`；
- 上游只发 keepalive/空 data 行时，`streamOnce` 会在 `end` 时把 `held` 交出去 → `onChunk` 被调用 →
  `pushedAny` 为真 → 不误杀（与 P18-2 的 `sawBytes` 判据同思路：按"上游给过字节"判，不按"有没有正文"判）。

## 4. 非目标

- 不动 9080 chat 的上游错误体透传口径（P13-2 / P17-2 / P19 反复确认）。
- 不改 `body-limit-413.test.js` 的端口取得方式（机制未复现，见 §1）。
- 不动 run-all 的串行结构、不动 CI、不碰版本号与锁文件。
- 不给 `: ping` / 1xx 加新的 env 之外的开关（避免运维面变宽）。

## 5. 验证设计

- 单元（进程内）：`p20-google-keepalive`（5 项）+ `p20-fallback-web-zero-stream`（2 项），先红后绿；
- 真套接字：`P20-2e` 用真 `http.Server` + 真 `http.request` 断言 `writeProcessing()` 两次后
  `headersSent` 仍 `false`、最终 502 不被 1xx 抢掉、客户端按 `information` 收下 2 个 102；
- 回归：`p18-google-stream`（3）+ `p18-upstream-empty-body`（2）必须仍全绿（P18 不回归）；
- 全量：`node test/run-all.js` 连续三次全绿；`verify-release-hygiene` 6/6；
  契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 均 138/138；
- 并行复测：改完后按条目①的 A 组口径再跑 10 轮，确认新增计时器不引入 flaky。
