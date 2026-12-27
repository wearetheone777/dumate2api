# P13 批设计稿：网关契约一致 + 错误/限流语义统一 + 临期快照账本一致性（2026-12-25）

## 背景与范围

P12 修掉契约矩阵里 P10 暴露的 4 格不一致与速率缓存无锁 RMW。本批继续往下查三类问题：
网关与文档/上游契约一致性、同一类失败在不同入口的错误与限流语义、账本与计费（到期）在并发与缓存失效下的正确性。
全程离线、不打真实上游；只提交本地，不 push、不发版、不打 tag、不改版本号/依赖锁。

工作树：`.worktrees/feat-p13-20251225`（分支 `feat/p13-20251225`，基线 develop HEAD `e1f3b85`）。

## 候选盘点（每项最多 3 个候选即定题）

### 条目一候选（网关/上游契约一致性）
1. `/v1/responses` 路由组 503 封套与 Chat/Anthropic 不一致（**归入条目二**，同属错误语义）。
2. `/v1/responses` 与 `/v1/chat/completions` 的请求字段映射：`max_output_tokens` vs `normalizeTokenFields`——Responses 规范本身只认 `max_output_tokens`，Chat 的 `max_completion_tokens` 别名是 Chat 协议特性，不算「声明支持却失效」；查证不成立。
3. **9084 缺 `GET /v1/usage`**：`README.md`「端点一览」把 `GET /v1/usage` 列在 LLM 协议入口，并声明 9084 同名 OpenAI/Anthropic/Google 端点同口径，只排除 Responses / 媒体 / 语音；9084 同样强制 Key 鉴权与每日额度（`keys.validate`），却对 `GET /v1/usage` 回 404。**定题**。

### 条目二候选（错误与限流语义统一）
1. 9080 key 无效/额度耗尽/暂停：9080 与 9084 共用 `gatewayErrorBody`，结构、状态码、`code`、`Retry-After` 已一致，无需改。
2. 9080 `/v1/responses` 路由组全不可用：P9-A 只改了 chat / Google / Anthropic 三处（`server.js:2426/2803/3060`），Responses 分支（`server.js:2941-2944`）仍把 503 标成客户端 `invalid_request_error`。**定题**。
3. 9084 上游失败封套：`callWithFailover` 已在 429 返回 `retryAfterMs`，但 9084 三个协议 handler 都没转成 `Retry-After`；OpenAI 路径 429 仍写死 `type: 'api_error'`（同端口 Anthropic 429 已是 `rate_limit_error`、Google 429 是 `RESOURCE_EXHAUSTED`）；OpenAI/Anthropic 上游失败都没有稳定 `code`。9080 Anthropic / Responses 上游失败也缺稳定 `code`。**定题**。

### 条目三候选（账本与计费一致性）
1. `dumate-billing.saveRateEntry`：P12-A 已加 filelock + 唯一 tmp + renameAtomic；`readRateCache` 读原子替换文件、解析失败回落 `{}`，并发读不会读到半截——查证不成立（无需再改）。
2. `expiring.loadSnap` 按 `mtimeMs + size` 缓存：Linux/Windows 下 mtime 精度足够，同毫秒同大小覆盖的窗口无法离线稳定复现，查证不成立（本轮修 update 后缓存写回用真实 stat，进一步消除自造 mtime 的偏差）。
3. **`expiring.update` 写盘失败污染进程内缓存，且 RMW 无锁**：
   - `loadSnap()` 返回的是模块级 `cache.data` **同一对象引用**；`update()` 直接在这个对象上改 `ch.accounts / ch.at`，然后才写盘。写盘/rename 抛错时 `update` 返回 false，但 `cache.data` 已被改脏；同进程后续 `loadSnap` 按 `stat` 命中旧缓存，`accountIds()/info()/view()` 会读到**从未落盘**的临期条目，FEFO 会按假数据选号。
   - 同时 `update` 的「读盘 → 改 → 写固定名 `.tmp` → rename」未加 `filelock`：管理端多进程/并发刷新不同通道时后写者用旧快照整份覆盖先写者，跨通道丢更新（与 P12-A 在速率缓存修掉的是同一类，但文件与函数独立）。
   - **定题**（两条一起修：同一个函数的一处缓存一致性 + 一处并发正确性问题，均离线确定性复现）。

## 条目一：9084 补 `GET /v1/usage`（与 9080 同口径）

**现状**：`src/server.js` 的 `handleKeyUsage`（1326-1373 行）与 `keyQuotaView`/`quotaNote`（1379-1405 行）只在 9080 注册（路由 `server.js:3797`，鉴权段 `quotaExempt` 于 3752 行）。`src/web-gateway.js` 路由表（715-768 行）无 `/v1/usage`，落到 404 `not_found`；鉴权段也没有 `quotaExempt`。

**修法**：
- 抽出共享模块 `src/key-usage.js`：`buildKeyUsage(req)` 返回 `{ status, body }`（200 或 401 无 key），内容与原 9080 响应逐字段一致（key 摘要 / today·7d·30d 聚合 / quota / quota_note / generated_at；绝不泄露 hash/plain）。`server.js` 的 `handleKeyUsage` 改为调用它并 `sendJSON`，行为不变。
- `web-gateway.js` 鉴权段加 `quotaExempt = url === '/v1/usage' && req.method === 'GET'` 传给 `keysvc.validate`；路由表在 404 前加 `GET /v1/usage` 分支调用 `buildKeyUsage`。
- `README.md` 端点一览的 9084 说明补上 `/v1/usage`。

**测试**：`test/unit/web-gateway-usage.test.js`——起 9084 子进程（随机端口 + 临时 data）：env key 打 `GET /v1/usage` 回 200 且窗口聚合与预置 `requests.jsonl` 一致、响应不含 key hash/plain；无 key / 错 key 回 401；超限登记 key 仍可查且连查不烧配额（与 9080 同一 `quotaExempt` 语义）。

## 条目二：错误与限流语义统一

**现状**：
- `server.js:2941-2944`（Responses）：`route.errorStatus === 503` 仍回 `{ error: { message, type: 'invalid_request_error', code: 503 } }`，而 chat/Google/Anthropic 已改走 `routeGroupErrorBody`（OpenAI `api_error`）。
- 9084 handlers：`handleOpenAIChat`（web-gateway.js:268-277）上游失败恒 `type: 'api_error'`、无 `code`、不设 `Retry-After`；`handleAnthropicMessages`（359-367）无 `code`、不设 `Retry-After`；`handleGoogleGenerate`（581-584）不设 `Retry-After`。`r.retryAfterMs` 已在 `web-pool.callWithFailover` 返回（429 等分支）。
- 9080 `handleAnthropicMessages`（3146-3149）与 `handleOpenAIResponses`（2998-3000）上游失败无稳定 `code`；Responses 文案还把原始 body 拼成 `Upstream error: ...` 而不是像 Anthropic 那样提取 `error.message`。

**修法**：
- `src/protocol-error.js` 新增：
  - `upstreamFailureCode(status)`：429 → `rate_limit_exceeded`，其余 → `upstream_error`（与 `responses.js:633` 的 429 用词一致）。
  - `upstreamErrorBody(req, url, status, message)`：Anthropic 形状 `{type:'error',error:{type:anthErrorType(status,msg),message,code}}`；Google 沿用 `googleErrorBody`；其余 OpenAI 形状 `{error:{message,type: 429?rate_limit_error:api_error, code}}`。
  - `retryAfterHeaders(retryAfterMs)`：`retryAfterMs > 0` 时返回 `{ 'Retry-After': String(Math.max(1, Math.ceil(ms/1000))) }`。
- 9084 三个 handler 的上游失败改用上述共享 helper（OpenAI 保留 `details: r.errors`；Google 保留 `error.code = 状态码` 数值契约，只补 `Retry-After` 头）。
- 9080 Responses 路由错误补 503 分支走 `routeGroupErrorBody`；Responses 上游失败改走 `upstreamErrorBody` 并提取上游 `error.message`（提取失败才截断原文）；Anthropic 上游失败改走 `upstreamErrorBody`。
- 9080 chat 上游失败保持「原样透传上游错误体 + `Retry-After`」不变（pass-through 设计，不改写上游契约）。

**测试**：`test/unit/upstream-failure-envelope.test.js`——进程内桩 `web-pool.callWithFailover`：9084 OpenAI 429/503 的 `type`/`code`/`Retry-After`/`details`，Anthropic 429/503 的 `error.type`/`code`/`Retry-After`，Google 429 的 `RESOURCE_EXHAUSTED` + `Retry-After`；`protocol-error` 三协议 helper 直测；起 9080 子进程测 `POST /v1/responses` 路由组全不可用 → 503 `api_error`。

## 条目三：`expiring.update` 缓存污染 + 跨进程 RMW 加锁

**现状**：`src/expiring.js` `update`（96-132 行）：
- `const snap = loadSnap() || { channels: {} }` 拿到的是缓存对象引用，随后原地改 `snap.channels[channel]`；写盘异常被 `catch` 吞掉返回 false，但缓存已被污染。
- 读-改-写未加文件锁、tmp 固定名 `filePath() + '.tmp'`：两个进程同时刷新不同通道时后写覆盖先写。

**修法**：
- `update` 整体包进 `filelock.withLock(filePath(), ...)`；锁内**直接从磁盘读**快照（不走进程缓存），读失败从 `{ channels: {} }` 起步，不再改缓存对象。
- 写 tmp 用 `filePath() + '.' + process.pid + '.tmp'`（写前清理非本进程陈旧 tmp，口径同 P12-A），替换走 `filelock.renameAtomic`。
- 只有 rename 成功后才刷新模块缓存，且缓存用 `fs.statSync(filePath())` 的真实 `mtimeMs/size`（不再用 `Date.now()` 自造）；失败时缓存保持原状，`accountIds()/info()/view()` 不会看到假数据。

**测试**：`test/unit/expiring-update-isolation.test.js`——① 先成功写一条，再 stub `fs.writeFileSync` 抛错，`update` 返回 false 且 `accountIds/info` 仍是上一次落盘的内容（旧实现读到未落盘的新条目 → 红）；② 两子进程带屏障并发更新不同通道（dumate / traework），落盘两个通道都在（旧实现丢一个 → 红）；③ 成功后缓存与磁盘一致（`info().at` 等于写入 now）。

## 测试与验收总纲

- 新增测试放 `test/unit/`，全部离线；不改既有测试期望值（如既有断言依赖旧字段再评估）。
- `node test/run-all.js` 与 `node test/verify-release-hygiene.js` 全绿；新增测试逐个 `node --test` 跑并登记 `docs/TEST-INDEX.md`。
- 工作树提交后 rebase 到最新 develop 再 fast-forward 合回本地 develop；只提交本地，不 push。
- 落地记录 `docs/LANDING-2026-12-25-P13.md`，回写 `docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`CHANGELOG.md`。
