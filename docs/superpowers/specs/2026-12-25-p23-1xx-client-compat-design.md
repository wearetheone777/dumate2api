# P23 设计稿：非流式 1xx 保活的真实客户端兼容性 + Math.max 展开缺口 + 一处丢计数（2026-12-25）

> 批次：P23。分支 feat/p23-20251225（基于 7863569）。只提交本地，不 push、不发版、不改版本号与锁文件。
> 本稿只写「为什么这样判、怎么验」，实测数字与命令输出在 docs/LANDING-2026-12-25-P23.md。

## 0. 本批范围（三条，做完即收工）

1. **P23-1**：P22 给非流式长等待补的「延迟 1xx 保活」只在 Node http 客户端上验过。P22 的落地记录自己写明「离线无法验真实客户端对 1xx 的兼容性」。本批用**真实的第三方客户端**在本地延迟上游上实测，并把验证做成可重复执行的东西。
2. **P23-2**：BACKLOG 里 P22 登记的「key-usage.js 用 Math.max(...hit.map(...)) 展开，超长窗口理论上 RangeError（未复现）」。本批先给复现证据或边界证明，再决定修法。
3. **P23-3**：在 src/key-usage.js、src/key-quota.js、src/sse-write.js、src/web-pool.js、src/admin/routes/reqlogs.js 里找**一处**仍会误判成功/失败、返回不稳定结构或丢计数的真问题，修掉并补回归。

## 1. P23-1：1xx 在真实客户端上到底怎么回事

### 1.1 协议口径（判据来源）

RFC 9110 §15.2：**客户端必须能解析最终响应之前的任意多个 1xx，即使它没预期会收到；用户代理可以忽略意外的 1xx。** 也就是说：只要一个客户端把 102 当成最终响应、按最终响应结束这次请求，它本身就违反协议——哪怕它「没预期」收到 1xx。

所以本条的判据不是「102 是否规范」（它规范），而是**在真实客户端上看协议口径是否被遵守**，以及「不遵守的那一类占不占实际使用面」。

### 1.2 验证方法（可重复）

- 上游桩：本进程内 http server，收到请求后延迟 D 毫秒才回 200 + OpenAI JSON（等待期零字节，正是非流式要保活的那段）。
- 网关：src/server.js（9080）真子进程，test/helpers/start-gateway.js 起（随机试绑 + /health role 校验 + settle），DUMATE_INFO_KEEPALIVE_MS=300、DUMATE_INFO_KEEPALIVE_GRACE_MS=100，走 forwardWithFallback 的非流式分支。
- 客户端矩阵：Node 原生 http（information 事件）、undici 全局 fetch、curl（含 --http1.0）、GNU wget、python 标准库 http.client、python requests(urllib3)、裸 socket（抓线上帧当参照）。
- **必须 --noproxy / trust_env=False**：本机开着 127.0.0.1:7897 代理，curl 默认会走它，而该代理把 102 直接吞掉——不剥代理变量测到的就不是本网关（这一条是实测踩出来的）。

### 1.3 结论（逐客户端）

安全（把 1xx 当 interim 忽略，最终 200 与正文完好）：Node http、undici、curl 1.1、curl --http1.0（网关按规范不发）、GNU wget、裸 socket。
误判（把 102 当最终响应、提前结束、正文为空）：python 标准库 http.client 以及上层 urllib3 / requests。

归因是 **python 这一栈**：http.client 的 begin() 只跳过 100 Continue，其余 1xx 一律当成最终状态行返回（CPython 3.12 行为），urllib3 / requests 只是继承了这个行为。

### 1.4 要不要做开关：要，而且不能靠降频

- 「降低默认频率」**救不了**这一类客户端：只要在最终响应之前发过哪怕一个 102，它就当场结束。频率只改变「多久踩一次」，不改变「踩了就废」。
- 「不发 1xx」又会让 P22 修掉的 50.6 秒零字节静默回归（客户端/代理按头超时掐断）。
- 所以正确形状是**一个能整段关掉的开关**：DUMATE_INFO_KEEPALIVE_NONSTREAM=0|off|false|no 时非流式一个 1xx 都不发；缺省保持 P22 口径（开）。
- 默认值本批**不动**：改口径属于策略决定，需要「部署里到底有没有 python 客户端」的事实，主控/用户拍板前不擅自翻转；BACKLOG 里挂「是否把默认改为关」的待定项。
- 作用域只到非流式（startDeferredInfoKeepalive）。流式那份 startInfoKeepalive 是 P20/P21 的既定口径，客户端本来就在吃 SSE，不受这个开关管。

### 1.5 实现要点

- 开关解析放在 src/sse-write.js 的 nonStreamKeepaliveEnabled()，与 infoKeepaliveGraceMs() 同一个「env 的唯一解析点」风格。
- 关掉时返回**同形状 no-op 句柄** { stop(), ms:0, graceMs:0, disabled:true }：9080 一处 + 9084 三处调用点都不需要知道开关存在，也不会因为句柄缺 stop 而抛错。

## 2. P23-2：Math.max 展开缺口

### 2.1 机制与上限（实测）

展开传参（f(...arr)）的参数个数有上限，越过就是 RangeError: Maximum call stack size exceeded。Node v26.13.1 实测（Ubuntu WSL）：

    --stack-size=600   → 上限 76318（再叠 800 层深栈：65892）
    --stack-size=984   → 上限 125470（深栈 115044）  ← 缺省
    --stack-size=1600  → 上限 204318（深栈 193892）

结论：这不是一个固定常数，**跟着栈预算走**，深栈 + 小栈的部署上限会掉到 7 万以下。

### 2.2 可达性边界

- reqlog.read 只读主文件（不读 .1 归档），轮转上限 MAX_BYTES = 32MB。
- 真实账本 49 行：最短一行 348 字节、p50 901、max 1868。
- 于是单 key 窗口最多约 32MB/348B ≈ 96342 行。
- 默认栈上限 125470 > 96342（差 23%，当前不可触发）；但 --stack-size <= 800 时上限已低于 9.6 万，**小栈/深栈部署会真触发**，表现为 GET /v1/usage 500。

### 2.3 修法

改成一次遍历取最大（reduce），语义与 Math.max(...hit.map((r) => Number(r.ts) || 0)) 逐字等价：缺失/非法 ts 落成 0（Number(r.ts) || 0）、空窗口仍回 null、重复值不变、负值也不会被 -Infinity 初值带偏（hit.length 已守卫）。**统计口径一个字不改。**

## 3. P23-3：/sessions 的 cancelled 算完即丢

- P21-2 定了「499 = 客户端主动中断，单列，不算失败」；src/admin/routes/reqlogs.js 的会话聚合里确实有 s.cancelled++ 与 else if (r.status >= 400 || r.status === 0) s.failed++。
- 但把它映射成响应对象时**漏了 cancelled**：返回结构只有 turns / failed，界面拿不到取消数，turns 与 failed 之间永远差一截；同一批数据在列表页（type=cancel）和 /v1/usage（cancelled 字段）都能看出来，只有会话页看不见。
- 这属于「返回不稳定结构 + 丢计数」：计数器算了，字段没出。修法是补一个 cancelled: s.cancelled（无 499 时恒为 0，不是条件字段）。

## 4. 其它候选（查证但不成立，本批不改）

- reqlogs.js 列表 note 里 Math.round(32 * 1024 * 1024 / 1024 / 1024) 恒为 0，文案会显示「主文件最多 0MB」：属**展示文案**错误，不影响成功/失败判定、结构与计数，按「只修一处」的纪律登记不改（见落地记录的查证清单）。
- web-pool.js 774/913 的 4xx 分类（401/402/429 之外不惩罚）：与 upstream-errors.classify 的口径一致，未见反例。

## 5. 验收口径

- run-all 连续三次全绿；verify-release-hygiene 全绿；契约矩阵默认与 CONTRACT_MATRIX_STRICT=1 都全绿。
- 改了统计/额度口径的部分：相关测试压测 10 轮 100% 通过（本批是 /v1/usage 聚合与 /sessions 聚合）。
- 不 push、不发版、不打 tag、不动版本号/锁文件/CI。
