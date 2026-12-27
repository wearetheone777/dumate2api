# P19 设计稿：9080 Anthropic 失败面封套 + traework lastErr 归因 + 一处流式误判（2026-12-25）

## 背景与边界

P18 结案时留下三条待办，本批做前两条并顺带修一处稳健性缺陷（第三条）。三个条目都只动「失败如何表达」，
不碰成功路径的字段、不改 9080 chat 的上游错误体原样透传口径（P13-2）、不改版本号/依赖锁/CI。

## 条目① 9080 /v1/messages 的失败面封套

### 判据（Anthropic 规范）

- 顶层必须是 type:"error"，且 error.type 是字符串——客户端（Claude Code / Anthropic SDK）按它决定是否退避重试：
  rate_limit_error / overloaded_error 重试，invalid_request_error 不重试。
- 需要机器可判的稳定 code（Anthropic 没有数字 code，用字符串）。
- 429/503 适用时带 Retry-After（上游给了才带，不自己编）。

### 探测方法

一个内进程桩上游（127.0.0.1，只改 status/body/headers）+ start-gateway 起的真 9080，逐面发请求记录
「当前形状」。不注入 DUMATE_DIRECT_FAIL_INJECT，也不打真实上游。

### 探测结果（修复前 → 修复后）

| 面 | 修复前 | 修复后 | 归属 |
|---|---|---|---|
| 非法 JSON | 400 type:error/invalid_request_error | 不变（已对） | 保留 |
| messages 非数组 | 400 invalid_request_error | 不变（已对） | 保留 |
| 坏 Key | 401 authentication_error + code unknown_key | 不变（已对） | 保留 |
| 未知通道 | 400 invalid_request_error | 不变（已对） | 保留 |
| 通道不可用 | 503 api_error，**无 code** | 503 api_error + code channel_unavailable | 修 |
| 路由组全不可用 | 503 api_error，**无 code** | 503 api_error + code route_group_unavailable | 修 |
| 图片超限 413 | **OpenAI 形状**（无 type:error） | 413 type:error/invalid_request_error + code image_too_large + images 明细 | 修 |
| 上游 401 | 401 authentication_error + code upstream_error | 401 authentication_error + code **auth_error** | 修 |
| 上游 403 | 403 permission_error + code upstream_error | 403 permission_error + code **auth_error** | 修 |
| 上游 429 | 429 rate_limit_error + rate_limit_exceeded + Retry-After | 不变（已对） | 保留 |
| 上游 5xx | 500 api_error + upstream_error | 不变（已对） | 保留 |
| 上游非 JSON | 502 api_error + upstream_error | 不变（已对） | 保留 |
| 上游 200 空对象 | **200 + content:[] 合法空消息**（误判成功） | 502 api_error + upstream_error + missing required fields | 修 |
| 上游 200 只有元数据 | **200 伪成功** | 同上 | 修 |
| 上游连接重置 | 502 api_error，**无 code** | 502 api_error + code upstream_unavailable | 修 |
| 请求体超 413 | 413 type:error + Connection:close | 不变（已对，P15 已修） | 保留 |

### 修复过程中挖出的真缺陷（同一函数）

enforceImageBudget 的收尾写作 return sendJSON(...)。sendJSON 无返回值 → 函数返回 undefined →
调用方 if (enforceImageBudget(req, res, ...)) return; 判假 → 413 发出之后请求继续打到上游、写第二次响应。
在 /v1/messages 非流式路径上，第二次发送抛 ERR_HTTP_HEADERS_SENT，且发生在 collectAndFinish 回调里，
同函数 catch 再补发一次、再抛一次没人接 → **整个网关进程退出**（探针实测：超限图片请求后下一条请求 ECONNRESET，
子进程 exit 1）。这不是「形状不对」，是可用性缺陷，所以与封套一起修（同一处收尾）。

## 条目② traework lastErr 归因

### 问题

send() 末尾 if (lastErr) throw lastErr。凭证失效类错误（换票被拒 refreshRejected / 上游 401 / 带凭证文案的 403）
**没有 statusCode**，respondDirectError 按 502 兜底，封套 code 恒为 upstream_error；真 5xx 也是同一个 code。
于是「这个号要重新登录」与「上游抖一下」在客户端看来是同一个信号。

### 判据

- 鉴权类：refreshRejected === true，或 statusCode 401，或 statusCode 403 且文案有凭证/授权/重登证据（isAuthReject）。
- 非鉴权类：429 / 5xx / 超时 / 0 一律不算（换号重试有效，必须保留可重试语义）。
- 403 刻意窄：裸 403 更常见是限流/风控。

### 出口

- 鉴权类 → statusCode 401 + code auth_error + 文案「需重新登录」；
- 其余 → 原样上抛（状态码不改），由 respondDirectError 成协议封套。

## 条目③ 流式 /v1/messages 的误判成功

### 问题（探针实测）

上游 SSE 里发一帧 data: {"error":{"code":429,...}} 或干脆零字节收尾时，9080 回的是 200 + message_start
+ 一个空 text 块 + message_stop——与「模型确实没说话」逐字节同形。客户端把它当合法空回合、不重试；埋点记成功。

### 判据

- sawFrame：见过任何内容载体帧（choices 数组，含空数组 / usage 帧）；
- streamErr：上游在流里明说的错误；
- 只有「一个块都没发出去」（nothingSent）时，才把这两种情况转成 Anthropic SSE 的 error 事件；
- 已经吐过 block / 正文 / 工具调用 → 维持原收尾（收不回去，半截正文 + 错误更难查）。

## 刻意不做

- 不改 9080 chat 与 /v1/responses 的上游错误体原样透传（P13-2）；
- 不改 routeGroupErrorBody 的 OpenAI 分支（error.code 是历史契约里的数字 503，单测锁着）；
- 不给 OpenAI 401/403 改 error.type（只补 code，避免动 chat 侧已锁的形状）；
- 不改 Anthropic 流式的发头时机（message_start 仍立即发；用 SSE error 事件表达失败）。