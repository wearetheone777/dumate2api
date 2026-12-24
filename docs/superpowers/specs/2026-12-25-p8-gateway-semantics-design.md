# P8 批：网关语义一致性设计（路由组/Key 生命周期/账号白名单/账本并发/Qoder 重试）— 2026-12-25

## 背景与探针证据（只读，工作树基于 develop @ 5806b65）

| 候选 | 探针结果 | 结论 |
|---|---|---|
| A 路由组 × Key 约束 | `key.channel='dumate'` + 组 `fast:[qwen/pro, glm-5]`：`keys.validate` 因组名 `resolve('fast').channel==='dumate'` 放行，随后 `resolveWithGroup` 选到 `qwenwork/pro`；反方向 `key.channel='qoder'` + 组 `qonly:[qoder/gfmodel]` 被 `channel_not_allowed` 拒绝（实际可走 qoder）。`dispatchDirect` 运行时换成员还可能把非直连成员（`glm-5`）交给 `handleDirectChannel`，其 provider 按 channel=dumate 兜底成 `require('./qwenwork')` → 错通道。 | 成立 |
| B key-quota 跨进程写入 | 两个进程各执行 10 次 `check()` + `addTokens(1,5)`，落盘 `key-quota.json` 只剩 `requests:10, tokens:5`（另一进程整份被覆盖）。根因：无 filelock 的整份内存态 tmp+rename，共用同一 tmp 路径。 | 成立 |
| C account_allowlist | `channel-pool.pickCandidate('qwenwork',[{id:1},{id:2}],{key:{account_allowlist:['qwenwork:1']}})` 仍会选中 2；`keys.accountAllowed` 全仓仅 `workbuddy/index.js` 调用，搭子/千问/TRAE/Qoder 未接。 | 成立 |
| D Key 生命周期 | `keys.validate({expires_at:'2020-01-01T00:00:00Z'})` 返回 `ok:true`（`Date.now() > 字符串` 恒 false，过期形同虚设）；配额 429 响应体带 `reset_at` 但无 `Retry-After` 头。 | 成立 |
| E 上游重试/池语义 | `qoder/index.js` 瞬时重试分支：`tried.clear()` 后直接手工构造 `sel={account,uid}` 绕过 `pickCandidate`（未 `pool.acquire`、未 `markPicked`），`finally` 仍 `channelPool.release(uid)` → 在途计数可少减/误减，并发帽与最小间隔失效。 | 成立 |
| 未选：健康检查 paused 字段 | `/health` 恒 200 且 status:ok（P7 测试 server-failure-logging 明确锁 `/health 仍 200`，属有意语义：liveness）；仅缺 paused 字段，非协议错误，留作可选后续。 | 不立项 |
| 未选：drainMs parseInt | `DUMATE_BODY_DRAIN_MS=12abc` 得 12，属 P7 数值校验残留边界，影响仅排空等待时长；记录到 backlog，不占本批。 | 不立项 |

## 五项设计

### A. 路由组与 Key 约束同口径 + 运行时换成员安全
- 判据单一来源：在 `src/keys.js` 增加纯函数 `keyAllowsTarget(key, { model, channel })`（不计数、不查配额）：依次判 `channel` 绑定、`model_allowlist`（复用 `modelMatches`）、`region`（复用 `channels.regionsOf`，与 `validate` 同义）。`validate` 的对应规则可复用同一 helper，避免两份判据漂移。
- `src/upstream-router.js`：
  - `resolveWithGroup(model, opts)` 支持 `opts.key`：每位成员先按 `keyAllowsTarget(key,{model:member,channel})` 过滤，不允许则记入 `skipped`（reason 如 `key_channel_not_allowed`）；再走 availability。无 key 时行为与现网逐字节一致。
  - 新增 `authChannelForGroup(model, key)`（或 `resolveForAuth`）：供 9080 鉴权段判定请求模型对应的有效通道：组内至少一位成员通过 `keyAllowsTarget` 时，返回该成员通道（用于通过 validate 且不绕过 channel/region）；全部被 Key 约束挡住时返回 `{error, reason}`（`channel_not_allowed` / `model_not_allowed` / `region_not_available`），由网关回 403。非组名行为不变。
- `src/server.js`：
  - 鉴权段的 `reqChannel`：先看 `route-groups.plan(model)`，命中组名时用 `router.authChannelForGroup(model, key)`；被约束挡住则直接用该 reason 走现有 403 封套。
  - `handleOpenAIChat/Responses/Anthropic/Google` 的 `resolveWithGroup(` 调用传 `{ key: req._apiKey || null }`；`noteRouteGroup` 的 skipped 自然带出 Key 约束跳过原因。
  - `dispatchDirect` 运行时换成员：只考虑通过 `keyAllowsTarget` 的成员；非直连成员（`r.target.direct !== true`）跳过并写 `group:...跳过` 尝试链，不再误送 `handleDirectChannel`（修掉 dumate→qwenwork 误路由）。换成员时同步更新 payload.model / req._mappedModel / req._channel / X-Route-Group。
- 模型发现 `buildModelRows`：路由组按 Key 约束过滤——成员集合先按 `keyAllowsTarget` 收窄；无可用成员则不列出该组；行的 `route_group.members` 只给允许成员；最终 Key 过滤对 `route_group` 行按「任一允许成员」判，而不是把组名 resolve 成 dumate（否则 qoder key 永远看不到组）。
- 回归：新单测 `test/unit/route-group-key-constraints.test.js` 覆盖：dumate key 组首成员 qwen 被跳过落到 dumate；qoder key 组命中 qoder 成员；无任何允许成员时鉴权 403；mixed 组成员非直连跳过不送错 provider（源码级/helper 级断言）；发现清单按 key 过滤组且不复用旧 resolve 判据；无 key 时与旧行为一致。

### B. key-quota 跨进程账本并发与防丢
- 结构：内存 `state` 仍为本进程权威（保持 check 判额语义）；新增本进程 pending 增量 `pending = { day, buckets: {keyId:{requests,tokens}} }`，在 `check` / `addTokens` 自增时同步累加（含家庭桶）。
- 落盘：5s flush 改为 `filelock.withLock(FILE, ...)` 内：读盘（若 disk.day !== today 则重置空桶）→ 将 pending 增量加到 disk buckets → 用唯一临时文件 `${FILE}.${process.pid}.tmp` + `filelock.renameAtomic` 写盘 → 成功后清空 pending（失败保留，下轮重试）。确保 data 目录先 mkdir。跨天时 state 与 pending 同日重置。
- 导出 `flushNow()` 供测试/退出前调用（幂等：无 pending 直接返回 false）；`mtime` 或缓存无需引入。
- 回归：新单测 `test/unit/key-quota-concurrency.test.js`：两个子进程各 10 次 check + 5 tokens 并发 flushNow → 落盘 `requests:20, tokens:10`；重复 flushNow 不重复计数；跨天重置后写新桶；既有 key-quota / evaluate 用例保持绿。

### C. account_allowlist 全通道生效
- 单一判据：继续用 `keys.accountAllowed(key, channel, id)`（已支持裸 id 与 `通道:id`）。
- `src/channel-pool.js`：新增 `filterCandidatesByKey(channel, candidates, key)`；`pickCandidate` 与 `availability` 在候选过滤阶段先过它（key 无 `account_allowlist` 时零变化）。`opts.key` 透传：`qwenwork/index.js`、`qoder/index.js`、`traework/index.js` 的 `pickCandidate/availability` 调用加 `key: opts.key`（server.js 的 providerOpts 已传 `key: req._apiKey`）。当 key 有白名单但候选被过滤空时，provider 抛 `statusCode=403` 且文案点明 `account_allowlist`（与 WorkBuddy 同口径，不伪装 503）。
- `src/web-pool.js`：`pick(exclude, opts)` 增加 `opts.key` 过滤：`accounts.load().accounts` 中仅保留 `keysvc.accountAllowed(key,'dumate',id)`；`callWithFailover/callStreamWithFailover` 把 `opts.key` 传给 pick；若 key 有白名单且过滤后无任何账号，返回 `{ok:false,status:403,error:'该 API Key 的账号白名单（account_allowlist）里没有可用的账号…'}`，不调用上游。`fallback-web.callWebPool` 透传 `opts.key` 给池，`server.js forwardWithFallback` 传 `key: clientReq._apiKey`；9084 `web-gateway.js` 三处 `pool.callWithFailover` 传 `key: req._apiKey`。
- 回归：新单测 `test/unit/account-allowlist-channels.test.js`：channel-pool 过滤（qwen/qoder/trae 白名单命中与全被挡）；web-pool 直接调用过滤+403；`fallback-web` 透传 key；无白名单时行为不变。

### D. Key 生命周期：过期时间归一 + 配额 429 自愈头
- `src/keys.js`：新增 `normalizeExpiresAt(v)`：null/'' → null；有限正数（number 或纯数字字符串）→ 毫秒时间戳；可解析日期字符串（ISO）→ Date.parse 毫秒；其它 → 抛 `Error('expires_at 必须是毫秒时间戳或可解析的日期')`。`create/update` 使用它（管理端捕获转 400）；新增 `isExpired(key, now)` 用同一解析（存量非法值按「已过期」fail-closed 处理），`validate` 与父 Key 级联判定、admin keys 列表 `parentRevoked` 统一使用。
- 429 自愈头：9080/9084 配额超限分支根据 `verdict.reset_at` 计算 `Math.max(1, Math.ceil((reset_at-Date.now())/1000))`，随响应写 `Retry-After`（兼容既有 `reset_at` body 字段）。`sendGatewayError` / `sendProtocolError` 增加 `opts.headers` 透传给 `sendJSON`（不改变封套）。
- 回归：`test/unit/key-lifecycle.test.js`：ISO/数字字符串过期时间创建后归一为 ms 且 validate 回 expired；非法 expires_at create/update 抛错；`isExpired` 对非法存量 fail-closed；HTTP 9080/9084 用 `daily_limit.requests=1` 的第二发 429 带 `Retry-After` 且 `>0`、body 仍有 `reset_at`。

### E. Qoder 瞬时重试恢复池在途记账
- `src/channel-pool.js` 新增 `pickRetryCandidate(channel, candidates, opts)`：先按 `filterCandidatesByKey` + `credentialDead` 过滤；从 `opts.startIndex` 起轮转尝试；只跳过在途满（`pool.acquire(uid, inFlightMax)` 失败）不查冷却/模型冷却（保留瞬时重试语义）；命中后 `markPicked` + `sticky.bind` 并返回 `{account,uid,sessionKey}`；全部在途满返回 null。承认 `opts.key`（同时服务 C 项）。
- `src/qoder/index.js`：瞬时重试分支删除手工 `sel={account,uid}` 构造；改为 `tried.clear(); sel = channelPool.pickRetryCandidate(CHANNEL, usable, { startIndex: i % usable.length, key: opts.key, sessionKey });`，返回 null 时走现有 break/429 汇总。保证每次尝试都经过 acquire/release 配对。
- 回归：新单测 `test/unit/qoder-retry-pool-accounting.test.js`：在途帽=1 时占用后 `pickRetryCandidate` 返回 null（旧实现会绕过）；释放后可选中；选中后 `pool.status(uid).in_flight` 增至 1、release 归 0；`key.account_allowlist` 过滤在重试路径同样生效；源码守卫确认 `qoder/index.js` 不再手工构造 sel 且调用 `pickRetryCandidate`。现有 `verify-qoder-throttle.js` 全绿。

## 全局约束与不做
- 只提交本地；不 push / 不 tag / 不发版 / 不改版本号 / 不改 CI / 依赖 / 锁文件；不碰 WorkBuddy #67、wb2api(7863)、claude-remote(5700)/glados、magpie 配置、aiControl、已有签到/积分记录。
- 所有新逻辑默认在无 Key 约束/无并发/无异常配置时与现网行为逐字节一致；新增测试必须离线、使用临时 DUMATE_ADMIN_DATA / DUMATE_POOL_STATE。
- 不改协议成功响应形状与既有错误封套（D 项仅新增 Retry-After 头）。
