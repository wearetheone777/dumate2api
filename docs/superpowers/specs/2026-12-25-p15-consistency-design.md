# P15 设计稿：413 关闭交接 / 测试端端口竞争与额度隔离 / 9084 上游非 JSON 误判成功

- 日期：2026-12-25
- 批次：迭代批次八（P15）
- 基分支：develop 51f71f3（P14 已合回）
- 工作树：.worktrees/feat-p15-20251225（分支 feat/p15-20251225）

## 0. 选题来源

P14 留下的三条线索，本批逐条查证后处置：

| 条目 | 线索 | 处置 |
|---|---|---|
| P15-1 | 顶层/并行矩阵仍有 1/138 格 `[9080 × openai × body-too-large-413]` 得 ECONNRESET | 定位到 9080 多个 `sendBodyTooLarge(res)` 漏传 req → 修 |
| P15-2 | 9084 三协议 quota-exceeded-429 并行时变 400「今日请求数 2/1」；P14 假设额度落盘不在 `DUMATE_ADMIN_DATA` 下 | **假设不成立**：落盘就在 DUMATE_ADMIN_DATA 下；真因是测试端 `freePort()` 端口竞争 → 修测试端（helper + 矩阵） |
| P15-3 | server.js / web-gateway.js / keys.js 里一处稳健性缺陷 | 9084 三个协议 handler 把「上游 200 但响应体非 JSON 对象」当成功空回答 → 改 502 统一封套 |

## 1. P15-1：413 响应写出后的连接关闭交接

### 复现证据（先红）

- 4 路并发跑 `node --test test/contract-matrix.test.js`（12 次里 1 次红）：失败格
  `[9080 × openai × body-too-large-413]`，断言原文 `openai/413: HTTP 状态码（body=read ECONNRESET）`，该格 20ms 左右就失败（不是等待窗口耗尽）。
- 新增并发压测（旧源码）：9080 `/v1/chat/completions` 24 路并发 1.1MB → 1 个 `read ECONNRESET`（大 payload 未被服务端等完就关连接）。

### 根因（不是 P14 猜的客户端 http client 竞态）

`src/server.js` 的 `sendBodyTooLarge(res, req, path)` 在 P14-2 只改了函数体，但 9080 的
**12 个调用点**（`handleOpenAIChat`、`handleOpenAIResponses`、生图/视频/TTS/搜索/语音/上传等）
仍写成 `sendBodyTooLarge(res)`——`req` 是 `undefined` 时
`waitForTooLargeDrain(undefined)` 立即 resolve，等于完全跳过排空等待，直接
`413 + Connection: close` 并关连接。客户端仍在推剩余字节时服务端关闭 socket，内核
发 RST 把 413 吞掉 → 客户端只看到 ECONNRESET。9084 调用点传了 req，因此只有 9080 的
OpenAI 格偶发红。另有 `handleGoogleEmbedContent` 的 413 分支直接 `sendGoogleError(413)`，
既不等排空也不带 `Connection: close`。

### 设计

1. `sendBodyTooLarge` 双保险：调用方全部显式传 `req`；函数内 `if (!req && res.req) req = res.req`、
   `if (!path && req.url) path = req.url.split('?')[0]`，将来再漏传也不会退化成不等待。
2. 9080 全部 12 处调用点改传 `req`（路径由 req.url 自动判定协议封套）；Google embed 413
   改走 `sendBodyTooLarge(res, req, isBatch ? '/v1beta:batchEmbedContents' : '/v1beta:embedContent')`。
3. `src/body-limit.js` 的 `readBody` 与 `server.js` 的 `readBodyBuffer`：后台排空计时器
   在请求 `end/error/aborted` 收尾时 `clearTimeout`（旧实现 `finish(null)` 在挂计时器之前
   resolve，计时器永远清不掉，5s 后还会对已收尾请求 `destroy`）。

### 不变量（测试锁）

- 源码守卫：`src/server.js` / `src/web-gateway.js` 不存在裸 `sendBodyTooLarge(res)`。
- 慢尾巴 2MB（首片越过上限、余下 8 片 ×40ms）：9080 OpenAI chat 必须等请求体走完才回 413
  （响应时间 ≥ 客户端发完时间），且带 `Connection: close`。
- 24 路并发 1.1MB：全部 413 + `Connection: close`，0 个 ECONNRESET。
- 契约矩阵并发压测：4 路并发 × 3 批 = 12 次运行，413 格 72/72 通过、0 失败。

## 2. P15-2：9084 每日额度落盘与并行串台

### 查证结论（P14 假设不成立）

- `src/key-quota.js`：`const DATA_DIR = process.env.DUMATE_ADMIN_DATA || ...`，
  `const FILE = path.join(DATA_DIR, 'key-quota.json')`——**就在 DUMATE_ADMIN_DATA 下**；
  进程内内存 buckets 为判额权威，5s 防抖 + `filelock` 锁内「读盘 + 本进程 pending 增量合并 +
  pid 唯一 tmp 原子替换」落盘；`check()` 请求前 self/family 各 +1，用 `evaluate()` 的
  `used >= limit` 判据（消息里显示的是自增前的数 `b.requests - 1`）。
- 两个独立 9084 子进程（各自 DUMATE_ADMIN_DATA、同 keys.json / daily_limit=1）探针：
  各自第二发都是「今日请求数 1/1」，**互不影响**；`key-quota.FILE` 各自等于
  `<自己 DUMATE_ADMIN_DATA>/key-quota.json`。

### 真因：测试端 freePort() 端口竞争

- 8 路并发调用 `freePort()`（listen(0) 拿端口再 close）：3200 次分配里 **833 次端口重复**
  （Linux 关掉后立刻复用临时端口）。
- 定向探针：诱饵/先起 9084 占住端口后，后起 9084 子进程 `EADDRINUSE` 退出（exitCode=1），
  但旧 `waitUp` 只看 `/health` 状态码 200——命中的是**先起进程**的网关；B 的请求全部落到 A 上。
  探针复现原文：A 先发两发后，B 的「第一发」返回
  `429 {"error":{"message":"Daily quota exceeded: 今日请求数 2/1 已达上限",...}}`——
  正是 P14 记录的症状（assertEnvelope 报 `openai/400: HTTP 状态码（body=...2/1...）`）。
- 因此这是测试夹具缺陷，**修测试端，不改服务端计数语义**。

### 设计（只改测试端）

- 新增 `test/helpers/start-gateway.js`：
  - `freePort()` 从 20000–59999 随机取候选并试绑（避开内核复用习惯）；
  - `startGateway({script, role, makeEnv, freePort?, attempts?, timeoutMs?})`：轮询 /health 时
    同时看子进程 `exitCode` 与 `role === gateway|web-gateway`；探到健康后再等 600ms settle
    窗口复核子进程仍存活（确认应答的是自己 spawn 的那个）；失败/提前退出 kill 后换端口重试（默认 4 次）。
- `test/contract-matrix.test.js` 的 `startEntry` 改用该 helper（去掉旧 waitUp / 本地 freePort）。

### 不变量（测试锁）

- `key-quota.FILE` 指向 `DUMATE_ADMIN_DATA/key-quota.json`（子进程实测）。
- 端口被同 role 网关占住时，`startGateway` 必发现子进程 EADDRINUSE 退出并重试成功（attempts ≥ 2，最终端口不是诱饵）。
- 两个并发 9084 各自 DUMATE_ADMIN_DATA：额度各算各的，两发都是 1/1，不出现 2/1。

## 3. P15-3：9084 上游 200 但响应体非 JSON 对象 → 误判成功

### 现状/根因

`src/web-gateway.js` 三个协议 handler 在 `pool.callWithFailover` 返回 `ok:true` 后直接用
`r.json`：`sendJSON(res, 200, r.json)`（OpenAI，json=null 时回 JSON 字面量 `null`）、
`openAIToAnthropic(r.json || {}, ...)`、`openAIToGoogle(r.json || {}, ...)` 与流式分支
`r.json || {}`。web-pool 的 `ok` 只判 HTTP 2xx（JSON 解析失败时 `json:null, raw:原文`），
所以上游回 HTML 拦截页 / 空体 / 截断 JSON 都被译成「200 + 空回答」，客户端误判成功。
9080 非流式路径对 JSON.parse 失败回 502，口径不一致。

### 设计

- 新增 `hasUsableUpstreamJson(r)`（`r.json` 必须是 truthy 普通对象，排除 null / 数组 / 标量）与
  `sendUpstreamInvalidJson(req, res, url, r)`（走 `protocolError.upstreamErrorBody(req,url,502,
  'Upstream returned invalid JSON')` + `retryAfterHeaders`）。
- `handleOpenAIChat` / `handleAnthropicMessages` / `handleGoogleGenerate` 在 `!r.ok` 之后、
  成功分支之前插入校验：不合法则 `logRequest(..., 502, {error:'upstream_invalid_json'})` 并回 502 封套
  （OpenAI `api_error` + `upstream_error`；Anthropic `{type:'error',error:{...}}`；Google `{error:{code:502,status:'UNAVAILABLE'}}`）。

### 不变量（测试锁）

- 三协议（json=null / json=[]）→ 502 协议封套 + 稳定 code，绝不 200；
- 上游合法 JSON 仍走 200 成功路径（不误伤）。

## 4. 查证但不成立 / 未改

- **「9084 Key 每日额度落盘不在 DUMATE_ADMIN_DATA 下」**：不成立（见 §2；就是
  `DUMATE_ADMIN_DATA/key-quota.json`）。
- **「413 残留是客户端 http client 高负载竞态，服务端不改」**：不成立（是 9080 12 处
  `sendBodyTooLarge(res)` 漏传 req，已修；并发压测 12 次矩阵 72/72 413 格全过）。
- **9080 OpenAI/Responses 上游失败未走 protocol-error 封套**：P13-2 明确记录 chat 上游失败
  「原样透传上游错误体 + Retry-After」为既有 pass-through 契约，不改；Responses/Anthropic 已走
  `upstreamErrorBody`。`respondDirectError` 的协议封套问题依赖直连通道真实失败注入，本轮未做
  离线确定性复现，不强行纳入。
