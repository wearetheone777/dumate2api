# 离线验证脚本索引

> **这一页只回答两个问题**：改完某块代码该单点跑哪个脚本、那个脚本锁的是哪条不变量。
> 行为的**实测依据、口径推导、踩坑原文在对应通道文档**（见末尾「细节正文在哪」），本页不重述——
> 同一事实写两份迟早不一致。
>
> 覆盖面提醒：`npm run verify`（`node test/run-all.js`）会自动发现并跑
> `test/unit/*.test.js`、顶层 `test/*.test.js` 与全部 `test/verify-*.js`（顶层测试
> 2026-12-17 起纳入，此前只在 `npm test` 里跑）；`npm test` 只跑前两组单测。
> 所以本页是**定向复测用的索引**，不是手抄整套回归。全量跑若见失败，**先单跑复核——
> 单跑绿就不是回归**。口径依据：2026-12-25（P20 批）按并行口径实测 44 轮约 4.1 万用例
> **0 失败**（26 轮 `test/*.test.js` + 10 轮含 `test/unit` + 8×2 轮双套件争用），端口/临时目录/
> 全局状态/时钟/定时竞速五类风险逐条审计均不成立；文件数与来源见 `docs/LANDING-2026-12-25-P20.md`。

**通用前提**：下列脚本**全部离线**——不需要起任何服务，多数也不需要账号与网络。
**唯一例外是 live 脚本**（`verify-ccswitch.js` / `verify-live-smoke.js` /
`verify-web-gateway-live.js` / `verify-web-gateway-tools-live.js`）：默认不进离线回归，
`node test/run-all.js --live` 才跑，且先在 `test/helpers/live-gate.js` 探目标端口——
未监听记 skip 不记 fail。

**live 集里的两条会真调模型、消耗积分**（P39，P41 扩到 5 次）：`verify-ccswitch.js`
（3 次：chat + Anthropic 流式 + Responses 非流式）与 `verify-web-gateway-tools-live.js`
（2 次：非流式 + 流式工具调用），合计封顶 5 次，额度登记在
`test/helpers/live-gate.js` 的 `REAL_REQUEST_BUDGET`。两道闸保证默认不花积分：
`selectVerifyScripts()` 在不带 `--live` 时把 live 脚本全部排除；脚本自身还要求
`DUMATE_LIVE=1`（`run-all --live` 会给 live 子进程带上）。**不带 `--live` 跑全量回归
一条真实请求都不会发**，离线单测 `test/unit/p39-live-real-budget.test.js` 锁这一条。
每个用例自带 `DUMATE_POOL_STATE` 临时文件隔离；读 livecfg 的模块在测试里必须钉住
`DUMATE_ADMIN_DATA`，否则本机面板配置会让断言机器相关。

**⚠ 会发请求的测试必须把 `DUMATE_ADMIN_DATA` 指到临时目录（`test/helpers/tmpdir.js` 的
`tmpDir()`），不许用仓库 `data/`。** 2026-12-16 实测：几个起真 `server.js` / 调 chatlab
路由的脚本钉在 `data/`，每跑一次回归就往真实 `data/requests.jsonl` 追加假行——累计
污染 1330 条 `env:DUMATE2API_KEY`（ua/account 全空）+ 388 条 `tok=10+5` 的 chatlab
固定回包，把日志与 `/sessions` 的 coverage/`switches` 统计一起带偏。已修
`verify-fallback-stream-pipe` / `verify-dumate-source` / `verify-dumate-discovered-port` /
`verify-chatlab-channel` 四个，静态防回归在 `test/unit/test-data-isolation.test.js`（3 项）。

## 跨通道

| 命令 | 锁什么 |
|---|---|
| `node test/verify-channel.js` | 通道过滤（复用管理端路由与 qwenwork 模块读落盘数据，12 项）：搭子/千问过滤、历史记录归属、积分 `req_id` 配对。**改完通道相关代码先跑它** |
| `node --test test/unit/p16-direct-error.test.js` | 直连通道错误封套（P16-1）与已发头安全收尾（P16-3），5 项纯离线。锁两件事：`directErrorResponse` 在 429/502 下的三协议形状与稳定 code（Anthropic `type:'error'+error.type+code`、Google 数字 `code`+`status`、OpenAI `rate_limit_error`/`api_error`），以及 `Retry-After` 只由 `retryAfterMs` 换算、无值时不编造；`safeSendErrorJSON` 在 `headersSent` 后**不得再 writeHead**（旧 `sendJSON` 在这里抛 `ERR_HTTP_HEADERS_SENT`，而 `dispatchDirect` 的注释误以为「由它内部吞」）、已发头未结束必须 `end()` 收尾、已结束不重复 `end()` |
| `node --test test/unit/p16-upstream-envelope-parity.test.js` | 9080/9084 上游失败封套一致性（P16-2），4 项纯离线：`upstreamErrorBody` × 3 协议 × [429,500,502,503,504] 的 `code`/`type`/`googleStatus`；`retryAfterHeaders` 的边界（0/-5/'abc'/undefined→null）；源码守卫——`server.js` 不得再出现 `Upstream parse error` 与 `status:'INTERNAL'`（9084 同场景是 `upstream_error`/`UNAVAILABLE`）、`respondDirectError` 必须调 `directErrorResponse`、`web-gateway.js` 仍走同一份 `upstreamErrorBody`/`retryAfterHeaders` |
| `node --test test/p16-direct-inject.test.js` | 直连通道失败注入下的三协议真实 HTTP 封套（P16-1），2 项：用 `test/helpers/start-gateway.js` 起 9080 + 仅测试 env `DUMATE_DIRECT_FAIL_INJECT`（注入点在 `handleDirectChannel` 的 try 内），断言 429/500 在三协议下的形状与 `Retry-After`；反向对照——不设该 env 时同一请求不得出现 429 与注入文案。先红证据：改前 Anthropic 路径收到 `{"error":{"message":"qianfan 没有可用账号","type":"api_error"}}` |
| `node --test test/p17-direct-real-failures.test.js` | 直连通道**真实**失败分支（P17-1，2 项 / 24 格，起真 9080 子进程、**不设** `DUMATE_DIRECT_FAIL_INJECT`）：①没有账号 → 路由层就绪判定 503，四通道 × 三协议封套各自正确、不编 `Retry-After`；②账号齐全但全部软冷却 → 真正进 provider 选号失败，断言 `qwen/` 429+`rate_limit_exceeded`+RA、`traework/` 503+`upstream_error`、`qoder/` 429+RA（修 `opts is not defined` 前是 502）、`workbuddy/` 429+RA（修前 502「没有可用账号」）。改完直连 provider 的失败分支先跑它 |
| `node --test test/unit/p17-upstream-failure-matrix.test.js` | 五类上游失败 × 三协议 × 两端口 30 格对照 + 2 格守卫（P17-2，3 项）：`test/helpers/p17-web-pool-stub.js` 用 `NODE_OPTIONS=--require` 预载（9084 只打固定 https 云端域，离线起不了真套接字假上游），逐格断言 `status` / `code` / `type` / `Retry-After`；守卫一：「池回 status:0 两端口都必须给合法状态码、不许挂死」，守卫二：「9080 chat 的上游错误体仍逐字节透传（P13-2 口径）」 |
| `node --test test/unit/p21-info-keepalive.test.js` | 首帧前 1xx 保活 helper 与 9084 范围（P21-1/P21-3），7 项纯离线：102 不提交最终状态码、头一发出即自停、HTTP/1.0 不发；9084 流式长等待真有 102（非流式自 P22 起改为「延迟窗口内不发、真慢才发」，见下面 P22 三条）；池层 `status 0` → 响应 502 **且埋点也 502**；外加 9080 侧改动（中断钩子 / 499 归一 / 等待期保活）的静态守卫。改 `sse-write.js` / `web-gateway.js` 先跑它 |
| `node --test test/p21-keepalive-cancel-9080.test.js` | 9080 的两条落地行为，3 项（`start-gateway` 起真网关 + 进程内假上游，全离线）：流式上游 400ms 才回首字节时客户端**先收 102 再收 200**、非流式不发 1xx、客户端 120ms 中断后请求日志是 **499 + `client_cancelled`**（改前是 200）。改 `server.js` 的 `logRequest` / `forwardWithFallback` 先跑它 |
| `node --test test/p22-nonstream-keepalive.test.js` | 非流式长等待的延迟 1xx 保活（P22-1，7 项纯离线）：grace 窗口内不发 / 窗口后发 / `stop()` 后不再发、`graceMs=0` 与 P21 行为一致、窗口内 `headersSent` 自停、env 缺省 3000 与坏值回落、源码判据（9080 `else startDeferredInfoKeepalive` + 9084 三处）、9080 端到端「700ms 上游 + grace 100ms → 先 102 再 200」与「默认窗口下 300ms 快请求 0 个 1xx」。**P38 起开关默认关，本文件里要真发 1xx 的用例都显式 `DUMATE_INFO_KEEPALIVE_NONSTREAM=1`**。改 `sse-write.js` / `web-gateway.js` 非流式分支 / `server.js` 的 `forwardWithFallback` 先跑它 |
| `node --test test/p22-cancel-quota.test.js` | 客户端中断后的额度桶归属（P22-2，2 项，`start-gateway` 起真网关 + 进程内桩上游）：9080 **流式**中断后上游被读干净、日志恰好 1 行 `499/client_cancelled`、`total_tokens` 与 `data/key-quota.json` 的桶 tokens 都等于上游真实 usage、桶 requests=1、上游 `aborted=0`；9080 **非流式**中断同样只扣一次。改 `server.js` 流式分支的收尾/断连处理、或 `key-quota.addTokens` 挂钩先跑它 |
| `node --test test/unit/p22-key-usage-cancel.test.js` | `GET /v1/usage` 的 499 口径（P22-3，2 项）：喂 200/500/499 三段 → `requests=3 / failed=1 / cancelled=1`，`requests = ok + failed + cancelled` 自洽，token 聚合不受口径影响；无 499 时 `cancelled=0` 且 `failed` 与旧口径逐字相同。改 `src/key-usage.js` 先跑它 |
| `node --test test/p23-client-1xx-compat.test.js` | 非流式 1xx 保活的**真实客户端**兼容性（P23-1，9 项，起延迟 1500ms 上游 + 9080 子进程）：node http / undici / curl（-v 见 102）/ curl --http1.0（网关不发 1xx）/ GNU wget / 裸 socket 全部拿到 200 且正文完好；python 栈（http.client/urllib3/requests）把 102 当最终响应的行为被钉成证据；开关显式 `0` 时 0 个 1xx 且 python 恢复正常；开关 env 解析表与 no-op 句柄形状（**P38 起缺省关，矩阵部分显式设 =1**）。改 src/sse-write.js 的非流式保活先跑它 |
| `node test/verify-client-1xx-compat.js` | 同上矩阵的**可重复执行版**（约 13 秒，进 run-all 离线集合）：打印逐客户端结论表 + curl -v 片段 + 裸 socket 帧序列；「应当安全的客户端」全绿才 exit 0，python 栈作为已知非合规单独报告（不让脚本恒红）。**P38 起脚本显式 `DUMATE_INFO_KEEPALIVE_NONSTREAM=1`**（默认关）。想复现「哪些客户端会被 1xx 误判」直接跑它 |
| `node --test test/p38-nonstream-keepalive-default.test.js` | 非流式 1xx 保活**默认值翻转**（P38，5 项）：未设置=关（no-op 句柄 + 0 个 1xx）/ 显式 `1/on/true/yes`=开（大小写与空白不敏感）/ 显式 `0/off/false/no`=关 / 非法值=关（fail-safe，写错不会反而打开）+ 默认关时真实 9080 对慢上游（1200ms）零 1xx、正文完好。流式保活不在这个开关范围内。改 `src/sse-write.js` 的 `nonStreamKeepaliveEnabled` / `startDeferredInfoKeepalive` 先跑它 |
| `node --test test/unit/p23-key-usage-maxspread.test.js` | /v1/usage 的 Math.max(...) 展开缺口（P23-2，4 项）：20 万点展开必抛 RangeError（reduce 不会）的机制证据、展开上限随 --stack-size 变化的边界、20 万行窗口回归（last_request_at 取最大 ts 且 requests/tokens/cancelled 口径不变）、缺失/非法/单行/重复/空窗口的语义等价。改 src/key-usage.js 的 aggregate 先跑它 |
| `node --test test/unit/p24-key-usage-status0.test.js` | `GET /v1/usage` 的 **status 0（中断）**归属（P24-3，3 项）：喂 200 / 500 / **0** / 499 四行 → `failed=2 / cancelled=1`，`requests - failed - cancelled = 1`；**跨页一致**——同一批行驱动管理端 `?status=err`，断言两边失败条数相等（改前 1 vs 2）；无 status 0 时数值与旧口径逐字相同。改 `src/key-usage.js` 的 `aggregate` 先跑它 |
| `node --test test/unit/p24-reqlogs-capacity-note.test.js` | 列表页容量文案的**单一来源**（P24-2，3 项）：note 的 MB 数必须等于 `reqlog.MAX_BYTES / 1MiB`（改上限即改文案）、不得出现「最多 0MB」、必须写出字节数且不出现 GB。改 `src/reqlog.js` 的 `MAX_BYTES` 或 `src/admin/routes/reqlogs.js` 的 note 先跑它 |
| `node --test test/unit/p25-rotated-path.test.js` | 管理端列表页 `rotated_file` 的**平台分隔符**（P25-1，2 项）：临时数据目录里预置 `requests.jsonl.1`，断言 `rotated_file` 恰等于 `path.join(LOG_DIR, FILE + '.1')` 且 `fs.existsSync` 为真（**展示即落位**）；再注入 `path.posix` / `path.win32` 断言两种分隔符都由 `path.join` 决定（Windows 规则在 POSIX 主机上无原生构造，只能注入）。改 `src/admin/routes/reqlogs.js` 的 `rotatedPathOf` 或 `src/reqlog.js` 的 `FILE` 先跑它 |
| `node --test test/unit/p25-usage-merged.test.js` | 额度视图的**跨进程合并读数**（P25-2，4 项）：子进程写桶并 `flushNow` 后，本进程 `todayOf` 仍是 0（偏低的原因）而 `readTodayMerged` 看得见 2；本进程未落盘的 pending 也计入；**单进程不变** —— `evaluate` 用合并读数与用内存读数的 `JSON.stringify` 逐字相同（落盘前/后各一次）；`key-quota.json` 被运行期删掉时 `max` 兜底不倒退。改 `src/key-quota.js` 的合并逻辑或 `src/key-usage.js` 的 `keyQuotaView` 先跑它 |
| `node --test test/unit/p25-usage-two-ports.test.js` | **两端口额度口径实测**（P25-2，1 项，`start-gateway` 起真 9080 + 9084、共用 `DUMATE_ADMIN_DATA`）：9080 三发 + 9084 一发（鉴权通过但路由不存在的 GET，validate 先跑故每发都计配额），等账本合并出真值 4 后，**两个端口的 `/v1/usage` 都必须报 4**。修前代码上的失败原文：`9080 必须看到全家用量 4（只看到自己那 3 发即为偏低），实际 3`。改额度口径/合并读数先跑它 |
| `node --test test/unit/p25-reqlogs-bad-percent.test.js` | 查询串**非法百分号编码**的归属（P25-3，3 项）：`limit/days/offset/status/channel/region/sort/session` 八个坏值一律不抛 `URIError`、回落缺省（limit 50 / offset 0 / 全部行）；合法参数逐字不变（`limit=7` 仍 7、`status=err` 只命中 500 那行、499 不进 err）；`/sessions` 走同一份 `dq`。改 `src/admin/routes/reqlogs.js` 的参数取值先跑它 |
| `node --test test/unit/p26-admin-request-errors.test.js` | 管理端**请求错/服务错**分类（P26-2，7 项，假 res 直调 `router.handle`）：正常路由 200 原信封；`URIError` → **400 `invalid_encoding`**；未知异常 → 500 `internal_error`（逐字不变）；请求体超限 → **413 `body_too_large`**（改前 500）；坏百分号编码的路径段不抛且原样交给 handler（`%E4%BD%A0` 仍解码成「你」）；所有 4xx/5xx 体的键集合必须**只有** ``error``。改 `src/admin/errors.js` / `router.sendError` / `readBody` 先跑它 |
| `node --test test/unit/p26-admin-input-e2e.test.js` | 管理端输入面的**端到端锁**（P26-1/2，1 项含 7 条断言，起真管理端子进程 + `role=admin` 校验 + 临时 data 目录）：未认证 401 `unauthorized`、未知路径 404 `not_found`、坏 JSON 400 `invalid_json` **三条老入口逐字不变**；`?level=%zz&keyword=%E0%A4%A&channel=%` → 200 日志信封（改前 500）、`/reqlogs/%zz` → 400（改前 500）、2MB 体 → 413（改前 500）、`?limit=%zz` → 200 且 limit=50（P25 口径）。改任何 admin 参数取值或 server 的 catch 先跑它 |
| `node --test test/unit/p26-stats-cancel.test.js` | 管理端用量统计的 **499 口径**（P26-3，4 项）：喂 200/500/0/499 四行 → `summary.today.failed=2 / cancelled=1` 且 `ok+failed+cancelled=requests`；`/daily` `/by-model` `/by-path` 每个桶都单列 `cancelled`（无 499 恒 0）；无 499 时 `failed` 与旧口径逐字相同；`/recent?status=499` 仍按码筛。改 `src/admin/routes/stats.js` 先跑它 |
| `node --test test/unit/reqlogs-sessions.test.js` | 会话分组 /sessions：换号计数（A→B→A=2、缺账号归因时 switches=null）+ P23-3 的 499 单列（cancelled 必须出现在响应里、turns = ok + failed + cancelled、无 499 时恒 0）。改 src/admin/routes/reqlogs.js 的会话聚合先跑它 |
| `node --test test/p18-traework-cooldown.test.js` | traework 选号失败分档（P18-1，2 项 × 三协议）：软冷却（`cooldown.kind='soft'`）→ 429 + 正整数 `Retry-After` + `rate_limit_exceeded`/`RESOURCE_EXHAUSTED`；硬冷却（`kind='hard'`）→ 503 且不编 `Retry-After`。改 traework 选号/收场先跑它（`test/p17-direct-real-failures` 的 traework 期望已同步为 429） |
| `node --test test/p18-google-stream.test.js` | 直连 Google 流式不许回 200 空体（P18-2，3 项）：翻译器零字节 → 502 Google 封套；有帧 → 200 非空（防误伤）；直连全软冷却 + 真实 HTTP `:streamGenerateContent` → 429 + `Retry-After`。改 `src/google.js` 翻译器或 `handleDirectChannel` 流式收尾先跑它 |
| `node --test test/p18-upstream-empty-body.test.js` | 搭子链路上游 200 无载体字段（P18-3，2 项）：桩上游 `{}` → 502 `upstream_error`（Google 封套，文案 `missing required fields`）；正常 `choices` 不误伤。改 `handleGoogleGenerateContent` 非流式成功分支先跑它 |
| `node --test test/p19-anthropic-error-shapes.test.js` | 9080 /v1/messages 全部失败面 × Anthropic 封套（P19-1，14 项）：请求侧 4 面、网关侧 2 面（含 channel_unavailable / route_group_unavailable 稳定 code）、图片超限 413、上游 401/403/429/500/非 JSON/缺字段/连接重置、两个不误伤格 |
| `node --test test/p19-anthropic-stream-failure.test.js` | 流式 /v1/messages 不许把上游 error 帧与零帧收成合法空回合（P19-3，5 项）：error 事件 + 不发 message_stop；空 delta 帧不误伤 |
| `node --test test/p20-google-keepalive.test.js` | 直连 Google 首帧前的保活（P20-2，5 项）：头发出前发 102 过渡响应且**不提交**最终状态码；上游不完整行到达即发头、之后不再发 1xx；零字节收尾仍 502 封套；发头后沉默有 `: ping`；真套接字上 102 不抢最终状态码。改 `src/google.js` 的 `translateStreamToGoogle` 或 `src/sse-write.js` 先跑它 |
| `node --test test/p20-fallback-web-zero-stream.test.js` | 网页回落流式零字节伪成功（P20-3，2 项）：上游 200 + 0 字节 → `ok:false` + 502 + `code:upstream_error`；有正文帧的正常流仍 200 不误伤。改 `src/fallback-web.js` 流式成功分支先跑它 |
| `node --test test/unit/p19-traework-last-error.test.js` | traework 已选中账号后失败的归因（P19-2，3 项）：凭证失效 → 401 + code auth_error；真 5xx 保留 503；isAuthFailure 纯判据（429/5xx/超时不算） |
| `node --test test/unit/p17-upstream-shape.test.js` | 上游 2xx + 缺关键字段被当成功（P17-3，4 项）：`src/upstream-shape.js` 判据矩阵（空对象/只有 id+usage/错误信封不可用；`choices:[]`、`content:[]`、`candidates:[]`、思考块、工具调用仍可用），9084 三协议 handler + 9080 `fallback-web` 非流式链路在空对象下必须 502 `upstream_error`，正常 `choices` 不误伤 |
| `node test/verify-stream-error-termination.js` | 直连通道失败必须让翻译器收尾而非裸 `res.end()`（崩溃级，11 项）。`FAKE_QODER_MODE=post\|pre` 两种错误形态：`post` 先吐一帧再报错（与 `err.sent` 同形），`pre` 一帧都不吐就报错（模拟额度耗尽） |
| `node test/verify-display-name.js` | 搭子账号显示名解析：占位名识别、优先级、空值边界 |
| `node test/verify-session-key-logging.js` | 四个协议入口都必须把会话键落进请求日志（12 项，起子进程网关 + 假后端）。锁两件事：**漏一个入口不会报错**，只会让那条通道的行恒空（2026-12-16 实测搭子占日志七成全是空键）；**跨协议同口径**——同一段对话经 OpenAI chat / Responses / Anthropic / Google 进来必须得到同一个键。另带两个反向对照：换 system 要换键、取不到首条 user 要留空 |
| `node test/verify-google-models-catalog.js` | `/v1beta/models` 接真实清单（P1-4 + P3 批，41 项，起网关 + 打桩 fallback-web，零真实上游）。锁：**两个入口的通道集合必须一致**（清单只有一个构建函数 `buildModelRows`，谁再各写一份就红）；**列出的名字逐个能打通 `generateContent`**——带斜杠的调用名（`qwen/pro`、`dm-auto-model/text.L0`）依赖路径正则不排除 `/`，改成 `[^/:?]+` 会截断成 `qwen` 撞 404/unknown_channel，而那时真实账号不存在反而测不到，所以另有源码级字面守卫；无 chat 语义的伪模型（`dumate-points`）不得出现在 Google 入口。**P3 追加**：单模型检索与清单同一条（含 `%2F` 编码、hiddenModels 对单取也 404、dumate-points 404、未知 404 形状）；`:countTokens` 零上游调用且 totalTokens 符合估算（7）；两个新 handler 必须复用 `buildModelRows` / `toGoogleModel`（源码级守卫） |
| `node test/verify-web-invariants.js` | 前端静态不变量（15 项，扫 `web/src` 137 个文件 + `src/` 后端 236 个文件，含扫描器自检）：① axios 错误串只能经 `errText()`（`.response?.data?.error\|message` 仅允许在 `utils/errText.ts` 与 `api/client.ts`，任意变量名都抓——`e2` 那种漏网同形会报）；② 每个调用 `.setOption(` 的函数体必须有 `clientWidth` 零宽守卫；**③ D 写处理函数必须有角色守卫**（判据只用两条可推导事实：函数体出现 `client.post/put/patch/delete`，或调用 api 层**被证明会发写请求**的具名函数——名单扫 `web/src/api/*.ts` 推导、不写死，新增写接口自动纳入管辖。曾经用动词表匹配 `x.verbY(` 命中 93 处全是误报（`parts.push`/`router.push`/`clipboard.writeText`），**不要退回那种写法**，误报多的规则会被放宽到失效）；**④ E 角色守卫极性**（`readonly = computed(() => !isAdmin.value)`，所以早退条件必须是 `readonly.value`；写成 `if (!readonly.value) return` 就是「admin 被自己的守卫挡住、viewer 放行」——`126b629` 有 17 处这么写并随 v2.5.0 发出，静默无报错）；**⑤ F seq 取号必须判废**（`const seq = ++xxxSeq` 后同函数内必须有 `seq`/`xxxSeq` 的相等或不等比较，否则慢的旧响应盖掉新结果）；**⑥ G 退役端口 9082/9083**（出现在可执行代码＝硬失败，端口统一后只有 9080/9081/9084；出现在注释但前后 3 行无「旧/统一/历史」说明＝软失败；9084 遗留网关在服役，明确排除）。2026-12-23 三批前端巡检没有自动化覆盖，本脚本替代「真机走查 + 手工 grep」 |
| `node --test test/unit/key-quota-evaluate.test.js` | Key 每日额度视图（13 项，纯离线）。首要不变量是**两个视图不能互相打脸**：`evaluate()` 说 remaining>0 时 `check()` 必须放行、说 blocked 时 `check()` 必须挡（成对断言 + remaining 单调不增 + `used + remaining == limit`）——判据只有一份实现（`check()` 消费 `evaluate()`），写第二份迟早漂移成「界面说还剩 1 次、下一发吃 429」。另锁三态（未设限额=null 不是 0／`DUMATE_KEY_QUOTA=0` 时 `disabled:true` 且 blocked 全 false 且**不报 resets_at**）、家庭桶 blocked_by 区分 self/family、`used` 可由调用方注入（管理端进程内存恒空，得能喂读盘数字）、**evaluate 只读**（连查 5 次计数器不变——自查端点每查一次烧一发是不可接受的） |
| `node --test test/unit/key-usage-quota-exempt.test.js` | `GET /v1/usage` 超限 Key 的可用性（真起子进程网关 + 真打 HTTP，keys.json / key-quota.json 预置到临时目录）。三条一起锁：**数据面照旧 429**（豁免只开给这一条只读路径，不能把限流本身拆了）；**超限的 key 必须查得动**（`quotaExempt`，否则最需要答案的人被自己的 429 挡在唯一能给答案的端点外）；**连查 3 次配额计数不动**（不豁免则每查占一发，越查越紧、端点自我拆台）。反向验证过：把 `quotaExempt` 改回 `false` 即红，且错误体会显示「今日请求数 6/2」——多出的那 1 就是那次自查自己烧的 |
| `node test/verify-server-p0.js` | 搭子 P0 融合（2026-12-17）的 server 接线（36 项，打桩 fallback-web）：四个协议入口都调用 `fixDumateOutbound`（工具 schema 补 type / 消息 name 128 上限 / tool arguments 转字符串 / 纯工具 content null / parallel_tool_calls 移除）；四个协议入口的 429 都以 JSON 错误体 + `Retry-After` + `X-Dumate-Cooldown-Ms` 回给客户端；流式已提交后空闲超时 OpenAI 发 `sse_idle_timeout` 错误帧 + `[DONE]`、Responses 发 `response.failed`、Anthropic `message_stop` 收尾且进程存活 |
| `node test/verify-dumate-throttle-parity.js` | 搭子纳入统一风控闸门（P1-1，18 项，全离线零外呼）。首要不变量是**默认与现网逐字节等价**：knob 未设时 `pool.pick` 不收 `inFlightMax` 覆盖、exclude/model/paid 原样透传、选号顺序不变、单号仍是池默认 4 才 busy——`web-pool.pick` 同时服务 9080/9084/MCP/媒体（require 命中 18 处），改坏了不会报错只会静默换号。其余四条：面板优先 env 且**现读**（写完下一次 pick 即生效，重置即回等价）；间隔只延后首轮选号、**不产生 429 也不写惩罚**（`soft_streak`/`cooldown`/`breaker` 快照比对）、带 exclude 的换号轮完全不看间隔；「全候选都在间隔内」时**刻意放宽一次**（与 channel-pool 全忙返回 null 不同——搭子号少，硬拦会把慢点发变成用户看得见的 503，改回硬拦这里会红）；`dumate` 无 retryMax（`knob()`→null、`source='unsupported'`、写面板 strict 抛错）+ `GET /throttle` 的 knobs 数组形状与 `POST /pool-revive channel=dumate` 按 web-pool 匹配裸数字 uid |
| `node test/verify-dumate-rate-monitor.js` | 倍率自动重测的**默认关闭**与计费上界（P1-2，13 项 check，全离线：注入假 deps + 假时钟，零真实外呼）。首要不变量是「**未授权时零请求**」：`enabled:false` 时 `runScheduled()` 连账号清单都不读（`snapshotBalances`/`call` 的调用数必须为 0）——这条一旦破，用户没开监控就开始烧积分，且不会有任何报错。其余：只重测新鲜度超期的模型（`fresh` 的跳过并记 `reason`）；每账号每日上限触顶后**剩余模型全部记 `capped`**（静默吞掉就等于谎报本轮覆盖面）；两个上界（单轮模型数 × 日上限）相互作用时如实说明；排程抖动**只延后不提前**（提前 = 刚保存配置就挨一次计费探针）；`configure()` 是 all-or-nothing（`{enabled:true, intervalDays:999}` 必须整份不写，否则一次失败保存就把计费排程悄悄打开了）；三个管理端端点的响应键集与 `dumate-billing` 口径字段一致 |
| `node --test test/unit/web-pool-resilience.test.js` | 限流/看门狗纯离线（8 项，劫持 `https.request`）：`guard-retry-after-ms` 优先于 `retry-after` 并钉进软冷却；多账号全 429 → 429 + 最小 retryAfterMs；全池软冷却短路回 429 不取票；200 SSE 仅 keepalive → 504 idleTimeout 且前导心跳不外泄/不置 committed，可换号成功；keepalive 后真数据不误杀且逐字节透传；已提交后超时返回 committed + 504；流式 429 onStatus 带响应头、错误体不进 onChunk 而随结果带出 |
| `node --test test/unit/p28-rate-limit-source.test.js` | **429 来源标记**（issue #35，P28 批，7 项，全离线劫持 `https.request`）。锁四件事：①**复现核心路径**——单账号连发两条，第一条上游 429（`source:'upstream'`），第二条被网关短路（`source:'gateway'`、零上游调用）；②`failoverSummary` 来源判据——全池软冷却短路 → `gateway`、所有尝试都吃上游 429 → `upstream`；③`fallback-web`——无上游错误体时合成 429 体带 `source` + 响应头带来源，有上游错误体时体逐字节透传（P13-2 口径）来源靠头；④单账号排队上限恒等于 1（`maxAttempts=3` 但 `tried` 集合挡住后续）。另锁 `upstreamErrorBody` 的 `source` 字段只在 429 出现、非法来源不输出。**改 429 来源标记或 `failoverSummary`/`fallback-web` 的 429 出口先跑它** |
| `node --test test/unit/p29-alert-history.test.js` | **告警事件历史流水**（#32「事后能翻账」，P29 批，8 项，全离线注入假 io / 假 history）。锁三件事：①评估的三种结局（`fired` / `silence` / `resolved`）都落历史且带 `trigger`（`auto`=排程、`manual`=界面点评估）——`silence` 这条必须存在，否则事后分不清「命中但静默窗内没推」与「根本没命中」；②只追加流水：读回倒序、`limit` 生效、坏行静默跳过、文件缺失给空数组；③`assess()` 的历史写入**缺省 no-op**（注入假写入器零写盘），直接调用不污染真实 `data/`。**改 `src/admin/alerts.js` 的 `assess()` / `appendEvent` / `readHistory` 或 `GET /api/admin/alerts` 的 `history` 字段先跑它** |
| `node --test test/unit/fallback-retry.test.js` | fallback-web 伪上游错误面（5 项）：非流式 429 透传上游错误体 + Retry-After（向上取整）+ X-Dumate-Cooldown-Ms；流式 onStatus 4xx 不提前 settle（留出 failover 换号成功的可能）；HTTP 200 + body `user_rate_limit_exceeded` 翻 429 并带守卫头换算；已提交空闲超时 emit `sse_idle_timeout` 且不伪造 end；未提交仅 keepalive 超时回 504 JSON |
| `node --test test/unit/retry-after.test.js` / `sse-activity.test.js` | 解析与状态机纯函数：guard 毫秒优先 → retry-after 秒/HTTP-date；响应头换算；SSE 注释/空行/空 data 不算正文、`data:` 前缀跨 chunk、空 data 夹在正常帧间不续期 |
| `node --test test/unit/dumate-body-fix.test.js` / `image-inline.test.js` | P0-3/P0-4 纯模块（14 项）：schema 修形（缺 type/布尔/null/type 数组/required 清洗/$ref 内联/空 tools/扁平工具）、arguments 对象转串、纯工具 content null、消息 name 截断带稳定哈希且不动工具声明名；远程图内联去重/失败保留原 URL/SSRF 私网拒绝（可配放行）/重定向逐跳复检与上限/凭据 URL 拒绝/开关关闭 |
| `node --test test/unit/dumate-checkin.test.js` | 搭子签到严格回读 + 并发单飞（8 项）：claim 成功后回读 `has_issued=true` 且积分正差额才 ok/写账本/记 claimed；`has_issued=false`、0 差额、回读接口失败一律 ok:false 不写账本；首查已签不打 claim；同账号并发签到只打一次 claimLoginBonus 且两调用拿同一结果。**P27（issue #34）**：上游 410105 的 `error_code` 与提示进错误文案/`last_error`/活动记录且不写账本，非业务码失败文案逐字保留、`error_code:null`（改 `doCheckinOnce` 的失败面先跑它） |
| `node --test test/unit/dumate-web-checkin-shape.test.js` | 签到桌面形状头（issue #30）与失败可观测性（P27，8 项）：claimLoginBonus 出站带齐桌面 6 件套、不传 account 时省略 device 头、只读端点仍走 web 头；**P51：`DUMATE_DEVICE_ID` 真实值覆盖账号虚拟设备头而其余 5 个头不变**；410105 原样浮出且带 `code`/`hint`，未登记码只带 code 不编提示，transport 失败 `code===null`（不写成 0）。改 `src/dumate-web.js` 的 `desktopActivityHeaders` / `claimLoginBonus` / `CHECKIN_ERROR_HINTS` 或 `src/dumate-device.js` 先跑它 |
| `node --test test/unit/dumate-rewards.test.js` | **每日奖励契约与分类（P47，20 项）**：新手引导 stage 表解析与 `start_task` 可领 / 更早阶段 manual（**偏好阶段一帧写接口都不打**）、unknown 不猜；options first-key、progress body、share 响应缺失记 null；成长任务 auto/never/manual 三分类；分享 claimed/done/有奖励无差额/410105/总额不可测/同日幂等；新手引导 claimed/积分未知/未 completed/410105/前置读取失败不 action；分享与新手失败互不连累。改 `src/dumate-rewards.js` / `src/dumate-task-types.js` / `src/reward-ledger.js` 先跑它 |
| `node --test test/unit/dumate-web-rewards-shape.test.js` | 每日奖励出站形状（P47，7 项）：6 条 console 域路径与 query 逐字、桌面头 + `csrftoken`、progress/action body、410105 提示、未登记码不编提示。改 `src/dumate-web.js` 的 `newbieTask*` / `share*` 先跑它 |
| `node test/probe-dumate-rewards.js --account N [--yes]` | 每日奖励真机探针（P47）：只读 newbie status/options + share profile；`--yes` 才发 share claim 并做 `loginBonusInfo` 前后差回读。硬预算 6 次、输出脱敏、真实 `data/` 零写入。**输出不要用 `| head` 截断**（EPIPE 前写请求可能已发出），重定向到文件再看 |
| `node --test test/unit/cookie-utils.test.js` | 引号感知 Cookie 工具（9 项，P1-2）：`;`/`=` 在引号内不拆、值首才认引号、只剥成对引号（`O'Brien` 不误伤）、同名首份生效、`buildCookieHeader` 域过滤+特殊字符加引号、`normalizeCookie` 去前缀/换行且幂等、`mergeSetCookies` 替换/追加/Max-Age<=0 与过期 Expires 删除/多份同名清旧/引号值、`extractCsrfToken`、过期与主机过滤 |
| `node --test test/unit/task-caps.test.js` / `dumate-web-tasks.test.js` | 任务/抽奖协议与日上限纯函数（10 项，P1-6）：北京日界（UTC 15:59/16:00 翻日）与跨日归零、LIMITS complete10/query3/draw3 与 consume 持久化、旧日条目清理；`strictCount`（null/布尔/对象不当 0）、`pageOpen`（显式 enabled/growth_plan_enable=false 才关闭）、`bizOutcome`（字符串码/`code:null+文案` 不当成功/410121 带出）；`draw` 的 `X-Bce-Request-Id` 头与 body `x-bce-request-id`/`request_id`/`source:pc`；`completeTask` 1000+NotInCurrentWindow 标记与 source |
| `node --test test/unit/client-shape.test.js` / `web-pool-client-shape.test.js` | 请求头形状开关与每账号虚拟设备（P1-1 离线）：默认 web 头逐字段不变（sessionKey 不外泄）；official 的官方 UA/账号头/请求 ID/Traceparent/设备头/会话归并；`deriveDeviceIdFromGuid` HMAC 向量与 `1|windows.<64hex>` 形状；设备按账号生成、落盘 `web-accounts.json`、不同账号不共享；会话 id 客户端头优先且非法/过长哈希截断；web-pool `callModel`/流式 `streamOnce` 接入同一构造点、401 强刷后 request-id/trace 换新而设备/会话不变。**P51 追加 3 项**：`DUMATE_DEVICE_ID` 让所有账号同一个设备 ID 且除设备头外逐字段不变、不写回账号库、撤配置回原虚拟值；`DUMATE_DEVICE_ID_FILE` 优先于已落盘虚拟值；web 形状不受影响 |
| `node --test test/unit/dumate-device.test.js` | 搭子可选真实设备 ID 来源（P51 / G6，8 项纯离线）：`normalizeDeviceId` 只收非空字符串（剥成对引号，拒空白/换行/超长/非字符串）；`parseDeviceIdFile` 认 `{"device_id"}`/JSON 串/纯文本/`data` 包层，**坏 JSON 返回空不把半截串塞进头**；`deviceFilePath` 未设 `DUMATE_DEVICE_ID_FILE` 时为空（默认不读文件），`auto` 按 `DUMATE_USER_DATA_DIR` > `APPDATA` 推导；优先级 `DUMATE_DEVICE_ID` > 文件 > 虚拟；文件不存在/坏 JSON/无有效字段静默回退；**桌面位置有合法文件但未显式开启 `auto` 时不读**。改 `src/dumate-device.js` 先跑它 |
| `node --test test/unit/dumate-availability.test.js` / `think-scrub.test.js` | P1-3 可用性探针结果与 P1-5 think 剥离纯模块：探针四态分类（ok/required_headers/dead/error，429/5xx 不判死）、落盘合并与 7 天 TTL 过期、只隐藏明确不可用、损坏文件从容起步；think 跨分片标签（含恰好停在 `</think>` 的边界）、大小写/属性/落单闭合/未闭合到流尾、只改 delta.content 保留 usage 与帧分隔、非流式 JSON `message.content`、`isTargetModel` 只认 gpt-6-1-sol/gpt-6-2-astra |

| `node --test test/unit/body-slim.test.js` / `model-info-availability.test.js` | P2-4 请求体无损去重（默认关）：相邻逐字节相同消息/连续 system 折叠、tool/function/带 tool_calls 的 assistant 豁免、稳定序列化区分 Infinity/-0/NaN；P1-3 接线：`dumateRows` 行带 `availability`（未探针 null），`rowsFor({visibleOnly:true})` 排除 dead/denied/required_headers（cc-switch/agent-setup 自动档位不选死模型），管理端全量仍列出 |

| `node --test test/unit/rate-limit-check.test.js` | 只读限流诊断（P2-4）：`web.api.rateLimitCheck` 只发 GET `/api/dumate/user/rate_limit/check?clientType=desktop&enableTimer=true` 并解析 `modelThrottleInfo.throttled`（缺字段=false 不冒充 0）；`GET /:id/rate-limit` 合并本仓池软冷却并带语义说明、不写账号状态；上游失败 502 / 不存在 404 |

| `node --test test/unit/upstream-errors-403-model.test.js` | 403 `model_access_denied`（含中文「无权访问/无权限」）归 `kind:model`（换模型即可用、不罚账号不进熔断）；裸 403 仍走 breaker |
| `node --test test/unit/dumate-audio.test.js` | 搭子 ASR 协议模块（9 项，P1-4）：`validateWav` 合法/非 WAV/立体声/非 16k/非 PCM16/超 60s/空数据；`bceDate` 固定 UTC；`bceAuthorization` 固定向量独立复算（BCE V1 规范）；`presignedGetQuery`/`buildPresignedGetUrl`（/v1/<key> 非对称路径）；`pickBosSession`/`pickGatewayResult`（result 数组拼接）；`transcribe` 注入 http 端到端三步形状（sessionToken 桌面头 → BOS PUT 签名头 → topspeed Bearer+账号头）与错误面（415/401/502） |
| `node test/verify-server-asr.js` | `/v1/audio/transcriptions` 双通道分派（6 项，P1-4，起子进程网关）：`dumate-asr` 非法 WAV→415 `wav_too_short`；合法 WAV 无网页账号→503 搭子选号失败；缺省 `whisper-1` 仍走 WorkBuddy（不回搭子选号错误）；未带 key→401；鉴权段 multipart 预读不破坏请求 |
| `node --test test/unit/media-bos.test.js` | 搭子参考图 BOS 上传模块（8 项，P42）：魔数识别 PNG/JPEG/WEBP 与坏魔数/短缓冲；`validateReferenceImage` 空/超限/坏格式稳定 code；注入 http 桩验 sessionToken 桌面头 → BOS PUT 签名头（含字母序 signedKey）→ 预签名 `/v1/<key>` 三查询参数；sessionToken 401 / BOS PUT 403 如实透传；坏图与缺 cookie **零出网** |
| `node --test test/unit/media-ref-route.test.js` | 管理端 `POST /api/admin/media/reference-image`（10 项，P42，真实路由表 + admin 会话）：缺参 400、mime_type 非白名单 415、坏魔数 415、超限 413、无账号 503、成功 200 形状、取 token 失败 401、BOS 失败 502、未带会话 401；所有校验先于出网 |
| `node --test test/unit/media-edits.test.js` | OpenAI 标准 `POST /v1/images/edits`（multipart 参考图生图，21 项，P46）：`parseMultipartImages` 单图/多图（`image[]` 归一）/非 multipart 400/缺 boundary/空体；`buildEditRequest` 单图与多图转 dataURL（按魔数定 content-type）、缺 image 400、缺 prompt 400、mask 400、坏魔数 400、单图超限 413、搭子模型归一（`dumate/`/大小写/`dall-e-2`）、其它通道前缀 400 `unsupported_channel`、未知前缀 400 `unsupported_model`；`handleImagesEdits` 桩 `media.generateImage` 验入参（`imageUrls` 是 `data:` dataURL）与响应 `{created,data}`、上游 5xx 透传、参数校验先于出网、鉴权段预读复用不二次读流；**临时网关子进程** HTTP 面：无 key 401、非 multipart 400、缺 prompt 400、`qwen/pro` 400、请求体超限 413。零真实上游、真实 `data/` 零写入 |

| `node test/probe-dumate-asr.js --yes [--step=session\|upload\|presign]` | 搭子 ASR 真机探针（**消耗少量额度，需授权**）：分步验证 sessionToken → BOS 上传 → 预签名 GET → topspeed 识别；已实测确认 result 平铺形状与预签名只签 host |
| `node test/probe-dumate-refimg.js --yes [--step=dataurl\|bos] [--out f.json]` | 搭子生图参考图真机探针（**生图消耗积分，需授权**；P42）：A 路验 `imageUrls` 放 dataURL 是否直通、B 路验 sessionToken → BOS PUT 图片 → 预签名 GET → 生图；临时账号副本 + 不喂池 + 输出脱敏。2026-12-29 实测两条路都端到端成功 |
| `node --test test/unit/task-runner-hardening.test.js` / `draw-all-hardening.test.js` | 任务/抽奖动作面加固（6+4 项，P1-6，全打桩）：活动页关闭显式跳过/查询失败不盲跑、complete 与 query 日上限（跳过不计失败、不占另一类额度）、NotInCurrentWindow 不计失败、410121 幂等已完成；draw-all 的日上限 3 次、`remaining_draws:null` 按日上限而非 0 提前停抽、服务端次数更小时早停、实物/权益奖无 contact 跳过且不伪造、显式 contact 才调 claimPrize |
| `node --test test/unit/auth-import-profiles.test.js` | 桌面多 profile 导入 + 账号防串号（6 项，P1-2）：逐 profile 解密/跳过非 bce/坏密文隔离/过滤过期与统计域、激活 profile 回退顶层 cookies、旧版单账号、错误面、create 落 uid 与 uid 优先判重（退 BDUSS 尾）、update 换 cookie 的 uid 冲突拒绝/同 uid 轮换放行/撞他人 cookie 拒绝、`/import-desktop` 的 `all`/`profileId`/默认单号兼容与二次导入按 uid skip |
| `node --test test/unit/dumate-web-rotation.test.js` / `web-pool-token-cookie-rotation.test.js` | 302 会话失效 + Set-Cookie 轮换（P1-2）：`normalizeResult` 3xx→expired/redirect 不算换域；GET 302+Set-Cookie 合并后同域重试一次并返回轮换 cookie；302 无 Set-Cookie/重试仍 302/POST 302/等价 cookie 不重试；userInfo 的 uid 优先 `bceAccountId`；`token/get` 302+Set-Cookie 同域重试并写回账号记录 |

| `node --test test/unit/changelog-section.test.js` | CHANGELOG 抽段脚本（P44，11 项，纯离线）：`scripts/changelog-section.js` 的五类用例——正常抽段（标题行 + 正文、止于下一小节）、tag 带 `v` 等价、版本不存在返回 null 且精确匹配不误配（`2.5` / `2.5.30` 都不算 `2.5.3`）、段在文件末尾、段里有代码块与标题（围栏内的 `## [` 不截断）；另锁 CLI 出口（stdout / `--out` / 失败退出码非零且不落空文件）与真实仓库 CHANGELOG 只读抽段 |
| `node test/verify-release-hygiene.js` | 发版卫生（P0-2，5 条规则 + P44 第 6 组，注入式自检，纯静态只读）：`package.json` 版本 == CHANGELOG 最新发布小节号（忽略 `[Unreleased]`）；`[Unreleased]` 链接指向 `compare/v<最新发布>...HEAD`；最新小节与 2.x 各节都有底部链接定义且指向 `releases/tag/v<版本>`；README 的 `dumate2api-v<版本>` 示例 == 当前版本；**P44 第 6 组**：`release.yml` 的 `--generate-notes` 不得裸用（必须带 `else`/`||` 回落保护）、回落路径必须保留、Release 正文必须走 `scripts/changelog-section.js` 抽段。2026-12-24 修漂移前先红（`[Unreleased]` 指 v2.4.0、缺 `[2.5.0]` / `[2.3.0]` 链接）；P44 改造前第 6 组先红。**每改版本号/CHANGELOG/README 下载行/发版工作流先跑它** |
| `node test/verify-live-smoke.js` | 9080 真机冒烟（P2-5 + P3 批 C 项 + P36 封套契约，**零计费**：不调用任何转发上游的端点）。**端口未监听 → 打印 SKIP 并 exit 0**（不是失败）；无 Key 时只验 `/health` 身份 + 未鉴权必需 401（**四协议入口全验**：chat/responses/messages/Anthropic 裸 `/messages`/google `:generateContent`/`:countTokens` + `GET /v1/models/{id}` + 带 `anthropic-version` 的 `/v1/models`），**逐条断言错误封套**：OpenAI 路径（含 Google 的 401——P5 刻意保持 OpenAI 形状）`error.type='authentication_error'` + `error.code='unknown_key'`；Anthropic 路径 `type:'error'` + `error.type='authentication_error'` + `code='unknown_key'`；两者都必须**没有** `error.source`（issue #35：source 只在 429 出现）。`DUMATE_LIVE_KEY=<key>` 加验 `/v1/models`、`/v1beta/models` 同源（== `/v1/models` 去掉 `dumate-points`）、`count_tokens`、单模型检索（id 一致）、Google `:countTokens`（totalTokens > 0）、重复 `/v1` 前缀 404 `duplicated_v1_prefix`。端口 `--port` > `DUMATE2API_PORT` > 9080 |
| `node test/verify-web-gateway-live.js` | 9084 遗留多网关真机冒烟（P36，**零计费**，独立端口闸门：`--port` > `DUMATE_WEB_GATEWAY_PORT` > 9084，主机 `DUMATE_WEB_GATEWAY_HOST`）。**端口未监听 → SKIP exit 0**，9084 单独在跑也能测（不被 9080 拖累）。`/health` 身份（service + `role='web-gateway'`）；**先用无鉴权 `GET /v1/models` 探鉴权是否启用**——401 才继续发 POST 探针（chat / messages / google generateContent / google models 的 401 封套与 `unknown_key` 断言），200 时只验清单形状并 skip 闸门检查、**一个 POST 都不发**（9084 默认不强制鉴权，POST 会真打上游）；`DUMATE_LIVE_KEY` 加验 `/v1/models` 明细与 `id/object` 形状、`/v1beta/models` 同源、Anthropic Models 分页形状；Key 的通道/区域约束把清单过滤空时 skip 不 fail |
| `node test/verify-ccswitch.js` | 9080 三条客户端路径的**真实调用**冒烟（P39 重写、P41 扩量，**会消耗积分**：恰好 3 次请求）。默认不发——要 `DUMATE_LIVE=1`（`run-all --live` 自动带）+ `DUMATE_LIVE_KEY`；端口未监听/没 Key/没开 `DUMATE_LIVE` 一律 exit 0 + 明确 skip。零计费段：`/health`、`/v1/models`（并断言冒烟用的模型名在清单里可发现）。真实段：① `POST /v1/chat/completions` 非流式，断言 `choices[0].message.content` 非空 + `usage.prompt_tokens>0`；② `POST /v1/messages` **流式**（Claude Code 的实际发法），断言 `message_start` 开头 / `message_stop` 收尾 / 无 `event: error` / 回包 model 是请求名 / **usage 取 `message_delta`**（`message_start` 里那份是 0 占位）；③ `POST /v1/responses` **非流式**（Codex 真实 wire_api，必须显式 `stream:false`——缺省是流式），断言 `object='response'` + `status='completed'` + `output` 里有 assistant message 且 `output_text` 非空 + 回包 model 是请求名 + `usage.input_tokens>0`。`max_tokens=16`（网关会抬到 `DUMATE_MIN_MAX_TOKENS` 下限，那只是上限）。模型默认 `qwen38-flash`（实测单价最低且有云端目录条目），`DUMATE_LIVE_MODEL` 可换。端口 `--port` > `DUMATE2API_PORT` > 9080 |
| `node test/verify-web-gateway-tools-live.js` | 9084 的**真实工具调用往返**（P39 建脚本、P41 补流式，**会消耗积分**：恰好 2 次请求，默认 skip）。先 `/health` 确认对端是 `role='web-gateway'`；再发两条带 `tools`（`get_weather`）+ `tool_choice:{type:'auto'}` 的 `/v1/messages`——**非流式 + 流式**，同判据：上游 tool_call 被翻成 `tool_use` 块（`name` 对、`input` 是对象、`id` 非空、**没有 `[Tool Use:` 文本降级**）、`stop_reason='tool_use'`、`usage.input_tokens>0`；流式那条还断言 `content_block_start(type=tool_use)` + `input_json_delta` 拼出的 JSON 是对象、`message_delta` 里 `stop_reason`、`message_start` 的 model。上游只回文本 → 判「工具往返未通」并如实红。模型默认 `qwen38-flash`（P41 用 1 次真机探针确认支持 tools；`model-text` 是 Claude Code 实际入口名、工具能力有更长的真机历史，可用 `DUMATE_LIVE_MODEL` 换）。9084 开了鉴权却没给 Key → skip（环境没配好不算链路错）。端口 `--port` > `DUMATE_WEB_GATEWAY_PORT` > 9084 |
| `node --test test/unit/p39-live-real-budget.test.js` | 上面两条真调模型脚本的离线自证（14 项，假网关）：预算表之和 ≤ 5 且每个会真调模型的脚本都登记了；`selectVerifyScripts` 不带 `--live` 时 live 脚本一个都不跑；`liveOptIn` 只认 `1/on/true/yes`（写错值不会开始花积分）；ccswitch 端口未监听 SKIP / 没 Key 0 请求 / **有 Key 但没 `DUMATE_LIVE=1` 0 请求** / 开了恰好 3 个 POST（含 `/v1/responses` 且 `stream:false`）且上限 ≤ 32 / 上游回空正文或 Responses 空 output 必须红；工具脚本开了恰好 2 个 POST（非流式 + 流式）、两条都带 `tools`+`tool_choice` / 上游只回文本或**仅流式回文本**必须红 / 没开 0 请求 |
| `node --test test/unit/live-smoke.test.js` | 上面两个 live 脚本的离线自证（5 项）：假网关下 SKIP 出口、全绿（含四协议入口未鉴权 401 封套 + 单模型检索 + Google countTokens 断言）、缺 Key 的 skip 分支、`/v1beta/models` 写歪必须红（`missing`/`extra`）、`live-gate` 端口探测与目标解析（含 9084 独立端口 env、P39 起 `verify-ccswitch.js` 跟随 `DUMATE2API_PORT`） |
| `node --test test/unit/web-gateway-live-smoke.test.js` | 9084 live 脚本的离线自证（5 项）：端口未监听 SKIP exit 0；鉴权启用时全绿（四类 401 封套 + 只读清单 + 同源 + Anthropic 分页）；**鉴权未启用时只验清单且 POST 计数必须为 0**（零计费硬约束）；Anthropic 401 错回 OpenAI 封套必须红；Key 约束过滤空清单 → skip 不 fail |
| `node --test test/unit/google-count-tokens.test.js` | Google `:countTokens`（P3 批 A 项，9 项）：`estimateGoogleTokens` 纯函数（公式逐项：text 字符数/4 + content +4、systemInstruction/tools/functionCall/functionResponse 计入、inlineData 图片固定 258、空体 0、`generateContentRequest` 包裹等价）；临时网关 HTTP（200 `{totalTokens:7}`、带斜杠原样与 `%2F` 编码都 200、无 Key 401、坏 JSON 400 Google 形状）；绑定通道的 Key 下坏百分号编码在 countTokens / generateContent / 单模型检索统一 400（不是 500） |
| `node --test test/unit/model-retrieve.test.js` | 单模型检索（P3 批 B 项，2 组）：`GET /v1/models/{id}` 与清单同一条（created 外全等）、斜杠 id 原样/`%2F` 都能取、未知 404 `model_not_found`、坏编码 400 不 500、无 Key 401；`GET /v1beta/models/{name}` 同条、dumate-points 404、未知 404 `NOT_FOUND`、坏编码 400 |
| `node --test test/unit/anthropic-models.test.js` | Anthropic Models API（P4 批 A 项，2 组）：带 `anthropic-version` 的 `GET /v1/models` 返回 `{data,has_more,first_id,last_id}` + `{type:'model',id,display_name,created_at}`（不含 OpenAI 字段），单条与清单同一条（Bearer + anthropic-version 形态同样认）；OpenAI 形状（无该头）逐字段不变（含分页参数不生效）；默认 `limit=20`、`after_id` 迭代覆盖全量、`before_id` 取前置页、未知游标/非法 limit → 400 Anthropic 错误封套 |
| `node --test test/unit/key-discovery-filter.test.js` | Key 约束下的模型发现（P4 批 B 项）：`model_allowlist`（`*` 通配 + 大小写不敏感，复用 `keys.modelMatches`）、`region=intl`（纯国内通道不列）、`channel` 与 allowlist 交集——OpenAI/Anthropic/Google 三种清单 + 三协议单条检索同口径（被过滤的单取 404，不泄露）；无约束登记 key 仍见全量含 dumate-points |
| `node --test test/unit/anthropic-error-envelope.test.js` | Anthropic 错误封套（P4 批 C 项）：无 Key / 坏 Key 401 `authentication_error`、disabled 403 `permission_error`、`model_allowlist` 拒绝 403 `permission_error`、配额超限 429 `rate_limit_error`（保留 `reset_at`）、Anthropic 路径 404 `not_found_error` —— 均带顶层 `type:'error'`，覆盖 `/v1/messages`、`/messages`、`/api/v1/messages`、`count_tokens` 与带 `anthropic-version` 的 `/v1/models*`；OpenAI chat / 不带该头的 `/v1/models` / Google 入口 / 普通 404 形状逐字段不变 |
| `node --test test/unit/google-auth-key.test.js` | Gemini 客户端鉴权兼容（P5 批 A 项，8 项）：`tokenFromHeaders` 认 `x-goog-api-key` 且原有四种传法不变；`tokenFromQuery` 解析 `?key=`/`&key=`、百分号编码、坏编码不抛；临时网关 HTTP：无 key 401、`x-goog-api-key` 200（清单 + countTokens）、`?key=` 200、坏/缺 query 401、**头优先且坏头不回落 query**、CORS 预检放行 `x-goog-api-key` |
| `node --test test/unit/google-embed-content.test.js` | Google `:embedContent` / `:batchEmbedContents`（P5 批 B 项，12 项）：纯函数（模型名归一化去 `models/`、`workbuddy/`，空→`bge-m3`；content parts 换行连接；缺 text / 空 batch / 混合模型 / 维度不一致 / 非正整数维度均 400；响应 single `{embedding:{values}}` / batch `{embeddings:[{values}]}`、维度不符与缺 embedding 报错）；临时网关 HTTP：校验错误在调上游前 400 Google 形状、坏 JSON / 坏百分号编码 400、无 Key 401、**通道归属 workbuddy 先于 body.model resolve**（workbuddy 绑定 key 进 handler=400、dumate 绑定 key 403、allowlist 命中/未命中 400/403）、清单不新增 `bge-m3` |
| `node test/verify-google-embed-content.js` | 上面那条的**成功路径 + 上游错误映射**（P5 批 B 项，18 项，打桩 `workbuddy/search.postTool`，零真实上游）：single/batch 形状与顺序、上游入参模型归一化与多 part 连接、`outputDimensionality` 相符 200 / 不符 400、11351→400、input_too_large→400、条数不符→502、其余 5xx→502（均 Google 错误封套）、埋点 `path=/v1beta:embedContent|batchEmbedContents` + `channel=workbuddy` + `media=embeddings` + `items` |
| `node --test test/unit/dumate-embeddings.test.js` | 搭子嵌入（P50-G8，9 项，打桩 `webPool.callWithFailover`，零网络）：**路由判据只有 `qwen3-embedding-4b`**（裸名 / `dumate/` / `dumate:`，大小写不敏感），`bge-m3` 与未知名一律不归搭子；输入 string/string[] 透传、空/空白/数字数组 400；请求固定 `POST /embeddings {model,input}`、`key` 下传选号白名单；`data` 条数不符 502；上游错误状态码与 `rateLimitSource` 透传。改 `src/dumate-embeddings.js` 或 `/v1/embeddings` 分流前先跑它 |
| `node test/verify-dumate-embeddings-route.js` | `/v1/embeddings` 的**搭子/WorkBuddy 分流**（P50-G8，10 项，进程内真 9080 + 两个 `sendEmbeddings` 打桩，零真实上游）：`qwen3-embedding-4b` 与 `dumate/…` → 搭子模块、`bge-m3` 与缺省 model → WorkBuddy（**不能被搭子吞掉**）、数组 input 原样、响应形状 `object=list + data[].embedding` 透传。改 `server.js` 的 `handleEmbeddings` / 鉴权段嵌入通道归属先跑它 |
| `node --test test/unit/web-gateway-stream-upstream-body.test.js` | 9084 流式请求的**上游请求体**（P41，2 项）：上游调用恒为整包非流式（`callWithFailover` → `httpsJSON` 只解析 JSON），客户端要的 stream 由 `streamOpenAI` / `translateStreamToAnthropic` 从完整结果改写成 SSE。锁住：Anthropic（带 tools）与 OpenAI 的流式客户端请求下，**上游体必须 `stream:false` 且不带 `stream_options`**——传 `stream:true` 会让上游回 SSE 文本、`JSON.parse` 失败 → 502 `upstream_invalid_json`（P41 真机复验踩到），而客户端仍拿到合法 SSE（Anthropic 事件序列含 `tool_use` / OpenAI `chat.completion.chunk` + `[DONE]`）。改 `web-gateway.js` 的 OpenAI/Anthropic handler 先跑它 |
| `node --test test/unit/web-gateway-anthropic-errors.test.js` | 9084 遗留入口 Anthropic 错误封套（P5 批 C 项，5 项）：共享模块 `src/anthropic-error.js` 的 `anthErrorType`（含 413/429/529/排队超时→overloaded）与 `wantsAnthropicErrorShape` 判据；起 9084 子进程 HTTP：`/v1/messages` 401/403/429 为 Anthropic 封套（`permission_error`/`rate_limit_error`+`reset_at` 保留）、404 `not_found_error`、413 过大、`/v1/models` 带不带 `anthropic-version` 对照，**OpenAI / Google 路径逐字段不变**；进程内直调 `handleAnthropicMessages` 锁上游失败状态码映射（429/503/529/400/502 queued） |
| `node --test test/unit/web-gateway-models.test.js` | 9084 Anthropic Models API（P6 批 A 项，9 项，共享 `src/anthropic-models.js`）：`toAnthropicModel` 四字段 / `created` 秒转 ISO；`isAnthropicModelsRequest` 只认 `anthropic-version`；`sliceAnthropicModels` 默认 20/上限 1000、`after_id`/`before_id`、非法参数 400；起 9084 子进程 HTTP：无版本头 OpenAI 清单形状不变、带版本头 Anthropic 形状与分页、`GET /v1/models/{id}` 双形状 + 404 + 坏百分号 400 |
| `node --test test/unit/web-gateway-count-tokens.test.js` | 9084 Anthropic `count_tokens`（P6 批 B 项，4 项）：`estimateTokens` / `estimateAnthropicTokens` 与 9080 同一公式（system、每条 message +4、tools）；起 9084 子进程 HTTP 三条路径 200 结果一致、零上游、坏 JSON 400 Anthropic、过大体 413 Anthropic、无 Key 401 Anthropic |
| `node --test test/unit/web-gateway-google-protocol.test.js` | 9084 Google 协议面（P6 批 C 项，4 项）：共享 `toGoogleModel` 形状；起 9084 子进程 HTTP：`GET /v1beta/models` 与 OpenAI 清单同源、`GET /v1beta/models/{name}` 200/404 Google 封套、`:countTokens` 与 `estimateGoogleTokens` 同值（空体 0、坏 JSON 400）、坏百分号 400（非 500）、未知 Google 路径 404 Google 封套 |
| `node --test test/unit/error-envelope-transport.test.js` | 413/502/Google 上游失败错误封套（P6 批 D 项，6 项）：`googleErrorStatus` 全映射、`googleErrorBody` 形状、`isGooglePath`；起 9080/9084 子进程（`DUMATE_MAX_BODY_MB=1`）：Anthropic/Google/OpenAI 三种 413 形状、Google 404 封套；9084 handler 桩上游 429/400/404/503/500 映射；P5 锁住的 Google 鉴权 401 形状不变 |
| `node --test test/unit/web-gateway-observability.test.js` | 9084 日志与 `readBody` 健壮性（P6 批 E 项，4 项）：`readBody` 正常/`error`/`aborted` 都 resolve；`handleGoogleGenerate` 流式日志 `stream:true`；起 9084 子进程 HTTP：401/403/404 落 `requests.jsonl`（path 去 query、error 原因、query 密钥不落盘） |
| `node --test test/unit/server-failure-logging.test.js` | 9080 失败请求落日志（P7 批 A 项，3 项）：spawn 9080 读 `requests.jsonl`：401/403/429/404/重复 `/v1` 404/暂停 503 各落一行、path 去 query、error 记原因（unknown_key/disabled/quota_exceeded/not_found/duplicated_v1_prefix/service_paused）、query 密钥不落盘；静态锁 `fail()` 500 调 `logReject` |
| `node --test test/unit/inbound-shape.test.js` / `inbound-json-guard.test.js` | 入站 JSON 顶层与协议字段类型校验（P7 批 B 项，5+1 项）：`parseJsonBody` 顶层 `null`/数组/字符串/数字/布尔 → err 不给 value；`validateAnthropicBody` / `validateOpenAIBody` / `validateResponsesBody` / `validateGoogleBody` 合法/非法矩阵；spawn 9080/9084 非对象 body 与 `messages:5` / `system:5` / `contents:5` / `tools:5` 全部 400 各协议形状（不 500、不调上游）；合法 `{}` countTokens 仍 200 |
| `node --test test/unit/env-num.test.js` / `web-gateway-body-limit.test.js` | 数值上限配置校验与 9084 body-limit 同源（P7 批 C 项，4+3 项）：`intEnv` 未设/空串/非整数/越界回落默认、min/max 含端点；budget 在非法 `DUMATE_MIN/MAX_MAX_TOKENS` 下仍按 65536/131072 钳制；`maxUpstreamBytes` 非法 env 回落 64MB；`waitForBodyEnd` 未结束按上限等待、已结束立即放行；9084 源码复用 `body-limit` 不自写 parseInt/readBody、413 带 `Connection: close`、`DUMATE_MAX_BODY_MB=0` 回落 32MB 不再按 1MB 截断 |
| `node --test test/unit/gateway-error-envelope.test.js` | 网关自身 5xx/503 的 Google 封套 + 9084 暂停闸门（P7 批 D 项，3 项）：`gatewayErrorBody` 四协议 × 401/403/429/500/503 矩阵（Google 401/403/429 保持 OpenAI 形状、500/503 用 Google 封套）；spawn 9080/9084（临时 `traework-runtime.json` `gatewayPaused:true`）→ 503 按协议形状、`/health` 200、日志 `status:503,error:'service_paused'` |
| `node --test test/unit/stream-write-safe.test.js` | 流式响应写入安全守卫（P7 批 E 项，7 项）：`safeWriteHead/safeWrite/safeEnd` 正常透传、已结束/已销毁跳过返回 false、`headersSent` 不再 writeHead、抛错被吞；直调 9084 `handleGoogleGenerate`/`handleAnthropicMessages`/`handleOpenAIChat` 对已销毁 res 流式收尾不抛；`translateStreamToGoogle` 对已销毁 res 不抛且 `onDone` 只调一次（200） |
| `node --test test/unit/p37-health-paused.test.js` | `/health` 的 `gatewayPaused`（P37 批，4 项）：未暂停时 `gatewayPaused:false` 且字段集合只比原来多这一个、status/service/role/require_key/channels 逐字不变；暂停时 `true` 且 status 仍 `'ok'`、HTTP 仍 200；同一进程内写 `traework-runtime.json` 热切换 true↔false（不重启，mtime 显式推一格）；9084 `/health` 同口径 |
| `node --test test/unit/web-gateway-key-constraints.test.js` | 9084 Key 约束与模型发现同口径（P7 批 F 项，1 项大矩阵）：`channel` 绑定 / `model_allowlist`（含别名）/ `region=intl` 在鉴权 403 各协议形状（Google 401/403 仍 OpenAI 形状）+ 清单过滤空 / 单取 404 / 白名单内放行（含 `count_tokens`、Google 生成）；无约束 env key 仍见全量 7 条 |
| `node --test test/unit/route-group-key-constraints.test.js` | 路由组 × Key 约束与换成员安全（P8 批 A 项，5 项）：`keyAllowsTarget` channel/model/region 三规则；`resolveWithGroup({key})` 跳过不允许成员（dumate key 的 fast 组落到 glm-5、intl key 全挡 503、无 key 不变）；`authChannelForGroup` 组名鉴权通道/拒绝原因；`dispatchDirect` 源码守卫（换成员重过 Key 约束 + 非直连成员不交 handleDirectChannel）；HTTP 9080 清单 dumate/qoder key 各只看到可走组且成员已收窄、qoder key 调 qonly 不再 403 |
| `node --test test/unit/key-quota-concurrency.test.js` | key-quota 跨进程账本并发（P8 批 B 项，3 项）：两个子进程各 10 次 check + 5 tokens 并发 `flushNow()` 后落盘合计 20/10（旧实现后写者覆盖成 10/5）；重复 flushNow 不重复累加（幂等）；跨天旧桶丢弃只写当日增量 |
| `node --test test/unit/route-group-unavailable-envelope.test.js` | 路由组全不可用 503 错误封套语义（P9 批 A 项，3 项）：`routeGroupErrorBody` 三协议服务端错误类型（OpenAI `api_error`/Google `UNAVAILABLE`/Anthropic `api_error`，非客户端 `invalid_request_error`/`INVALID_ARGUMENT`）；临时网关三协议 POST 组全不可用回 503 服务端封套；对照未知通道仍 400 客户端类型不变 |
| `node --test test/unit/key-quota-tmp-cleanup.test.js` | key-quota 崩溃/磁盘满残留 tmp 清理（P9 批 B 项，3 项）：`flushNow` 清理非本进程陈旧 tmp（pid 不存活）且主账本正确合并增量；mtime 过老的 tmp 按年龄清理；无增量不写盘（幂等） |
| `node --test test/unit/sse-tail-line.test.js` | SSE 收尾残留行处理与畸形输入容错（P9 批 C 项，5 项）：google/responses 翻译器 `end` 对残留 buffer 再解析，末帧无尾换行时最后一个 `data:` 事件（content/usage）不丢；空 data 行与非 JSON 载荷不抛异常、不产出坏帧 |
| `node --test test/unit/body-limit-drain-strict.test.js` | body-limit drainMs 严格解析（P9 批 D 项，4 项）：`DUMATE_BODY_DRAIN_MS=12abc`/`1.5` 回落默认（不再 parseInt 静默取 12/1）；`0` 合法（不排空）；负数回落默认；合法整数原样返回 |
| `node --test test/unit/dumate-rate-cache-lock.test.js` | 速率缓存跨进程 RMW 加锁（P12-A 项，3 项）：两进程并发 `saveRateEntry` 不同模型落盘两条目都在（旧实现后写者覆盖丢一个）；陈旧 tmp（非本进程、pid 不存活）写前清理；同模型重复写幂等 |
| `node --test test/unit/expiring-atomic-write.test.js` | expiring 快照原子写 EPERM 重试（P12-B 项，2 项）：stub `fs.renameSync` 首次抛 EPERM，`update` 经 `renameAtomic` 重试后成功写盘（旧实现裸 renameSync 直接失败）；正常路径一次 rename 成功 |
| `node --test test/unit/web-gateway-usage.test.js` | 9084 补 `GET /v1/usage`（P13-1 项，2 项）：起 9084 子进程 + 临时 data，env key 200 且 today/7d/30d 聚合与预置 `requests.jsonl` 一致、响应不含 key 明文/hash/plain；无 key/错 key 401；超限登记 key 仍可查（`quota.blocked=true`）、连查 3 次不烧配额、数据面仍 429 `quota_exceeded` |
| `node --test test/unit/upstream-failure-envelope.test.js` | 错误与限流语义统一（P13-2 项，3 项）：`protocol-error.upstreamErrorBody/retryAfterHeaders` 三协议稳定 code（429 `rate_limit_exceeded` / 其余 `upstream_error`）；9084 OpenAI/Anthropic/Google 上游 429/503 的 type/code/Retry-After/details；起 9080 子进程测 `POST /v1/responses` 路由组全不可用 503 为 `api_error` |
| `node --test test/unit/expiring-update-isolation.test.js` | `expiring.update` 缓存隔离与跨进程 RMW（P13-3 项，3 项）：stub `fs.writeFileSync` 抛 ENOSPC 后读视图仍与磁盘一致（旧实现缓存被污染读出未落盘条目）；两子进程并发更新 dumate/traework 两通道都保留且无 tmp 残留；成功后缓存按真实 stat 与磁盘一致 |
| `node --test test/unit/agent-setup-backup-atomic.test.js` | 备份落盘原子性（P14-1 项，4 项）：mock `fs.writeFileSync` 写半截再抛 EIO 后目录里没有非 tmp 新文件、索引仍指旧备份、`restore()` 读回逐字节完好内容；`renameSync` 抛 EPERM 后 tmp 被清且不留第二份备份；死 pid 的残留 tmp 被清而本进程 tmp 保留；正常路径内容与 `entry.size` 正确 |
| `node --test test/unit/body-limit-413-wait.test.js` | 413 前的等待预算（P14-2 项，5 项）：剩余 ≤8MB 给长预算（`min(drainMs, 2500ms)`）、剩余 >8MB / 无 Content-Length / 无已读字节回落 100ms、预算被 `DUMATE_BODY_DRAIN_MS` 夹住且不小于最小窗口、请求已 complete 立即放行 |
| `node test/body-limit-413.test.js` | 413 在「请求体还没推完」时也必须送达（P14-2 项，2 项，真起 9084 子进程）：慢尾巴 2MB（首片越过 1MB 上限、余下 8 片 ×40ms）必须拿到 413 + `Connection: close`——旧实现固定 100ms 窗口下红（ECONNRESET）；快发 1.1MB 仍 413 防回归 |
| `node --test test/unit/expiring-snapshot-cache.test.js` | 临期快照读取缓存键（P14-3 项，4 项）：同大小 + 同 mtime（`utimesSync` 对齐）换 inode 后必须读到新快照（旧实现撞键返回旧值）；外部改写不调 `update()` 也可见；文件删除后重建不返回旧值；`update()` 后读路径与磁盘一致 |
| `node --test test/unit/p15-413-close.test.js` | 9080 所有 413 出口的关闭交接（P15-1 项，3 项）：源码守卫 9080/9084 不存在裸 `sendBodyTooLarge(res)`（旧实现 12 处）；9080 OpenAI chat 慢尾巴 2MB（首片越过上限、余下 8 片 ×40ms）必须等请求体走完才回 413 + `Connection: close`；24 路并发 1.1MB 全部 413（旧实现偶发 `read ECONNRESET`） |
| `node --test test/unit/p15-gateway-start-quota.test.js` | 9084 每日额度隔离 + 测试端端口竞争（P15-2 项，3 项）：`key-quota.FILE` 指向当前 `DUMATE_ADMIN_DATA/key-quota.json`；同 role 诱饵占端口时 `startGateway` 发现子进程 EADDRINUSE 退出并换端口重试成功；并发双 9084 各自 DUMATE_ADMIN_DATA 额度各算各的（都是 1/1，不出现 2/1） |
| `node --test test/unit/p15-invalid-upstream-json.test.js` | 9084 上游 200 但响应体非 JSON 对象（P15-3 项，2 项）：三协议（json=null / json=[]）回 502 统一封套（OpenAI `upstream_error`、Anthropic `type:error`、Google `code:502/UNAVAILABLE`），旧实现返回 `200 null`；上游合法 JSON 仍 200 不误伤 |
| `node --test test/unit/account-allowlist-channels.test.js` | `account_allowlist` 全通道生效（P8 批 C 项，5 项）：`filterCandidatesByKey` 通道:id 与裸 id、空白名单原样；channel-pool `pickCandidate` 只选白名单账号、全挡 null；web-pool `pick` 过滤 + 全挡 `callWithFailover/Stream` 403 不外呼；`fallback-web` 透传 key；源码守卫（千问/Qoder/TRAE/server/9084 三处接线） |
| `node --test test/unit/key-lifecycle.test.js` | Key 生命周期与 429 自愈头（P8 批 D 项，4 项）：`expires_at` ISO/数字串归一 ms、非法 create/update 抛错；`isExpired` 存量非法 fail-closed 与时间判据；子 Key 父 Key ISO 过期 → `parent_revoked`；起 9080/9084 子进程 `daily_limit.requests=1` 第二发 429 带 `Retry-After`（>0）且保留 `reset_at` |
| `node --test test/unit/qoder-retry-pool-accounting.test.js` | Qoder 瞬时重试池记账（P8 批 E 项，3 项）：`pickRetryCandidate` 守在途帽（cap=1 占满返回 null）、命中即 acquire/release 归零、冷却不禁但白名单生效；源码守卫 qoder/index.js 走 `pickRetryCandidate` 不再手工构造未 acquire 的 sel |
| `node --test test/unit/p48-auth-upload.test.js` | 上传 auth.json 导入 + 桌面自动同步（P48，10 项）：`profilesFromAuth` 加密/明文两形态；`/accounts/import-auth` 同 bceAccountId created→unchanged→updated 且数量不变；7 类错误 code（missing/bad json/no key/bad key length/wrong key/not_bce/404 profileId）；响应与审计不含 BDUSS 字面量或 key base64（含 `cookieSummary.has_bduss` 必须是 boolean）；路由器真 HTTP 401/200/413；`desktop-auth-sync` 默认关零动作、mtime 未变 skip、mtime 变才更新同账号、未知账号不新建、失败不推进 mtime。**改 `src/auth-import.js` / `src/desktop-auth-sync.js` / `src/admin/routes/accounts-import.js` 或 `accounts.cookieSummary` 先跑它** |
| `node --test test/unit/mcp-write-tools.test.js` | MCP 写入侧第一批（P54，18 项，全离线打桩零上游）：`parseAllowlist` 默认只读/合法/未知 token 抛错/重复空白容错/`--mcp-allow=` 只读/未知 `--mcp-*` 抛错；默认 `tools/list` 仍三项且 `tools/call` 写工具回 `write_tool_disabled` 并落审计；启用后 `checkin`/`claim_rewards` 才出现；`checkin` 成功白名单整形（不透传 `info`/cookie）、已签 `points_delta:null`、`unknown_account`/`invalid_args` 不打上游、上游 410105 回 `error_code:410105` + 审计 `upstream_410105`、内部异常只回通用文案；`claim_rewards` 成功（`manual` 不算失败）、`invalid_kinds` 不打上游、单类时另一类 `null`、`unknown_account`；`get_status` 带 `id` 且无 cookie/uid；审计成功与失败各留一行（`actor='mcp'`、detail 无凭证）；子进程 stdio 冒烟（initialize→tools/list→tools/call）与未知 token 非零退出；只读模式 require 闭包不含 `admin/`、`records`、`dumate-rewards`。**改 `src/mcp-server.js` 的 allowlist/写工具/审计先跑它** |
| `node --test test/unit/mcp-write-tools-batch2.test.js` | MCP 写入侧第二批（P58，16 项，全离线打桩零上游）：`checkin-all`/`pool`/`schedule` 被接受而 `config`（update_config）**仍是未知 token**（启动失败、无该工具）；默认 `tools/list` 逐字不变、三个 token 各注册自己那组工具；未启用直接调用回 `write_tool_disabled` 且不执行；`doCheckinAll`/`doRewardsAll` 并发 ≤4 且单条 reject 不拖垮整批、`manual` 单独计数；`checkin_all` 两批各写一行审计、输出只含 `id/name/ok/error`（无 cookie/uid）；`pool_control` 缺 confirm 回 `confirm_required`、非法 action 回 `invalid_action`、只接受单账号（无 all）、**freeze 时长钳到 `FREEZE_MAX_MS`（24h）**、balance 成功写回池与账号记录/失败回 `upstream_error`；`get_schedule` 只读落盘配置且成功不写审计；`set_schedule` 对一切含 rate+monitor 的参数回 `rate_monitor_not_allowed` 且一条不写、三节先全量校验再写（任一非法不部分写盘）；`run_keepalive` 单飞；子进程 `--mcp-allow=checkin-all,pool,schedule` 全通与 `config` 启动失败。**改第二批写工具 / `keepalive`/`autotask` 的 `previewConfig`·`writeConfigFile` 先跑它** |

## 千问

| 命令 | 锁什么 |
|---|---|
| `node test/verify-qwen-discipline.js` | 「执行纪律」的注入条件与幂等 |
| `node test/verify-truncated-toolcall.js` | 工具参数截断判定；纯工具调用轮次不误报 `incomplete` |
| `node test/verify-qwen-daily-aggregate.js` | 每日额度多账号合计口径：分子分母同源、`/credits` 与 `/accounts` 两处相等、失败账号如实报出、每账号按各自峰值算 |
| `node test/verify-qwen-wallets-zero.js` | 「每日额度被读成 0」的两层纠错（拦截 https 层喂预设响应）：重试恢复、`account-context` 交叉验证还原真实 daily、真实归零如实上报并标 retried、免费扣完转付费不误判 |
| `node --test test/unit/qwen-billing.test.js` | 计费自检纯函数：三池差值口径、负值坏读、每千 token 成本、消耗归属 |
| `node --test test/unit/qwen-billing-probe.test.js` | 计费探针的路由编排打桩 |
| `node --test test/unit/qwen-upstream-status.test.js` | 应用链路**先判 HTTP 状态码**（P64，9 项）：非 2xx + 空体 / HTML / `{"success":false}` 在非流式与流式都抛对应 `statusCode`（流式断言 `onChunk` 一帧未收、不许补 `[DONE]`）；`{"code":401}` 的既有信封判错不变；200 成功路径不变。打桩 `https.request`，`chat.post` / `postStream` 走真代码。改 `src/qwenwork/index.js` 的 `runOnce` 或 `chat.js` 的 `postStream` 先跑它 |

## TRAE

| 命令 | 锁什么 |
|---|---|
| `node test/verify-traework-gained.js` | 签到到账差值计算，含 0 / 负数 / 快照缺失三种边界 |
| `node test/verify-traework-repair.js` | 「播报即收尾」：判据、幂等、正文缓冲门语义、端到端「首轮只播报 → 重试带工具调用」（打桩 `postStream`/`readStream`） |
| `node --test test/unit/trae-billing.test.js` | 计费自检纯函数：期望倍率选择、实测倍率换算、消耗增量归属 |

## 「播报即收尾」四通道

| 命令 | 锁什么 |
|---|---|
| `node --test test/unit/repair-gate.test.js` | 共享模块（11 项）：判据、配置、追加修复指令、标准 OpenAI chunk 缓冲门 |
| `node test/verify-qwen-repair.js` | 千问侧 36 项 |
| `node --test test/unit/qwen-vision.test.js` | 千问识图透传（P60 P0-1，14 项）：四种来源归一成 `image_url`、`imageUrls` 只取最后一条 user、content 数组不被拍平 / text 不含 base64、32 张 / 1MiB / 6MiB 上限 400、外链只计数。改 `src/qwenwork/vision.js` 或 `buildBody` 的图像分支先跑它 |
| `node --test test/unit/qwen-model-spec.test.js` | `model@effort` 后缀与 max_tokens（P60 P0-2/P0-3，10 项）：四档生效/未知后缀不报错、后缀覆盖 `reasoning_effort`、mapped_model 去后缀、默认 65536、glm-5.3 夹到 131072、`max_completion_tokens` 用法。改共享模型解析点或预算默认值先跑它 |
| `node --test test/unit/qwen-catalog-dynamic.test.js` | 动态目录 `GET /api/desktop/chat-modes`（P60 P1-⑤，9 项）：字段归一/去重、合并静态行、失败回落且记 lastError、TTL 与 SWR、Bearer + 桌面头。改 `src/qwenwork/chat-modes.js` 先跑它 |
| `node --test test/unit/qwen-maas-mint.test.js` | MaaS 跨平台换票（P60 P1-⑥，9 项）：换票/缓存/过期前 5 分钟重换、401 重换一次并重试、回落 DPAPI 文件、两条都失败回落应用链路、meta 不泄露 key。改 `src/qwenwork/maas.js` 先跑它 |
| `node test/verify-qoder-repair.js` | Qoder 侧 36 项 |
| `node test/verify-workbuddy-repair.js` | WorkBuddy 侧 39 项（2026-11-04） |

**共同坑**：四者都自带 `DUMATE_POOL_STATE` 临时文件，但**用例之间仍要 `pool.revive()`**——
驱动 402/500 的用例会把账号打进冷却，后面的用例会先撞「没有可用账号」而测不到目标路径。

## Qoder

| 命令 | 锁什么 |
|---|---|
| `node test/verify-qoder-cosy.js` | 签名算法（22 项），用**参考实现（Go）生成的确定性测试向量**逐字节比对：Encode / AES-128-CBC / MD5 / 身份 JSON 的 key 字母序。RSA 只验长度（PKCS#1 v1.5 padding 随机，无法逐字节比对） |
| `node test/verify-qoder-channel.js` | 通道逻辑：模型 key 解析、body 构造（模型 key 同时进 body 与请求头）、工具过滤、执行纪律注入幂等、信封错误解析、SSE 聚合含 credits、区域端点与归一化 |
| `node test/verify-qoder-grants.js` | 积分批次账本：到期时刻推导（RELATIVE_DAYS / 缺字段 / 领取失败）、幂等（同 `grantId` 不重复写）、时间窗与账号过滤、正好到期的边界、「amount 是领取额不是剩余额」的数据缺口 |
| `node test/verify-qoder-throttle.js` | 限流处置：`isThrottle` 识别、`retryAfterSeconds`/`waitTime` 取大、classify 分类边界（限流→soft，模型不可用仍是 model）、池不再把 30 秒放大成 30 分钟、重试时刻到点即恢复、403 限流换号、全部限流时下游 429、排队挂起用 5 秒短冷却、账号轮完一遍后等冷却重试同一账号 |
| `node test/verify-qoder-read-idle.js` | 读空闲与「无内容」两个计时器（10 项）。**同时是「运行期配置」改动的行为回归锚**：靠「改 env + 删 `require.cache`」驱动三种计时器，10 条不变量全绿才说明「模块加载时读一次」确实改成现读且语义没变 |
| `node test/verify-qoder-error-surface.js` | 上游失败必须报错而不是静默空回答。**自带临时池文件**（`DUMATE_POOL_STATE`）——它会造 429/5xx 惩罚态，写真实池会让后续用例选不到账号 |
| `node test/verify-qoder-model-locks-api.js` | 模型锁池视图（P2-19）的 HTTP 层，7 项，用**真实池单例**造锁 |
| `node test/verify-qoder-runtime-api.js` | 运行期配置与签到排程端点，10 项 |

### 2026-11-08 融合批（P0-1/P0-2/P0-3/P1-6/P1-7/P1-8/P1-11/P2-18/P2-19/P2-20）

以下都在 `test/unit/`，`node --test <文件>` 直跑。判据与实测出处见
`docs/CHANNEL-QODER.md` 的「运行期配置与自动签到」「模型锁池视图与输出上限探测」两节。

| 文件 | 项数 | 锁什么 |
|---|---|---|
| `qoder-runtime.test.js` | 18 | 运行期配置热生效、白名单、越界拒绝、并发闸门读面板值、`Store` 在全新数据目录下不 ENOENT |
| `qoder-autocheckin.test.js` | 17 | 时点/只后延抖动/补跑、三态判定（已签/可签/无可领 skipped/**未知不签**）、当日 30 分钟退避与跨日重置、换票失败如实报 refresh、签成写账本 |
| `qoder-claim-verify.test.js` | 16 | 归属核验三态（claimed / same_person / **unverified 不猜**）、核验端点是 GET 且**只调 `/reward` 不调 `/claim`**、`grantId` 不一致不认账、核验失败不改变签到结论 |
| `qoder-balance-probe.test.js` | 8 | 轮转探活（每轮一个号、N 轮全覆盖）、有效余额 = addOn + user、`credits==null` 一律不写池 |
| `qoder-pick-strategy.test.js` | 6 | least-inflight 排序、队首冷却时让位、**粘性优先于策略**、env 按通道隔离 |
| `qoder-telemetry.test.js` | 11 | queued/throttled/rejected 三类计数、环形桶清理、`waitOnly` 保守判据、**接线回归**（防「模块写好、无调用方」） |
| `qoder-expiry-distribution.test.js` | 8 | 按自然日聚合、日均需耗量、危险度分级、`null` 不参与合计 |
| `qoder-model-locks.test.js` | 11 | 模型锁池视图（P2-19）：按 uid 前缀过滤（池是所有通道共用的）、`earliestInMs` 与 `allClearInMs` 分开给、无锁定是正常态（空数组不造假行）、`available = 总数 − 被锁账号数` |
| `qoder-output-probe.test.js` | 15 | 输出上限主动探测（P2-20）：判据是「`completion > requested × 1.05` → `unbounded`」且**第一档即停**（Qoder 根本不看 `max_tokens`，实测依据在 CHANNEL-QODER），编排为**触发式** |

### 协议杂项批（P2-24 择项落地，2026-11-08）

| 文件 | 项数 | 锁什么 |
|---|---|---|
| `duplicated-v1-hint.test.js` | 4 | 重复 `/v1` 的带提示 404；**从源码抠正则**锁语义防漂移 |
| `qoder-vl-guard.test.js` | 10 | VL 前置校验——**真机实测 Qoder 12/12 模型 `is_vl=true`，当前不触发拦截**，保留是为了上游收紧时自动生效 |

**未做的三项各有实测依据**（逐条理由见 `docs/CHANNEL-QODER.md` 的「协议杂项批」节）：
`code 115` 按既有定案是「无语义渲染码 → 400 + 不换号」（与调研建议的换号处置相反，
已由 `verify-qoder-error-surface.js` 锁定）；Anthropic 桥 system 改 user 与本项目的前缀缓存
实现方向不同（改角色会触及上游对 system 位置的硬约束）；`/v1/usage` 早已存在（`handleKeyUsage`）。

### 三项口径与收尾（正文档位在 `docs/CHANNEL-QODER.md` 同名节）

| 项 | 命令 | 锁什么 |
|---|---|---|
| P1-10 订阅周期 | `node --test test/unit/qoder-period.test.js`（10 项） | `src/qoder/period.js` 四条边界治理规则（哨兵值 9999 过滤 / 首次保留累计 / 未推进与后退 ignore、<7 天同周期、≥7 天续期 / 均值只数 billable 帧）。**Free 账号不存在订阅周期**是实测结论，`bounded=false` 正确——反复在 Free 号上找周期字段是无效劳动 |
| P2-17 用量分析 | —— | `GET /api/admin/qoder/usage`（reqlog ⨝ credits 按 `req_id`）：按账号归因不猜「(未标注)」、积分/1M token 折算只将有值的行为分母、本周期消耗卡走 P1-10 口径。口径细节与真机首批数字在 CHANNEL-QODER |
| P2-21 安全加固 | `node --test test/unit/admin-security-headers.test.js`（9 项） | 安全响应头 + **接线自证**防回退。CSP 的 `style-src 'unsafe-inline'` 是实测必要（Vue `:style` 与 ECharts 内联样式都是 style 属性），**别盲目收紧**。至此 Qoder 调研清单全部处理完毕 |

## 细节正文在哪

| 主题 | 正文 |
|---|---|
| Qoder 融合批（P0-1/P0-2/P0-3、P2-19/P2-20、P2-24、P1-10、P2-17、P2-21） | `docs/CHANNEL-QODER.md`（各节同名） |
| 播报即收尾、工具参数截断、编码性能、埋点 | `docs/CROSS-CHANNEL.md` |
| 千问（执行纪律、三池、余额坏读） | `docs/CHANNEL-QWENWORK.md` |
| TRAE（签到、Remote/SOLO、国际版、错误码） | `docs/CHANNEL-TRAEWORK.md` |
| WorkBuddy（连坐、窗口探针、网页打卡） | `docs/CHANNEL-WORKBUDDY.md` |
| 显示名、凭证退场与回落 | `docs/CREDENTIALS-ACCOUNTS.md` |
| 2026-11 各落地批次全文 | `docs/LANDING-ARCHIVE-2026-11.md` |
| 上传 auth.json 导入 / 桌面 Cookie 自动同步（P48） | `docs/LANDING-2026-12-29-P48.md` |
