# P18 设计稿：traework 软/硬冷却区分 / 直连 Google 流式不再 200 空体 / 一处稳健性缺陷

> 批次：P18（2026-12-25）｜分支 `feat/p18-20251225`｜工作树 `.worktrees/feat-p18-20251225`｜基线 develop `50278a6`｜全程离线

## 0. 范围与前提

P17 留下两条明确待办，本批一次做完，另按要求补一处稳健性缺陷（只一处）：

1. `traework` 选号失败把「短时软冷却（应该 429 + Retry-After 让客户端退避）」与
   「硬失效（禁用 / 熔断 / 在途满，应该 503 要人介入）」混成一个 503。
2. 直连通道 Google `:streamGenerateContent` 回 **200 + 空体**（成功与失败都分不清）。
3. `src/server.js` / `src/web-gateway.js` / `src/keys.js` / 路由层（`src/upstream-router.js`，
   仓库里没有 `src/router.js`）/ `src/fallback-web.js` 里仍会**误判成功**的一处真实缺陷。

已定口径不动：9080 chat 的上游失败体原样透传（P13-2）；不发版、不 push、不打 tag、不改版本与依赖锁、不改 CI。

## 1. 探针证据（2026-12-25，9080 子进程，离线，无 `DUMATE_DIRECT_FAIL_INJECT`）

| # | 场景 | 改前实测 |
|---|---|---|
| A1 | `traework/` 全软冷却 + `/v1beta/models/traework%2Fglm-5.2:streamGenerateContent` | **200 / text/event-stream / 0 字节** |
| A2 | 同 A1 的 `:generateContent`（非流式） | 503 / google 封套 / `UNAVAILABLE` |
| A3 | 同 A1 的 `/v1/chat/completions` stream | 503 / `api_error` |
| B1 | 搭子上游回 200 `{}` + `/v1beta/models/model-text:generateContent` | **200 + 合成空候选**（`parts:[{text:""}]`、`finishReason:'STOP'`、usage 全 0） |
| B2 | 同 B1 的 `:streamGenerateContent` | 200 + 只有一帧合成 `finishReason:'STOP'`、无内容 |
| B3 | 同 B1 的 `/v1/chat/completions` | 200 `{}`（**透传口径，刻意保留**） |

A1 就是待办① 里那条「200 空体」：不是端点没接线（`translateStreamToGoogle` 在
`handleDirectChannel` 里确实被调用），而是**发头时机**——翻译器一进来就
`safeWriteHead(200)`，provider 在首帧前失败时头已发出、Google 翻译器的错误路径只是
`safeEnd()`（Google SSE 没有 `event: error`），于是客户端拿到 200 + 0 字节。
同一条件下 OpenAI 路径是 503，正是因为它把发头推迟到首帧（`writeSSEHead`）。

## 2. 条目①：traework 软冷却 / 硬失效分档

**改前**：`src/traework/index.js` 选号循环结束后 `pickCandidate === null` 一律

```js
const err = new Error('traework 没有可用账号（全部处于冷却/禁用/在途满，可到管理端账号池复活）');
err.statusCode = 503;
```

软冷却（上游限流 30s）与真失效（禁用/熔断/在途满）在客户端眼里完全一样 → 客户端对 503
直接放弃，30 秒后本来能过也过不去。

**口径（与 qoder / workbuddy 已确立的一致）**：

- `channelPool.availability(CHANNEL, usable, { model, key })` 给 `softOnly && nextInMs > 0`
  → **429** + `throttled` + `retryAfterMs`，文案说明「N 秒后可重试」，由
  `protocol-error` 落 `Retry-After` 与 `rate_limit_exceeded`/`RESOURCE_EXHAUSTED`；
- 其余（禁用 / 熔断 / 在途满 / 暂停）→ **503**，文案保持「全部处于冷却/禁用/在途满」。

**不动**的两处：`lastErr`（真选中账号后失败，状态码由失败本身决定）与
`allUsable` 为空那条（真没账号，503 + 引导登录文案）。

## 3. 条目②：直连 Google `:streamGenerateContent` 不再回 200 空体

**选择 (a)：保留转发 + 转流，补齐缺失的收尾。** 理由：

- 转发与 SSE 翻译**已经实现**且可用：搭子链路 `:streamGenerateContent` 实测 545 字节、
  多帧 `candidates`（B 组同批探针）；`handleDirectChannel` 对 `kind:'google'` 也
  调了同一个翻译器。选 (b)（501/400）会把真实可用的流式路径一起打死，是退步。
- 真正缺的是两个点：**首帧前就失败时头已发出**、**上游一帧都没给时被当成成功**。
  两处都在 Google 翻译器/直连流式收尾这一层，改动小、可离线测。

**改法**：

1. `src/google.js` `translateStreamToGoogle`：**延迟发头**到第一帧（`send()` 内首次写头）；
   `end` 时若零帧 → 回 **502 + Google 封套**（`UPSTREAM_ERROR`/`UNAVAILABLE`）而不是
   `200 + 空`；`error` 时零帧同理。有帧时行为完全不变（HTTP 200 SSE + 终结帧 + `onDone(200)`）。
2. `src/server.js` `handleDirectChannel` 流式分支的首帧前失败：改用
   `directErrorResponse(req, status, message, retryAfterMs)`（P16 已建的唯一实现），
   让 Google 路径拿到数字 `code` + `status`、Anthropic 路径拿到 `type:'error'`，
   而不是统一的 OpenAI `api_error` 手写体。

改后 A1 的期望：**429 + `Retry-After` + Google 封套**（全软冷却，与 A2 同源同档）。

## 4. 条目③：搭子链路 Google 非流式「上游 200 但一个载体字段都没有」= 误判成功

P17 条目③ 只把 `web-pool` 那条链路（9084 三个 handler + `fallback-web` 非流式成功分支）
接上了 `src/upstream-shape.js`。**搭子/桌面链路（`forwardWithFallback` → 真上游）漏了**：
B1 实测上游回 `{}` 时，网关把它翻成一个 200、`finishReason:'STOP'`、正文为空的候选，
埋点记 200 成功——与 P17 修掉的缺陷同类，只是链路不同。

**改法（只一处）**：`handleGoogleGenerateContent` 非流式成功分支在 `JSON.parse` 之后、
翻译之前插一条 `upstreamShape.usable(openaiResp)` 判据；不通过 → 502 +
`upstreamErrorBody(req, req.url, 502, 'Upstream response missing required fields')`
（与 9084 文案同源，便于排障时两端对照）。

**刻意不动的相邻项**（记入遗留，不在本批）：

- 搭子 `/v1/chat/completions` 与 `/v1/messages` 非流式的 `{}`：P13-2 已定「上游失败/异常体
  原样透传」的口径范围，本批不扩大改动面；
- 搭子 Google **流式** 零帧：由条目②的「零帧 → 502」同一个出口覆盖，不另立条目。

## 5. 验收口径

- 条目①：软冷却（`cooldown.kind='soft'`）→ 429 + 正整数 `Retry-After`；硬冷却
  （`kind='hard'`）→ 503 且**不编** `Retry-After`；三协议同判。
- 条目②：直连 Google 流式在首帧前失败 → 非 200 空体，Google 封套带数字 `code`；
  有帧时仍 200 + 非空 SSE；搭子链路流式回归不变。
- 条目③：搭子上游 `{}` → 502 + `upstream_error`/`UNAVAILABLE`；正常 `choices` 不误伤。
- 全量：`node test/run-all.js` 连续三次全绿；`verify-release-hygiene` 全绿；
  契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 均 138/138；新增/改动测试压测 ≥10 次 100%。
