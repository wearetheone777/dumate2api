# P21 设计稿：1xx 保活推广、中断埋点口径、key-quota 丢计数

- 日期：2026-12-25
- 批次：P21（迭代批次十四）
- 基线：develop `08dd10e`（P9–P20 已合回）
- 分支：`feat/p21-20251225`（工作树 `.worktrees/feat-p21-20251225`）

## 0. 范围

三个条目，做完即收工：

1. 把 P20 的「首帧前是否可以补 1xx」判据推广到其它可能长时间静默的通路，能补的补上并配测试，不能补的写明原因。
2. 客户端主动中断后的埋点口径：先只读盘点，再给出建议口径并实现。
3. 在 `src/server.js` / `src/web-gateway.js` / `src/keys.js` / `src/upstream-router.js` / `src/key-quota.js` 里修**一处**真实缺陷（误判成功/失败、结构不稳、丢计数）。

不重做 P20 已完成的：并行 flaky 大轮次证伪、直连 Google 的 102 保活、网页回落流式零字节 502。

## 1. 判据（沿用 P20，三条同时成立才补）

1. **首帧前（或最终响应头发出前）连接上确实没有任何字节**；
2. **客户端/中间代理会因此超时**（该通路的上游等待与客户端空闲超时同量级或更长）；
3. **补 1xx 不打掉「失败仍能回正经 4xx/5xx」**——即最终响应头还没发，零字节收尾仍可写 502 封套。

第 3 条是本批最容易被忽略的一条：`: ping` 是 SSE 注释，属于响应体，必须先发 200 才能写；一旦发了 200，上游随后给不出东西就只能回「200 + 0 字节」。**1xx（102 Processing）是协议层唯一合法的「最终状态码之前往连接上喂字节」手段**，它不提交状态码（Node 的 `writeProcessing()` 之后 `headersSent` 仍为 false）。

## 2. 条目①：逐通路结论

以实际代码为准（`src/dumate.js` 并不存在，实际是 `dumate-web*.js`，见 §2.5）。

| # | 通路 | 首帧前有字节？ | 能否补 102 | 结论 |
|---|------|----------------|-----------|------|
| 1 | `src/google.js` `translateStreamToGoogle`（直连 Google、以及 server.js 里 kind=google 的分发都复用同一翻译器） | 否（P18 把头发头推迟到上游第一字节） | 能 | **P20 已补**（`DUMATE_GOOGLE_KEEPALIVE_MS`），本批不动 |
| 2 | `src/server.js` `forwardWithFallback` 的**网页回落等待期**（搭子主力通道，四协议入口共用） | **否**：`ready.then(() => { callback(emitter); flush(); })` 之前一个字节都不写，池首字节（长思考 + 多账号轮换）实测可达数十秒；池的 `streamIdleMs` 也是这个量级 | **能**（头未发，`ready` 之后失败仍按 4xx/5xx 封套） | **本批补**（§3） |
| 3 | `src/web-gateway.js`（9084，OpenAI / Anthropic / Google 三入口） | **否**：`pool.callWithFailover` 是**整包缓冲**式上游（timeout 300000 / 600000），头在上游返回**之后**才发——首帧前静默等于整个上游时长 | **能**（同上） | **本批补**（§3，仅 `stream:true` 请求） |
| 4 | `src/traework/index.js` | provider **不碰 res**，只回调 `onChunk`；响应头所有权在 `server.js` 分发层 | 不能在 provider 层补（没有 res 所有权） | **不改**；其分发层三种 kind 见 #5/#6 |
| 5 | `server.js` 直连 kind=**openai** | 5s 后 `DUMATE_PING_QUIET_MS` 到期即 `writeSSEHead()` 并发 `: ping`（P16/P17 落地） | 已有保护，静默窗口 ≤5s | **不改** |
| 6 | `server.js` kind=**anthropic** / **responses**（翻译器一进来就写头 + 立刻发首事件） | 是：`message_start` / `response.created` 在 t≈0 就写出去 | **不能**：1xx 只在最终头之前合法，头已提交 | **不改**（理由见下） |
| 7 | `src/web-pool.js` | 纯上游适配层（`onChunk` 回调 / `callWithFailover` 返回 JSON），**不写 res** | 不由它决定 | **不改**（职责不在这一层） |
| 8 | `src/fallback-web.js` `callWebPool` | 伪上游响应（`emitter`），由 #2 的调用点决定何时写头 | 头在调用点写 | 在 #2 的调用点补，本文件不改行为 |

### 2.1 为什么不给 #6 补

`translateStreamToAnthropic` 用 `makeSSEWriter`，`sendEvent('message_start', …)` 是第一次写 → 头当场发出；`translateStreamToResponses` 更直接，函数第一行就是 `res.writeHead(200, …)`。这两条通路的设计取舍是「**先给客户端一个结构化的开头，宁可后面用流内 error 事件说明失败**」，而不是「推迟发头换 4xx」。要改就得动整个状态机（头一发出，再补 1xx 是协议违规），收益（首字节后到首内容帧之间的静默）远小于风险。**不为统一而改已经正确的通路。**

### 2.2 为什么 #5 也不用改

已经是「5s 静默 → 发头 + `: ping`」，客户端最多 5s 无字节，远小于任何客户端/代理的空闲超时门限（实测最紧的是 30s）。改成 102 只是把 200 推迟，会让「5s 后上游报 403」从「发头后的流内错误帧」退回成 4xx——但代价是这 5s 内客户端拿不到头，Codex 这类客户端在长思考场景本来就被 5s 规则托住。既已正确，不动。

### 2.3 修法（#2 与 #3）

新增 `src/sse-write.js` 的 `startInfoKeepalive(res, opts)`：按 `DUMATE_INFO_KEEPALIVE_MS`（默认 5000）周期性 `safeInfo(res, 102)`，命中任一条件即自停：

- `res.headersSent`（最终头已发，1xx 不再合法）；
- `res.writableEnded` / `destroyed`（连接已收）；
- `safeInfo` 返回 false（HTTP/1.0 不许 1xx、`writeProcessing` 不存在）。

调用点：

- `server.js` `useWebFallback`：拿到 `ready` 之前起表，`ready.then` 里先 `stop()` 再 `callback(emitter)`。只对 `parsedBody.stream === true` 起（非流式客户端不解 1xx 的兼容性不值得赌）。
- `web-gateway.js` 请求入口：对「POST 模型端点 + 请求体声明 stream」起表，最终头发出后自停。

为什么**只对流式**起：102 是合法 no-op，但 Python `http.client` 系的 1xx 处理历史上不稳（部分版本把 102 当最终响应读头）；SSE 客户端本来就按事件流解析，风险面最小。这条是刻意的范围收缩，写在这里以免下一批「为统一」把它放开。

## 3. 条目②：中断埋点口径

### 3.1 现状盘点（只读）

- **写在哪一层**：`src/server.js` 的 `logRequest()`（9080，四协议入口 + 搭子/直连共用）与 `src/web-gateway.js` 的 `logRequest()`（9084）。两者都靠 `res._logged` 去重，一次请求只落一行；落到 `reqlog.record()` → `data/requests.jsonl`。
- **被中断时记成什么**：**记成成功（200）**。理由链条：中断时没有任何代码路径去写埋点，流式翻译器继续读上游，上游 `end` 时走 `done(usage, 200)` → `logRequest(..., 200, usage)`。所以「客户端早退了」这件事在日志里**不可见**，而且 token 用量照上游 usage 记全（这部分是真实的，见 3.3）。
- 顺带确认：`src/server.js` 全仓没有 `res.on('close')`；只有 `src/web-pool.js` 对**上游请求**挂 `aborted`（那是 undici 的出站，不是客户端）。
- 统计侧现口径（`src/admin/routes/reqlogs.js`）：`type=ok` ⇔ `status 200–399`；`type=err` ⇔ `status ≥ 400 || status === 0`；会话聚合 `failed` 同判据。**所以只要把中断改成 ≥400，它立刻被算进失败率。**

### 3.2 三种口径及其影响

| 口径 | 统计影响 | 计费影响 | 判断 |
|------|----------|----------|------|
| A. 中断算成功（现状） | 成功率虚高；「为什么这条 30s 的请求成功了但用户说没收到」无解 | 按上游 usage 记（真实消耗） | 现状缺信息，不建议保留 |
| B. 算**客户端取消**单列（`status 499` + `error=client_cancelled`） | 不进 ok、也不进 err；会话聚合单列 `cancelled` | 同上，照上游 usage 记全 | **建议采用** |
| C. 算失败（4xx/5xx） | 失败率被客户端行为污染：用户按 Esc 就把网关「成功率」拉低，告警会误报 | 同上 | 不建议 |

### 3.3 建议口径与理由

**采用 B（499 单列）。** 三条理由：

1. **归因正确**：客户端主动断开是调用方的决定，不是网关失败，也不是成功；把它塞进任何一边都会让「成功率/失败率」这两个数字失去解释力。
2. **与计费解耦**：上游确实产生了 token（cancel 前已生成的内容上游照样计费），所以用量照 `usage` 记全，只有**成败口径**被单列——这正是「不算成功也不算失败、但照样算钱」的业务事实。
3. **可落地且不破坏既有查询**：499 是 nginx 事实标准（client closed request），`requests.jsonl` 结构不变（只多一个 `error` 值），`type=all` 仍能看到这些行。

实现方式（最小面）：入口处挂一次 `res.once('close')` 置 `req._clientGone`；两个 `logRequest` 在写行前把「已中断且原判据 <400」的状态改写成 `499` 并补 `error: 'client_cancelled'`；`reqlogs` 的 ok/err 判据把 499 摘出来单列（`type=cancel`），会话聚合加 `cancelled` 计数。

## 4. 条目③：`key-quota.addTokens` 不排落盘（丢计数）

**缺陷**：`check()` 累加请求数后会 `dirty = true; scheduleFlush()`，而 `addTokens()`（响应后由 `reqlog.record` 挂钩调用）只写内存 `state.buckets` 与 `pending`，**既不置 dirty 也不排 5s 防抖落盘**。后果：进程空闲/重启前最后一批 token 永远不落盘（`boot.js` 只 flush `usage-agg`，没有 key-quota 的退出 flush）；只有「下一条请求调 `check`」才会顺带把它们写出去。

**口径**：token 计量是「只计不判」，但**记账必须落盘**——否则 `/v1/usage` 自查与每日 token 配额都会少算，且跨进程（9080/9084 共用 `key-quota.json`）读到的是旧值。

**修法**：`addTokens` 末尾补 `dirty = true; scheduleFlush();`（与 `check` 同一套落盘路径）；`FLUSH_MS` 允许用 `DUMATE_KEY_QUOTA_FLUSH_MS` 覆盖以便测试（非法值回落 5000，禁止 NaN 取消防抖）。

**回归**：只调 `addTokens`（不调 `check`）→ 等超过防抖间隔 → 磁盘文件必须出现该 key 的 tokens。

## 5. 查证但不成立

- `src/dumate.js`：**不存在**。实际文件是 `dumate-web.js` / `dumate-web-api.js` 等，均不写 res（上游客户端），归入 #7 同一类。
- 9084 的 OpenAI / Anthropic 失败分支 `sendJSON(res, out.status, …)` 是否会以 `status 0` 抛 `ERR_HTTP_INVALID_STATUS_CODE`：**不会**，`protocol-error.upstreamErrorBody` 里 `Number(status) || 502` 已归一。P17 在 Google 分支加的显式守卫是防御性的，不算缺陷。
- `translateStreamToAnthropic` / `translateStreamToResponses` 首帧前静默：结构上可行（§2.1），但**不是缺陷**，本批不改。

## 6. 不改的东西

- 不动 `src/google.js` 的保活实现（P20 已正确）；
- 不动 P16/P17 的 5s 发头规则；
- 不动 `fallback-web` 的零字节 502 判据（P20）；
- 不动版本号、依赖锁、CI；不 push、不发版、不打 tag。
