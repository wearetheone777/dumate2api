# P16 设计稿：直连通道错误封套 + 两端口封套一致性 + 一处稳健性缺陷

> 批次：P16（2026-12-25）｜分支 `feat/p16-20251225`｜基线 develop `b61c61d`｜全程离线

## 0. 范围与前提

P15 明确留下一条未闭环：`src/server.js` 的 `respondDirectError` 对 Anthropic / Google 路径
仍返回 OpenAI 形状的错误体，当时因为「直连通道失败注入无法离线确定性复现」没有硬凑。
本批把它做掉，并顺带核对两端口（9080 / 9084）上游失败封套的一致性，再修一处稳健性缺陷。

只有三个条目，做完即收工。已定口径不动：9080 chat 通道的上游失败体**刻意原样透传**。

## 1. 条目①：直连通道失败要按请求协议选封套

### 现状（读码 + 待复现）

`src/server.js:621` 的 `respondDirectError`：

```js
return sendJSON(res, status, { error: { message, type: 'api_error' } }, extra);
```

四条直连通道（`qianfan/`、`qwenwork/`、`traework/`、`qoder/`、`workbuddy/`）共用这一个收尾。
它不看 `req.url`，也不带稳定 `code`：

| 入口 | 期望形状 | 现状 |
|---|---|---|
| `/v1/messages`（Anthropic） | `{type:'error',error:{type,message,code}}` | OpenAI 形状，**错** |
| `/v1beta/...`（Google） | `{error:{code:数字,status,message}}` | OpenAI 形状，**错** |
| `/v1/chat/completions` | `{error:{message,type,code}}` | 缺 `code` |

### 设计

1. 新增 `src/direct-error.js`，把「封套选择」与「安全发送」抽成纯逻辑：
   - `directErrorResponse(req, status, message, retryAfterMs)`：委托 `protocol-error.upstreamErrorBody`
     （与 9080/9084 其它上游失败出口**同一份**），`Retry-After` 交给 `retryAfterHeaders`。
   - `safeSendErrorJSON(res, out, sendJSONImpl)`：`headersSent | writableEnded` 时不再 `writeHead`
     （见条目③），否则走 `sendJSONImpl`。
2. `server.js` 的 `respondDirectError` 改成薄壳：`logRequest` 之后调用上面两个函数。
3. **仅测试可用的失败注入**：新增 `src/direct-fail-inject.js`，读环境变量
   `DUMATE_DIRECT_FAIL_INJECT`（JSON：`{match,status,message,retryAfterMs}`）。
   未设置时函数直接返回，生产路径零分支开销外的行为变化。
   调用点放在 `handleDirectChannel` 的 `try {` 内第一行（`src/server.js:360` 之后），
   这样抛出的错会走**既有的捕获接缝**（`ctx.captureError` → `dispatchDirect` → `respondDirectError`），
   不新增第二条错误通路。

### 为什么不用「真的把 provider 打挂」

直连通道的失败点分散在 5 个 provider 内部（wasm 缺失、账号冷却、COSY 签名、OAuth 过期…），
每一个都要真凭证或真二进制。注入钩子只替换「分发后第一次失败」这一个事实，
被测的是收尾逻辑本身——这正是 P15 说的「失败注入」缺口。

## 2. 条目②：9080 与 9084 上游失败封套一致性

### 核对表（读码结论，待测试固定）

| 失败类 | 9080 OpenAI(chat) | 9080 Anthropic | 9080 Google | 9084 三协议 |
|---|---|---|---|---|
| 上游 429 | 原样透传（**刻意，不动**） | `upstream_error` 封套 + code | Google 封套（数字 code + status） | 同左 |
| 上游 5xx | 原样透传（**刻意**） | `upstream_error` | Google 封套 | 同左 |
| 上游 200 非 JSON | 手写 502 **无 code** ← 不一致 | 手写 502 **无 code** ← 不一致 | 手写 502 `status:'INTERNAL'` ← 不一致 | `upstream_error` / `UNAVAILABLE` |
| 上游响应超限 | `sendUpstreamTooLarge`（502，无 code） | 同 | 同 | 同 |

**不一致三处**（都在 9080 的非流式解析失败分支）：

1. `handleOpenAIChat` / `handleOpenAIResponses` 的 `parse error` 分支 → 手写 `{error:{message,type:'api_error'}}`，
   没有稳定 `code`；9084 同场景是 `code:'upstream_error'`。
2. `handleAnthropicMessages` 的 parse error 分支 → 同上（且 Anthropic 形状缺 `code`）。
3. `handleGoogleGenerateContent` 的 parse error 分支 → `status:'INTERNAL'`；9084 是 `googleErrorBody(502)` 的 `UNAVAILABLE`。
   `INTERNAL` 对 Gemini SDK 意味着「不要重试」，而「上游返回了 HTML 拦截页」恰恰是暂时性的。

### 设计

三处统一改调 `upstreamErrorBody(req, url, 502, 'Upstream returned invalid JSON')`，
与 9084 的 `sendUpstreamInvalidJson` 逐字节同形（message 也统一）。
9080 Google 的上游 4xx/5xx 手写体也改调 `upstreamErrorBody`（形状不变，只是收口）。
**不改** 9080 chat 的 4xx/5xx 透传分支。

### 测试

- `test/unit/p16-upstream-envelope-parity.test.js`：
  - 纯函数矩阵：`upstreamErrorBody` × 3 协议 × [429,500,502,504] 的 `code`/`type`/`status`/`Retry-After`。
  - 源码守卫：`server.js` / `web-gateway.js` 里 `parse_error` 与上游失败出口不得再手写 OpenAI 形状。
- 条目①的集成测试同时作为 9080 × 3 协议的真实 HTTP 证据。

## 3. 条目③：`sendJSON` 在已发头时抛错（`server.js`）

### 证据（读码）

`src/server.js:1009`：

```js
function sendJSON(res, statusCode, data, extraHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {...});   // headersSent 后抛 ERR_HTTP_HEADERS_SENT
  res.end(body);
}
```

而 `dispatchDirect` 的注释（`src/server.js:704`）写着：

> 已经吐过东西：不能换，按普通失败收尾（这时响应通常已经写完，
> respondDirectError 里的 sendJSON 会因为 headersSent 抛错——由它内部吞）

**「由它内部吞」并不成立**。`sendJSON` 没有任何 try/catch，`respondDirectError` 也没有。
后果：直连通道在已发头后失败（流式翻译器已 `writeHead(200)`、或非流式已写响应）时，
`dispatchDirect` 的 `return respondDirectError(...)` 抛出 `ERR_HTTP_HEADERS_SENT`，
异常逃出 async 链——轻则 unhandledRejection 打日志，重则进程退出。

### 设计

`src/direct-error.js` 的 `safeSendErrorJSON` 做唯一收口：
已发头 → 只做 `end()`（若未结束），不写状态码、不写 body；未发头 → 正常 `sendJSON`。
`respondDirectError` 改用它。

## 4. 验收

- 条目①：`test/p16-direct-inject.test.js` 先红（anthropic/google 断言失败）后绿。
- 条目②：`test/unit/p16-upstream-envelope-parity.test.js` 先红（源码守卫抓到 3 处手写体）后绿。
- 条目③：`test/unit/p16-direct-error.test.js` 的 headersSent 用例先红（抛 ERR_HTTP_HEADERS_SENT）后绿。
- `node test/run-all.js` 连跑三次全绿；`node test/verify-release-hygiene.js` 全绿；
  `test/contract-matrix.test.js` 默认与 `CONTRACT_MATRIX_STRICT=1` 均 138/138（本批不补矩阵格）。
