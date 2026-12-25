# P22 设计稿：非流式保活 / 中断后的额度桶归属 / 一处 499 口径

- 日期：2026-12-25
- 批次：迭代批次十五（P22），基于 `caeb7c0`（P21 合回后的 develop）
- 关联：`docs/LANDING-2026-12-25-P21.md`（499 口径与 1xx 保活的直接上游决策）

## 1. 范围

三件事，做完即收工：

1. **非流式长等待要不要也补 1xx 保活**——先量后判，判「补」就实现并配测试。
2. **中断后的用量与额度归属**——`src/key-usage.js` / `src/key-quota.js` 在中途断开时扣得对不对，多扣/漏扣有没有。
3. **一处稳健性缺陷**——只在 `server.js` / `web-gateway.js` / `web-pool.js` / `upstream-router.js` / `key-usage.js` 里修一处。

不碰：push / 发版 / tag / 版本号 / 依赖锁 / CI。

## 2. 条目①：非流式 1xx 保活

### 2.1 先量（实测数据，来自 `data/requests.jsonl`）

全量 49 行（本机账本，2026-11-28 至 2026-12-16），按 `stream` 分组：

| 分组 | n | p50 | p90 | max | 备注 |
|---|---|---|---|---|---|
| 非流式 | 34 | 1437 ms | 3747 ms | **60504 ms** | 60504 那条是 429（Qoder 排队），不是成功等待 |
| 流式 | 15 | 1859 ms | 3869 ms | 7115 ms | 首字 p50 1199 ms |

关键样本（非流式、**成功**、零字节静默 50.6 秒）：

```
ts=2026-12-06T15:15:18Z  ms=50641  first_token_ms=50640  status=200
path=/v1/chat/completions  model=dm-auto-model/text.L1  credential_source=web
```

判读：

- 非流式**不是**「总在默认头超时内返回」。p50/p90 很健康（1.4s/3.7s），但长尾真实存在，
  且长尾正是最需要保活的那一格（50.6s 已越过 nginx `proxy_read_timeout` 60s 的临界，也越过很多代理的 30/45/50s 档）。
- 因此**补**，但**不裸补**：见 2.2 的延迟窗口。

### 2.2 判据：延迟窗口（grace）

P21 只给流式补，理由原文是「非流式客户端对 1xx 的兼容性不值得赌」。这条理由的前半（兼容性确实没被充分验证）成立，
后半（因此一律不发）在本批被数据打断——什么都不发，50.6s 那类请求就是「客户端等到超时」。折中：

- 非流式请求在 `startDeferredInfoKeepalive` 下**先静默 grace 窗口**（`DUMATE_INFO_KEEPALIVE_GRACE_MS`，默认 **3000 ms**）；
- 窗口内返回 → 定时器被 `stop()` 清掉，**一个 1xx 都不发**（实测 p50/p90 都落在这里）；
- 过了窗口仍在等 → 每 `DUMATE_INFO_KEEPALIVE_MS`（默认 5s，测试里压到 40ms）发一次 `102 Processing`；
- 语义与自停判据与流式那份**同一份实现**：`headersSent` / 已结束 / 已销毁 / HTTP1.0 / 缺 `writeProcessing` → 停；
- 102 不提交最终状态码，零字节收尾仍能回 4xx/5xx 封套（P18/P20 的约束不回归）。

落点（4 处，全部有测试覆盖）：

- 9084 `src/web-gateway.js` 三个入口：OpenAI `/v1/chat/completions`、Anthropic `/v1/messages`、Google `/v1beta/...:generateContent`；
- 9080 `src/server.js` 的 `forwardWithFallback`（桌面探测 → 网页回落 → 上游首字节，整段等待期）。

超时配置现状（判「补」的另一个理由：等待预算远大于常见头超时）：

| 入口 | 非流式上游等待预算 | 流式 |
|---|---|---|
| 9080 `forwardToUpstream` | `DUMATE_UPSTREAM_TIMEOUT_MS` 默认 **600000 ms** | 同 |
| 9084 OpenAI / Anthropic | `callWithFailover` **300000 ms** | 600000 ms |
| 9084 Google | **300000 ms** | 300000 ms（该入口「流式」也是整包缓冲后改写 SSE） |

### 2.3 不做的事

- 不给 9080 的 `dispatchDirect`（千问/Gemini 直连）与 SSE 翻译器加 1xx：前者 t≈0 就发头，
  后者首帧前就用 `: ping` 发头（P21 已核，头发出后 1xx 非法）。
- 不改默认 5s 间隔与 3s 窗口以外的行为；流式调用点一行没动。

## 3. 条目②：中断后的额度归属

### 3.1 扣减路径（代码事实）

```
keys.validate(key)
  └─ 仅当 key.daily_limit 或父 key 有限额 → key-quota.check(keyId, ...)
        └─ bucket.requests += 1（请求前计，超限也计；没有回滚）

上游响应结束 → 各 logRequest → reqlog.record(entry)
  └─ entry.key_id 存在时 → key-quota.addTokens(entry.key_id, entry.total_tokens)
        └─ bucket.tokens += total（只加不减，没有回滚/归还）
```

结论 1（设计面）：**没有回滚逻辑可查**——`addTokens` 只有加法，`check` 的 +1 也不撤销。
所以「多扣」只可能来自**同一请求落两行**；「漏扣」只可能来自**这一发根本没落行**。

结论 2（口径面）：上游已产出的 token 该扣（P21 定的「计费按上游真实 usage」），
所以正确行为是 **499 + 真实 usage 入桶**，不是回滚。

### 3.2 实测：哪条链路真的漏扣

| 链路 | 客户端中断时发生什么 | 修复前 | 修复后 |
|---|---|---|---|
| 9084 三个入口（整包缓冲） | 上游整包收完再 `logRequest` | 499 + 真实 usage，桶照扣 | 不变 |
| 9080 非流式 | 同上（整包收完才写头） | 499 + 真实 usage，桶照扣 | 不变 |
| 9080 真流式（`pipe`） | Node 的 pipe 在 dest 关闭时只 `unpipe` + `pause`：上游既不结束也不报错，`end` 永不到 | **一行不落、桶=0（漏扣）**，连接还暂停到上游超时 | 继续把上游读干净（丢写入不丢解析）→ 499 + 真实 usage |

修复前的实测证据（在未修复的 `caeb7c0` 主目录跑新测试）：

```
✖ P22-2a 9080 流式中断
  AssertionError: key-quota.json 必须出现（桶没落盘 = 计数丢失）
  actual: null
```

修法（`src/server.js` 流式分支）：

- `res.once('close')` 且 `!res.writableEnded` 时：`upstreamRes.unpipe(res)` → `upstreamRes.resume()`（继续排空）；
- usage 帧照常进 `seen`，`finishStream` 照常 `logRequest`，`req._clientGone` 把它归一成 499；
- 上限 `DUMATE_CLIENT_GONE_DRAIN_MS`（默认 60000 ms）：到点 `destroy()` 走既有 `aborted`/`error` 收尾，
  半开的上游不会被挂到 600s 的上游超时；
- 收尾两条路（`finishStream` / `end`）都清掉这个定时器。

### 3.3 修复后的实测数字

| 链路 | requests 行数 | status / error | 埋点 total_tokens | 桶 tokens | 桶 requests |
|---|---|---|---|---|---|
| 9080 流式中断 | 1 | 499 / client_cancelled | 5 | 5 | 1 |
| 9080 非流式中断 | 1 | 499 / client_cancelled | 5 | 5 | 1 |

上游桩的真实 usage = prompt 3 + completion 2 = 5；`aborted` 计数为 0 也一并断言（网关不许把上游掐断，掐断就拿不到 usage）。
⇒ **多扣 0、漏扣 0**。

## 4. 条目③：一处稳健性缺陷（/v1/usage 把 499 记成失败）

同一份 `requests.jsonl`，两处统计口径打架：

- `src/admin/routes/reqlogs.js`：P21 已实现「499 单列」（`type=cancel` 筛得出来，会话聚合 `cancelled++`，
  `type=err` 显式 `r.status !== 499`），注释原文：「客户端取消不算失败，否则用户按了 Esc 会把失败率拉高」；
- `src/key-usage.js`（`GET /v1/usage`，9080/9084 共用）：`failed: hit.filter(r => r.status >= 400)`——**把 499 算进失败**。

后果：同一条请求在「请求日志」页显示「取消」，在 key 自查里显示「失败」，失败率被按 Esc 次数虚高。

修法：`failed` 排除 499，新增 `cancelled` 字段（**新增**，其余字段语义与数值不变），
`requests` 仍包含 499（请求确实发生过），三者自洽：`requests = ok + failed + cancelled`。

查证但不成立（本批扫过、确认不需要改的三处）：

- `web-pool` 的 `status 0 → 502` 映射、`web-gateway` 的 `hasUsableUpstreamJson`、`upstream-router` 的选号失败出口：
  P17–P21 已修过或本身无偏差，`p17-upstream-failure-matrix` 与契约矩阵仍是绿的，不再动。
- `key-quota` 的「回滚/归还」：代码里不存在此类逻辑（见 3.1），所以本项不是「修回滚」，而是「修漏行」。
- 9084 `sendJSON` 在 `headersSent` 后静默 return（P21 登记的不可达路径）：本批复核仍未找到可达路径，不动。

## 5. 验收

- `node test/run-all.js` 连续三次全绿（67 项）；
- `node test/verify-release-hygiene.js` 全绿（6 项）；
- 契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 都 **138/138**；
- 改了流式与额度行为 → 相关三个测试文件（12 项）压测 **10 轮 100% 通过**。
