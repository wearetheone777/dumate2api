# P8 网关语义一致性 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 P8 批 5 个网关语义/约束/并发缺陷：路由组 × Key 约束与换成员安全、key-quota 跨进程账本、account_allowlist 全通道生效、Key 生命周期与 429 Retry-After、Qoder 瞬时重试池记账。

**Architecture:** 判据收敛到共享纯模块（keys.keyAllowsTarget / keys.isExpired / channel-pool.filterCandidatesByKey / channel-pool.pickRetryCandidate），各调用方只传参不复制规则；写盘经 filelock + 增量合并；全部离线可测。

**Tech Stack:** Node.js 18+，零第三方依赖，`node --test`。

## Global Constraints
- 只提交本地；不 push / 不 tag / 不发版 / 不改方向 package.json / .github / 依赖 / 锁文件。
- 所有测试离线、临时目录隔离（tmpDir / mkdtemp）。
- 无 Key 约束 / 无并发 / 无异常配置时行为与现网一致。

---

### Task A: 路由组 × Key 约束与运行时换成员安全

**Files:**
- Modify: `src/keys.js`, `src/upstream-router.js`, `src/server.js`
- Test: `test/unit/route-group-key-constraints.test.js`

**Interfaces:**
- Produces: `keys.keyAllowsTarget(key, { model, channel })` → boolean；`router.resolveWithGroup(model, { key, availability })`；`router.authChannelForGroup(model, key)` → `{ channel } | { error, reason }`。
- Consumes: `keys.modelMatches`, `channels.regionsOf`, `route-groups.plan`.

- [ ] **Step 1: 写失败测试** `test/unit/route-group-key-constraints.test.js`：临时 DUMATE_ADMIN_DATA 写 route-groups.json（fast:['qwen/pro','glm-5'], qonly:['qoder/gfmodel']）；断言：无 key 时与 resolve 一致；dumate key 下 fast 跳过 qwen/pro 落到 dumate；qoder key 下 qonly 选 qoder；allowlist/region 不匹配成员被跳过；全被挡时 resolveWithGroup 给 503 或 authChannelForGroup 给 reason；`dispatchDirect` 源码守卫检查 `r.target.direct` / `keyAllowsTarget` 与新 helper 调用；`buildModelRows` 不改源码无法单测则用源码守卫断言 route_group 行走允许成员判据。先跑：`node --test test/unit/route-group-key-constraints.test.js`，确认因缺 `keyAllowsTarget` / 约束未过滤而 RED。
- [ ] **Step 2: 实现**：
  - keys.js 导出 `keyAllowsTarget`，并在 validate 内复用同一 helper 保持同口径（quota/ip/parent 仍保留在 validate）。
  - upstream-router.js：`resolveWithGroup` 在 availability 前加 Key 约束过滤（记 skipped）；新增 `authChannelForGroup(model,key)`（组名命中时遍历成员用 `keyAllowsTarget`，返回首个允许成员的通道或对应 reason；未命中组返回 null 交回旧路径）。
  - server.js：鉴权段命中组名时使用 authChannelForGroup（不通过则 403 + reason）；四处 resolveWithGroup 传 `{ key: req._apiKey || null }`；dispatchDirect 循环中先判 `keyAllowsTarget(req._apiKey,{model:members[i],channel:r.channel})` 与 `r.target && r.target.direct`，不满足则 noteGroupSkip 继续；buildModelRows 路由组条目按 Key 过滤成员/跳过空组，最终过滤对 route_group 行按任一允许成员判定。
- [ ] **Step 3: 跑绿** `node --test test/unit/route-group-key-constraints.test.js test/unit/route-groups.test.js test/unit/upstream-router.test.js test/unit/key-discovery-filter.test.js`。
- [ ] **Step 4: 提交** `git add -A && git commit -m "fix(gateway): 路由组与 Key 约束同口径并修正混合成员换成员" `。

### Task B: key-quota 跨进程账本并发

**Files:**
- Modify: `src/key-quota.js`
- Test: `test/unit/key-quota-concurrency.test.js`

- [ ] **Step 1: 写失败测试**：两个子进程脚本 require key-quota、各 check(1,{requests:100}) ×10 + addTokens(1,5) 后调用 `flushNow()`；读落盘 JSON 断言 requests=20,tokens=10；再 flushNow 两次断言不变；跨天（写旧 day 文件）后 check 写新 day 单桶。先跑确认 RED（缺 flushNow / 落盘 10）。
- [ ] **Step 2: 实现**：pending 增量（含 day/family 桶），flush 在 `filelock.withLock(FILE,...)` 内 read-disk + merge + 唯一 tmp + renameAtomic，成功后清零 pending；新增 `flushNow()`；跨天重置 pending；data 目录先 mkdir。
- [ ] **Step 3: 跑绿** `node --test test/unit/key-quota-concurrency.test.js test/unit/key-quota.test.js test/unit/key-quota-evaluate.test.js`。
- [ ] **Step 4: 提交** `git commit -m "fix(key-quota): 跨进程落盘改为锁内增量合并避免丢计数"`。

### Task C: account_allowlist 全通道生效

**Files:**
- Modify: `src/channel-pool.js`, `src/web-pool.js`, `src/fallback-web.js`, `src/server.js`, `src/web-gateway.js`, `src/qwenwork/index.js`, `src/qoder/index.js`, `src/traework/index.js`
- Test: `test/unit/account-allowlist-channels.test.js`

- [ ] **Step 1: 写失败测试**：channel-pool 候选过滤（allowlist 命中/全挡；无 key 不变）；web-pool 用临时 accounts.json 调 callWithFailover stub 上游不应发生，返回 403 文案含 account_allowlist；allowlist 命中只选允许账号；fallback-web 透传 key（源码/桩）；source guard 检查 server.js 传 key、web-gateway 三处传 key、qwen/qoder/trae 传 key。先跑 RED。
- [ ] **Step 2: 实现**：channel-pool 增加 filterCandidatesByKey 并在 pickCandidate/availability 用；新增 403 失败辅助或 provider 侧在候选为空且 key 有白名单时抛 403；web-pool pick 过滤 + failover 汇总 403；fallback-web 透传 opts.key；server.js forwardWithFallback 传 key；web-gateway 三处 pool.callWithFailover 传 key；qwen/qoder/trae pickCandidate/availability 传 key。
- [ ] **Step 3: 跑绿** `node --test test/unit/account-allowlist-channels.test.js test/unit/keys-account-allowlist.test.js test/unit/fallback-retry.test.js`（若存在相关回归一并跑）。
- [ ] **Step 4: 提交** `git commit -m "fix(gateway): account_allowlist 在搭子与直连通道生效"`。

### Task D: Key 生命周期与配额 429 Retry-After

**Files:**
- Modify: `src/keys.js`, `src/admin/routes/keys.js`, `src/server.js`, `src/web-gateway.js`
- Test: `test/unit/key-lifecycle.test.js`

- [ ] **Step 1: 写失败测试**：`keys.create({expires_at:'2020-01-01T00:00:00Z'})` 应归一为 ms 且 validate → expired；`keys.create({expires_at:'not-a-date'})` 抛错；update 同理；`keys.isExpired` 对非法存量 true；子 Key 父过期用 isExpired；HTTP 9080/9084 子进程测试（临时 keys.json daily_limit requests=1 + 无上游依赖）第二发 429 带 `Retry-After` 且正数，body 含 reset_at。先跑 RED。
- [ ] **Step 2: 实现**：keys normalizeExpiresAt / isExpired；create/update 归一与校验；validate/父级联、admin parentRevoked 用 isExpired；sendGatewayError/sendProtocolError 支持 opts.headers 透传；两处 quota 429 计算并带 Retry-After 头。
- [ ] **Step 3: 跑绿** `node --test test/unit/key-lifecycle.test.js test/unit/key-quota.test.js test/unit/anthropic-error-envelope.test.js test/unit/gateway-error-envelope.test.js`。
- [ ] **Step 4: 提交** `git commit -m "fix(keys): 过期时间归一与配额 429 附带 Retry-After"`。

### Task E: Qoder 瞬时重试恢复池记账

**Files:**
- Modify: `src/channel-pool.js`, `src/qoder/index.js`
- Test: `test/unit/qoder-retry-pool-accounting.test.js`

- [ ] **Step 1: 写失败测试**：使用临时 DUMATE_POOL_STATE；`pickRetryCandidate` 在 cap=1 且已占位时返回 null；释放后可选中且选中后 status.in_flight==1、release 归 0；key.account_allowlist 过滤生效；源码守卫断言 qoder/index.js 调用 pickRetryCandidate 且无手工 `uid: channelPool.uidOf` 构造。先跑 RED。
- [ ] **Step 2: 实现**：channel-pool.pickRetryCandidate（filterCandidatesByKey + credentialDead + 轮转 + acquire/markPicked/sticky bind，不查冷却但查在途帽）；qoder/index.js 替换瞬时重试分支手工 sel 构造。
- [ ] **Step 3: 跑绿** `node --test test/unit/qoder-retry-pool-accounting.test.js test/verify-qoder-throttle.js test/verify-qoder-repair.js`。
- [ ] **Step 4: 提交** `git commit -m "fix(qoder): 瞬时重试经池记账避免绕过在途帽"`。

---

### Task F: 文档与全量验证
- [ ] 写 `docs/LANDING-2026-12-25-P9.md`（含探针证据、根因、实现、TDD 红绿记录、测试数字、工作树与提交链、未完成项）。
- [ ] 回写 `docs/BACKLOG.md`（已收口加 P8 批、本地领先远端更新、已收口登记）、`docs/TEST-INDEX.md`（新增测试条目）、`CHANGELOG.md`（[Unreleased] 增补，不改版本号）。
- [ ] 跑各新测试 + 相关回归 + 全量 `node test/run-all.js` + `node test/verify-release-hygiene.js`。
- [ ] 提交文档，ff-only 合回本地 develop（不 push / 不 tag / 不发版）。
