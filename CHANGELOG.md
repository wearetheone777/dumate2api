# Changelog

本项目的显著改动都记在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

> 2026-11 之前各落地批次的完整实测记录（依据、验证命令、踩坑细节）在
> [docs/LANDING-ARCHIVE-2026-11.md](docs/LANDING-ARCHIVE-2026-11.md)，
> 按日期命名的 `CHANGES-*.md` 为当时的单次会话存档，不再逐条搬进本文件。

## [Unreleased]

### Added

- **P66 千问办公：PAT 登录 / 确定性会话 UUID / 账号×模型矩阵与降级链（2026-12-31）**：按 2026-12-30《千问办公开源生态 vs 本项目差距调研》补齐三项，**前两项与第三项的矩阵部分零真机请求**。
  - ① **PAT 登录**（差距表 #14）：`src/qwenwork/login.js` 新增 `exchangePat`——`POST {gateway}/api/v1/jobToken/exchange`，body `{personal_token}`，响应 `token|access_token` + `refresh_token` + `expires_in`（可能包在 `data` 信封里），复用 device flow 的 `finish`（拉用户信息 → 写账号池），账号记 `loginMethod:'pat'`。**端点/字段核实自 VVVVVVVILK/QwenWork2API 源码，本仓未真机**（需 owner 提供 PAT）。缺 `refresh_token` 直接报错不落盘（`findUsable` 要求双凭证）；错误文案一律脱敏 PAT（等同密码）。管理端 `POST /api/admin/qwenwork/accounts/pat` + 账号页登录弹窗里的「用 PAT 登录」入口；`test/unit/qwen-pat-login.test.js` 10 项先红后绿。
  - ② **确定性会话 UUID**（差距表 #12，开关 `DUMATE_QWENWORK_STABLE_SESSION`，**默认关**）：客户端没给 `session_id` 时，由「system 全文 + 首条 user」的既有粘性种子（`channel-pool.sessionKeyPartsOf` 的 `prevKey || key`）折进账号 id，sha256 → RFC-4122 v4 形状 UUID，多轮共享上游 Prompt Cache。关闭时 `sessionIdFor` 返回空串、回落原随机 UUID（行为逐字不变）；显式 `payload.session_id` 永远优先；`request_id` 仍每轮新生成。`test/unit/qwen-stable-session.test.js` 10 项（含「两轮真实请求体 `session_id` 相同 / 关闭时不同」的接线断言）。
  - ③ **账号×模型矩阵 + 降级链**（差距表 #11）：矩阵复用既有 `pool.model_cooldowns`（`cooldown.js` 头注释的纪律：不另建表），补三件缺口——(a) **成功自愈该格**（`channelPool.noteModelSuccess`，只清本账号本模型一格，finaldemo/affinity 同规则）；(b) **可读**（`channelPool.modelMatrix` + `/api/admin/qwenwork/status` 的 `modelMatrix` 字段 + 账号页只读卡片；格子标 `permission`/`throttle`/`blocked`，`model_cooldowns` 新增 `kind` 落盘字段）；(c) **模型降级链**（`src/qwenwork/degrade.js` + `index.send` 外包一层，开关 `DUMATE_QWENWORK_MODEL_DEGRADE` **默认关**，链 `DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN="pro:flash,flash:lite"`）：仅当**全部候选账号**都因「该模型不可用」（403 模型文案，402 额度不算）失败且**一帧未下发**时才换下一个模型，最多 5 环、防环、跳过已禁用模型；降级事实进日志 + `X-QwenWork-Degraded` 响应头（头已发时退化为 SSE 注释帧），探针（`opts.probe`）永不降级。403 熔断本身**已有**（403+模型文案 → 模型级负缓存；裸 403 → 连 3 次熔断），本轮只补矩阵/自愈/降级，未改判据。`test/unit/qwen-model-matrix.test.js` 8 项 + `test/unit/qwen-model-degrade.test.js` 18 项先红后绿。详见 `docs/LANDING-2026-12-31-P66.md`。

- **P64 搭子 embeddings 形状真机补证（2026-12-31）**：P50 留下的「向量维度 / 批量 `input: string[]` / 逐次 token 未留档」用 **2 次请求**补齐：维度 **2560**（单条与批量一致）；批量可用——3 条输入返回 3 条 `data`、`index` 0..2 与输入顺序一致、各 2560 维；usage 单条 `prompt=6` / 三条 `prompt=26` tokens；两次余额（两位小数）都未见变化（单次低于 0.005 积分精度，**不能**推断免费）。`probe-dumate-embed.js` 加 `--probes=<csv>` 与 `--embed-input=batch`（默认行为不变，便于预算只够 1~2 次时只补 embeddings）。详见 `docs/LANDING-2026-12-31-P64.md`。
- **P63 真机收口（2026-12-30）**：P62 登记的三项「未核实」按严格预算补验（4 次计费对话，全部 `qwen3.8-flash` / 0.1 倍率）：① 应用链路**流式**请求的逐轮账单可查（`transaction_amount=-0.0017`）；② 多轮共用同一 `session_id`、各自 `turn_id` 的账单能**分开归属**（两行同 session、不同 turn，各 `-0.0024`），修复重试轮用真实 `runOnce` + 桩上游离线锁住同一形状；③ 多账号下 `account_id` 归属正确（应用链路换票失败账号 1 → 账号 2，账单 `account_id=2`；MaaS 池选号真实上游 401 → 201 故障转移，`account_id=2`）。详见 `docs/LANDING-2026-12-30-P63.md`。

### Changed

- **账号回收站落盘加密（P69，收口 P56 §4 未做项，零真机请求）**：`*-accounts-trash.json`（五通道回收站，凭据原样保留）此前仍是明文，现与五个账号文件同走 `src/creds-crypto.js` 的 AES-256-GCM 信封（`src/admin/trash.js` 的 `readEntries`/`writeEntries` 改调 `creds.readJSON`/`creds.writeJSON`），旧明文回收站读兼容（一次性告警）；坏 JSON / 坏信封 / 错 key / 缺 key 一律 fail-closed（写路径拒绝、列表标 `corrupt:true`，绝不把解不开当空数组覆盖，文件字节不变）。`creds-crypto` 新增 `TRASH_FILES` 与合并清单 `CRED_FILES`（账号 5 + 回收站 5，条目带 `shape:'accounts'|'array'`），`migrateAll()`、`GET /api/admin/creds/status`、`POST /api/admin/creds/migrate` 覆盖全部 10 个文件（幂等；状态接口按形状数条目数）。`test/unit/p69-trash-encrypt.test.js` 5 项新增（先红后绿），`trash-store.test.js` 落盘断言改为解信封，`verify-trash-api.js` 同改。详见 `docs/LANDING-2026-12-31-P69.md`。
- **9082/9083 过时注释与 README 反向核对（P63，零行为变更）**：`src/` 的退役端口注释已在 P2 批收口并由 `test/verify-web-invariants.js` 规则 G 守住（本批复核 5 处均为带说明的历史叙述）；补清 5 处仍把旧端口写成现役拓扑的**测试注释**（管理端现 9081 / 网关现 9080）。README 逐条对到代码：TRAE Work 图像只有主链路透传、`remote`/`solo` 两条子链路仍是占位降级；「零第三方依赖」收口为**网关进程**口径（`playwright-core` 是管理端进程的运行期依赖，唯一 `require` 在 `src/login-browser.js`）；ASR 双通道的模型名前缀补齐 `dumate/asr*`、`dumate:asr*` 与裸 `asr`。

### Fixed

- **千问 MaaS 默认路径补白名单与池闸门 + `availability` 凭证判死对齐（P68，零真机请求）**：P61 §7 登记的缺口——`DUMATE_QWENWORK_MAAS_POOL` 关闭（默认）时 `maas.send` 的 `sendSingle` 只用 `authStore.preferred()`，Key 的 `account_allowlist` 与池的冷却/熔断/模型负缓存/凭证失效都不生效，结果也不喂池。现在换票前补两道**只读**闸门：① 白名单不放行（含显式 `opts.account`/`deps.account`）→ 不换票、不返 MaaS，原样回落应用链路（同一 payload/opts）；② 非显式账号在池里 `availability` 不可用 → 同样回落，由应用链路按同一池状态选号。通过后仍**只打 preferred 一个号**（不换号、不读 `findUsable`、不写粘性/在途帽）；成功 `noteSuccess` + 清 `lastError` 标记，真实上游 HTTP 错误（非探针）`noteError` + 写 `lastError`，`NO_CRED`/网络层/探针/显式账号不喂池（与 `sendPooled` 同口径）。顺带把 `channelPool.availability` 的候选过滤补上 `!credentialDead(a)`，与 `pickCandidate`/`pickRetryCandidate` 判据同源（此前只剩判死号时 `pickCandidate` 回 null 而 `availability` 仍说 `usable:true`）。新增 `test/unit/p68-maas-default-allowlist-pool.test.js` 11 项（离线），`qwen-maas-pool.test.js` 的「默认关」用例随语义更新，两文件共用夹具抽到 `test/unit/helpers/maas-fixtures.js`。详见 `docs/LANDING-2026-12-31-P68.md`。
- **日期/时间守卫残留收口（P67，十一处，零真机请求）**：P35 §4 登记、P65 列为「刻意未改」的那批「不抛错、只产出 NaN 字段或窗口比较恒 false」的同类点，按 `src/time-value.js` 的同一判据收口，**正常值路径逐字不变**。① `usage-agg` 的 `hourScope` / `dayScope` 坏值回 `null`（不再产出 `h:NaN-NaN-NaNTNaN` / `d:NaN-NaN-NaN` 假桶，`addEntry` / `rollup` 跳过），`addEntry` 的坏 `ts` 归到 `now()`（`1e20` 这类有限超界值也归入，0/NaN 原本如此），`localHourFloor` 坏值回当前本地整点（不再让窗口比较恒 false），`rollup` / `snapshot` 的坏时钟回落（`generated` 不再抛 `RangeError`）；② `admin/routes/stats.js` 与 `usage.js` 的 `dayKey` 坏 `ts` 回 `null`、按天循环跳过；③ `admin/logarchive.js` 的 `dateStrOf` 坏 ts 回落当前本地日（不再写 `run-NaN-NaN-NaN.jsonl`）、`dosDateTime` 坏 ms 与 1980–2107 区间外回落 ZIP 规范下限（不再让整包导出抛 `RangeError`）；④ 千问日聚合坏 `ts` 跳过；⑤ `traework/makeup.js` 的 `windowState` 坏 `now` 判**窗口未开**（原先 `cur=NaN` 让比较恒 false → `open:true`，反而会触发真实补签）；⑥ `traework/guard.js` 的 `dayKey` / `dayStart` 坏值回落当前时刻（`dayStart` 回 NaN 会把全部历史当成今日用量）；⑦ `qoder/credits.js` 的 `dayKey` 坏值回 `null`。`workbuddy/usage.js` 的 `rfc3339Cn` 已核不可达、未改。`test/unit/p67-date-guards-nan.test.js` 18 项先红后绿（修前 15 项失败）。详见 `docs/LANDING-2026-12-31-P67.md`。
- **时间戳/日期守卫残留收口（P65，六处，零真机请求）**：P32 §4 / P35 §4 登记未修的同类点按既有口径收口——① `records.dailySummary`（签到日历）的超界/坏时间戳不再抛 `RangeError` 让端点 500，该条跳过；② `shouldCatchup`（keepalive / qoder / workbuddy 三处）的坏 `last_run_at` 不再被当成「今天没跑过」而**多补跑**（含每次重启再补一次），三通道同判据：无法证伪今天跑过就按未知处置、不补跑（`last_run_at` 只由 `Date.now()` 写入，「没跑过」走 null/0 的既有分支）；③ `aggregateExpiring`、④ `expiryDistribution`、⑤ traework `dayKey` 的坏值不再拼出 `NaN-NaN-NaN` 日期键 / NaN `daysLeft`，按「归不进任何一天」跳过；⑥ 千问收编的坏 `expiresAt` 显式跳过写回官方 `auth.json`（行为不变，日志不再把数据坏说成写回失败）。判据收进新的 `src/time-value.js`（`finiteMs` / `localDayKey` / `utcDayKey`），**`finiteMs` 判的是 `new Date(n).getTime()` 是否有限而不是 `Number.isFinite(n)`**——`1e20` 是有限数却超出 Date 范围。正常路径逐字不变；`test/unit/p65-date-guards.test.js` 12 项先红后绿（修前 6/12 失败）。详见 `docs/LANDING-2026-12-31-P65.md`。
- **千问应用链路不再把非 2xx 上游响应当「空回答成功」（P64）**：`index.runOnce` 原先只经 `upstream-errors.envelopeStatus(raw)` 判错，上游回 4xx/5xx 但响应体是空体 / HTML 拦截页 / 非信封 JSON（`{"success":false}`）时被聚合成空回答并返回成功（`ok:true`、空正文、无账单行；P63 §3.4 真机 + 离线四形态实证）。现在按 P15/P17 口径**先判 HTTP 状态码**：非流式与流式都在信封判据之后补 `upstreamStatusError(res)`，抛带 `statusCode` 的错误交给既有协议封套（401/429/5xx）；`{"code":401}` 这类信封体的判错行为逐字不变。流式分支同根一并修——`chat.postStream` 对非 2xx 不再回调任何帧、不补 `[DONE]`，只回 `{status, headers, raw}`，否则客户端会先收到一个「成功的空流」。新增 `test/unit/qwen-upstream-status.test.js` 9 项（先红：6/9 失败）。
- **9084 `sendJSON` 在 `headersSent` 后不再静默挂住（P63）**：`safeWriteHead` 在头已发时返回 false，旧代码直接 `return`——响应既不写也不 `end()`，客户端表现为「连接挂住、请求永不结束」。现在按 9080 的口径收尾：已发头且未结束时 `safeEnd(res)` 并留一行日志（不补 body）。当前不可达（P21 查证），这是给将来新增出口兜底；新增 `test/unit/p63-web-gateway-sendjson.test.js` 3 项（先红：旧代码 `end` 0 次）。

## [2.5.9] - 2026-12-30

> 自 2.5.8 起 6 个提交（14 文件、+1272/−57）：P62 千问办公三项收口 + 外部 PR #47（搭子 `developer`→`system` 归一）。
> 主线条是**千问办公收口**——MaaS 链路接池选号（默认关）、9080 四协议全链路冒烟
> （工具调用 / 思考态 / usage 收尾）、应用链路逐轮账单接线（默认关）；
> 另并回 PR #47：搭子出站把 OpenAI 的 `developer` 角色等价归一为 `system`，
> 修上游 400 `unknown role developer`。
> **边界如实**：MaaS 池选号与应用链路逐轮账单均**默认关**；池选号与四协议冒烟由离线单测 + 本地桩覆盖
> （真机各 1 次 `qwen3.8-flash` 请求），多账号池选号未做真机。

### Added

- **P62 ①：千问 MaaS 链路接池选号（2026-12-30，默认关）**：新增 `DUMATE_QWENWORK_MAAS_POOL=1`。开启后 MaaS 不再只用 `authStore.preferred()`，而是与 `index.send` 共用同一套选号——`filterCandidatesByKey`（Key 的 `account_allowlist`）、`pickCandidate`（冷却/熔断/禁用/暂停/在途/模型负缓存/会话粘性/FEFO）、`noteSuccess`/`noteError`/`release` 全部生效，最多试 3 个账号；关闭时行为与 P61 逐字一致（单测锁「不读 `findUsable`、不应用白名单」）。换票缓存本就按账号，池选号复用它；流式已吐帧时 `e.sent` 收手不换号；「全部账号失败」的错误封套抽成 `index.summarizeAccountErrors` 两入口共用。顺带修两处真问题：`post`/`postJson` 原来只认 https（http 本地桩/自定义基址换票直接 TLS 失败 → 静默回落应用链路），以及非流式聚合拿不到整段原文（上游对 `stream:false` 回 SSE 时表现为 `qwenwork maas 200`）。
- **P62 ②：千问办公 9080 四协议全链路冒烟（2026-12-30）**：新增 `test/p62-qwenwork-maas-gateway.test.js`——临时 9080 + 本地桩（换票 + MaaS chat）跑通 OpenAI `/v1/chat/completions`、Anthropic `/v1/messages`、Responses `/v1/responses`、Google `:generateContent/:streamGenerateContent` 的流式与非流式，覆盖 tools → `tool_calls`/`tool_use`/`function_call`/`functionCall`、`reasoning_content` → thinking/reasoning/thought、usage 与 `[DONE]` 收尾；零积分。另真机 1 次 `qwen3.8-flash` 经 9080 + MaaS（`MAAS=1`+`MAAS_POOL=1`）200（1057ms、usage 66+18、reasoning 14）。
- **P62 ③：千问应用链路逐轮账单接线（2026-12-30，默认关）**：真机核实应用链路自造的 `session_id` + `request_id` **能被** `qwenwork.cn` 的 `.../turns/{tid}/details` 命中（一次 `qwen3.8-flash` 请求后查到 `transaction_amount=-0.0011`；随机 id 对照 404），推翻 P61 的「未核实」。新增 `DUMATE_QWENWORK_TURN_BILLING_APP=1`（主开关仍须开）：`index.runOnce` 每轮把 `buildBody` 的 `request_id` 当 `turn_id`、`pinnedSession` 当 `session_id`，结算时用逐轮明细**替代**余额差值（同一 `req_id` 不写两条账）；未结算如实不记、不估算。默认关：属于归因口径变更且每请求多最多 3 次只读 GET。详见 `docs/LANDING-2026-12-30-P62.md`。

### Fixed

- **搭子出站把 `developer` 角色归一为 `system`（PR #47，外部贡献，已合入 develop @ f7861af）**：OpenAI 兼容客户端（如 cliproxyapi）会发 `role: developer` 的消息，搭子上游回 400 `unknown role developer. invalid messages. bad request`。`src/dumate-body-fix.js` 现在把该角色**等价改写**为 `system`（与 workbuddy / traework 通道同口径，其余字段不动），`test/unit/dumate-body-fix.test.js` 补一条用例（归一 + 幂等）。

## [2.5.8] - 2026-12-30

> 自 2.5.7 起 8 个提交（47 文件、+6108/−227）：P58 / P59 / P60 / P61 四批。
> 主线条是**千问办公通道补齐上游真实能力**——识图透传（推翻「imageUrls 槽不消费」的旧定案）、
> `max_tokens` 显式上限、`模型@档位` 每请求选档、静态档位表刷新、动态目录 `chat-modes`、
> MaaS 跨平台换票 `desktop-sessions`、MaaS 链路原生能力（tools / 推理档 / 流尾 usage / 图像校验）、
> 额度三桶视图 + 每日积分保护、逐轮精确账单归因；另加 **MCP 写入侧第二批**
> （`checkin_all` / `pool_control` / `get_schedule` / `set_schedule` / `run_keepalive`，
> `config` 按拍板仍不实现）。P59 是两个**默认关**的搭子出站开关
> （G9 `extra_parameters` / G11 自动路由默认关思考）。
> **边界如实**：千问每日保护与 MaaS 换票默认关（`DUMATE_QWENWORK_DAILY_PROTECT` / `DUMATE_QWENWORK_MAAS`）；
> G9/G11 默认关且个人号是否接受上游未验证；逐轮账单仅 MaaS 链路；MCP 排程改动只在管理端下次启动/重排生效。

### Added

- **P61 批 · ⑦：千问办公 MaaS 链路补齐原生能力（2026-12-30）**：`src/qwenwork/maas.js` 的出站请求不再用「只放行 8 个字段」的白名单——`reasoning_effort`（含 `模型@档位` 后缀，之前被吞掉，MaaS 上永远走上游默认档）、`parallel_tool_calls` / `stop` / `seed` / 采样惩罚逐项放行，`developer` 角色改写成 `system`，流式补 `stream_options:{include_usage:true}`（否则 token 恒 0，对齐 aiboujiang `DIRECT_FORWARD_FIELDS` 与 `bridge.js` 的行为）。图像走 P60 的 `vision.normalize` + `assertWithinLimits`（**此前 MaaS 链路完全没走上限校验**），超限 400 且不碰凭证/上游。`aggregate()` 修两处拼接缺陷：上游 `id` 不再丢；**没有 `index` 的整包 `tool_calls` 不再被全部压进 index 0**（按 `id` 归并、新 id 开新槽）。请求头补桌面端 `x-session-id` / `x-mm-client-request-id` / `x-mm-client-trace-id` / `x-mm-client-request-source` / `x-mm-device-type`，换票 body 带自生成 `session_id`（响应回显为准）——这是逐轮账单归属的前提。测试 `test/unit/qwen-maas-native.test.js` 7 项（含 Google → MaaS → functionCall/thought 与 Anthropic → MaaS → thinking/tool_use 两条四协议回路）。**CN 真机（2026-12-30，`qwen3.8-flash` 0.1 倍率）**：非流式拿到 `finish_reason=tool_calls` + 完整 `tool_calls`（`get_weather`/`{"city":"北京"}`）+ `reasoning_content` 87 字 + usage；64×64 纯红 PNG 回答「红色」；流式 36 帧、首字 788ms、流尾 usage 完整（138 token，reasoning 43）。
- **P61 批 · ⑧-a：千问三桶视图 + 每日积分保护（2026-12-30，保护默认关）**：新增 `src/qwenwork/wallet-buckets.js`（纯函数）——按 `active_wallets[].valid_to` 距离把钱包批次归成 daily（≤36h）/ 30d（≤35d）/ longterm（其余），各取最早到期；没有真实每日批次时 `dailyResetAt` 给「次日 00:00 CST」兜底，而 `dailyWindowActive` 才是「真有每日额度」的判据。`credits.fetchWallets` 增加 `buckets` / `dailyResetAt` / `monthlyResetAt` / `longtermExpiresAt` / `dailyWindowActive`（坏读时余额仍为 null，不补 0），管理端 `/api/admin/qwenwork/credits` 的账号行原样透出（**不加顶层 `daily` 列**——2026-11-02 的「不显示恒 0 卡」定案与既有 verify 仍然成立），并新增 `dailyProtect` 状态字段。新增 `src/qwenwork/protect.js`：`DUMATE_QWENWORK_DAILY_PROTECT=1` + `_THRESHOLD>0` 时，daily ≤ 阈值且**确实有可保护的东西**（longterm>0 或真实日批次）就把该账号剔出候选到次日 0 点；全部被剔时 `index.send` 回 429 + `Retry-After`（`rateLimitSource='gateway'`），MaaS 链路则**回落应用链路**（主链路可能还有别的号）。口径核实自 thelazylancer/cpa-qwenwork 的 `quota.go`/`config.go`，两处刻意偏离（阈值必须显式设、必须有可保护对象）写在文件头与 LANDING。测试 `test/unit/qwen-daily-protect.test.js` 13 项 + 扩展 `test/verify-qwen-daily-aggregate.js`（三桶/到期/保护状态透出）。
- **P61 批 · ⑧-b：千问逐轮账单归因（2026-12-30，仅 MaaS 链路）**：新增 `src/qwenwork/turn-billing.js`——请求结束后异步 `GET https://qwenwork.cn/user/billings/sessions/{session_id}/turns/{turn_id}/details`（桌面端请求头：UA 带平台段 + `x-client-source: desktop` + `x-mule-language: zh-CN`，Authorization 用账号 OAuth token），按 2s/5s/10s 三次轮询；判据与两家社区实现一致（404/空 details/正数 = 未结算，**负数** = 实扣），`turn_id` 就是我们发 chat 时的 `x-mm-client-request-id`。结算后把 `transaction_amount`（带符号、0.0001 精度，**原样保留**）与 `total=|amount|` 写进 `data/qwenwork-credits.jsonl`（`source:'turn'`，与余额差值归因同 `req_id` 配对），请求日志接口新增 `qw_source` / `qw_turn_amount` 两个字段。失败/超时一路静默，绝不阻塞主请求；免费档（minimax）不查账单。顺带补上 MaaS 链路的 `onAccount` 上报（此前请求日志里 MaaS 请求的账号列恒空）。测试 `test/unit/qwen-turn-billing.test.js` 6 项。**CN 真机三次请求全部拿到精确账单**：0.0056 / 0.002 / 0.0029 credits。

- **P60 批 · P0-1：千问办公识图透传（2026-12-30，推翻 2026-10-31 的「imageUrls 槽不消费」定案）**：上游要**同时**满足两个条件才看得到图——`chat_context.imageUrls` 非空 **且** `messages[].content` 保持含 `image_url` 的数组；旧结论只试了前者、正文还被塌成纯文本，所以「看不到图」。现在 `src/qwenwork/vision.js` 把 OpenAI / Anthropic（`image`+`source`）/ Google（`inlineData`/`fileData`）/ Responses（`input_image`）/ DSH（`data`+`mimeType`）统一归一成 `image_url` part，**只从最后一条 user 消息**收集本轮图片（历史图重复塞会让模型反复分析旧图），`chat_context.text` 只放文本段、绝不塞 base64。上游上限（≤32 张 / 单张 ≤1MiB / 合计 ≤6MiB）在**选号前**校验，超限 400 且不请求上游、不罚账号；外链 URL 只计数不校验字节（做不了就不假装做，像素 2048×2048 同样不校验）。不按 `is_vl` 拦截（目录未必准），原样透传由上游决定。`chat.js` 的 `buildBody` 与 `index.send` 共用该模块（`chat.validateImages` 预检）。测试 `test/unit/qwen-vision.test.js` 14 项；`test/unit/image-passthrough.test.js` 的千问用例改为锁新行为。**真机验证通过**（2026-12-30，`qwen3.8-flash`，1 次请求）：读出图内「7351」，`usage.prompt_tokens_details.image_tokens=72` 证明上游确实收到图。详见 `docs/LANDING-2026-12-30-P60.md`。
- **P60 批 · P0-2：千问 `max_tokens` 显式上限（2026-12-30）**：`buildBody` 的默认值从 `32000` 改为 **65536**，并新增按模型上限表（`constants.MODEL_MAX_TOKENS`，当前 `glm-5.3 → 131072`；未登记模型按上游通用上限 131072）。客户端显式 `max_tokens`（也认 OpenAI 新名 `max_completion_tokens`，仅在前者缺省时使用）不超过上限照用、超过夹到上限；被夹时写入 `out.maxTokens` 并 `console.warn` 一行。上下文注释仍是 ~1,024,000 token（不写爆）。网关路径的 `budget.resolveQwenMaxTokens`（下限 16384 / 默认 131072）保持不变，本层兜的是 CLI / MCP / chatlab 等绕过网关的进程内调用。测试 `test/unit/qwen-model-spec.test.js`。
- **P60 批 · P0-3：`model@effort` 每请求选档（2026-12-30）**：模型名 `qwen/pro@high` 按**最后一个 `@`** 拆分，后缀大小写不敏感命中 `low|medium|high|xhigh` 才生效（其余 `@xxx` 当原模型名，不报错）；后缀覆盖 body 的 `reasoning_effort`，没后缀时维持原逻辑。解析点在 `qwenwork/chat.js` 的 `resolveModelSpec` + `index.runOnce`（provider 共享入口），OpenAI / Anthropic / Google / Responses 四个协议一致生效；`mapped_model` 埋点改为上报剥掉后缀的档位键；池的模型级负缓存也按去后缀的键记（`@high` 与 `@low` 共享）。`/v1/models` 不带后缀。测试同上文件。
- **P60 批 · P0-4：千问静态档位表刷新（2026-12-30）**：对照 magpie-qwenwork 0.4.0 的 2026-12-25 上游目录快照，`FALLBACK_MODELS` 只**追加**、旧档一个不删。同日 CN 真机目录（`GET /api/v2/model/list`，16 档）给出两处实锤：新增 `kimi-k3.2-flash`、上游键是 `step-5`（`step-5-preview` 已不在目录，预览名映射到 `step-5`）；另补 `minimax-m4`。`qwen3.8-max` **仍只有 preview 键**，别名保持原样。快照里的 `gpt-6.1-sol` 不在 CN 目录，**未收**。`test/unit/qwen-model-tiers.test.js` 继续锁「兜底键必须是别名表的值/键」。
- **P60 批 · P1-⑤：千问动态模型目录 `GET /api/desktop/chat-modes`（2026-12-30，默认开）**：`src/qwenwork/chat-modes.js` 用账号 OAuth token + `X-QwenWork-*` 桌面头拉目录（路径/请求头/响应字段已由 magpie-qwenwork 0.4.0 源码核实），TTL 10 分钟、超时 5 秒、失败 60 秒内不重试；成功时把 `is_vl` / `max_input_tokens` / `price_factor` / `format`（→ protocol）/ `max_output_tokens`（若上游给）合并进静态模型行，静态表永远兜底、不新增计划外模型。**stale-while-revalidate**：只在 `/api/v2/model/list` 拉表后后台刷新（不进入对话请求路径），`buildBody` 只同步读缓存。开关 `DUMATE_QWENWORK_DYNAMIC_CATALOG`（默认开，`0` 关，现读 env）。**CN 网关真机验证通过**（2026-12-30：`refresh` 成功、16 个条目，零积分）。测试 `test/unit/qwen-catalog-dynamic.test.js` 9 项。
- **P60 批 · P1-⑥：MaaS 跨平台换票（去 DPAPI 依赖，2026-12-30）**：`src/qwenwork/maas.js` 新增 `POST {gateway}/api/desktop-sessions`（账号 OAuth token + 桌面头，body `{}`）换 2 小时 MaaS access key（任务底稿称 `sk-mm`；CN 实测返回的是 JWT 票），响应字段 `access_token` / `base_url` / `ttl_ms` / `expires_at_ms` 已核实（magpie-qwenwork 0.4.0）；按账号内存缓存、过期前 5 分钟重换、同账号单飞；MaaS 401/403 时**重换一次并重试一次**（仅在下游未收到帧时）；换票失败**回落旧 DPAPI 文件**（Windows 仍可用），两条路都没票时**回落应用链路**（不再整条通道 503）。MaaS 仍受 `DUMATE_QWENWORK_MAAS` 默认关保护；关闭时 `resolveCredential` 直接返回 null、绝不碰凭证。`meta()` 先看换票缓存再读文件（`/status` 不会为已换票的部署再起 PowerShell）。**CN 网关真机验证通过**（2026-12-30：`POST /api/desktop-sessions` 回 **201**、拿到 JWT 票与 `base_url=https://api9.qwenwork.cn`，零积分；201 不是 200，只认 200 会把换票永远判失败）。测试 `test/unit/qwen-maas-mint.test.js` 9 项。
- **P58 批：MCP 写入侧第二批——`checkin_all` / `pool_control` / `get_schedule`+`set_schedule`+`run_keepalive`（2026-12-30，owner 对第二批逐项拍板通过）**：`--mcp-allow` 新增三个能力 token（`checkin-all` / `pool` / `schedule`），`config`（`update_config`）按拍板**保留候选、不实现**——传该 token 仍按未知 token 启动失败，`tools/list` 里没有 `update_config`；不带 `--mcp-allow` 时 `tools/list` 与历史逐字一致。① `checkin-all` → `checkin_all`：复用 `admin/routes/accounts` 新抽出的 `doCheckinAll` / `doRewardsAll`（并发上限 4 + 逐条兜底都在那里，MCP 不新写并发），两批各写一行审计，返回每批 `ok_count/fail_count` 与逐账号 `{id,name,ok,error}`（无 cookie/uid）。② `pool` → `pool_control`：单账号 `freeze` / `revive` / `pause` / `resume` / `balance`，**`confirm:true` 必填（缺则 `confirm_required`）**、**不提供 all**、`freeze` 时长服务端**钳到 24 小时**（`FREEZE_MAX_MS`），`balance` 打上游后把余额写回池与账号记录；返回 `{ok,action,account:{id,name},state,error}`（`balance` 另带 `balance:{left,total,unfrozen}`），`pool.status` 按白名单裁剪。③ `schedule` → `get_schedule`（只读四类**落盘**配置，倍率监控只读展示）/ `set_schedule`（需 `confirm:true`；改保活/自动签到/告警，**任何含 rate+monitor 的参数一律 `rate_monitor_not_allowed`**，不静默忽略；先全量校验再写，任一非法一条不写）/ `run_keepalive`（沿用 `already_running` 单飞，触发式返回）。**跨进程语义如实**：MCP 是独立 stdio 进程，排程只由管理端进程持有——`set_schedule` 只写共享配置文件、**不在 MCP 进程里架定时器**（`keepalive` / `autotask` 新增 `writeConfigFile` 走与 `configure` 同一份 `previewConfig` 校验），改动在管理端下次启动/重排时生效；`get_schedule` 因而只回落盘配置，看不到管理端内存里的 running/next_run_at。错误码在第一批基础上新增 `confirm_required` / `invalid_action` / `rate_monitor_not_allowed`；审计仍落 `data/admin-audit.jsonl`（`actor='mcp'`，`pool` 按动作细分 `mcp_pool_<action>`，`checkin_all` 两批各一行，成功与失败都记，不含凭证）。测试：新增 `test/unit/mcp-write-tools-batch2.test.js` 16 项（白名单与工具注册/default 只读不变/`config` 仍未知/`confirm_required`/freeze 钳制与单账号/`doCheckinAll`+`doRewardsAll` 并发 ≤4 与逐条兜底/`checkin_all` 两批审计与输出无凭证/`set_schedule` 拒倍率监控与全量校验/`run_keepalive` 单飞/子进程 stdio 冒烟与 `config` 启动失败），先红后绿（对改前源码 16/16 红）；扩展 P54 测试的能力表断言。**越界声明**：不实现 `config`/`update_config`，不开放计费排程，不新增 `pool-revive-all` 之类全局 all 动作；未 push / 未开 PR / 未发版。详见 `docs/LANDING-2026-12-30-P58.md`。

- **P59 批 · G9：搭子出站请求体的 `extra_parameters` 抬头（默认关，2026-12-30）**：两个开源实现（magpie-dumate-enterprise-neumate / magpie-dumate-plus）称上游 chat 请求体有 `extra_parameters: { request_source, user_domain_id }` 对象。**字段存在是确证的，必要性是推测**——个人号是否接受/忽略/拒绝，本仓无真机证据（本轮零真实请求），所以做成**默认关**的可配置抬头：`DUMATE_DUMATE_EXTRA_PARAMS=1`（或 on/true/yes）才开，值分别来自 `DUMATE_DUMATE_REQUEST_SOURCE` / `DUMATE_DUMATE_USER_DOMAIN_ID`，**缺省不写该键**、两个都没配 = 什么都不加。只增 body **顶层**这一个键（位置按开源样例；body 里已有同名对象时合并、配置值优先），只对 `needsModelMap`（搭子 chat）路径生效——直连四通道与 `qianfan/` 原生透传不受影响。实现 `src/dumate-extra-params.js` + 共享入口 `src/dumate-outbound-options.js`（四个协议入口的 needsModelMap 分支各一行）；默认（未开）请求体逐字不变。测试 `test/unit/p59-outbound-options.test.js` 15 项 + `test/p59-outbound-options-e2e.test.js`（假上游逐字比对顶层键集合，先红后绿：去掉接线后 4/4 红）。详见 `docs/LANDING-2026-12-30-P59.md`。
- **P59 批 · G11：自动路由模型默认关思考（可选开关，默认关，2026-12-30）**：开源 Rob227 0.6.0 提到自动路由（`model-text` / `dm-auto-model/*` 无显式档位时）主动下发 `thinking disabled` 可省积分、降延迟、避开「思考吃光 max_tokens 正文为空」。**效果待权衡、会改变用户预期**，所以做成默认关：`DUMATE_DUMATE_AUTO_NO_THINKING=1` 时，对**映射后**为 `model-text` / `dm-auto-model/*` 且 body 里没有 `reasoning_effort` / `thinking` / `enable_thinking` 的搭子请求，补 `thinking:{type:'disabled'}` + `enable_thinking:false`（与 `dumate-reasoning` 的 `none` 档逐字同口径）；客户端显式给了档位、指定模型（如 `glm-5`）、非搭子通道一律不动，未开时请求体逐字不变。实现 `src/dumate-auto-nothink.js`；**必须在 `dumateReasoning.apply` 之前调用**（否则翻译路径剥掉不认识的档位后会被误判成「客户端没给」，单测锁这条顺序）。测试同 P59 两个文件（含显式档位/指定模型/dm-auto-model/* 全名透传与假上游链路）。**上游对 L1/L2（kimi-k3 / qwen3.8-max）是否认这组开关未验证**。详见 `docs/LANDING-2026-12-30-P59.md`。

## [2.5.7] - 2026-12-30

> 自 2.5.6 起 2 个提交（23 文件、+924/−78）：账号凭据落盘加密（G12 / P56）。
> 核心一件事——**`data/` 下五个账号文件不再明文落盘**，改为 aes-256-gcm 信封，
> 统一走 `src/creds-crypto.js` 的加密读/加密写；密钥是本机文件 `data/.creds.key`
> （或 `DUMATE_CREDS_KEY_FILE` 指向的文件，32 字节 0600）。旧明文**兼容读**，
> 读失败一律抛 `CredsError` 且**绝不覆盖原文件**；迁移是 **owner 显式动作**
> （`POST /api/admin/creds/migrate`，幂等），本版**不迁移真实 `data/`**。
> **务必看清边界**：加密只防「只拿到文件」的场景（磁盘备份 / 云端同步 / 误传），
> 整盘拷走 `data/` 会连密钥一起带走——建议把密钥放到 `data/` 之外。

### Added

- **P56 批：账号凭据落盘加密（G12，2026-12-30，owner 拍板）**：`data/` 下五个账号文件（`web-accounts.json` / `qwenwork-accounts.json` / `traework-accounts.json` / `qoder-accounts.json` / `workbuddy-accounts.json`）不再明文落盘，改为 `{ enc:'v1', alg:'aes-256-gcm', iv, tag, data }` 信封（密文是整份 JSON 的 AES-256-GCM）。新增 `src/creds-crypto.js` 作为**唯一**的加密读/加密写实现，五个通道的 `load()`/`save()` 全部收口到它（缓存 + mtime + 文件锁 + 原子写 + 0600 沿用既有约定）。密钥是本机文件 `data/.creds.key`（32 字节、0600，首次加密写时生成；`DUMATE_CREDS_KEY_FILE` 可指向别处）——**不用 Windows DPAPI**：DPAPI 只 Windows 且绑用户登录态，而网关要在 Linux / WSL / Docker 跑。**兼容读**：旧明文文件照读（每文件每进程一条告警），读失败（错 key / 坏信封 / 缺 key / 坏 JSON）一律抛 `CredsError` 且**绝不把文件当空数据覆盖**——缺 key 时**不生成新密钥**（否则旧密文永久废掉）。显式迁移入口 `POST /api/admin/creds/migrate`（幂等，已加密跳过）+ `GET /api/admin/creds/status`（密钥状态 + 各文件是否已加密/能否解开）；**本轮不迁移真实 `data/`**，留 owner 点按钮。备份导出不含密钥（分区表未收录 `.creds.key`），备份导入/还原与账号导入/导出仍走 `save()`（加密写）；`.creds.key` 在存储管理页归「凭证（protected）」。测试：`test/unit/p56-creds-encrypt.test.js` 12 项（往返/明文兼容/错 key/坏信封/缺 key 不覆盖/五通道/自定义 key 路径/迁移幂等/备份不含密钥/备份导入加密写/端点行为与接线，先红后绿），并更新 4 个直接读账号文件的旧测试改用解密读。**边界**：加密只防磁盘备份/云端同步/误传拿到文件，防不了本机被读；**若担心整盘拷走 `data/` 会把密钥一起带走，建议把 `DUMATE_CREDS_KEY_FILE` 指到 `data/` 之外**。`*-accounts-trash.json`（回收站）与 `keys.json` / `admin-users.json` 不在本批范围，本轮仍明文（另计）。详见 `docs/LANDING-2026-12-30-P56.md`。

### Changed

- **账号存储读取语义：文件损坏/解不开时不再静默回落成空库（P56，行为变更，运维须知）**：五个存储的 `load()` 原先把任何解析异常都吞成 `{ accounts: [] }`，于是 RMW（`upsert`/`patch`/`remove`）会走「load 空 → 改 → save」用空库覆盖整个账号文件——加密后这种失败模式的代价从「丢一份配置」升级成「毁掉全部账号」。现在 `readJSON` 对坏 JSON / 坏信封 / 错 key / 缺 key 一律抛 `CredsError`，`load()` 不再兜底；`load()` 在 `save()` 之前，抛错即经 `withLock` 的 `finally` 释放锁、`save()` 走不到，文件字节不变。`writeJSON` 目标已是信封却缺 key 时**拒绝写入**（生成新 key 等于把旧密文永久废掉），只有「目标不存在 / 仍是明文」才允许生成密钥。**迁移不自动化**：`GET /api/admin/creds/status` 的 `pendingMigration` 列出明文文件，`POST /api/admin/creds/migrate` 才真正重写；本版不迁移真实 `data/`。

## [2.5.6] - 2026-12-30

> 自 2.5.5 起 4 个提交（9 文件、+1401/−61）：MCP 写入侧两批——P53 权限模型设计稿 + P54 第一批实现。
> 核心一件事——**MCP stdio 服务有了写能力，但默认只读**：`--mcp-allow=<token>` 启动参数逐进程显式开启，
> fail-closed（未知 token / 拼错的 `--mcp-*` 启动即失败，**不读环境变量**）；第一批两个幂等写工具
> `checkin`（token `checkin`）/ `claim_rewards`（token `rewards`），返回只给白名单字段；审计 `actor='mcp'`
> 成功与失败都记。**这是 MCP stdio 的写侧，不涉及 HTTP 管理端写口子**；`pool` / `config` / `schedule`
> 等候选 token 本版是未知值（启动失败）。

### Added

- **P54 批：MCP 写入侧第一批落地——`checkin` + `claim_rewards`（2026-12-30，owner 对 P53 设计稿拍板通过）**：MCP stdio 服务从「只有三只读工具」扩到**默认只读 + 启动参数选通写能力**。授权载体只认 `--mcp-allow=<逗号能力列表>`（**不读环境变量**；未知/拼错 token 启动即失败并列出可用 token；不带该参数时 `tools/list` 与历史逐字一致，写工具根本不注册）；本版两个 token：`checkin` → 单账号双端签到、`rewards` → 单账号每日奖励。`get_status` 的 `accounts[]` 补**非敏感 `id`**（写工具据此定位，仍不返回 cookie/uid）。实现：`parseAllowlist(argv)` 纯函数 + `createServer({allow})` 工厂（默认实例只读，测试与主入口互不污染）；两个写工具**惰性 require** `admin/routes/accounts` 的 `doCheckin` / `doRewards`（与 keepalive 同款，只读模式不拉起管理端依赖，子进程 require 闭包有静态断言）；返回只给白名单字段（不透传 `info` 原始对象；`points_delta` 测不到为 `null` 不编 0）；错误码 `write_tool_disabled` / `invalid_args` / `invalid_kinds` / `unknown_account` / `upstream_error`（带业务码如 410105）/ `internal_error`（只回通用文案，栈进 stderr），成功与失败用 `isError` + JSON `ok` 双标记同口径。审计复用 `admin/auth.audit()` 落 `data/admin-audit.jsonl`（`actor='mcp'`、`action='mcp_checkin'|'mcp_rewards'`，成功与失败都记，detail 含 `ok`/`error:<code>`、pid、client 与双端摘要，不含凭证），管理端既有审计页按 actor 可筛。测试：新增 `test/unit/mcp-write-tools.test.js` 18 项（allowlist 解析/默认只读与 `write_tool_disabled`/checkin 成功·已签·unknown·invalid_args·410105·内部异常/claim_rewards 成功·manual·invalid_kinds·单类/`get_status` id 且无 cookie/审计成功与失败/子进程 stdio 冒烟与未知 token 启动失败/只读模式不加载管理端依赖），先红后绿（对改前实现 17/18 红）；`doCheckin`/`doRewards`/`getRaw` 全部打桩，**零真实上游**。文档：README「MCP / CLI」补白名单用法与两工具、`docs/ENV-VARS.md` 命名陷阱注明 `--mcp-allow` 刻意不是 env、`docs/BACKLOG.md` 回写、`docs/TEST-INDEX.md` 登记、新增 `docs/LANDING-2026-12-30-P54.md`。**未实现** `pool` / `config` / `schedule` / `checkin-all` 等候选（传 token 启动失败），未开任何 HTTP/管理端写口子，未 push/发版。
- **P53 批：MCP 写入侧权限模型设计稿（2026-12-30，纯设计，未写实现代码）**：`src/mcp-server.js` 目前只有三个只读工具（`chat` / `list_models` / `get_status`），写操作前先出可拍板的权限与风险设计——新增 `docs/DESIGN-MCP-WRITE-2026-12-30.md`。结论：**只读默认**，`--mcp-allow=<能力列表>` 启动参数显式开启写能力（不读 env、未知 token 启动失败、调用参数 `confirm` 只防误触不充当授权，宿主进程即用户本人）；逐项列出候选取舍（单账号签到/每日奖励建议开放，一键全量/池控制/配置写归后续候选，凭证导入导出、备份/还原、Key 管理、登录器、notify webhook、agent-setup/cc-switch、计费探针、抽奖、清理、环境变量、管理员用户/会话一律永不开放）；审计复用 `admin/auth.audit()` 落 `data/admin-audit.jsonl`（`actor='mcp'`、`action='mcp_*'`、成功与失败都记）；第一批只做 `checkin`（可选第二 `claim_rewards`），含接口形状/错误码/拍板判据与分步落地路线。`docs/BACKLOG.md` 能力扩展池补「设计稿已出，待拍板」。本批**不改任何 `src/` 代码**、未跑真机。设计稿与实现的 5 处小偏离（`invalid_kinds` 独立错误码、上游业务码直接放 `error_code`、`kinds: []` 按 `invalid_kinds` 拒绝、`--mcp-allow` 两种写法都认、分支名不同）记在 `docs/LANDING-2026-12-30-P54.md` §6。详见 `docs/DESIGN-MCP-WRITE-2026-12-30.md`。

## [2.5.5] - 2026-12-30

> 自 2.5.4 起 5 个提交（19 文件、+1599/−9）：搭子上游 embeddings 接入（`/v1/embeddings` 按模型名分流，
> `bge-m3` 仍走 WorkBuddy）、搭子可选真实设备 ID 来源（`DUMATE_DEVICE_ID` / `DUMATE_DEVICE_ID_FILE`，
> opt-in，默认逐字不变）。核心两件事——**`/v1/embeddings` 支持搭子 `qwen3-embedding-4b`**；
> **设备 ID 可选真实来源**（默认仍每账号虚拟生成）。真机探针证实搭子 `embeddings` / `rerank` / `qianfan-ocr`
> 三能力全部 200（4 次请求 0.48 积分），owner 拍板只接 embeddings、**rerank / OCR 不接**（证据留 LANDING/BACKLOG）。

### Added

- **P50-G8 批：搭子上游 `embeddings` 接入 `/v1/embeddings`（真机探针证实 embeddings / rerank / qianfan-ocr 三能力全通，只接 embeddings；2026-12-29，owner 拍板「先探清，通了才接」）**：用 **4 次真实请求**（硬预算）打 `dumate-svc /gateway/apis/v1`：`GET /models`、`POST /embeddings`（`qwen3-embedding-4b`）、`POST /rerank`（`qwen3-reranker-4b`）、`POST /chat/completions`（`qianfan-ocr` + 纯 zlib 手绘 `HELLO 123` PNG data URI）**全部 HTTP 200**（时延 445/345/235/926ms），余额 5941.82→5941.34（合计 **0.48 积分**）。响应形状：embeddings 为 OpenAI 形状（`object/model/id/data/usage`）、rerank 为 `id/object/model/created/usage/results`、OCR 为 chat completion（`choices/usage`）。**接入只做 embeddings**：新增 `src/dumate-embeddings.js`（注册表仅实测可用的 `qwen3-embedding-4b`，认裸名 / `dumate/` / `dumate:` 前缀；调用走 `webPool.callWithFailover` 复用凭证/选号/冷却；`data` 条数必须等于输入条数，错位 502；省略 model 用默认，显式未知模型名回 400 不静默换默认），`/v1/embeddings` 按模型名分流——命中搭子注册表走搭子，其余**原样**走 WorkBuddy（`bge-m3` / 缺省行为不变），鉴权段通道归属用同一判据。**owner 2026-12-30 拍板 rerank / OCR 不接**：rerank 本仓无既有路径、OCR 走 `/chat/completions` 且需先登记模型名（否则被 `mapModel` 静默兜底成 `model-text`），探针证据与协议形状留在 `docs/LANDING-2026-12-30-P50.md` 与 `docs/BACKLOG.md` 备查，将来接入无需重新探能力。测试：`test/unit/dumate-embeddings.test.js`（9 项，打桩零网络）、`test/verify-dumate-embeddings-route.js`（10 项，进程内真 9080 + 两个 `sendEmbeddings` 打桩，验分流与 `bge-m3` 不被吞）；探针 `probe-dumate-embed.js` 用临时账号副本、不喂池、真实 `data/` 零写入、输出脱敏（明细 JSON 因首跑 `--out` 只认 `--out=` 未落盘，维度/评分/OCR 文本未留存，已登记 BACKLOG）。详见 docs/LANDING-2026-12-30-P50.md。
- **P51 批：搭子可选真实设备 ID（G6，2026-12-30，owner 拍板）**：`X-Dumate-Device-Id` 此前只有每账号虚拟生成一种来源（随机 GUID → HMAC-SHA256(key=GUID, msg="qianfan") → `1|windows.<64hex>`，首次落 `web-accounts.json`）。新增 `src/dumate-device.js`，按 **`DUMATE_DEVICE_ID`（显式值）→ `DUMATE_DEVICE_ID_FILE`（路径，或 `auto`/`desktop`/`default`/`1`/`true`/`on` 走平台默认桌面 `device_id.json`；显式 opt-in、默认不读任何文件）→ 现有虚拟生成** 取值；真实值**整机共享、所有账号同一个、不落账号库**，读失败/坏 JSON/字段缺失静默回退，**两个变量都未设时默认路径逐字不变**（避免装了客户端的机器在用户不知情时把多账号变成同一设备身份）。`client-shape.ensureDeviceId` 入口先查真实来源，聊天（official 形状）、签到/双端签到桌面头、管理端参考图 BOS 三条链路自动同源；web 形状与 ASR 出站头不变。多账号共用真实设备 ID 的关联/连坐取舍见 `docs/LANDING-2026-12-30-P51.md` §2；环境变量登记 `docs/ENV-VARS.md`。测试：新增 `test/unit/dumate-device.test.js`（8 项：归一化/文件解析/坏 JSON 回退/`auto` 路径/优先级/默认不读文件），扩展 `client-shape.test.js`（+3）与 `dumate-web-checkin-shape.test.js`（+1），先红后绿；真机请求 **0 次**（只改配置来源，出站头集合与默认值不变）。详见 docs/LANDING-2026-12-30-P51.md。

### Changed

- **搭子 `rerank` / `qianfan-ocr`：探针可用但不接入（2026-12-30，owner 拍板）**：P50 真机已证实两能力均 HTTP 200，但 rerank 无既有路径、OCR 需先登记模型名，本轮只留 embeddings；证据与协议形状留 `docs/LANDING-2026-12-30-P50.md` §0/§4 与 `docs/BACKLOG.md`「已收口」备查，将来要接无需重新探能力。

## [2.5.4] - 2026-12-29

> 自 2.5.3 起 11 个提交（48 文件、+6310/−262）：OpenAI 标准图生图入口、搭子双端签到与每日奖励、
> 管理端 `auth.json` 导入与桌面 Cookie 自动同步、Release 正文自动化，外加一处 BDUSS 明文泄漏修复。
> 核心三件事——**标准 OpenAI SDK 可直接调 `/v1/images/edits`**（multipart 参考图，无需了解私有字段）；
> **搭子签到与每日奖励**（网页端 / PC 端各签各的，分享广场奖励可一键领取）；
> **凭证导入与续期**（上传 auth.json 导入账号、桌面 Cookie 变化自动续，默认关）。

### Added

- **P47 批：搭子每日奖励——分享广场可自动领，新手引导只领「已就绪」的奖励（2026-12-29，owner 拍板）**：按开源实现 `L0NE-6/DuMate-Daily` 确证的上游接口补齐两条奖励链路。**分享广场每日奖励**（`GET /api/dumate/share/square/user/profile`、`POST /api/dumate/share/square/reward/claim`）是纯领取动作，可一键领取；**新手引导**（`/api/ai_apaas/console/dumate/user_tasks/status|options|progress|action`）不是任务列表而是引导流程（stage：`not_started → get_to_know → install_skill → start_task → completed`），`action=task_complete` 属领取类可自动，但推进更早阶段要先替用户选**人设/风格/称呼/技能包**——这是用户偏好，网关**不代为选择（不伪造行为）**，只领 `start_task` 之后的奖励，更早阶段如实标「需手动」。全部走 console 域 + 桌面形状头（`csrftoken` 同 P45），失败面带业务码与 410105 提示。记账口径：领取前后 `loginBonusInfo` 的 **totalPoints 正差额**才入账，差额测不到记 null（`points_confirmed:false`）不编 0；新增 `src/reward-ledger.js`（`daily-rewards.jsonl`，按 `channel|account|day|kind` 幂等，同日重复领不重复入账也不吞第一次记录），活动记录新增 `type:'reward'`。管理端：账号管理页「一键领每日奖励 / 单号领奖励 / 每日奖励状态与批量明细」，积分明细 · 搭子分支新增「每日奖励」卡（当前账号/全部账号、随自动签到一起领取开关、今日入账），操作流水支持每日奖励类型与筛选；定时复用 `auto-checkin.json` 新增 `rewards` 字段（**默认关**，开启后才随每日自动签到一起领）。成长计划任务的自动/手动分类收敛到单一来源 `src/dumate-task-types.js`（`task-runner` 改为 require 它），账号详情展示每个任务「能自动 / 需手动」的理由。测试：`test/unit/dumate-rewards.test.js`（20 项）、`test/unit/dumate-web-rewards-shape.test.js`（7 项）、真机探针 `test/probe-dumate-rewards.js`（只读优先、`--yes` 授权写、硬预算 6 次、输出脱敏、真实 `data/` 零写入）；`npm test` 2787/2787、`npm run verify` 67/68（顶层单测文件步骤并行抖动，单跑 399/399 绿）、`vue-tsc --noEmit` + `vite build` 通过。**真机结论（见 §4）**：newbie status 200 且 `stage=not_started`、options 五类齐全；share profile 200（dailyReward=10）、claim 200 但当天 `rewardCount=0`、前后 totalPoints 14500 无变化——偏好阶段与「+10 入账」都还需在有条件时复测。详见 docs/LANDING-2026-12-29-P47.md。
- **P48 批：管理端上传 `auth.json` + `.cookie-key` 导入账号 + 桌面 Cookie 自动同步（2026-12-29，owner 拍板）**：Docker / 服务器部署拿不到本机 `%APPDATA%\qianfan-desktop-app\auth.json`，新增 **`POST /api/admin/accounts/import-auth`**（admin-only、落审计）：把 auth.json **原文（或解析后的对象）**放进 `auth`、`.cookie-key` 的 base64 放进 `cookieKey`，后端复用 `src/auth-import.js` 的解密实现（排布 `[12B iv][16B tag][ciphertext]`、AES-256-GCM）逐 profile 导入，**同 bceAccountId 更新而不重复新建**（判重/防串号走 `accounts.findDuplicate`/`update` 既有口径）；明文 cookies 数组免 key，密文缺 key / key 非 32B / GCM 校验失败分别回 `cookie_key_required` / `invalid_cookie_key` / `decrypt_failed`，坏 JSON 回 `invalid_auth_json`（不转发解析器原文），路由 `maxBody=2MB` 超限 413 `body_too_large`。解密逻辑抽成纯函数 `authImport.profilesFromAuth(auth, key)`，本机直读与上传共用一份。**桌面 auth.json 变化自动续 cookie**：新增 `src/desktop-auth-sync.js`（配置 `data/desktop-auth-sync.json`、状态 `data/desktop-auth-sync-state.json`，**开关默认关**）——关闭时零动作；开启后按 `auth.json` 的 mtime 判变化，只更新**本地已有**账号的同账号 cookie（不新增/不删除），失败不推进 mtime；管理端点 `GET/POST /api/admin/accounts/desktop-sync` + `POST .../run`（立即同步），开启时校验目录下确有 auth.json 与 .cookie-key。管理端「添加账号 → 桌面端」页加上传两个文件与同步开关（含「立即同步」）。响应与审计**绝不回显 cookie 值**；顺带修掉一个既有凭证泄露：`accounts.cookieSummary` 的 `has_bduss` 曾把整条 BDUSS 当布尔外传（`GET /web-accounts` 等所有账号响应可见），已改回 boolean。测试 `test/unit/p48-auth-upload.test.js` 10 项（加密/明文、created/updated/unchanged、7 类错误面、401/413、审计与响应无凭证、同步默认关/mtime/只续不增），先红后绿；`npm run verify` 68/68、前端 `vue-tsc` + `vite build` 通过，管理端临时端口截图确认上传区与同步开关可见。真机请求 **0 次**（改动只涉及凭证存放与匹配，不改变出站取用）。详见 docs/LANDING-2026-12-29-P48.md。
- **P46 批：OpenAI 标准 `POST /v1/images/edits`（multipart 参考图生图）（2026-12-29，owner 拍板 OSS P0 三项之一）**：标准 OpenAI SDK 的 `images.edits({ model, image, prompt })` 之前无法直接打本项目（旧 `/v1/images/generations` 只认 JSON + 私有 `image_urls`）。新增端点接受 `multipart/form-data`（字段 `model` / `prompt` / `image`（可多张，`image[]` 也认）/ `n` / `size` / `quality` / `response_format`），把上传的图片字节按**魔数**（PNG/JPEG/WEBP，不信声明的 Content-Type，单图上限沿用 P42 的 `DUMATE_MEDIA_REF_MAX_BYTES`，默认 10MiB）校验后转成 `data:image/...;base64,` dataURL，喂给现有 `media.generateImage` 的 `imageUrls`——**复用 P42 已真机闭环的 dataURL 直传路，未重写生图链路、未新增 BOS 上传**，回 `{created, data:[{url}|{b64_json}]}`。鉴权/配额/通道前缀解析沿用统一鉴权段（Key、`channel`/`model_allowlist`/`region` 同口径；multipart 是二进制，鉴权段按 ASR 同款方式用 Buffer 预读，不走会打碎字节的 JSON 预读）。通道分流：只支持搭子生图（`dumate-image*` / 无前缀 / `dall-e-2` 等标准 OpenAI 名都归搭子并归一），`qwen/`、`traework/` 等其它通道前缀**如实 400 `unsupported_channel`，不静默回落**；缺 image 400 `image_required`、缺 prompt 400 `prompt_required`、坏格式 400 `ref_bad_format`、`mask` 400 `mask_not_supported`、单图超限 413 `ref_too_large`、请求体超限走既有 body-limit 413 口径。新增 `src/media-edits.js`（`parseMultipartImages` 收集全部文件部件——与只取第一个的音频解析不同；`resolveEditModel` / `buildEditRequest` 纯函数；`handleImagesEdits` 端点）；`src/server.js` 加路由 + 鉴权段 multipart 分支。测试：`test/unit/media-edits.test.js` 21 项（多图/bad content-type/缺 prompt/超限/通道分流/dataURL 生成/端点桩/临时网关 HTTP 错误面），先红后绿。**真机 1 次计费生图**（临时数据目录 + 临时端口，真实 `data/` 零写入）：multipart 参考图（64×64 PNG）+ prompt → HTTP 200、`{created, data:[{url}]}`，约 34.6s。`npm test` 2781/2781。详见 docs/LANDING-2026-12-29-P46.md。
- **P45 批：搭子双端签到（网页端 + PC 端），各自出结果、按端记账（2026-12-29，owner 拍板）**：搭子签到现在**两端各签各的**——网页端（`dumate.baidu.com` / `www.dumate.cn`）与 PC 端（`console.bce.baidu.com`）彼此独立，一次签到尝试里两端各出结果（`web: {claimed|done|failed, points}`、`pc: {...}`），**一端失败不连累另一端**；积分按 **`totalPoints` 差额**记实际所得（双端共享同一份 `totalPoints`，窗口只包住本端 claim）。**PC 端凭证就在现有网页账号 cookie 里**（同账号同时含 `bce-sessionid` 与 `bce-user-info`），复用现有账号池、不新建 cookie 池；PC 端出站带桌面形状头（issue #30 的 410105 版本闸门同口径）+ `csrftoken` 头（头名恰好 `csrftoken`、值取 `bce-user-info` 去引号）+ console 域 `Origin/Referer`。新增 `DUMATE_PC_BASE`（默认 `https://console.bce.baidu.com`）。签到账本按 **端 + 天**幂等（`channel|account|day|end`，历史行 `end` 为空串互不冲突）；管理端账号卡、账号详情、单号/一键签到回执、活动记录均显示**两端两行**；日历同日跨端积分差额累加。权限与幂等不变（同日重跑不重复领、410105 照旧带提示）。测试：`test/unit/dumate-checkin.test.js` 扩到 15 项（双端矩阵 + 日账本幂等）、`test/unit/dumate-web-checkin-shape.test.js` 新增 3 项（PC 端域/头/`csrftoken`/410105）；新增真机探针 `test/probe-dumate-dual-checkin.js`（只读优先、`--yes` 授权写、硬预算 8 次、输出掩码、真实 `data/` 零写入）。**真机结论（7 次请求）**：PC 端 GET/POST 均通（`has_issued=true`、补发 POST 成功且余额差额 0）；两个账号两端今天都 `has_issued=true`——服务端 00:00 北京时间自动发放一笔 500 分 `login_bonus`，因此「两端各加 200/300」在今天的账号上无法观测，需待某端未领的日子复测（已登记 BACKLOG）。`npm test` 2749/2749、`npm run verify` 68/68、前端 `vue-tsc` + `vite build` 通过。详见 docs/LANDING-2026-12-29-P45.md。
- **P44 批：发版 Release 正文自动化——CHANGELOG 抽段 + 有回落的 `--notes-file`（2026-12-29，owner 拍板）**：发版 Release 正文此前靠 `gh release create --generate-notes` 让 GitHub 自动聚合，正文与仓库 CHANGELOG 不是同一份事实。新增 `scripts/changelog-section.js`（零依赖）：给定版本号（`2.5.3` 或 tag `v2.5.3` 都认），从 `CHANGELOG.md` 抽出对应 `## [x.y.z]` 小节（标题行 + 正文，到**围栏外**的下一个 `## [` 或文件尾为止——代码块里的假标题不截断），输出到 stdout 或 `--out` 文件；找不到该小节时 stderr 明确报错、退出码 1，**绝不输出空内容**（`--out` 也不落空文件）。`.github/workflows/release.yml` 的 Release 创建步骤改为「先抽段 → `gh release create ... --notes-file`」，**抽段失败时回落 `--generate-notes`**（一次 CHANGELOG 格式偏差不把发版流水打挂），两条路都在日志里说明（`::notice::` / `::warning::`）。测试：`test/unit/changelog-section.test.js` 11 项（正常抽段 / tag 带 v / 版本不存在 / 段在文件末尾 / 段里有代码块与标题 + CLI 出口行为 + 真实仓库只读抽段，先红后绿）；`test/verify-release-hygiene.js` 加第 6 组静态断言（`--generate-notes` 不得裸用、回落路径必须保留、Release 正文必须走抽段脚本，各带注入式自检）。同时修正 `docs/BACKLOG.md` 过时的「本地领先远端（未推送）」记录——v2.5.3 已发布，`develop` 与 `main` 已一致，无待推内容。详见 docs/LANDING-2026-12-29-P44.md。

### Fixed

- **管理端账号接口的 BDUSS 明文泄漏（2026-12-29，P48 顺带修掉）**：`src/accounts.js` 的 `cookieSummary` 把 `hasOwnProperty && c[k]` 的**值**直接当布尔用，于是 `toPublic().cookie_summary.has_bduss` 一直是**整条 BDUSS**，随 `GET /api/admin/web-accounts`（viewer 也可读）及所有账号响应外传。改为 `&& !!c[k]` 后字段恢复为声明的 boolean；现有调用方都只做真值判断，行为不受影响。本批测试断言 `has_bduss === true` 且响应不含 BDUSS 字面量。

## [2.5.3] - 2026-12-29

> 自 2.5.2 起 17 个提交（53 文件、+3579/−364）：安全审计 9 项收口、9084 流式请求体缺陷修复、
> 生图参考图（图生图）、live 真机冒烟预算扩到 5 次。核心三件事——**管理端一批越权/滥用面收口**
> （TRAE 回调 SSRF、`/backup` 越权、`/models/map` 写入未校验、批量打上游无上限、计费探针可滥用、
> 日志脱敏、登录锁定绕过）；**9084 流式请求不再 502**（上游恒非流式、出口本地改写 SSE）；
> **生图支持参考图**（dataURL 直传 + BOS 上传两条路）。

### Added

- **P42 批：生图参考图（图生图）——dataURL 直传 + BOS 上传两条路（2026-12-29，owner 拍板）**：目标是「用户能拿一张参考图去生图」，按「先判最便宜的路」用 2 次真机生图请求（预算 12 次内）走完 A/B 两条路并都成功：**A 路**——`image_generate_v3` 的 `imageUrls` **直接接受 dataURL**（`data:image/...;base64,...`），现有 `src/media.js` 的透传行即可端到端用，零新代码；**B 路**——`sessionToken`（`GET /api/dumate/system/sessionToken`，ASR P1-4 已真机闭环的同一票据端点）→ BOS PUT 图片（BCE V1 签名，复用 `src/dumate-audio.js` 的 `bceAuthorization`/`fetchSessionToken`/`buildPresignedGetUrl`，**不重复造第二套签名**）→ 预签名 GET URL → 生图，同样端到端成功。新增 `src/media-bos.js`（参考图魔数白名单 PNG/JPEG/WEBP、10MB 上限、上传返回可用 URL；`DUMATE_MEDIA_REF_MAX_BYTES` 可覆盖上限）；管理端新增 `POST /api/admin/media/reference-image`（admin-only、大小/类型白名单、400 缺参/坏 base64、413 超限、415 格式不支持、503 无账号、401 取 token 失败、502 BOS 失败，错误码明确；路由 `maxBody` 按 base64 膨胀口径放宽，否则默认 1MB 会先于字节上限把正常图拒掉）；媒体页生图卡加参考图上传最小交互（选图 → 上传换 URL → 生成时作为 `image_urls` 入参，上传与生成两步可分别重试）。生图调用方传 dataURL 或 BOS URL 都直接透传，**不做自动上传**（A 路已是最便宜路径，自动上传只会多一次出网）。测试：`test/unit/media-bos.test.js`（8 项：魔数识别/上限/上传签名头与预签名 URL 形状/401/403/坏图零出网）、`test/unit/media-ref-route.test.js`（10 项：路由层参数校验与错误码、无账号 503、成功形状、鉴权 401）、`test/unit/media-payload.test.js` 补 BOS URL 透传 1 项；真机探针 `test/probe-dumate-refimg.js`（`--yes` 授权门槛，临时数据目录零污染，输出脱敏）。`npm test` 2739/2739、`npm run verify` 68/68、`verify-release-hygiene` 6/6、前端 `vue-tsc` + `vite build` 通过。详见 docs/LANDING-2026-12-29-P42.md。

### Changed

- **P41 批：live 真机冒烟补完 P39 剩余两项，预算 3→5 次（2026-12-29，owner 拍板方案 C）**：`verify-ccswitch.js` 增加第 3 条真实请求 `POST /v1/responses`（**非流式**，Codex 真实 wire_api；必须显式 `stream:false`，网关缺省是流式），断言 `object='response'` + `status='completed'` + `output` 里有 assistant message 且 `output_text` 非空 + 回包 model 是请求名 + `usage.input_tokens>0`；`verify-web-gateway-tools-live.js` 增加第 2 条真实请求（`stream:true` + `tools`），与非流式**同判据**（`tool_use` 块 name/input/id、`stop_reason='tool_use'`、无 `[Tool Use:` 文本降级、usage），外加流式独有的 `content_block_start(type=tool_use)`/`input_json_delta` 拼装与 `message_delta` 里的 `stop_reason`。`test/helpers/live-gate.js` 的 `REAL_REQUEST_BUDGET` 改为 `{verify-ccswitch.js: 3, verify-web-gateway-tools-live.js: 2}`、`REAL_REQUEST_BUDGET_TOTAL = 5`；离线单测 `test/unit/p39-live-real-budget.test.js` 扩到 14 项（3 个 POST 含 responses 形状、2 个 POST 含流式、Responses 空 output / 仅流式回文本都必须红，两道闸不变）。模型：先用**恰好 1 次**真机探针确认 `qwen38-flash` 支持 tools（200 + `tool_calls: get_weather {"city":"北京"}` + `finish_reason='tool_calls'`，360 in / 50 out tokens），两条工具断言默认模型随之从 `model-text` 改为 `qwen38-flash`（`model-text` 是 Claude Code 实际入口名、工具能力有更长的真机历史，可用 `DUMATE_LIVE_MODEL` 换）。**本批同时发现并修掉一个 9084 缺陷**（行为变更/可用性修复，详见下方 Fixed 的独立条目）：流式请求曾把 `stream:true` 原样发给整包缓冲的上游导致一律 502，现改为上游恒非流式、出口本地改写 SSE。真机复验（临时数据目录 + 临时端口，真实 `data/` 零写入）：ccswitch 16 项全过（66/21 + 66/21 + 66/28 tokens）、工具往返 15 项全过（非流式 360/43、流式 360/54，两条都拿到 `tool_use` + `stop_reason='tool_use'`）。详见 docs/LANDING-2026-12-29-P41.md。
- **P39 批：真调模型的 live 冒烟纳入 `--live` 集，硬预算 3 次真实请求（2026-12-28，owner 授权）**：`verify-ccswitch.js` 原是一条手工探测脚本（硬编码 9080、无断言、一次跑 6 个真实请求、`Bearer nokey` 走不通已强制开启的鉴权），现在重写成**带断言、带预算**的 live 用例：零计费段验 `/health` 与 `/v1/models`（并断言冒烟用模型名在清单里可发现），真实段**恰好 2 次**——`POST /v1/chat/completions`（Codex 路径，断言正文非空 + `usage.prompt_tokens>0`）与 `POST /v1/messages` **流式**（Claude Code 的实际发法，断言 `message_start`→`message_stop`、无 `event: error`、usage 取 `message_delta`），`max_tokens=16`，模型默认 `qwen38-flash`（实测单价最低且有云端目录条目），端口跟随 `DUMATE2API_PORT`。新增 `test/verify-web-gateway-tools-live.js` 覆盖 **9084 的真实工具调用往返**（1 次请求）：带 `tools` 的非流式 `/v1/messages`，断言上游 tool_call 被翻成 `tool_use`（name/input/id 形状 + **不得是 `[Tool Use:` 文本降级**）+ `stop_reason='tool_use'`；上游只回文本即判「工具往返未通」并如实红。`test/helpers/live-gate.js` 新增 `REAL_REQUEST_BUDGET`（两脚本合计封顶 3 次，`run-all` 开跑前打印额度）、`liveOptIn`（只有 `DUMATE_LIVE=1/on/true/yes` 才真调模型）、`selectVerifyScripts`（不带 `--live` 时 live 脚本全部排除），`run-all --live` 给 live 子进程带 `DUMATE_LIVE=1`。**默认行为不变：不带 `--live` 一条真实请求都不发**（离线单测 `test/unit/p39-live-real-budget.test.js` 12 项锁住两道闸 + 「上游回空/只回文本必须红」）。真机验收（临时数据目录、临时端口，零污染真实 `data/`）：ccswitch 11 项全过（qwen38-flash，66/47 + 66/35 tokens）、9084 工具往返 7 项全过（model-text，344/40 tokens，**tool_use 往返真的通了**），合计 3 次真实请求。详见 docs/LANDING-2026-12-28-P39.md。

### Fixed

- **安全审计 9 项（2026-12-28，admin-verified，本版最优先收口）**：一次管理端安全审计暴露的 9 处越权/滥用/稳健性缺口全部修复，按用户能看懂的口径逐条如下：
  - **TRAE 登录回调 SSRF / refreshToken 外发**：`/login/callback` 曾把回调自带的 host 直接当换票目标并 POST refreshToken——构造一个回调地址即可把账号的 refreshToken 发到攻击者服务器。现在回调 host 走白名单（仅 `trae.cn` / `trae.com.cn` / `trae.ai` / `traeapi.us` / `mchost.guru`，仅 https，拒绝仿冒后缀），路由与换票两处校验，域外一律拒绝、不回退猜测；顺带给 `/credits`、`/checkin`、`/billing-check` 快照加并发上限 + 每条超时 + 逐条兜底。
  - **`/backup` 越权导出**：`GET /system/backup` 曾对 viewer 放行、导出明文 API key 与口令哈希且无审计。改为 **POST + 显式 admin 判定 + 每次导出落审计 + 默认脱敏**（明文/哈希默认打码，需 `{includeSecrets:true}` 才给完整备份，仅供迁移）。
  - **`/models/map` 写入未校验**：模型映射的别名键与 `exposed` / `upstream_models` 元素此前不校验，可写入非法形状。现在别名键限定 `^[A-Za-z0-9._:-]{1,64}$`、元素须为非空字符串；cloud 映射基准改用**运行时清单**而非内置默认，避免写入与实际可用模型脱节。
  - **全账号批量打上游无上限**：`/credits`、一键签到/抽奖、成长任务、签到日历等曾用裸 `Promise.all` / 串行遍历，一个慢账号拖垮整批、无超时无兜底。新增 `src/admin/routes/bulk.js`（并发上限 `mapLimit`、单条超时 `runBounded` 永不 reject、整体截止 `deadline`），各通道批量端点统一接入、逐条错误行兜底。
  - **批量上游调用的并发闸工具（配套上一条）**：`bulk.js` 作为批量调用的统一闸门，替代各通道各写一份的裸并发，是上面一批端点能安全并发化的基础。
  - **计费探针可滥用**：`/billing-check` 曾用 GET、任意 model、可并发重复触发（计费调用）。改为 **POST + model 须在模型表内 + 进行中 409（单飞）**；顺带余额缓存加 single-flight（失败不缓存）、`model-overrides` 覆盖值做类型/范围校验（context 正整数、vision/reasoning 布尔）。
  - **日志脱敏漏形态**：管理端日志脱敏规则补**裸 JWT（`eyJ…`）**与 **AWS Access Key ID（`AKIA…`）**——无键名的裸密钥此前整行漏过，现在整行丢弃（不进内存环、不落盘）。
  - **登录锁定绕过**：锁定键由 `ip|username` 改为**纯 IP**（换用户名不再稀释计数）；`ipHits` 超容量时只拒绝新 IP、不再整体 `clear()` 导致洪峰下限流失效；`verifyPwd` 校验 scrypt 参数（`n ∈ [1024, 8×N_COST]` 且为 2 的幂，非法参数按不匹配处理）。
  - **余额查询缓存无单飞 / 参数无钳制**：`fetchPoints` 加 single-flight（`/points` 与 `/accounts` 并发复用同一请求）；`maxPoints` 钳到 `[1, 2000]`、`windowMs` 限定 `(0, 7天]`，非法查询参数不再放大上游压力。
- **P41 批：9084 流式请求体的 502 缺陷修复（2026-12-29，行为变更/可用性修复）**：9084（`src/web-gateway.js`）此前把客户端的 `stream:true`（Anthropic 路径还带 `stream_options:{include_usage:true}`）**原样发给整包缓冲的上游调用**——`callWithFailover` → `httpsJSON` 只做 `JSON.parse`，上游回 SSE 文本 → 解析失败 → **流式请求一律 502 `upstream_invalid_json`**。该断点自 9084 建入口起就存在，此前只有非流式覆盖，所以一直没暴露，而流式正是 Claude Code 的默认发法（等于 9084 流式入口实际不可用）。**根因是把「流式」当成了可一路透传的全局开关**：它是对端协议的指令，不是全局开关。现在 OpenAI 与 Anthropic 两条 handler 都把上游请求体**强制非流式**（`stream:false`、删 `stream_options`），客户端要的流式由 `streamOpenAI` / `translateStreamToAnthropic` **从完整结果本地改写成 SSE**。行为变化只发生在「原本必定 502」的流式请求上；上游整包 JSON 才拿得到 `usage`，而按账号统计用量正是该网关的价值。新增 `test/unit/web-gateway-stream-upstream-body.test.js`（2 项）锁住上游请求体（`stream:false` 且无 `stream_options`，客户端仍拿到合法 SSE）。真机复验：9084 流式工具调用 200、SSE 含 `tool_use`、`stop_reason=tool_use`。详见 docs/LANDING-2026-12-29-P41.md。

## [2.5.2] - 2026-12-28

> 自 2.5.1 起 24 个提交（57 文件、+4289/−181）：P33–P38 六批，加上未随 v2.5.1 发布的
> P31 / P32。核心三件事——**429 冷却不再把一次瞬时限流放大成账号 5 分钟不可用**
> （P34：容忍一次 + 指数退避 + 网关侧 429 不冷却）；**非流式 1xx 保活默认翻关**
> （P38，behavior change，需要时显式开）；**可观测性与真机冒烟补齐**（P33 上游
> `x-ratelimit-*` 落埋点、P37 `/health` 暴露 `gatewayPaused`、P36 `--live` 冒烟覆盖 9084
> 与四协议错误封套）。另有 P35 / P32 一批时间戳/数值守卫收口。

### Added

- **P36 批：真机链路补自动化的 `--live` 冒烟（2026-12-28）**：此前 `--live` 集只有真调模型的 `verify-ccswitch.js` 与 9080 的零计费 `verify-live-smoke.js`，9084 入口只验了 `/health` 一条，四协议错误封套在真机上没有任何断言。本批把 `verify-live-smoke.js` 的未鉴权段强化为**逐协议断言错误封套**（OpenAI 路径含 Google 401——P5 刻意保持 OpenAI 形状——的 `error.type='authentication_error'` + `error.code='unknown_key'`；Anthropic 路径 `/v1/messages`、裸 `/messages`、带 `anthropic-version` 的 `/v1/models` 的 `type:'error'` 信封；两者都断言 **401 不得带 `error.source`**，source 只在 429 出现），并新增 `test/verify-web-gateway-live.js` 覆盖 9084 遗留入口：独立端口闸门（`--port` > `DUMATE_WEB_GATEWAY_PORT` > 9084）、`/health` 身份、鉴权 401 封套、`/v1/models` 与 `/v1beta/models` 同源、Anthropic Models 分页形状，全部零计费；**9084 默认不强制鉴权，所以先用无鉴权 `GET /v1/models` 探闸门，返回 200 时只读清单、一个 POST 都不发**（避免真打上游）。`test/helpers/live-gate.js` 新增 9084 独立目标（`hostEnv` 支持），`run-all --live` 下 9080/9084 互不拖累、未监听各自 skip。补离线自证 `test/unit/web-gateway-live-smoke.test.js`（5 项，含「鉴权未启用时 POST 计数必须为 0」与封套写错必须红）并扩展 `test/unit/live-smoke.test.js`。验收：`npm test` 2675/2675、`npm run verify` 68/68；`--live` 在临时 9080/9084 实例上分别 12 项通过 1 项跳过、11 项全过（9084 未启鉴权时 3 项通过 2 项跳过且零 POST）。详见 docs/LANDING-2026-12-28-P36.md。
- **P37 批：`/health` 新增 `gatewayPaused`——暂停与健康分开看（2026-12-28）**：`/health` 自 P7 起恒 200 且 `status:'ok'`（liveness 语义），全站暂停只体现在数据面 503，运维与监控拿不到「网关是被暂停还是真健康」的判据（P8 探针阶段登记在 BACKLOG）。现在 9080 与 9084 的 `/health`（含共用同一 handler 的 `/ping`）**只新增** `gatewayPaused: boolean`：值来自 `traeRuntime.Load()`（与暂停闸门同一份 `traework-runtime.json`，每请求按 mtime 热读，不是启动快照）；`status` 仍恒 `'ok'`、HTTP 仍 200、既有字段逐字不变——**暂停不改变 liveness**，监控要告警暂停就自己读新字段，别把探针逼成「重启暂停中的网关」。管理端「仪表盘 → 上游状态」新增「数据面」一行（已暂停 / 正常，网关离线显示「—」），数据来自 `/api/admin/system/status` 的 `gateway.paused`（在线时取网关 `/health` 原值，离线为 `null`——不让管理端自己解析配置文件把网关实际行为说反）。补离线测试 `test/unit/p37-health-paused.test.js` 4 项（先红后绿：实现前 4 项全红，`gatewayPaused` 恒 `undefined`）；全量 `npm test` 2674/2674。详见 docs/LANDING-2026-12-28-P37.md。
- **P33 批：上游限流余量（`x-ratelimit-*`）落进埋点——只观测、不改行为（2026-12-28）**：P31 探针确认这四个头只在**流式**响应出现（非流式一个都不带），且读数是**上游节点/共享桶**的余量、与单账号用量不成比例，此前被网关整个丢弃。新增 `src/ratelimit.js`（`pick()`：大小写不敏感、只返回实际存在的头、值一律原样字符串）；网页链路在 `fallback-web` 的流式 `onStatus` 采集，桌面链路在 `forwardWithFallback` 的转发回调里只对 `content-type: text/event-stream` 采集，`logRequest` 按「有则记、无则无」展开成 `up_ratelimit_limit_requests` / `up_ratelimit_remaining_requests` / `up_ratelimit_limit_tokens` / `up_ratelimit_remaining_tokens`（头不存在不写字段，不造 0 / -1；脏值原样记录，不纠偏）。管理端请求日志详情抽屉展示两行 `remaining / limit` 并标注「节点共享桶，不是单账号配额」。**不降速、不排队、不改 429/冷却/throttle**，无新增环境变量。补离线测试 `test/unit/p33-ratelimit-headers.test.js`（5 项）与端到端 `test/unit/p33-ratelimit-log.test.js`（1 项，桩上游 + 子进程网关），先红后绿。验收：`npm test` 2658/2658、`npm run verify` 68/68、前端 `vue-tsc` + `vite build` 通过。详见 docs/LANDING-2026-12-28-P33.md。
- **P31 批：搭子「交互窗口节流」真机探针——只取证、不实现（2026-12-27，owner 已授权一次真机探测）**：新增一次性探针 `probe-dumate-window.js`（official 头 + 网页凭证 + 最小请求；临时数据目录只读副本、不喂池、不写生产 `pool-state.json`；硬上限 `--max-requests`，输出里无 cookie/token/uid/accountId/deviceId）。实测 **18 次请求（A 号 15 / B 号 3）、2.35 积分、零 429**：最短间隔 4s、同会话 6s/8s、同账号 2 并发与 4 并发、流式/非流式、~1500 token 长输入全部 **200**——社区「账号级 90s 交互窗口」在本环境**未复现**，成功路径上不存在按账号或按 session 的窗口（故「同 `session_key` 豁免」无对象）。唯一可见的限流信号是**流式响应**的 `x-ratelimit-{limit,remaining}-{requests,tokens}` 四个头（非流式不带），但读数与单账号用量不成比例（8s 掉 156 次请求 / 26.8M token）、不同后端实例（realmodel `-1017`/`-1214`）上限差 10 倍，属**上游节点/共享桶**读数，不能当账号配额；网关当前把它们全丢弃（`src/` 无 `x-ratelimit` 引用）。**结论与建议**：不实现 90s 窗口，要摊平消耗用现成 `throttle` 的 `inflightMax`/`minIntervalMs`（默认 4/0），可选下一步只做 `x-ratelimit-*` 埋点可观测；429 的触发条件/恢复时长与「2 分钟 25 次」计数阈值明确列为**未测到**（后者会换来数小时冷却，超预算）。`docs/BACKLOG.md` 的 P2-6 行已回写为有证据的结论。详见 docs/LANDING-2026-12-27-P31.md。

### Changed

- **P38 批：非流式 1xx 保活默认值翻转——缺省关，只有显式开才发（2026-12-28，owner 2026-12-27 拍板）**：`DUMATE_INFO_KEEPALIVE_NONSTREAM` 的语义收口为**白名单开**——只有 `1` / `on` / `true` / `yes`（大小写与首尾空白不敏感）才启用非流式 `102 Processing`；未设置、空值、`0`/`off`/`false`/`no` **以及任何非法值**一律不发（fail-safe，写错值不会反而打开）。**行为变更（breaking-ish）**：升级后非流式长等待不再自动保活，曾依赖它在分钟级等待里防客户端/代理头超时的部署需显式设 `DUMATE_INFO_KEEPALIVE_NONSTREAM=1`；默认翻关的原因是 python 栈（标准库 `http.client` → `urllib3` → `requests`）把 `102` 当最终响应、200ms 级返回空正文（P23 实测），代价是那条路径上的长等待回到零字节静默。**流式 1xx 保活一个字节未动**（`startInfoKeepalive` 口径不变），调用点（9080 一处 + 9084 三处）零改动，关掉时仍返回同形状 no-op 句柄。测试：新增 `test/p38-nonstream-keepalive-default.test.js`（未设置=关 / 显式开=开 / 显式关=关 / 非法值=关 四组 + 默认关的真实网关端到端），同步把 `p22-nonstream-keepalive` 与 `p23-client-1xx-compat` 里依赖旧默认的用例改成显式打开，`verify-client-1xx-compat.js` 也显式打开以继续验保活矩阵。详见 docs/LANDING-2026-12-28-P38.md。
- **P34 批：429 软冷却改成业界口径——容忍次数 + 指数退避 + 网关侧 429 不冷却（2026-12-28）**：旧口径「首次 429 就软冷却 5 分钟」（`pool.js` 的 `softBaseMs`）把一次瞬时限流放大成账号整整 5 分钟不可用——同池第二个请求根本不出网，被全池软冷却短路挡成本地 429（issue #35 用户看到的「只能发一条消息」）。改成：①**容忍**——连续第 1 次上游 429 不冷却，第 2 次起才冷却；②**指数 + 抖动**——带 `Retry-After` 时 `clamp(RA, 10s, 300s)`，不带时 `clamp(30s·2^(连续次数-1), 30s, 300s)`，再乘 `1+rand×0.1`；③**连续成功 3 次**才把「连续 429 次数」清零；④**网关侧 429**（Key 每日配额 / 直连选号失败 / 全池短路）不计拒绝次数、不加计数、不冷却账号（`markFailure` 新增 `rateLimitSource:'gateway'` 守卫）。策略单一实现在新增的 `src/soft-429.js`（纯函数），`pool.noteError` 以第三个参数 `{softPolicy:'tolerant'}` **opt-in**——直连四通道（千问/TRAE/Qoder/WorkBuddy）的冷却语义一个字节没动；并发帽、选号策略、队列/重试也全部未改。面板 `softCooldownMs` 仍是「基数」的最高优先级；`DUMATE_DUMATE_RATE_MAX_MS`（2h）不再封顶搭子 429 的 RA（改由 `DUMATE_SOFT_429_MAX_MS` 夹到默认 300s），仍作用于直连通道。新增 6 个 env（`DUMATE_SOFT_429_TOLERANCE/_BASE_MS/_RA_MIN_MS/_MAX_MS/_JITTER/_OK_RESET`）。补 `test/unit/p34-tolerated-429.test.js` 11 项（先红后绿：基线 `0c202c7` 上 5 项红），并按其口径调整 `p28-rate-limit-source` 第 1 项与 `web-pool-resilience` 的四处旧断言（首条即冷却 → 两条才冷却，是行为变更不是回归）。详见 docs/LANDING-2026-12-28-P34.md。

### Fixed

- **P35 批：三处「时间戳/数值未守卫」缺口收口（2026-12-28）**：P32 在 `docs/LANDING-2026-12-28-P32.md` §4 登记、按「只修一处稳健性」纪律未动的剩余同类点，本批按同一口径（`Number.isFinite` 守卫 + 非法值按各端点既有语义回落）一次收口三处：①`src/points-agg.js` 的 `aggregateByDay` / `aggregateBySource`——上游额度包的 `granted_at` 是**外部数据可达**的，坏日期串/NaN 会让 `new Date(x).toISOString()` 抛 `RangeError` 打挂整个积分聚合端点；坏值现按「没有发放日」跳过（与缺字段同形），金额照常累加、正常毫秒时间戳逐字不变。②`src/langfuse-export.js` 的 `buildEvent`——`requests.jsonl` 的 `ts` 坏值原本会抛 `RangeError` 把整批导出打挂；现按原 `ts || Date.now()` 口径回落当前时刻，导出事件形状不变（`endTime = baseMs + ms`）。③`src/task-caps.js` 的 `beijingDay` / `dayStartMs`——`Number(ms)` 为 NaN 时前者抛 `RangeError`、后者静默产出 NaN（`now >= NaN` 恒 false，按日过滤会悄悄全漏）；非有限值现回落到函数本来就有、调用方也默认使用的「当前时刻」，显式 `0` 仍是合法时刻。补 `test/unit/p35-timestamp-guards.test.js` 7 项（先红后绿：修前 4 项红——两个聚合坏值用例、langfuse 坏 ts、task-caps 非有限值；正常路径逐字不变）。**只修这三处**；grep 到的其余同类点只在落地记录里登记、未动。详见 docs/LANDING-2026-12-28-P35.md。
- **P32 批：两处非请求面的 `new Date(x).toISOString()` 空值守卫（2026-12-28）**：P26「已知缺口」登记的最后一条稳健性欠账。`GET /api/admin/qwenwork/status` 与 `GET /api/admin/keepalive/health` 把账号库（`data/qwenwork-accounts.json`）与保活状态里的时间字段直接交给 `new Date(x).toISOString()`——坏串（手改坏、外部写入非法值）抛 `RangeError: Invalid time value`：前者被 handler 自己的 try/catch 收成 `{error:'Invalid time value'}`，整段账号信息丢失（通道被误报成不可用）；后者冒到路由层回 500 `internal_error`。按 `src/admin/routes/system.js` 的既有写法加 `Number.isFinite` 守卫，并保留原来的「falsy → null」语义（0 / 空串照旧回 null，不会变成 1970）：非法值回落 `null`，与「没有时间戳」的正常分支同形状；正常数值时间戳逐字产出同一个 ISO 串。补 `test/unit/p32-null-timestamp-guard.test.js` 5 项（先红后绿：修前 3 项红——qwenwork 断言 `error:''` 实得 `'Invalid time value'`、keepalive 直接抛 RangeError）。验收：`npm test` 2652/2652、`verify-release-hygiene` 6/6。详见 docs/LANDING-2026-12-28-P32.md。

## [2.5.1] - 2026-12-27

> 自 2.5.0 起 103 个提交（275 文件、+32709/−1091）：修掉 v2.5.0 带出去的
> 前端角色守卫极性反转（#34「2.5 账号无法导入」），把 1.0 签到失败定性为上游
> 客户端版本闸门并做成可观测错误；429 增加来源标记（#35，区分上游限流与网关
> 闸门）；新增告警事件历史流水（#32 事后能翻账）；另有 P9~P26 一批协议面、
> 错误面与并发稳健性修复。

### Fixed

- **P30 批：v2.5.1 发版准备（三批合流 + 构建修复，2026-12-27）**：P27 / P28 / P29 按序合并进 `release/v2.5.1`（基线本地 `develop` @ 98946e1），版本号 2.5.0 → 2.5.1、CHANGELOG / README 对齐；三处文档冲突手工解决（保留全部条目、按 P 编号倒序、`[Unreleased]` 归并一份）。合并后跑**前端构建**（CI 与 release 工作流都跑 `pnpm build`）暴露 P29 的 mock 假数据引用未定义常量 `DAY`（`vue-tsc` TS2304，会让构建与发版流水失败），补 `const DAY = 24 * 60 * MIN` 后构建通过；该修复并入 P29 合并提交，不单独占提交。离线回归：`npm test` 2647/2647、`npm run verify` 68/68、`verify-web-invariants` 15/15、`verify-release-hygiene` 6/6、契约矩阵严格模式 138/138。详见 docs/LANDING-2026-12-27-P30.md。
- **P30 补记：CI（Node 22）下 2 个用例被判 cancelled 而非失败（PR #36，2026-12-27）**：PR #36 两条 CI 都红，`run-all` 报「FAIL 292 个单测文件 (exit=1)」，汇总 `tests 2253 / pass 2251 / fail 0 / cancelled 2`——不是断言失败且 CI 只打尾部 30 行看不到名字。按 CI 口径（`TZ=Asia/Shanghai node test/run-all.js`）在本机 Node 26 复现不出；换 CI 的 **Node 22**（22.24.0）稳定复现，`--test-reporter=spec` 定位到 `test/unit/body-limit.test.js` 的 `waitForBodyEnd…` 与 `drain()…` 两例，报 `Promise resolution is still pending but the event loop has already resolved`。根因：`waitForBodyEnd()` 的兜底计时器是 `unref()` 的（生产上由 socket 持有事件循环，本就不该由它保住进程），测试里的假 `Readable` 不占句柄——Node 26 的运行器会保住循环，Node 22 把「循环已空 + Promise 仍 pending」判成 cancelled。**不是 P27/P28/P29 引入**：`waitForBodyEnd` 是 2026-12-25 的 P7-C（`58dc55d`）才加的、v2.5.0 里没有，属 develop 那 97 个从未进过 CI 的提交。修法只动测试：加 ref'd 保活句柄 `keepingLoopAlive()` + 两例 `{ timeout: 10_000 }`，**断言一字未改**。复验：Node 22 单测 2253/2253、cancelled 0；Node 22 全量 `run-all` 68/68；Node 26 `npm test` 全绿。详见 docs/LANDING-2026-12-27-P30.md §10。
- **P28 批：429 来源标记——区分「我们主动发的 429」与「上游来的 429」（2026-12-27，issue #35）**：
  - 背景：issue #35「dumate 只能发一条消息，然后就 429」。离线复现的机制是——第一次请求撞上游 429 → 账号进本地软冷却 → 第二次请求**根本没出网**，被 `web-pool.failoverSummary` 的「全池软冷却短路」挡成 429。两条 429 的响应体形状（`type:'rate_limit_error'`/`code:'rate_limit_exceeded'`）与请求日志（`error:'upstream_error'`）完全一样，用户与排障的人分不清「上游限我」还是「我自己拦的」；
  - 改法：新增 429 来源标记，判据只有两个值——`upstream`（429 条件来自上游响应，我们透传或翻译）与 `gateway`（本网关闸门生成，本次没收到上游 429：全池软冷却短路、Key 每日配额、直连通道池选号失败）。标记出现在三处：**响应体**（429 的 error 对象加 `source` 字段，OpenAI/Anthropic/Google 三形状）、**响应头**（`X-Dumate-Rate-Limit-Source`）、**埋点**（`requests.jsonl` 的 429 行加 `rate_limit_source`）。**只给 429 加**，其它状态码不引入新字段；
  - 落点：`protocol-error.js`（`upstreamErrorBody`/`gatewayErrorBody`/`googleErrorBody` 支持可选 `source`，新增 `rateLimitSourceField`/`rateLimitSourceHeaders`）；`web-pool.js` 的 `failoverSummary` 区分两种 429 的来源；`fallback-web.js` 合成体带 `source`、透传体不动（P13-2 口径，来源由响应头表达）；`server.js` 的 chat 透传分支加来源头、三协议入口传 `source:'upstream'`、key 配额传 `source:'gateway'`、`respondDirectError` 透传 provider 的 `rateLimitSource`；9084（`web-gateway.js`）三个 handler 与 key 配额同口径；直连通道 provider（千问/TRAE/Qoder/WorkBuddy）池选号失败标 `'gateway'`、上游限流翻译标 `'upstream'`；
  - 设计取舍：透传上游错误体的分支**体保持逐字节透传**（P13-2 口径不动），来源改由响应头表达；只有自拼的 429 体才注入 `source` 字段，避免第二套形状；非 429 的封套形状一字未动；
  - 任务点名的四项核对结论：**90s 窗口在代码里不存在**（P2-6 未实现，全仓无 90s 请求窗口，唯一的 90s 常量是流式空闲看门狗与 Qoder 内容超时，与节流无关）→ 无按 session_key 的豁免或排队；**单账号排队上限恒等于 1**（`maxAttempts=3` 但 `tried` 集合挡住后续，实测只尝试 1 次，是设计行为非 bug）；**闸门确实把上游 429 原样透传**（chat 透传分支，P13-2 口径），但本地闸门的 429 与上游 429 同形才是用户分不清的根因；
  - 补离线测试 `test/unit/p28-rate-limit-source.test.js`（7 项，先红后绿：6 项在未修复代码上红），含核心路径复现、`failoverSummary` 来源判据、fallback-web 透传/合成、单账号排队上限、`upstreamErrorBody` 字段边界；同步更新 `test/contract-matrix.test.js` 的 `quota-exceeded-429` spec（加 `source:'gateway'` 与来源头断言）与 `src/contract-matrix.js` 的 `assertEnvelope`（支持可选 `source` 键）；
  - 验收：`npm test` 2628/2628 通过；`npm run verify` 68 项全绿（第一次跑有 1 项 `p21-info-keepalive` 时序 flaky，单跑绿、重跑全绿，本批未触及保活代码，非回归）。
  详见 docs/LANDING-2026-12-27-P28.md。
- **P27 批：issue #34 —— 2.5 账号导入点不动（角色守卫极性）与 1.0 签到失败（上游版本闸门）（2026-12-27）**：
  - 条目①（2.5「导入账号」弹窗点不动 / 手动贴 cookie 确认无效）：**确认是 P2 的 17 处角色守卫极性反转**（`readonly = computed(() => !isAdmin.value)`，守卫却写成 `if (!readonly.value) return`——admin 被自己的守卫早退，viewer 反而放行），随 **v2.5.0 带病发布**；本地 develop 的 `3164fae` 已修，**未发版**。issue 报的两处正是 v2.5.0 的 `startBrowserLogin`（浏览器登录窗口）与 `saveManual`（手动粘贴确认）。本批**不改前端**（避免同一事实两份）：用 v2.5.0 tag 文件跑规则 E 得 **14+3=17** 处（红），当前 develop **0** 处（绿），回归由既有 `verify-web-invariants.js` 规则 D/E 守着并带注入式自检；
  - 条目②（1.0 签到失败，12-14 后开始）：**定性为上游变更、不是本地 bug**——上游给 `POST /api/dumate/points/loginBonus` 加了客户端版本闸门，web 形状头回 **410105**「您当前版本无法参加此活动」（2026-12-21 真机 A/B：web 头与 6 个单变量全 410105，整套桌面头才 code 0；issue #30 同文案）。修复在 `f31254c`，**v2.4.0 起**才有，1.0 不含，本地无法修复、只能升级。本批做**可观测化**：`claimLoginBonus` 失败带出业务码 `code` 与已知码提示 `hint`（`CHECKIN_ERROR_HINTS` 只登记实测过的 410105，提示「要升级的是本网关 ≥v2.4.0 或调 `DUMATE_DESKTOP_VERSION`」）；签到路径把 `error_code` 写进活动记录与接口返回、错误文案拼上「上游业务码 N；提示」；transport 失败不写 0、未登记码不编解释、成功路径与文案逐字不变。
  补离线断言 5 项（`dumate-web-checkin-shape` +3、`dumate-checkin` +2），先红后绿（回退 `src/` 后 5 条断言红）。验收：相关测试 20/20、`verify-web-invariants` 15/15、`verify-release-hygiene` 6/6、`node test/run-all.js` **68/68**。详见 docs/LANDING-2026-12-27-P27.md。
- **P26 批：管理端输入面的抛错入口 + 请求错/服务错分类 + 用量统计的 499 口径（2026-12-25）**：
  - P26-1（P25 登记的「admin/router.js 路径参数同类问题」）：逐处盘点 admin 侧「把 URL/query/Cookie 里的原始字符串直接交给会抛错的内置函数」的入口——基线 `a32f261` 上 `git grep` 得 **51 处 `decodeURIComponent`**，其中 50 处对残缺百分号编码（`%zz`、`%`、`%E0%A4%A`）抛 `URIError: URI malformed` → 被 `admin/server.js` 的 catch 收成 **500 `internal_error`**；受影响面包括**未认证可构造**的 `Cookie` 解析（`auth.js:295`）和 `router.find()` 的路径段解码（`/api/admin/reqlogs/%zz`）。新增 `src/admin/qs.js`：`safeDecode`（永不抛，坏值原样返回——给结果直接参与 `.toLowerCase()`/`.replace()` 的调用点，返回类型不变成 null）与 `decodeParam`（坏值 → null = 该参数没给，P25-3 定的语义收口成唯一实现）；40 处 query/Cookie 解码 + `router.find` 1 处全部换过去，`reqlogs` 的 `decodeParam` 移进同一模块（语义逐字不变）。其余五类内置函数逐类判死：请求体 `JSON.parse` 已有 400 `invalid_json`、磁盘/上游 `JSON.parse` 全有 `try/catch`、`path.*` 有白名单或常量表（`storage.js` 的 `validateName`、`backup.js` 的 `SECTION_TABLE`）、`new RegExp` 的模式全是代码常量、`parseInt`/`Date.parse` 不抛；
  - P26-2（异常封装口径）：`admin/server.js` 的两个 catch 原先把**任何**异常都收成 500 `{error:"internal_error"}`，调用方分不清「我传错了」与「服务炸了」。新增 `src/admin/errors.js`（`RequestError` + `classifyError`，用 `instanceof` 判据而不是读 `err.status`——后者会让带 status 字段的第三方错误被误判成 4xx），`router.sendError()` 作为**唯一出口**：可归因于请求的错误 → 4xx + 明确 code（请求体超限 **413 `body_too_large`**、漏网 `URIError` **400 `invalid_encoding`**），未知异常仍是 500 `internal_error`。**字段形状不动**（4xx/5xx 仍是 `{error:<string>}`；`invalid_json`/`admin_only`/`unauthorized`/`not_found` 一字未改）；
  - P26-3（一处稳健性）：`admin/routes/stats.js` 的 `summarize` 用 `rows.length - ok.length`、三个聚合端点用 `status >= 400 || status === 0`，把 **499（客户端主动中断）**算进 failed——而请求日志页（P21-2 的 `type=cancel`/`cancelled`）与 `GET /v1/usage`（P22-3/P24-3）早就是「499 单列、不进 ok 也不进 err」。同一条「用户按 Esc」的请求在用量统计里是失败、在请求日志里是取消。改成 `isFailed`/`isCancelled` 与另两页同判，`summarize` 与三个聚合桶新增 `cancelled`（无 499 时数值与旧口径**逐字相同**）。
  补离线测试 3 个文件 / 12 项（`unit/p26-admin-request-errors` 7、`unit/p26-admin-input-e2e` 1（内含 7 条入口断言）、`unit/p26-stats-cancel` 4）；先在**未修改的 develop** 上跑同一份端到端用例验红：`请求体超限是客户端错，改前这里 500：{"error":"internal_error"}`。
  验收：`node test/run-all.js` 连续三次全绿、`verify-release-hygiene` 全绿、契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 均 138/138、错误口径压测 10 轮 10/10。详见 docs/LANDING-2026-12-25-P26.md。
- **P25 批：轮转路径的平台分隔符 + 额度视图跨进程合并读数 + reqlogs 参数解码（2026-12-25）**：
  - P25-1（P24 登记①）：`src/admin/routes/reqlogs.js` 的 `rotated_file` 手拼归档路径且分隔符写死为反斜杠 —— Linux/WSL 部署下返回 `/…/data` + 反斜杠 + `requests.jsonl.1`，既不是 POSIX 正斜杠、也不是磁盘上的真实位置（轮转用 `path.join(LOG_DIR, FILE + '.1')`），排障时照着提示找不到归档。改为 `rotatedPathOf()` 按主机规则拼接（**展示即落位**），归档名从新导出的 `reqlog.FILE` 派生而不抄第二遍；**轮转逻辑、实际文件名、容量与清理策略一字未动**。补 `unit/p25-rotated-path` 2 项：`rotated_file` 必须等于 `path.join(LOG_DIR, FILE + '.1')` 且该路径 `existsSync`；注入 `path.posix` / `path.win32` 覆盖两种平台分隔符（Windows 规则无法在 POSIX 主机上原生构造，才用注入）；
  - P25-2（P24 登记②）：`GET /v1/usage` 的额度视图读**本进程内存桶**，而 9080 与 9084 是两个进程各一份桶。实测同 `DUMATE_ADMIN_DATA` 起两个端口、两边各打流量（9080 三发 + 9084 一发，真值 4）：修前 9080 报 **3**、9084 报 **1**，各看各的桶。修法**复用 P8-B 就已存在的锁内增量合并账本** `data/key-quota.json`（不新造存储、不加 IPC）：新增 `key-quota.readTodayMerged()` = 磁盘当日桶 + 本进程未落盘 pending，再与 `todayOf` 逐维取 max（账本被运行期删掉时不倒退）；`keyQuotaView` 传入 `used` / `familyUsed`，读失败传 `undefined` 由 `evaluate` 回落内存口径（fail-open 不变）；`quota_note` 改成说真话。残余缺口如实写进 note 并登记 BACKLOG：另一进程最近一个防抖周期（5 秒）内的增量看不到。补 `unit/p25-usage-merged` 4 项（含**单进程下 `evaluate` 用合并读数与用内存读数 `JSON.stringify` 逐字相同**，落盘前/后各一次）与 `unit/p25-usage-two-ports` 1 项（两端口必须同报 4；先在修前代码上验红）；
  - P25-3（一处稳健性）：`reqlogs` 三个 handler 直接 `decodeURIComponent(q(k))`，客户端给残缺编码（`%zz`、`%`）就抛 `URIError: URI malformed`，被 `src/admin/server.js` 的 catch 收成 **500 `{error:"internal_error"}`** —— 一个输入错误被报成服务端内部错误，响应从列表信封变成通用错误封套。改为 `decodeParam()`（解码失败 = 该参数没给，回落缺省值），17 处取值收敛到同一份；补 `unit/p25-reqlogs-bad-percent` 3 项（8 个坏值不抛错且回落缺省、合法参数逐字不变、`/sessions` 同源）。
  查证但不成立：`/sessions` 的 `s.tokens += r.total_tokens` 字符串拼接（真实账本 39KB 里 `"total_tokens":"` 命中 0 次、两处写入路径都经 `Number()`）、`/v1/usage` 的 quotaExempt 是否烧配额（`keys.js:341` 豁免时根本不进 `check()`）、9084 `sendJSON` 已发头后静默 return（P21 已判不可达）。
  验收：`node test/run-all.js` 连续三次全绿、`verify-release-hygiene` 6/6、契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 均 138/138、两端口/展示类测试压测 10 轮 10/10。详见 docs/LANDING-2026-12-25-P25.md。
- **P24 批：run-all 偶发失败的取证口径 + 容量文案单一来源 + /v1/usage 漏计中断（2026-12-25）**：
  - P24-1（P23 遗留的「单测步偶发失败、没留全量日志」）：先认清算不出证据的原因——`test/run-all.js` 只在**失败时**打尾部 30 行，红了也只留一句「单测步偶发失败」。改为**每轮三份完整日志落盘**（run-all / `node --test test/unit/*.test.js` / `node --test test/*.test.js`，外加逐轮退出码矩阵），8 轮 × 3 条 = **24 次采样 0 失败**，每轮单测 **281 文件 / 2206 用例**、顶层 **394 用例**、run-all **68 项**逐轮一致。判为**已收敛观察、未复现**，不产生测试端改动；取证方式与「为什么不能靠屏幕输出」写进落地记录，供下次红时复现；
  - P24-2：任务书登记的「note 里 `Math.round(32*1024*1024/1024/1024)` 恒为 0 → 界面显示最多 0MB」**不成立**：该算式只有两次 `/1024`，得 **32MB**（node -e 实测 32；develop 与 19 个 feat 分支同一份，自 3740cbc 未改；与 `reqlog.MAX_BYTES = 32MiB` 数值一致）。真缺陷是数字抄了两遍——导出 `reqlog.MAX_BYTES` 让文案派生（`Math.round(MAX_BYTES / 1MiB)`）并写出字节数：「主文件最多 32MB（33554432 字节）」，补 `unit/p24-reqlogs-capacity-note` 3 项（MB 数 == MAX_BYTES/1MiB、不得出现 0MB、必须带字节数）。既有测试**没有**锁定该字符串（唯一另一处字面量在 `web/src/mock/handlers/logs.ts` 的假数据里，非断言）；
  - P24-3（一处稳健性）：`GET /v1/usage` 的 `failed` 判据只有 `status >= 400 && != 499`，漏了 **status 0（中断）**——这一行在管理端请求日志页算 err（`status >= 400 || status === 0`），在自查端点 ok / failed / cancelled 三个桶里一个都不进，于是 `requests - failed - cancelled` 大于真实成功数，**上游还没吐字节就断掉的请求被读成成功**（P22-3 修 499 时的同类漏项）。补 `|| s === 0` 一支（499 仍单列，requests / cancelled / token 聚合不动），补 `unit/p24-key-usage-status0` 3 项、先红后绿：其中「跨页一致」断言 `/v1/usage` 的 failed 必须等于请求日志页 `?status=err` 的条数（改前 1 vs 2），任一侧以后改判据立刻红。
  验收：`node test/run-all.js` 连续三次全绿；`verify-release-hygiene` 全绿；契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 均 138/138；条目① 的 8 轮完整日志在 /tmp/p24/。详见 docs/LANDING-2026-12-25-P24.md。

- **P23 批：1xx 保活的真实客户端验证 + Math.max 展开缺口 + 一处丢计数（2026-12-25）**：
  - P23-1：P22 的非流式 1xx 保活当时只用 Node http 验过，落地记录自己写着「离线无法验真实客户端对 1xx 的兼容性」。本批起延迟 1500ms 的上游桩、让 9080 走延迟保活，用真实客户端逐个实测：curl 8.5（-v 里 5 行 102 Processing，退出码 0、最终 200、正文完好）、curl --http1.0（HTTP/1.0 不许 1xx，网关按规范不发）、GNU wget 1.21、Node http、undici fetch、裸 socket **全部把 102 当 interim**；**python 栈（标准库 http.client 3.12 → urllib3 2.x → requests 2.31）把 102 当最终响应**，176~267ms 返回 status=102 + 空正文（CPython 只跳过 100 Continue，上层继承；按 RFC 9110 §15.2 属客户端违规）。因此新增 DUMATE_INFO_KEEPALIVE_NONSTREAM（0/off/false/no = 关，缺省保持 P22 口径），关掉时返回同形状 no-op 句柄、四个调用点零改动，实测关掉后 python 栈恢复 200 + 正文。**降频不是解法**（发过一个就够它结束），默认值是否改关已登记待拍板。新增 test/helpers/info-keepalive-clients.js、test/p23-client-1xx-compat.test.js（9 项）、test/verify-client-1xx-compat.js（矩阵脚本，进 run-all）；
  - P23-2：BACKLOG 登记的 Math.max(...) 展开缺口已复现——RangeError 精确落在 src/key-usage.js:88；机制上限随栈预算变化（--stack-size 600/984/1600 → 76318/125470/204318，深栈再降），账本 32MB 轮转、最短一行 348B → 单 key 最密约 9.6 万行，**小栈/深栈部署落进重叠区会真 500**。改 reduce 单次遍历取最大，语义逐字不变（缺失/非法 ts 落 0、空窗口回 null、口径一字不改），新增 test/unit/p23-key-usage-maxspread.test.js（4 项，先红后绿）；
  - P23-3：/sessions 的 499 丢计数——自 P21-2 起就在累加 s.cancelled、failed 也排除 499，但响应对象里没有这个字段，会话页拿不到取消数（turns 与 failed 之间差一截）。补 cancelled 字段（无 499 时恒 0，只增不改），test/unit/reqlogs-sessions.test.js 追加 2 项，先红后绿。
  验收：node test/run-all.js 连续三轮全绿（68 项 0 失败）、verify-release-hygiene 6 项 0 失败、契约矩阵默认与 CONTRACT_MATRIX_STRICT=1 均 138/138、统计口径相关测试压测 10/10 轮。详见 docs/LANDING-2026-12-25-P23.md。
- **P22 批：非流式延迟 1xx 保活 + 中断后额度桶漏扣 + /v1/usage 的 499 单列（2026-12-25）**：
  - P22-1（先量后判，判「补」）：P21 只给流式补 1xx，理由是非流式客户端兼容性不值得赌。本批先量 `data/requests.jsonl`（49 行）：非流式 p50 1437ms / p90 3747ms，但**成功请求**里有 `ms=50641 / first_token_ms=50640` 的 50.6 秒零字节样本（另有 60504ms 的 429 排队样本），而三处等待预算分别是 9080 600s、9084 非流式 300s、9084 流式 600s——长尾必被客户端/代理掐断。故**补**，但不裸补：新增 `startDeferredInfoKeepalive()`（`src/sse-write.js`，= `startInfoKeepalive` + 延迟窗口 `DUMATE_INFO_KEEPALIVE_GRACE_MS` 默认 **3000ms**），窗口内返回的请求**一个 1xx 都不发**，只有真慢的才收到 102；接入 4 处非流式分支（9084 OpenAI / Anthropic / Google，9080 `forwardWithFallback` 整段等待期）。流式调用点一行没动，102 不提交最终状态码，零字节收尾仍回 4xx/5xx 封套；
  - P22-2（额度桶真漏扣）：扣减路径 `keys.validate → key-quota.check`（requests +1，无回滚）与 `reqlog.record → key-quota.addTokens`（tokens 只加不减，无回滚），所以多扣只能来自重复落行、漏扣只能来自没落行。实测发现**9080 真流式**在客户端中断时 `pipe` 只做 `unpipe + pause`：上游既不结束也不报错，`end` 永不到 → 这一发一行不落、token 桶漏扣（而上游按真实 usage 已扣费），连接还暂停到上游超时。修法：`res.once('close')` 且未 `writableEnded` 时 `unpipe` + `resume()` **继续把上游读干净**（只丢写入不丢解析），usage 照常解析 → 499 + `client_cancelled` + 真实 usage 入桶；上限 `DUMATE_CLIENT_GONE_DRAIN_MS`（默认 60000ms）到点 `destroy()`。实测 9080 流式/非流式中断各 **1 行、499、total_tokens=5、桶 tokens=5、桶 requests=1、上游未被掐断**：多扣 0、漏扣 0；9084 与 9080 非流式本来就「整包收完才记」，不受影响；
  - P22-3（一处稳健性）：`src/key-usage.js` 的 `GET /v1/usage` 用 `status >= 400` 算 `failed`，把 **499（客户端主动中断）** 算成失败，与 `src/admin/routes/reqlogs.js` 的「499 单列、不进 ok 也不进 err」（P21）直接矛盾——同一条请求在请求日志页是「取消」、在 key 自查里是「失败」，失败率被按 Esc 次数虚高。改为 `failed` 排除 499 并新增 `cancelled` 计数（新增字段，其余字段不变），`requests` 仍含 499，三者自洽。
  新增离线测试 3 个文件 / 11 项（`p22-nonstream-keepalive` 7、`p22-cancel-quota` 2、`unit/p22-key-usage-cancel` 2），逐项先红后绿（未修复代码下 7 项红）。详见 `docs/LANDING-2026-12-25-P22.md`。
- **P21 批：1xx 保活推广 + 客户端中断口径 + 一处埋点归一（2026-12-25）**：
  - P21-1（P20 判据推广）：把「首帧前零字节 + 客户端会因此超时 + 头未发仍能回 4xx/5xx」三条判据逐通路核过（8 条，见落地记录的对照表）：**补** 9080 `forwardWithFallback` 的**整段等待期**（桌面探测 → 网页回落 → 上游首字节，回调要等 ready 才被调用，期间零字节）与 9084 三个入口（`callWithFailover` 是整包缓冲式上游，首帧前静默 = 整个上游时长，timeout 300s/600s）；**不动** P20 已补的直连 Google、9080 直连 openai（5s 到期即发头 + `: ping`）、anthropic/responses 翻译器（头在 t≈0 就发，1xx 不再合法）、`traework` provider（不拥有 res）、`web-pool`（纯上游适配层）。新增共享 `startInfoKeepalive()`（`src/sse-write.js`，`DUMATE_INFO_KEEPALIVE_MS` 默认 5s；headersSent / 结束 / 销毁 / HTTP1.0 自停），**只对流式请求发 1xx**（非流式客户端对 1xx 的兼容性不赌），零字节收尾仍回 502 封套；
  - P21-2：客户端主动中断此前**静默记成 200**（中断时没有任何路径写埋点，流式翻译器收尾带着 200 落行）。盘点口径后定为**单列**：入口置 `req._clientGone`，两个 `logRequest` 把「原本会记成功」的归一为 **499 + `client_cancelled`**（已是 4xx/5xx 的保留具体原因）；`admin/routes/reqlogs.js` 的 `type=err` 排除 499、新增 `type=cancel` 与会话 `cancelled` 计数；**计费不变**（照上游真实 usage 记全）；
  - P21-3：9084 的 OpenAI / Anthropic 失败分支把池返回的 **status 0**（账号在途已满 / 出站代理配置错误）原样写进埋点，而 0 在本仓管理端的语义是「客户端中断」→ 同一类失败出现三种记法（响应 502 / Google 埋点 502 / 另两处 0）。改为统一算 `upStatus`（非法或 0 → 502），**响应与埋点同一判据**。
  新增离线测试 2 个文件 / 10 项（`p21-info-keepalive` 7、`p21-keepalive-cancel-9080` 3），逐项先红后绿。详见 `docs/LANDING-2026-12-25-P21.md`。
- **P20 批：并行 flaky 实测 + 直连 Google 首帧前保活（102）+ 一处流式伪成功（2026-12-25）**：
  - P20-1：按**并行**口径（`node --test test/*.test.js`，不是 run-all 的串行）测 26 轮，再扩大面（+ `test/unit`，2557 用例）10 轮、两条套件同时跑 8×2 轮（人为加倍争用），共 **44 轮约 4.1 万用例 0 失败**；逐类审计端口/共享临时目录/全局状态/时钟/定时竞速**均不成立**（裸 `freePort()` 机制探针 3200 次分配 0 重复，6 路并发 60 次 0 失败），故**不产生测试端改动**，只在 TEST-INDEX 纠正「全量并发偶有失败」的旧口径并附本批测量；
  - P20-2（P18 留下的取舍）：`: ping` 是 SSE 注释行、属**响应体**，首帧前发它等于首帧前就发 200，与「零字节收尾仍能回 4xx/5xx」在协议层**互斥**。改用 HTTP/1.1 唯一合法的替代——**1xx 过渡响应**：头发出前每 `DUMATE_GOOGLE_KEEPALIVE_MS`（默认 5s）发 `102 Processing`（不提交最终状态码，`headersSent` 仍为 false，零字节收尾照样能回 502）；**上游第一个字节到达即发头**（P18 注释里写明的判据）；头发出后改发 `: ping` 防帧间长沉默；停表挂在 `finish`/`failEmpty`/`res.once('close')`。`src/sse-write.js` 新增 `safeInfo()`（HTTP/1.0、已发头、已结束一律不发）。**零字节 502 封套不回归**；
  - P20-3：9080 网页回落链路的**流式分支缺「零字节」判据**——上游回 HTTP 200 + 0 字节（`Content-Length: 0` / 中间层清空 / 200 空信封）时 `web-pool.streamOnce` 正常 end、一次 `onChunk` 都不发 → `ok: true` → 客户端拿到「200 + 0 字节」，埋点记成功；同一个失败在非流式分支（P17-2/P17-3）早已是 502。补 `!pushedAny → 502 + code upstream_error`，文案与状态码与非流式兄弟分支逐字一致。
  新增离线测试 2 个文件 / 7 项（`p20-google-keepalive` 5、`p20-fallback-web-zero-stream` 2），先红后绿。详见 `docs/LANDING-2026-12-25-P20.md`。
- **P19 批：9080 Anthropic 失败面封套 + traework lastErr 归因 + 一处流式误判（2026-12-25）**：
  - P19-1（P18 遗留①）：把 9080 /v1/messages 的失败面逐一探针（请求侧 4 面 + 网关侧 2 面 + 上游 8 面 + 413 两类），修掉仍不一致的 8 格（6 类根因）：图片超限 413 从 **OpenAI 形状**改为 Anthropic 封套（type:error + invalid_request_error + code image_too_large + images 明细）；上游 200 空对象 / 只有元数据从 **200 伪成功**改为 502 upstream_error（文案 missing required fields，判据复用 src/upstream-shape.js，补 P18-3 只接了 Google 非流式的漏网格）；通道不可用 / 路由组全不可用 / 上游连接重置三处补稳定 code（channel_unavailable / route_group_unavailable / upstream_unavailable）；上游 401/403 的 code 从 upstream_error 改为 **auth_error**。顺带修掉同一函数里的可用性缺陷：enforceImageBudget 收尾 return sendJSON(...) 返回 undefined，调用方 if (...) return; 判假 → 413 发出后请求继续打到上游写第二次响应，在 /v1/messages 非流式路径上抛 ERR_HTTP_HEADERS_SENT 且无人接 → **网关进程退出**（探针实测子进程 exit 1）；改为协议封套 + 返回 true。**9080 chat 的上游错误体原样透传口径未动**；
  - P19-2（P18 遗留②）：traework send() 末尾 if (lastErr) throw lastErr 把「凭证被吊销」与「上游真 5xx」压成同一信号（前者没有 statusCode → 502 + upstream_error）。新增 isAuthFailure 判据（refreshRejected / 401 / 403 且文案有凭证证据；429/5xx/超时一律不算）与 lastErrorOut 出口：鉴权类改判 **401 + code auth_error** 并提示重新登录，真 5xx 状态码原样上抛；
  - P19-3：流式 /v1/messages 把上游 SSE 里的 error 帧与「零字节收尾」都收成**合法空回合**（message_start + 空 text 块 + message_stop，客户端不重试、埋点记成功）；改为在「一个块都没发出去」时发 Anthropic SSE 的 error 事件（error.type 按上游 code 映射），已出内容仍按原收尾。
  新增离线测试 3 个文件 / 22 项（p19-anthropic-error-shapes 14、p19-anthropic-stream-failure 5、p19-traework-last-error 3）。详见 docs/LANDING-2026-12-25-P19.md。
- **P18 批：traework 软/硬冷却区分 + 直连 Google 流式不再 200 空体 + 一处稳健性（2026-12-25）**：
  - P18-1（P17 遗留①）：`traework` 的选号失败把「上游限流让我等 30 秒」和「禁用/熔断/在途满」压成同一句 503 → 收场时先问 `channelPool.availability`：软冷却（`softOnly && nextInMs>0`）回 **429 + `Retry-After`**（文案说明 N 秒后可重试），其余仍 503，口径与千问/Qoder/WorkBuddy 一致；`lastErr`（已选中账号后的真失败）与「一个账号都没有」两条出口刻意不动。`test/p17-direct-real-failures` 的 traework 期望同步改为 429。
  - P18-2（P17 遗留②）：直连 `:streamGenerateContent` 在同一条失败下回 **200 + 0 字节**（非流式与 OpenAI 流式都是 4xx/5xx）→ 根因是 Google 翻译器一进来就 `writeHead(200)`，首帧前失败时头已发出且 Google SSE 没有 `event: error` 等价物，只能裸关流。改为**响应头推迟到第一帧**：上游零字节收尾回 502 Google 封套；首帧前失败改走 `directErrorResponse`（协议封套，429 带 `Retry-After`）而不是固定 OpenAI 形状。「零字节」按上游是否给过字节判（`sawBytes`），避免把「只发 usage / 只发 finish_reason」的合法回答误杀成 502。选择 (a) 而不是 (b)：转发与转流已实现且可用，501/400 会把真实可用路径一起打死。
  - P18-3：P17 条目③ 只接了 web-pool 那条链；**搭子/桌面链路漏了** —— 上游 200 回 `{}` 时网关自造「200 + 空正文 + finishReason STOP」的伪成功（埋点记成功）。`handleGoogleGenerateContent` 非流式成功分支接入 `src/upstream-shape.js`，命中回 502 `upstream_error`（文案与 9084 同源）。搭子 `/v1/chat/completions` 与 `/v1/messages` 的透传口径按 P13-2 **未动**。
  新增离线测试 3 个文件 / 7 项（`p18-traework-cooldown` 2、`p18-google-stream` 3、`p18-upstream-empty-body` 2）。详见 `docs/LANDING-2026-12-25-P18.md`。
- **P17 批：直连真实失败路径 + 两端口五类失败对照 + 一处稳健性（2026-12-25）**：
  - P17-1（P16 未闭环项）：不用失败注入钩子，用真实 HTTP 覆盖两类离线可构造的直连失败分支——「没有账号」走路由层就绪判定（四通道 × 三协议 503、封套按协议、不编 `Retry-After`）、「账号齐全但全部软冷却」真正进 provider 选号失败；据此抓到并修掉两个真缺陷：`src/qoder/index.js` 的 `noAccountError()` 读不在作用域的 `opts`（`ReferenceError` 被外层 catch 当 502，软冷却 429+RA 分支永远走不到）、`src/workbuddy/index.js` 全冷却时落到「没有可用账号」文案 + 默认 502；wasm 缺失 / COSY 签名 / OAuth 过期 / 真排队超时四项离线构造不出，落地记录里逐条写明原因与人工验证步骤；
  - P17-2：9080 × 9084 × 三协议 × 五类上游失败 30 格对照（超时/重置/5xx/非 JSON/缺字段），修三处不一致——9080 OpenAI 非 JSON 从 `200 + HTML` 改为 502 `upstream_error`、9080 自拼失败体补稳定 `code`（429 `rate_limit_exceeded` / 其余 `upstream_error`）、9084 Google 对非法 `status`（0 / <400 / >599）一律 502（旧代码 `writeHead(0)` 抛 `ERR_HTTP_INVALID_STATUS_CODE`，客户端拿到空连接）；**9080 chat 上游错误体原样透传口径未动**并加守卫；
  - P17-3：上游 2xx + 合法 JSON 但缺关键字段时两端口都回 200 空回答（一致地误判成功）→ 新增 `src/upstream-shape.js`（只判内容载体字段在不在，不判是否非空），9084 三个 handler 与 9080 非流式网页链路接入，命中 502 `upstream_error`。
  新增离线测试 3 个文件 / 9 项。详见 `docs/LANDING-2026-12-25-P17.md`。
- **P16 批：直连通道错误封套 + 两端口封套一致性 + 一处稳健性（2026-12-25）**：
  - P16-1（P15 未闭环项）：`respondDirectError` 对 Anthropic / Google 路径固定回 OpenAI 形状、且无稳定 `code` → 新增 `src/direct-error.js`，封套委托 `protocol-error.upstreamErrorBody`（与其它上游失败出口同一份）、`Retry-After` 走 `retryAfterHeaders`；新增**仅测试可用**的失败注入 `src/direct-fail-inject.js`（env `DUMATE_DIRECT_FAIL_INJECT`，注入点 `handleDirectChannel` 的 try 内、走既有捕获接缝，未设时零行为变化）；先红：真实直连失败时 Anthropic 路径回 `{"error":{"message":"qianfan 没有可用账号","type":"api_error"}}`；
  - P16-2：9080 三处「上游 200 非 JSON」手写体（OpenAI / Anthropic 无 `code`、Google `status:'INTERNAL'`）统一改调 `upstreamErrorBody`，与 9084 的 `sendUpstreamInvalidJson` 同文案同形状（Google 502 → `UNAVAILABLE`），Anthropic 分支补上 `parse_error` 埋点；9080 Google 上游 4xx/5xx 手写体同样收口；**chat 的 4xx/5xx 原样透传分支未动**；
  - P16-3：`sendJSON` 在 `headersSent` 后抛 `ERR_HTTP_HEADERS_SENT`，而 `dispatchDirect` 注释误以为「由它内部吞」——多成员组「已发头后失败」会让异常逃出 async 链（Node 15+ 默认 throw → 进程退出）；新增 `safeSendErrorJSON`（已发头只 `end()` 收尾）。
  新增离线测试 3 个文件 / 11 项：`p16-direct-error`（5）、`p16-upstream-envelope-parity`（4）、`p16-direct-inject`（2）。

- **P15 批：413 关闭交接 + 测试端端口竞争/额度隔离 + 9084 上游非 JSON（2026-12-25）**：
  - P15-1：9080 的 12 处 `sendBodyTooLarge(res)` 调用漏传 `req`（含 `handleOpenAIChat` / `handleOpenAIResponses` / 媒体与搜索端点），`waitForTooLargeDrain(undefined)` 立即放行导致「不等排空就 413 + 关连接」；全部改传 `req`，`sendBodyTooLarge` 增加 `res.req`/`req.url` 兜底，Google embed 的 413 走统一出口，`readBody`/`readBodyBuffer` 收尾清后台排空计时器；4 路并发 × 3 批 = 12 次矩阵 0 失败、413 格 72/72，24 路并发 1.1MB 全部 413；
  - P15-2：查证 `key-quota.json` 实际就在 `DUMATE_ADMIN_DATA` 下（P14 假设不成立）；并行「今日请求数 2/1」真因是测试端 `freePort()` 端口竞争（8 路并发 3200 次分配 833 次重复，后起网关 EADDRINUSE 退出但旧 `waitUp` 命中先起网关）；新增 `test/helpers/start-gateway.js`（随机端口 + 子进程退出检测 + role 校验 + settle + 重试）并接入 `contract-matrix`，补并发双 9084 额度隔离回归测试；
  - P15-3：9084 三个协议 handler 把「上游 HTTP 200 但响应体非 JSON 对象」当成功空回答（`sendJSON(200, null)` / `r.json || {}`）→ 改为 502 `protocolError.upstreamErrorBody` 统一封套（稳定 `code: upstream_error`），合法 JSON 不误伤。
  新增离线单测：`p15-413-close`（3）、`p15-gateway-start-quota`（3）、`p15-invalid-upstream-json`（2）。详见 `docs/LANDING-2026-12-25-P15.md`。

- **P14 批：备份原子化 + 413 被 RST 吞掉 + 临期快照缓存键（2026-12-25）**：
  - P14-1：`agent-setup.backupConfig` 备份改 tmp + 原子 rename（与同文件 `writeIndex` 同口径），崩溃不再留下「名字合法、内容半截」的备份（`restore` 的回退源）；补陈旧 tmp 清理，「超出 10 份」兜底删除跳过 `.tmp`；
  - P14-2：413 前的等待从固定 100ms 改为按 Content-Length 剩余量给预算（剩余 ≤8MB 等到请求体走完，上限 `min(DUMATE_BODY_DRAIN_MS, 2500ms)`；剩余大 / chunked 保持最小窗口）；9080 请求体与三个音频上限、9084 请求体与 `countTokens` 的 413 + `Connection: close` 出口全部接上，消除「关连接时入站缓冲未读 → RST 吞掉 413」的 ECONNRESET 抖动（4 路并发 6/12 → 0~1/16）；
  - P14-3：`expiring.loadSnap` 缓存键改 `ino:mtimeMs:ctimeMs:size:birthtimeMs` 且改成单 fd `fstat`+读（键与内容同 inode，不再撕裂）；`update` 落盘后用真实读取结果刷新缓存，外部改写与删除重建都能看见。
  新增离线单测：`agent-setup-backup-atomic`（4）、`body-limit-413-wait`（5）、`body-limit-413`（2）、`expiring-snapshot-cache`（4）。详见 `docs/LANDING-2026-12-25-P14.md`。

- **P13 批：网关契约一致 + 错误/限流语义统一 + 临期快照账本一致性（2026-12-25）**：
  - P13-1：9084 补 `GET /v1/usage`（共享 `src/key-usage.js`，与 9080 同一份聚合/额度视图；鉴权段加 `quotaExempt`，超限 key 仍可查且查询不烧配额）；
  - P13-2：`/v1/responses` 路由组全不可用 503 改用服务端封套 `routeGroupErrorBody`（P9-A 补齐）；9084 OpenAI/Anthropic/Google 与 9080 Anthropic/Responses 上游失败统一封套：稳定 `code`（429 `rate_limit_exceeded` / 其余 `upstream_error`）、429 从 `retryAfterMs` 转 `Retry-After`、OpenAI 429 映射 `rate_limit_error`、Responses 提取上游 `error.message`；
  - P13-3：`expiring.update` 写盘失败不再污染进程内缓存（锁内读盘、成功后才按真实 stat 刷新缓存），RMW 加 `filelock` + pid 唯一 tmp + 陈旧 tmp 清理 + `renameAtomic`。
  新增离线单测：`web-gateway-usage`（2）、`upstream-failure-envelope`（3）、`expiring-update-isolation`（3）。详见 `docs/LANDING-2026-12-25-P13.md`。

- **P12 批：P10 契约矩阵不一致修复 + 鲁棒性条目（2026-12-25）**：
  - P10-1：9080 对仅配 region 的 key 误返 503 → 预读门控加 `hasRegionRule`，区域规则在鉴权段命中，与 9084 同口径返 403 `region_not_available`；
  - P10-2：9084 补重复 `/v1` 前缀 404 的 `code`/`hint`，与 9080 同判据同文案；
  - P12-A：`dumate-billing` 速率缓存 `saveRateEntry` 跨进程 RMW 加 `filelock` + `renameAtomic` + 唯一 tmp + 陈旧 tmp 清理，修跨进程丢更新；
  - P12-B：`expiring` 快照 `update` 的 `renameSync` → `filelock.renameAtomic`，补 EPERM 退避重试。
  详见 `docs/LANDING-2026-12-25-P12.md`。

- **P9 批网关鲁棒性残余缺陷修复（2026-12-25）**：
  - 路由组全部不可用（503 暂时性故障）的错误封套改用服务端错误类型（`src/protocol-error.js` 新增 `routeGroupErrorBody`）：OpenAI `api_error`、Google `UNAVAILABLE`、Anthropic `api_error`，不再误标为客户端 `invalid_request_error` / `INVALID_ARGUMENT`；未知通道等 400 类错误形状不变。
  - `src/key-quota.js` 落盘前新增 `cleanupStaleTmp()`，清理崩溃/磁盘满残留的非本进程陈旧 tmp（pid 不存活或 mtime 过老），主账本原子替换口径不变。
  - `src/google.js` / `src/responses.js` / `src/server.js`（Anthropic 流式）的 SSE 翻译器把行处理抽成 `handleLine`，`end` 回调对残留 buffer 再解析一次，上游末帧无尾换行时最后一个 `data:` 事件（content / usage）不再被静默丢弃。
  - `src/body-limit.js` 的 `drainMs()` 改走 `env-num.intEnv` 严格解析，`DUMATE_BODY_DRAIN_MS=12abc`/`1.5` 等非法值回落默认，不再静默取错值。
  新增离线单测：`route-group-unavailable-envelope`（3）、`key-quota-tmp-cleanup`（3）、`sse-tail-line`（5）、`body-limit-drain-strict`（4）。

### Added

- **路由组 × Key 约束同口径 + 换成员安全（P8 批 A 项）**：新增 `keys.keyAllowsTarget` / `keys.keyTargetsReason`（channel / model_allowlist / region 单一判据）；`router.resolveWithGroup(model,{key})` 在可用性判定前过滤不允许成员并记录 `key_*` 跳过原因，组名鉴权按成员联合判定（dumate key 不再被组带去 qwenwork、qoder key 走 qoder 成员的组不再误 403）；`buildModelRows` 路由组按 Key 收窄成员/空组不列；`dispatchDirect` 运行时换成员重过 Key 约束并跳过非直连成员（修掉 dumate 成员误交 `handleDirectChannel` 兜底成 qwenwork 的错通道路由）。
- **account_allowlist 全通道生效（P8 批 C 项）**：此前 `keys.accountAllowed` 仅在 WorkBuddy 接线，搭子与千问/TRAE/Qoder 的 `account_allowlist` 被静默忽略。现 `channel-pool` 新增 `filterCandidatesByKey` / `accountAllowlistError`（pickCandidate / availability / 新重试选号共用），千问/Qoder/TRAE 传 `opts.key` 并在白名单挡空时抛 403；`web-pool` 的 `pick` 过滤、`callWithFailover/callStreamWithFailover` 入口挡空直接 403 不外呼，`fallback-web`/`server.js`/`web-gateway.js`（三处）透传 key。
- **配额 429 附带 Retry-After 头（P8 批 D 项）**：9080/9084 的 Key 每日配额超限 429 按 `reset_at` 计算 `Retry-After`（秒，至少 1），body 保留 `reset_at`；`sendGatewayError`/`sendProtocolError` 支持 `opts.headers` 透传。
- **9080 失败请求落日志（P7 批 A 项）**：鉴权失败（401/403）、配额 429、重复 `/v1` 404、未知/Google 404 与兜底 500 现在也落 `requests.jsonl`（`path` 去 query、`error` 记原因、`res._logged` 防重复，`?key=` 不落盘），与 9084 P6-E 同口径。
- **网关 5xx/503 Google 封套 + 9084 全站暂停闸门（P7 批 D 项）**：`src/protocol-error.js` 新增 `gatewayErrorBody` 统一 9080/9084 网关自身错误封套——Google 路径的 500/503 改回 `{error:{code,message,status}}`，401/403/429 保持 P5 锁定的 OpenAI 形状；9084 接入 `traeRuntime.gatewayPaused` 全站暂停（/health 豁免、落 `service_paused` 日志）。
- **9084 Key 约束与模型发现同口径（P7 批 F 项）**：9084 鉴权段接入 `channel` / `model_allowlist`（原始名或 `toCloudModel` 别名命中）/ `region` 三条约束，POST 模型端点归 `dumate` 通道；清单与单模型检索（OpenAI/Anthropic/Google）按同一份过滤（被禁单取 404），绑到别的通道的 key 不再能绕过 9084 消耗搭子额度。
- **9084 遗留入口协议面补齐（P6 批 A/B/C 项）**：9084 现在支持带 `anthropic-version` 的 `GET /v1/models` 返回 Anthropic Models 形状与 `limit`/`after_id`/`before_id` 分页（与 9080 共用 `src/anthropic-models.js`；不带版本头的 OpenAI 形状逐字段不变），并新增 `GET /v1/models/{id}` 单模型检索（OpenAI/Anthropic 双形状、未知 404、坏百分号编码 400）；新增 Anthropic `/v1/messages/count_tokens`、`/messages/count_tokens`、`/api/v1/messages/count_tokens`（共享 `src/anthropic-count.js` 本地估算、零上游零计费）；新增 Google `GET /v1beta/models`、`GET /v1beta/models/{name}`、`POST /v1beta/models/{model}:countTokens`（`toGoogleModel` 抽到 `src/google.js` 单一来源，估算走 `estimateGoogleTokens`；坏百分号编码在 `:generateContent` / `:countTokens` / 单模型检索统一 400；未知 Google 路径 404 回 Google 封套）。新增共享模块 `src/anthropic-models.js`、`src/anthropic-count.js`、`src/protocol-error.js`。
- **9084 失败请求落请求日志 + Google 流式标记 + readBody 收尾（P6 批 E 项）**：401/403/429/404/500 失败请求现在也落 `requests.jsonl`（`path` 去 query、`error` 记原因、`key_id`/`upstream`/`channel` 照常，密钥/query 不落盘）；Google `streamGenerateContent` 的请求日志 `stream` 标记修正为 `true`（与 9080 同口径）；`readBody` 在 `end`/`error`/`aborted` 三路统一 resolve，客户端中途断开不再悬挂 handler。
- **Gemini 客户端鉴权兼容（P5 批 A 项）**：`keys.tokenFromHeaders` 新增 `x-goog-api-key`（Gemini SDK / Gemini CLI 默认头）；新增 `keys.tokenFromQuery` 解析 Google REST 的 `?key=` 查询参数。调用处 `tokenFromHeaders(...) || tokenFromQuery(req.url)`——头优先、坏头不回落 query；请求日志只记去 query 的 path，密钥不落盘；9080/9084 CORS 放行 `x-goog-api-key`。此前 Gemini 协议客户端配置 base_url 后第一发即 401（P1-4/P3 补的清单、`:generateContent`、`:countTokens` 全被挡在鉴权段外）。
- **Google `:embedContent` / `:batchEmbedContents`（P5 批 B 项）**：桥接 WorkBuddy `bge-m3` 嵌入（与 `/v1/embeddings` 同一条上游链路，零新上游）。单条 `{embedding:{values}}`、批量 `{embeddings:[{values}]}`；模型名归一化（`models/`、`workbuddy/` 前缀剥掉，空→`bge-m3`）；`outputDimensionality` 与实际维度不符 400（上游固定 1024 维不降维）；batch 混合模型/维度不一致 400；上游错误沿用 `embeddings.js` 分诊并以 Google 错误封套返回；鉴权段通道归属 `workbuddy`（先于 body.model resolve，绑定通道的 key 不误杀）；`/v1beta/models` 清单不列 `bge-m3`（嵌入与对话两套注册表）。
- **9084 遗留入口 Anthropic 错误封套（P5 批 C 项）**：`anthErrorType` / `wantsAnthropicErrorShape` 抽到 `src/anthropic-error.js` 两进程共用；9084 的 `/v1/messages*` 与带 `anthropic-version` 的 `/v1/models*` 上鉴权 401/403、配额 429、413、404、兜底 500 均为 Anthropic 形状，上游失败按状态码映射 `error.type`（429→`rate_limit_error`、排队/超时→`overloaded_error`）；OpenAI / Google 路径形状逐字段不变。
- **Anthropic Models API 兼容（P4 批）**：带 `anthropic-version` 头的 `GET /v1/models` 与 `GET /v1/models/{id}` 现在返回 Anthropic 形状（`{ type:'model', id, display_name, created_at }`；清单带 `has_more`/`first_id`/`last_id`，支持 `limit` 默认 20/上限 1000 与 `after_id`/`before_id` 游标，非法参数 400）；Anthropic SDK 的 `models.list()` / `models.retrieve()` 可直接用。判据只认 `anthropic-version`（不认 `x-api-key`，后者本仓也给 OpenAI 客户端用），无该头的 OpenAI 形状逐字段不变。
- **Key 约束下的模型发现同一口径（P4 批）**：`buildModelRows` 改为接收 `apiKey`，`/v1/models`、`/v1/models/{id}`、`/v1beta/models`、`/v1beta/models/{name}` 统一按 key 的通道绑定 / `model_allowlist`（复用 `keys.modelMatches` 的 `*`/`?` 与大小写语义）/ `region`（`channels.regionsOf`）过滤——受限 key 不再在清单里看到「选了必 403」的模型，单条检索同口径回 404；无约束 key 行为不变。
- **Anthropic 协议错误封套统一（P4 批）**：鉴权段 401/403/429、全站暂停 503、未命中 404 与兜底 500 在 `/messages*`（含 `/v1`、`/api/v1`、`count_tokens`）与带 `anthropic-version` 的 `/v1/models*` 上返回 `{ type:'error', error:{ type, message } }`（`error.type` 走既有 `anthErrorType`，`code` 保留）；OpenAI / Google 路径仍保持 `{ error:{ message, type, code } }` 形状不变。新增三组离线单测（`anthropic-models` / `key-discovery-filter` / `anthropic-error-envelope`）。
- **发版卫生断言（P0-2）**：新增 `test/verify-release-hygiene.js`（5 条静态规则 + 注入式自检）：`package.json` 版本 == CHANGELOG 最新发布小节；`[Unreleased]` 链接指向 `compare/v<最新发布>...HEAD`；最新小节与 2.x 各节都有底部链接定义；README 的 `dumate2api-v<版本>` 示例 == 当前版本。顺手修掉两处既有漂移：`[Unreleased]` 链接仍指 v2.4.0（v2.5.0 已发布）、缺 `[2.5.0]` / `[2.3.0]` 链接定义。规则先红后绿验证过（修前 4 条命中里正好是上述漂移）；以后再出现「发版后没把版本号带回 develop」直接红。CLAUDE.md 已写明「合并回 develop 后立刻带版本号」。
- **live 真机冒烟 + `--live` 端口闸门（P2-5）**：新增 `test/verify-live-smoke.js`，**零计费**（只探 `/health` 身份、未鉴权必需 401、`/v1/models`、`/v1beta/models` 同源、本地 `count_tokens`、重复 `/v1` 前缀 404 提示；不调用任何转发上游的端点）；**端口未监听打印 `SKIP` 并 exit 0**，带 `DUMATE_LIVE_KEY` 才加验需鉴权的清单/估 token。`test/run-all.js --live` 改为先用 `test/helpers/live-gate.js` 探目标端口：未监听记 `skip` 不记 `fail`（原先 `--live` 下网关没起会直接失败），列表现有 `verify-ccswitch.js`（消费额度）与 `verify-live-smoke.js` 两项。真机临时网关上 9 项通过 1 项跳过；离线自测 `test/unit/live-smoke.test.js` 5 项（含清单写歪必须红）。
- **待办池入库（P2-8）**：新增 `docs/BACKLOG.md`（`docs/*PLAN*.md` 被 gitignore，新克隆看不到待办），登记等用户拍板项（v2.5.1 发版决定、P2-6 交互窗口节流需真机探针授权）、能力扩展池与有证据的已知缺口，并给已收口条目留索引；CLAUDE.md / `docs/TEST-INDEX.md` 补入口。
- **实测倍率自动重测 + 漂移超阈告警（P1-2，#32 从「事后排查」变「提前告警」）**：
  新增 `src/dumate-rate-probe.js`（探针核心从 `/billing-check` 抽出，手点自检与自动
  重测共用同一条链路）、`src/admin/routes/dumate-rate.js`（`GET/PUT/POST
  /api/admin/dumate-rate-monitor`）与告警规则 `rate_drift`（阈值 `rateDriftPct=15`）。
  **默认关闭**——本仓没有免费模型，探针每跑一次就是真金白银的计费调用，所以
  `enabled` 出厂 false、**没有环境变量后门、没有首启动自开路径**，唯一开启入口是
  管理端 PUT 且落审计；每账号每日上限（出厂 2 次）+ 单轮最多 4 个模型，独立计数落
  `data/dumate-rate-caps.json` 按北京日界归零；**只重测新鲜度超期的模型**。出厂值下
  最坏约 17 次调用/月、<2 积分。15% 阈值的依据：#32 真机那次调价是 +16.61%（必须落在
  一次调价之内），又要高于探针噪声带（余额两位小数，10% 以内会误触）；只报涨价、
  无 drift 数据不判、两种口径各自独立判绝不互比。管理端「倍率账本」页新增监控卡
  （`RateMonitorCard.vue`）：花钱动作走显式确认并给出本轮上界与今日余量，三把开关
  （自动重测 / 自动评估 / 推送）逐条显示缺哪步。自动口径是 `pts/1k_tok`，更准的
  `pts/1k_out`（双点解斜率）**刻意没接进自动路径**——那要两次不同长度调用 = 双倍计费，
  且算法必须与 `test/probe-dumate-rates.js` 同源。测试 46 项（全部注入假依赖与假时钟，
  锁「未授权时零外呼」）。
- **告警事件历史流水（P29，#32「事后能翻账」）**：P1-2 的 `rate_drift` 告警只存在
  `alerts-state.json` 的**活跃快照**里——告警一旦恢复就从 active 里删掉，事后想翻
  「那次倍率涨价什么时候触发、什么时候推送、什么时候恢复」翻不到。新增
  `data/alert-events.jsonl`（只追加、带大小轮转的 JSONL，与 admin-audit / activity 同一套
  `jsonl.append`）：`src/admin/alerts.js` 的 `assess()` 把三种结局都记下来——
  **fired**（命中并进入活跃、可推送）、**silence**（命中但落在静默窗内、本轮不推，有这条
  才分得清「命中了但没推」与「没命中」）、**resolved**（恢复），每条带 `rule`/`object`/
  `level`/`message`/`ts` 与 `trigger`（自动排程为 `auto`、界面「立即评估」为 `manual`，
  事后能区分责任来源）。`assess()` 的历史写入**缺省是 no-op**——记录是 I/O 关注点，生产上
  只有路由层（`tick` / 手动评估）显式传入带 trigger 的 recorder，避免直接调用者（含未隔离
  `DUMATE_ADMIN_DATA` 的既有测试）往真实 `data/` 落盘。`GET /api/admin/alerts` 新增只读
  `history` 字段（倒序、上限 100，读不到给空数组不报错）；`storage.js` 分类表登记
  `alert-events.jsonl` 为 logs（可删、有说明）。管理端「运维告警」页新增「告警事件流水」
  面板（`OpsAlertsView.vue` + `api/alerts.ts` 的 `AlertEvent` 类型 + mock 假数据），
  三种动作用红/橙/绿标签区分，事后可逐条翻账。**关闭状态行为不变**：P1-2 的自动重测
  `enabled` 出厂 false、零外呼一字未改，本批只加只读历史与界面，不新增任何到计费探针的
  网络请求、不改任何现有响应字段（`history` 是新增字段）。补离线测试
  `test/unit/p29-alert-history.test.js` 8 项（三种结局都落历史、事件字段可翻账、注入假
  写入器零写盘、显式落盘读回倒序、缺省 no-op 不污染、坏行跳过、未评估给空数组、存储
  分类表登记）。详见 docs/LANDING-2026-12-27-P29.md。
- **告警规则表补齐（顺带修一处既有缺口）**：后端 `RULES` 有 10 条，
  `web/src/api/alerts.ts` 的 union 只有 7 条——`qoder_rejected` / `upstream_degraded` /
  `catalog_changed` 早已落地却没进表，界面上这些活动告警只能显示原始规则名、阈值
  也没有编辑入口。本次随 `rate_drift` 一并补齐；比例类字段（`errorRate` /
  `upstreamTtfbRatio` / `upstream5xxRatio`）收进同一个 0–1 白名单——填成 30 的 0.3
  会被服务端照单全收、规则从此永不触发。

- **倍率账本视图（P1 成本可视化，#32 的「事后能翻账」）**：新增
  `src/dumate-rate-ledger.js` 与 `GET /api/admin/points/rate-ledger`，把已落盘的
  实测记录读成时间序列；管理端「积分明细」页新增第三个 tab「倍率账本 · 搭子」
  （`DumateRateLedgerView.vue`，内联 SVG 趋势线，不引 ECharts）。此前 v2.5.0 只
  在模型页透出「当前值 + 较上次变化」两个数，12 条历史样本只能手读
  `data/dumate-rate-cache.json`——而 #32 用户问的是「十一月初 2w5 积分还有 8 亿
  token」这种**跨周对比**。顶部横幅报「账本里累计涨幅最大的一条」：逐次环比都在
  ±5% 噪声阈值内时界面不报漂移，但多次小调会累起来（每次涨 4%、三次就是 12%），
  `driftOf` 只比上一条看不到这部分。三条纪律：纯只读**零上游调用零积分消耗**；
  两种口径（`pts/1k_out` / `pts/1k_tok`）**永不混比不混排**；没测过就不出现
  （单点样本的累计涨幅是 null，不编 0）。`sampleCount`（真实测量次数）与
  `chartPoints`（同值裁剪后的画图点数）刻意分开——把「连着四次都是同一价」裁成
  两点会抹掉「价格一直没动」这条证据。单测 `test/unit/dumate-rate-ledger.test.js`
  11 项（含劫持 http/https 断言零外呼、经真实 `saveRateEntry` 落盘再读回的单位
  一致性）；真机自测读本机账本跑出 3 条，`qwen38-flash` 0.0909 → 0.106 =
  **+16.61%**，与 issue 里给用户报的数字一致。
- **搭子纳入统一风控闸门（P1-1，#32 唯一可操作的节流面）**：`src/throttle.js`
  的 `CHANNELS` 加入 `dumate`，管理端「通道风控」页出现搭子行，两个旋钮热改
  **不重启即生效**（livecfg mtime 现读）：`inflightMax`（每账号在途并发帽，此前
  写死 4）与 `minIntervalMs`（账号最小发射间隔，此前完全没有）。此前用户想调
  节奏只能改代码。新增 `KNOBS_BY_CHANNEL` 声明「每通道可用哪些旋钮」——搭子
  **不露 `retryMax`**：那是播报修复重试，只有走 channel-pool 的直连通道才有，
  搭子走 web-pool 完全不经过它，露出来就是「界面能填、后端不消费」的假旋钮。
  不支持的组合返回 `source:'unsupported'` 且 `effective:null`（不用 0 表达
  「不支持」——0 在 minIntervalMs 上等于显式关断）。发射时刻复用池的 `markPick`
  唯一写入点，`pool.status()` 新增只读 `last_pick_at`（瞬态、刻意不落盘）。
  默认值与现网**逐字节等价**（inFlightMax=4 / minIntervalMs=0），由
  `test/verify-dumate-throttle-parity.js`（18 项）钉住「不设 knob 时行为不变」
  「面板优先 env」「间隔只延后选号、不产生 429 也不写惩罚」。
  已知副作用（是取舍不是 bug）：间隔只约束新会话首轮，**只有一个搭子号的用户
  该旋钮近乎无效**（全候选都在间隔内时放宽一次，否则等于直接拒服务）——真要
  限速得靠请求排队（P2-6），不是这个闸门。`POST /pool-revive` 同步支持搭子
  （其账号 uid 是裸数字、不带 `dumate:` 前缀，按「非已知直连前缀」匹配并在
  响应 `scope` 里说明）。

- **`/v1beta/models` 接真实清单（P1-4，回应 issue #32 的「可运维性」）**：Google
  形态客户端（含 SDK 自动列模型）以前拿到的是硬编码 4 个名字——两个 proxy 别名
  加两个搭子名，而 `generateContent` 早已支持五通道分流，实际可用的模型一个都不列。
  现在两个入口共用同一个构建函数 `buildModelRows()`：五通道 + 桌面清单名 + 路由组
  + 可用性探针判死 + `hiddenModels` + Key 通道绑定**只有一份判据**，不再各写一遍。
  条目额外带出 `owned_by` 与 `model_call_name`（`models/qwen/pro` 这种带斜杠的名字
  无法由客户端反推通道）。`dumate-points` 不在 Google 入口列——它只有 OpenAI /
  Anthropic 两个入口有处理器，列出来等于给客户端一个「选了必失败」的名字。
  实测该端点从 4 条变 36 条。验证：`node test/verify-google-models-catalog.js`
  （23 项，起网关 + 打桩 fallback-web，零真实上游；含源码级守卫锁住「路径正则
  不排除 `/`」这条——带斜杠调用名依赖它，改成 `[^/:?]` 会截断成 `qwen` 撞
  `unknown_channel`）。

- **`GET /v1/usage` 回填每日额度（P2-1）**：`daily_limit` 一直在 `keys.validate`
  里**真的**执行（超限 429、本地零点重置），但这个自查端点恒回 `quota: null` +
  一句「配额维度未实现」——被限流的人查不到原因，只能来开 issue。现在回
  `{disabled, unlimited, resets_at, requests, tokens, blocked_by}`，每个维度带
  `limit / used / remaining / blocked / blocked_by`；子 Key 另列 `family`
  （「我自己没超但全家超了」必须能分开讲，blocked_by 区分 `self` / `family`）。
  **判据只有一份**：新增 `key-quota.evaluate()`（只读、绝不改计数器），
  `check()` 改为消费它——请求数原判据「自增后 > limit」等价于「自增前 >= limit」，
  token 本就是 `>= limit`，两个维度在同一实现里收敛成同一个 blocked。写第二份的
  后果是「界面说还剩 1 次、下一发吃 429」，正是要消灭的自相矛盾。三态守 null≠0
  铁律：没设限额的维度是 `null`（不限），不是 0 也不是 Infinity；
  `DUMATE_KEY_QUOTA=0` 时 `disabled: true` 且**不报 resets_at**（闸门没在跑，
  说「零点重置」是假承诺，此刻的 used 停在关机时刻、不可用于判额）。
  配套：**超限的 key 必须还能查**——`GET /v1/usage` 豁免配额判定
  （`validate(..., {quotaExempt})`，只豁免这一条只读路径，数据面 429 语义一字未动）。
  不豁免则自我拆台：最需要「我为什么被限流」的人被自己的 429 挡在唯一能给答案的
  端点外，且每查一次占一发配额（反向验证时错误体正好显示「今日请求数 6/2」，
  5 是注入的、6 就是那次自查自己烧的）。
  验证：`test/unit/key-quota-evaluate.test.js`（13 项，含「evaluate 说还能用 →
  check 必须放行；说 blocked → check 必须挡」的成对一致性断言、remaining 单调不增、
  used + remaining == limit、连查 5 次计数器不动）与
  `test/unit/key-usage-quota-exempt.test.js`（真起网关 + 真打 HTTP：数据面仍 429、
  自查仍 200、resets_at 与 429 的 reset_at 同一时刻、连查 3 次配额不增）。
  两项均按本仓「先红后绿」验过：把豁免改回 `false` / 把 `patch()` 去掉，断言即红。

### Fixed

- **key-quota 跨进程账本丢计数（P8 批 B 项）**：5 秒防抖落盘改为 `filelock.withLock` 锁内「读磁盘 + 本进程 pending 增量合并 + 唯一 tmp 原子替换」，成功后清空 pending（新增 `flushNow()`，跨天重置旧增量）；9080/9084 双进程并发写不再后写者整份覆盖先写者（实测两进程各 10 次落到磁盘只剩 10）。
- **Key 过期时间形同虚设（P8 批 D 项）**：`expires_at` ISO/字符串值此前被 `Date.now() > expires_at` 静默判成永不过期；新增 `keys.normalizeExpiresAt`（ms / 数字串 / ISO 日期，非法值 create/update 抛错由管理端回 400）与 `isExpired`（存量非法值 fail-closed），validate、父子 Key 级联与 `admin/routes/keys.js` 的 `parent_revoked` 统一使用。
- **Qoder 瞬时重试绕过池在途记账（P8 批 E 项）**：瞬时重试分支此前 `tried.clear()` 后手工构造 `sel={account,uid}`（不 `pool.acquire`/`markPicked`），`finally` 的 `release` 会误减并发名额；新增 `channel-pool.pickRetryCandidate`（保留在途帽/选号记账/粘性/账号白名单，只绕过冷却），Qoder 改为调用它。
- **入站 JSON 顶层与协议字段类型校验（P7 批 B 项）**：`src/inbound-json.js` 要求顶层为非数组对象，`null`/数组/字符串/数字不再交给 handler 解引用成 500；新增共享 `src/inbound-shape.js` 校验 Anthropic/OpenAI/Responses/Google 的 `messages`/`system`/`contents`/`parts`/`tools`/`generationConfig` 等类型，9080/9084 统一按协议形状回 400（含 count_tokens、Google `:generateContent` / `:countTokens`）。
- **数值上限配置校验 + 9084 body-limit 同源 + 413 稳定送达（P7 批 C 项）**：新增 `src/env-num.js` 的 `intEnv`，非法 `DUMATE_MAX_BODY_MB` / `DUMATE_MAX_UPSTREAM_MB` / `DUMATE_MIN_MAX_TOKENS` / `DUMATE_MAX_MAX_TOKENS` / `DUMATE_UPSTREAM_TIMEOUT_MS` / `DUMATE_LAG_WARN_MS` 回落默认而不是 NaN（此前 NaN 会让请求体/上游响应上限静默失效）；9084 改用共享 `src/body-limit.js`（删除本地 parseInt 实现，413 带 `Connection: close`、`error`/`aborted` 收尾）；`waitForBodyEnd` 在回 413 前最多等 100ms 排空，避免大包上传时内核 RST 吞掉 413。
- **流式响应写入安全守卫（P7 批 E 项）**：新增 `src/sse-write.js`（`safeWriteHead`/`safeWrite`/`safeEnd`），9084 三路流式输出与 `sendJSON`、9080 `src/google.js` 的 `translateStreamToGoogle` 接入；客户端中途断开（`writableEnded`/`destroyed`）后收尾不再抛 `ERR_STREAM_WRITE_AFTER_END` 一类未捕获异常，`onDone`/埋点仍只收尾一次。
- **413/502 与 Google 上游失败错误封套按协议统一（P6 批 D 项）**：9080 的 `sendBodyTooLarge` / `sendUpstreamTooLarge` 与 9084 的 `sendBodyTooLarge` 改为按协议形状出口——Anthropic 路径 `{type:'error',error:{type,message}}`、Google 路径 `{error:{code,message,status}}`、OpenAI 路径逐字段保持原样；9084 Google 上游失败按 `src/protocol-error.js` 的 `googleErrorStatus` 映射（429→`RESOURCE_EXHAUSTED`、400→`INVALID_ARGUMENT`、404→`NOT_FOUND`、5xx→`UNAVAILABLE`，不再恒 `UNAVAILABLE`）；9080/9084 未知 Google 路径 404 改 Google 封套。**Google 路径鉴权失败（401/403/429）的既有 OpenAI 形状保持不变**（P5 回归断言锁住）。
- **9084 Google `:generateContent` 坏百分号编码 500→400（P6 批 C 项）**：路径模型名统一走 try/catch 解码，坏编码回 400 Google `INVALID_ARGUMENT`（与 9080 同口径）。
- **千问凭证口径统一**（P1-3 立案裁决）：`CLAUDE.md` 的「登录态只读、管理端绝不写入」
  是千问自持化（`0ebffbc`）之前的遗留描述，与 `7b672f7` 移植进来的官方登录态收编写回
  互斥已有六周，且该写回从未进过文档与 CHANGELOG。裁决为**保留写回、收窄边界**：
  收编换票成功后新增**写前重读守卫**——只有官方 `auth-v2.dat` 的 refreshToken 仍是
  收编时读到那份才写回，被客户端改写或重读失败则放弃写回（原子写只保证不留半个文件，
  保证不了 30s 换票窗口里没人动过，旧快照写回会把客户端的新值整份打回旧值）；写回
  失败与放弃写回都不再静默吞异常，改为 `console.warn` 带原因；返回值形状不变。
  文档四处（`CLAUDE.md` 千问凭证段与 `mode='single'`、`credentials.js` 文件头、
  `docs/CREDENTIALS-ACCOUNTS.md`）收敛为指向 `docs/CHANNEL-QWENWORK.md`
  「官方登录态收编与写回守卫」这一处事实源。顺手修掉 `test/unit/qwen-fusion.test.js`
  一条未注入 `credentials` 的用例（它会真读 `%APPDATA%` 并起 PowerShell 子进程，
  使 `npm test` 在装有千问客户端的机器上变慢且机器相关），补 4 项守卫与措辞覆盖单测。
  **遗留需真机验证**：旧 refresh token 的失效宽限期未实测（决定将来能否直接删掉写回）；
  `src/qwenwork/voice.js` 重试换票后不 `patch` 新 RT 的同类凭证泄漏另立条目
  （**已在本批结案**，见下文「千问语音润色换票后新 refreshToken 不落盘」）。

- **角色守卫极性反转——admin 被自己的守卫挡在写入口外（17 处，v2.5.0 带病发布）**：
  `126b629`「viewer 只读角色写入口守卫补齐」与 `8136a12` 的扫尾，在
  `WebAccountsView.vue`（14 处）与 `ModelsView.vue`（3 处）把入口守卫写成了
  `if (!readonly.value) return`。这两个文件的 `readonly = computed(() => !isAdmin.value)`
  （全仓 6 处定义同式），于是这句展开是「**是管理员就早退**」——真值表两头都错：
  admin 点「跑任务 / 全部抽奖 / 签到 / 删除 / Cookie 保存 / 模型表保存 / 探测 / 复位」
  等按钮（控件本身 `v-if="!readonly"`，看得见）函数直接 return、界面无反应；
  viewer 反而一路放行到 `client.post`，只剩服务端 403 兜底。全程无报错无 500，
  人工走查很难发现——这 17 处就是这样随 **v2.5.0 发出去的**。统一改为
  `if (readonly.value) return`（与 QoderAccounts / WorkBuddyAccounts / UsersView
  等既有 38 处正确写法同口径，改后全仓 55 处一致），并补静态不变量规则 E 守住极性
  （见「前端静态不变量补 4 条」）。逐条核过 17 处的模板绑定确为 admin-only 写入口后才动手。

- **千问语音润色换票后新 refreshToken 不落盘（P1-3 遗留项结案）**：
  `src/qwenwork/voice.js` 的 401 换票重试调 `authStore.exchange()` 成功后只
  `get()` 取现用凭证、从不 `patch()`——refresh token 是**轮换**的，那次刷新的
  新 RT 直接丢弃：本次请求能成，但存档里那份已被上游作废。上游目前容忍旧 RT
  所以不炸，`auth.js:318` 明写这不能当设计保证——容忍窗口一收，这个号就
  「明明刚刷成功过却再也刷不动」，只能人工重登。补齐为与 `chat.js`
  `ensureAccount` 同一口径：成功即 `patch({...ex.patch, refreshRetiredAt: null})`
  （落盘失败软容忍——不影响本次重试），`deps` 注入仅供测试。
  `test/unit/qwen-voice-polish.test.js` 追加 6 项（含「换票失败绝不写存档」
  「无可用账号零外呼」）；去掉 `patch()` 该断言即红。

- **已退役端口 9082/9083 的过时注释归位（P2-2，16 处）**：端口统一（2026-11）后
  注释仍写旧端口。**分两类处理，不一律改数**：描述**当前进程拓扑**的是错的地图
  （`system.js` / `models.js`「开发实例指向 9082」、两个 `autocheckin.js`
  「进程归属：管理端（9083）」、`workbuddy/index.js` 三处「9083 跑 admin/server.js，
  9082 才是网关」、`workbuddy/auth.js` 跨进程竞态、`qoder/runtime.js`「重启 9082」、
  `modelmap.js`「四个 9082 provider」）→ 改成实际端口 9080/9081；带日期的
  **历史事故叙述**（`server.js` 两处「9082 整个端口消失」、`responses.js`
  「把网关进程打挂」、`admin/routes/keys.js`「曾恒显示鉴权关闭」、
  `qoder/index.js` 2026-10-29 实测）保留原端口号——改数字等于伪造当时的现场，
  只就近注明「旧开发端口，现统一 9080/9081」。纯注释改动，12 个文件逐个
  `node --check`；由不变量规则 G 防回潮。

### Changed / 测试护栏

- **前端静态不变量补 4 条（P2-4，`test/verify-web-invariants.js`）**：12-23 一天
  11 个巡检提交几乎全是同批模式，而 `068b13c` 只把其中两条写成了断言——于是
  同一个补守卫的提交（`126b629`）把极性写反 17 处并发了出去。「人工轮次」止不住
  这类回归。新增（每条配注入式自检，规则不能是空转的）：
  **D** 发写请求的 UI 处理函数必须有角色守卫——判定只用两条可推导的硬事实
  （函数体出现 `client.post/put/patch/delete`，或调用 api 层**被证明会发写请求**的
  具名函数，名单扫 `web/src/api/*.ts` 推导、不写死，新增写接口自动纳入管辖）。
  第一版用 `save|create|push|…` 动词表匹配 `x.verbY(` 命中 93 处、抽查全是误报
  （`parts.push()` / `router.push()` / `clipboard.writeText()`）——误报多的规则
  会被下个改它的人放宽到失效，宁可少判不可错判；
  **E** 守卫极性（上面那条回归的守卫）；**F** `const seq = ++xxxSeq` 取号必须
  在同函数内比较作废（丢了比较 = 慢的旧响应盖掉新结果）；**G** 9082/9083 不得
  出现在可执行代码（硬失败）、出现在注释须就近注明旧端口（软失败），9084 明确
  排除（遗留网关在服役）。现网命中 D/E/F/G 全 0，自检 8 项全过；D 与 G 另用
  真实文件注入验证过捕获能力（注入即红、还原即绿）。

- **README 三处反向核对（P2-3）**：按代码定案、不照抄计划——
  ① 「图像输入……全链路保真」是半真表述：搭子 / TRAE 主链路 / WorkBuddy 走标准
  `image_url` 透传（TRAE 真机纯红 PNG→答「红色」；WorkBuddy 的 `sanitizeContent`
  对非 text 段原样返回，`src/workbuddy/sanitize.js:216`），**Qoder 走它自己的
  `imageUrls` dataURL 数组**（`src/qoder/chat.js:449`，2026-10-30 实测：数组形状 200、
  `{url}` 对象形状 429——计划里「Qoder 图像换占位文本」的说法已过时，system/文本槽
  仍占位但图像本体是发的），千问办公才是真占位（`src/qwenwork/chat.js:222`
  `imageUrls: null`）。另注明 TRAE 的 remote/solo 子链路仍是占位降级，话不说满。
  ② 媒体端点表曾把 `/v1/audio/transcriptions` 整条归 WorkBuddy：P1-4 起是
  **双通道**（model 以 `dumate-asr` / `dumate:` 开头走搭子，其余保持 WorkBuddy
  兼容旧调用方）。③「媒体页为前三组提供试调入口」错两头：实际 6 张卡片
  （生图 / TTS / ASR / 视频 + 联网搜索 / 图搜），而表里列的 `voice/polish` 与
  `files/upload` **没有**卡片，原因写清（前者真机 401 按灰度开放、后者
  `file_uuid` 需 ACP 会话下发闭环未成）。

## [2.5.0] - 2026-12-23

> 自 2.4.0 起 17 个提交（53 文件、+3107/−455）：搭子积分消耗可观测化（#32）、
> 前端系统性巡检第 7~9 轮、viewer 只读角色守卫全量补齐、云端模型名空间归一修复，
> 以及把前端巡检成果固化成静态不变量的第一版脚本。

### Added

- **搭子实测倍率历史与漂移（#32 积分消耗可观测化）**：`src/dumate-billing.js` 的
  `saveRateEntry` 维护 `history`（同值去重、封顶 12 条，老缓存首次写入自动补旧值）；
  新增 `rateSnapshotForTarget`（缓存过期仍带回上次值 + `ageDays` 并标 `stale`）与
  `driftOf`（当前值 vs 上一条不同值，按口径隔离）；`rateValueForTarget` 语义不变
  （过期仍 `null`）。模型页表格补 `rateStale` / `ratePrev` / `rateDriftPct` 等字段，
  变化 ≥5% 显示 ↑/↓% 标签，过期倍率显示「— 已过期」而非「未实测」，tooltip 给上次
  实测值与时间。新增 7 项单测（`test/unit/dumate-billing.test.js`、
  `test/unit/model-info-dumate.test.js`）。真机探针（`qwen38-flash`）实测
  0.106 积分/千out，较 12-07 的 0.0909 **涨 +16.61%**——百度暗改倍率从此可被查证。
- **请求详情展示上游真实后端**：`/v1/models` 之外的排查面补齐——请求日志详情显示
  `real_model`（`X-Dumate-Gw-Realmodel`），一眼看穿「别名 → 实际模型」是否被静默改写。
- **前端静态不变量脚本**（`test/verify-web-invariants.js`，6 项，扫描 `web/src`
  135 文件 + 扫描器自检）：① axios 错误串只能经 `errText()`（
  `.response?.data?.error|message` 仅允许在 `utils/errText.ts` 与 `api/client.ts`，
  任意变量名都抓）；② 每个调用 `.setOption(` 的函数体必须有 `clientWidth` 零宽守卫。
  由 `npm run verify` 自动发现（现 62 项），替代「真机走查 + 手工 grep」。
- **dev:mock 覆盖运行日志页**：`web/src/mock/handlers/ops-pages.ts` 增
  `GET /logs`（与真实 `/api/admin/logs` 同形状，支持 level / channel / keyword 筛选
  与三频道计数），`/ops?tab=logs` 在假数据模式下可走查。

### Fixed

- **云端模型名空间归一漏判**（`aee0e95`）：桌面端新版 `opencode.json` 清单缩到 18 条
  （不含 `kimi-k3`），`toCloudModel` 原来只认当前清单，导致 `kimi-k3` 被静默兜底成
  `model-text`（响应仍是 200，但模型不对）。改为取「当前清单 + 包内默认 33 条 +
  `data` 快照」的并集，**仅用于云端名空间归一**，不改 `mapModel` 与 `/v1/models`
  的暴露判据。修 `test/unit/cloud-model-map.test.js`。
- **viewer 只读角色写入口全量补齐**（`126b629` / `89e1fbf` / `bf64a14` / `2528795`）：
  隔离管理端 + viewer 账号真机实测发现 WorkBuddy 账号页自动化/护栏/余额巡检开关可编辑、
  「立即跑一轮/立即巡检一轮」可点、改名/代理/分组图标按钮可开弹窗（服务端会 403，
  但界面误导）。补齐 4 个账号组件 + 12 个视图的写处理函数入口守卫、`ModelInfoTable`
  新增 `canClear` prop（TRAE「清缓存重取」对 viewer 隐藏）、`TrashDrawer` /
  `ChannelPolicyView.revive` / `OpsAlertsView.evaluate` 等残余入口纵深防御，
  计费探针（`runWbWindowProbe`、Qoder「立即跑一轮」）补 `isAdmin`——这些会花真积分。
- **前端系统性巡检第 7~9 轮**（`893b6a0` / `7a5eb30` / `2528795`，46 文件）：
  `PointsView` / `MediaView` 漏 import `LabSelect` 致三个下拉渲染成空元素、
  `ErrorBanner` 缺 `v-if` 无错也渲染空警告、6 组 ECharts 零宽告警、竞态序号判废
  （AgentSetup 预览 / CcSwitch 写入 / ServerLogs SSE 回调）、写操作防重入与按钮禁用、
  错误文案全仓统一走 `errText`（32 个 `.vue`、228 处）、10 处 `aria-label`、
  `LoginView` 输入框补 `id`/`name`/`autocomplete`。
- **备份分区标签重复「账号」**（`09e578c`）：后端 `SECTION_TABLE` 的 label 已以「账号」
  结尾，模板又统一追加标签，渲染成「WorkBuddy 账号账号」；label 已含时不再叠加。
- **`errText` 漏网同形**（`a2b1d37` / `057989e` / `068b13c`）：12-23 全量替换时扫描只认
  变量名 `e`，漏掉 `TraeworkAccounts.vue` 的 `e2?.response?.data?.error` 等三处，
  一并收敛并由静态不变量脚本守住。

### Changed

- **9082/9083 退役后的前端过时文案清理**（`32b793e`）：`ModelsView` / `ReqLogsView`
  不再把已退役端口当现役入口描述（端口自 2026-11 统一为网关 9080 / 管理端 9081）。
- **发版手续**：v2.3.0 / v2.4.0 两次发版只改 `main` 的 `package.json`、`CHANGELOG.md`
  与 `README.md`，未回写 `develop`，导致 develop 连续两个版本落后。本版本起先把
  `main` 合并回 `develop` 再前移版本号（见 `ac24db2`）。


## [2.4.0] - 2026-12-21

> 自 2.3.0 起 15 个提交：搭子签到 issue #30 桌面头修复、搭子 ASR 语音转写、
> 2026-12-17 生态调研落地（限流/看门狗/请求体修形/图片内联/签到严格回读/
> 账号健壮性/任务加固）、只读限流诊断、前端系统性巡检第 1~6 批、
> 工程护栏（PR/push CI 双时区回归）与 Node 22 测试兼容修复。

### Added

- **搭子 ASR 语音转写**（P1-4）：新增 `src/dumate-audio.js` 离线协议模块，
  `POST /v1/audio/transcriptions` 双通道分派（桌面 console 头取 sessionToken →
  BOS 上传 → 预签名 GET → topspeed 识别）；管理端媒体页接入；真机探针修正
  sessionToken 平铺形状与预签名只签 host。
- **搭子 2026-12-17 生态调研落地**（`docs/LANDING-2026-12-17.md`）：
  - P0-1 限流：`src/retry-after.js`（`guard-retry-after-ms` 毫秒优先）、
    全账号 429 汇总 + 最小 `retryAfterMs`、全池软冷却短路；
  - P0-2 流式正文看门狗：`src/sse-activity.js` 跨分片行状态机、前导 keepalive
    扣住可换号、已提交流错误收尾（504 `sse_idle_timeout`）；
  - P0-3 请求体修形：`src/dumate-body-fix.js`（tools schema/参数/图片内联）；
  - P0-4 远程图片内联：`src/image-inline.js`（SSRF 私网拒绝、失败保原 URL）；
  - P0-5 签到严格回读 + 集中单飞：`doCheckin` in-flight 去重，claim 后回读
    `hasIssued=true` 且积分正差额才算 claimed；
  - P1-2 账号/登录态健壮性：`src/cookie.js` 引号感知解析、302+Set-Cookie 轮换、
    多 profile 导入、uid 身份冲突拒绝；P1-6 任务/抽奖加固：`src/task-caps.js`
    每日上限、`bizOutcome` 严格判定、`X-Bce-Request-Id` 幂等键。
- **只读限流诊断**（`rate_limit/check`）与探针死模型不进自动选档。
- **搭子 denied 按账号累计**（会员号加入后重新露出）+ 403 `model_access_denied` 归模型级。
- **前端系统性巡检 6 批**（68 文件、+4200/-503）：Qoder 锁池/登录弹窗轮询/假空态/
  竞态/可访问性、配置安全/区域过滤/契约、会话/角色/时间口径与假成功、锁死/竞态/
  假空态、dev:mock 假数据补齐、错误面/空态/竞态/写操作防重入 + viewer 权限。
- **工程护栏**：`.github/workflows/ci.yml`（UTC + Asia/Shanghai 双时区回归）、
  `run-all` 纳入顶层测试、9084 对齐。

### Fixed

- **搭子签到 410105「您当前版本无法参加此活动」**（#30）：web 头 POST
  `/api/dumate/points/loginBonus` 被版本资格闸门拦；改带整套桌面形状头
  （Client-Type + `dumate-version` + 桌面 UA + X-Requested-With + csrftoken +
  Device-Id，单变量任一头不够）后签到成功（+500 分）。只读端点保持 web 头；
  新增 `test/probe-dumate-checkin-30.js` 与 4 项离线单测。
- **Node 22 CI 测试兼容**：`web-pool-resilience.test.js` 测试 helper 的 timer
  不再 `unref`，修 Node 22 test runner 下 5 个流式用例 `cancelledByParent`。

### Changed

- 默认形态等细节见 `docs/LANDING-2026-12-17.md`。


## [2.3.0] - 2026-12-16

> 自 2.2.0 起 24 个提交：搭子模型目录接入云端同步、用量页 TTFB/图片观测按模型与
> 账号开列、会话键补齐主力通道并新增按会话分组视图、千问模型倍率列与拉表失败上报、
> 前端顶栏响应式整合与开发态假数据模式，以及测试数据隔离修复。

### Added

- **搭子模型目录接入云端**（`GET /gateway/apis/v1/models`）：新增
  `src/dumate-models.js`，网页凭据直打云端目录并在管理端刷新时同步写快照
  （`source=server`）；降级顺序变为 云端目录 → 桌面配置 → 本地快照 → 包内默认，
  失败不覆盖旧快照。真机 raw 45 → 过滤后 22，网关零重启经 mtime 读到新目录。
- **用量页 TTFB 与图片观测开列**：`usage.js` 的 `bucket()` 加精确分位（最近秩）
  + 图片计数分列（`image_compressed` / `image_cached` 不混）+ 新增 `by_account`
  维度；用量页「按模型」补首字/图片两列、新增「按账号」卡，CSV 导出同步。
- **按会话分组视图**：`GET /reqlogs/sessions` 按 `session_key` 收成一行
  （轮次/失败/换号/跨度）；空键整体排除并如实给 coverage；分组页点行跳到
  「网关请求」并带 `session=` 筛选（服务端筛，可一键取消）。
  请求日志新增 `session=` 筛选参数。
- **开发态假数据模式**（`cd web && npm run dev:mock`）：axios 适配器层拦截，
  覆盖登录/仪表盘/请求日志/积分记录/操作流水；未覆盖接口返 501 并记
  `__mockMisses`，不会漏到真实 9081。
- **千问模型主表「倍率」列 + 表头排序**（与 Qoder 活动模型迁移同批合并）。
- **搭子模型清单 33 条 + 真实积分倍率排序 + 仪表盘临期表统一**。
- **顶栏布局整合**：>1366px 单行 58px 不变量、窄屏两行、页名按容器宽度让位；
  ≤768px 导航走浮层；触屏按钮命中区 ≥44px。

### Fixed

- **会话键补齐搭子路径**：实测搭子路径（占日志七成）从不落 `session_key`，
  新增 `noteSessionKey` 在四个协议入口转发点各调一次；键走 `sessionKeyOf`
  同一函数，跨协议同键（同一段对话经 OpenAI/Responses/Anthropic/Google 得到
  同一个 `m:…` 键）。
- **会话换号计数按相邻变化**：`switches` 从「不同账号数 − 1」改为按时间正序
  数相邻轮次的账号变化（A→B→A = 2 次）；任一轮缺账号归因时置 `null`
  （显示「—」，不报低估值）；同毫秒用迭代序号做 tie-breaker。
- **测试数据隔离**：4 个 verify 脚本把 `DUMATE_ADMIN_DATA` 钉在仓库 `data/`，
  每跑一次回归就往真实 `data/requests.jsonl` 追加假行（累计 1718 条污染）；
  已改用 `tmpDir()`，新增静态防回归 `test/unit/test-data-isolation.test.js`。
- **model-info 合并**：保留 develop 的 `force` 透传 + main 的千问拉表失败
  原因上报（`modelListError`），两处冲突按语义合并。
- **千问模型目录拉取失败如实上报**（`error` 字段 + 模型信息卡横幅）。
- **搭子积分查询空响应与明细页竞态**（#26）。
- **前端**：viewer 深链空白与 WorkBuddy 账本 200+ok:false 渲染崩溃；
  仪表盘到期表自由文本标签封顶省略；手机宽度主题按钮命中宽 29px → 44px；
  移动端浮层焦点进不了菜单（打开方向 `visibility` 不走过渡）。

### Changed

- GitHub Actions 升级到 Node 24 运行时（v4 → v7）。

## [2.2.0] - 2026-12-06

> 自 2.1.0 起 8 个提交：前端两批系统性续轮（13 轮自驱 + 续轮 14-18）、搭子 growth-plan
> 网关裸 403 自动换域、两处管理端/前端修复，以及仓库瘦身与文档拆分。

### Added

- **前端自驱改进 13 轮**（全部限定前端，后端/接口/构建配置零改动）：三档断点响应式修复、
  7 个共享组件（CredentialSummary/StatCard/EmptyState/StatusTag/TokenExpiryTag/LastErrorCell/ErrorBanner）、
  耗时操作在途锁与竞态序号守卫、`--lab-*` token 体系统一、AntD 按需注册（首屏 −360kB）、
  ECharts 移出首屏（−572kB）、117 处 `aria-label` 与 ≥44px 触屏命中区、
  行密度切换/CSV 导出/数值列排序/长文本截断。
- **前端续轮 14-18**：浅色主题选中态与焦点环、移动端导航浮层与软键盘弹窗、
  首次引导与危险操作确认、图标一致性、表格密度 padding 与日期/CSV 共享设施。

### Fixed

- **搭子 growth-plan 网关裸 403 自动换域重试**（#19）：生产域返回 `403 {"error":"forbidden"}`
  （无 code/message）时自动换 `dumate.baidu.com` 重试一次；业务 403/401/5xx/网络错误不换。
  换域后 Referer/Origin 跟随实际候选域、POST 保留 body；`web-pool` 把 `dumate.baidu.com`
  纳入生产域。附离线验证 17 项（`test/verify-dumate-web-host-fallback.js`）。
- **手动添加搭子账号校验失败不再跳登录页**（#18）：verify 接口对无效 Cookie 改回 400，
  401 只保留给管理端会话失效；前端拦截器只在 `{error:'unauthorized'}` 时跳登录。
- **国际版选中态浅色主题对比度**：`--lab-intl-on` 浅色由 `#c084fc` 改为 `#7e22ce`
  （2.04:1 → 5.38:1），深色块覆盖回 `#c084fc`。

### Changed

- **内部调研/过程文档不再入库**：`.gitignore` 忽略 `FRONTEND_STATE` / `CODE_REVIEW` /
  `QODER_HANDOFF` / `CHANGES-*` 与 docs 下调研/计划/清单类文档（本地文件保留）。
- **CLAUDE.md 瘦身**：环境变量全表拆到 [`docs/ENV-VARS.md`](docs/ENV-VARS.md)、
  离线验证脚本索引拆到 [`docs/TEST-INDEX.md`](docs/TEST-INDEX.md)。

## [2.1.0] - 2026-12-02

> 自 2.0.0 起 85 个提交：全平台运行、WorkBuddy 通道大幅补全、管理端十四个落地批次、
> 前端一轮系统性打磨，以及**发行包**（本版起 Release 附 `dumate2api-v<版本>.zip`）。

### Added

- **发行包**：`pnpm release:package`（`scripts/package-release.js`，零依赖）产出
  `release/dumate2api-v<版本>.zip` + `.sha256`——内含 `src/`、已构建的 `web/dist/`、
  启动脚本、`docs/` 与唯一运行期依赖 `playwright-core`，解压即跑（只需 Node 18+）。
  推送 `v*` tag 时 `.github/workflows/release.yml` 自动构建、跑全量离线回归并创建 Release。
  - `src/admin/logarchive.js` 的 `buildZip` 补 POSIX 可执行位（`mode` 可选字段），
    保证 `start.sh` 解压后仍带 `+x`；日志导出路径行为不变（新增单测锁定）。
- **macOS / Linux 全平台运行**（`feat(platform)`）：网关与四条直连通道纯 Node 可用，
  仓库带 `start.sh` / `stop.sh` / `restart.sh`；管理端登录器在 WSL 下走 CDP 桥接，
  用 Windows 宿主 Edge 完成搭子账号自动登录。
- **WorkBuddy 通道补全**：音频 TTS + ASR 双端点、agenttool 搜索/抓取 + embeddings、
  6004 模型额度窗口探针、打卡候选模型序列（免费优先 + 预算 + 退避）、
  模型规则按账号 deny/allow、成长任务补领、GitHub 融合批批次二~七。
- **管理端十四个落地批次**：备份分区表（导出/预览/导入）、账号回收站（30 天可恢复）、
  存储管理、运行日志三频道内存环 + 每日 JSONL 归档 + ZIP 导出、用量页 CSV/Top10 +
  积分账单预热缓存、账号卡临期角标、`channels.def.json` 通道能力声明单一事实、
  余额趋势视图、侧栏平铺与五组页面合并为 tab、余额趋势观测闭环 + 全通道额度行跳转。
- **Qoder**：HungerG 活动模型（`hmodel` key 实锤、双区提供、免费窗口治理）、
  GitHub Qoder 融合批 + 四通道凭证退场口径。
- **千问**：融合 GitHub 调研与 MaaS 直连链路。
- **跨通道账号导入 / 导出**（`account-transfer`）。
- **长度截断无缝续写**（`feat(pool)`）：`finish_reason=length` 且纯文本时同账号补发，
  帧接进同一条 SSE（`DUMATE_CONTINUE_RETRY` / `DUMATE_CONTINUE_MAX`）。
- **前端系统性打磨**：`LabSelect` 全站可访问控件名、表格 `scope="col"`、
  开关/数值框 `aria-label`、请求日志内层 tab 进 URL、积分页三张账号表数值列排序、
  长表粘性表头、`manualChunks` 拆分（入口块 1.6MB → 业务改动只重下小块）、
  余额趋势视图、图搜裂图降级、标签页标题跟随路由。

### Fixed

- **前端一轮巡检**（数十项）：LabSelect 事件丢失、空态说谎、竞态覆盖、
  窄屏溢出、切通道后图表空白（echarts 实例失联）、写操作静默失败、
  浅色主题对比度、深色状态色重映射、请求日志长端点撑高行高等。
- **WorkBuddy**：月度刷新池不再算临期作废包，FEFO 同时过滤已用完包。
- **搭子**：桌面链路使用发现端口转发（issue #8）。
- **测试**：`verify-channel.js` 在干净检出（CI）下自动播种合成数据——
  原先依赖本机 `data/requests.jsonl`，空集会让断言必挂；
  修两个跨日/过期导致的时间依赖失败；`windowprobe` 测试墙钟改相对时刻。

### Changed

- 搭子「手动粘贴 cookie」的引导文案改准：原先写「全选复制所有 cookie」——
  DevTools 的 Cookie 表格不支持多选，且 `BDUSS` 是 HttpOnly 拿不到。
  改为「Network 面板找 Request Headers 的 Cookie 行」。

## [2.0.0] - 2026-11-23

> 破坏性版本：端口统一为 9080/9081、`stable/` 快照机制退役。
> 升级前请确认启动脚本、托盘快捷方式与任何写死 9082/9083 的客户端配置已更新。

### Added

- **Docker 部署**：新增 `Dockerfile`（两阶段构建：pnpm 前端构建 → `node:22-alpine` 运行时）、
  `docker-compose.yml`、`docker/entrypoint.sh`、`.dockerignore`。
  - 单容器双进程（网关 + 管理端）——管理端查网关状态硬编码 `127.0.0.1`，拆成两个容器读不到网关。
  - 运行时只装 `playwright-core`：管理端启动链顶层 require 它（`admin/routes/accounts.js` →
    `login-browser.js`），缺了管理端起不来；它不下载 Chromium，容器内可正常安装。
  - 端口默认只绑宿主回环；数据落在 named volume `dumate2api-data`；`TZ=Asia/Shanghai`（签到排程按北京时间）。
  - 容器内不可用：Windows 桌面后端链路、搭子「浏览器登录」抓 cookie（改用粘贴 cookie）。
- **README**：新增「Docker 部署」章节；补全 WorkBuddy 第五通道的描述（双区域账号池、
  浏览器授权登录、签到仅国内版、风控连坐、国内 CLI 不实时扣套餐）。

### Changed

- **端口统一（破坏性）**：取消「稳定 9080 / 开发 9082」双轨，全仓库只剩一套默认值——
  网关 `9080` / 管理端 `9081`。`npm start`、`npm run admin`、`start.bat`、`start-dev.bat`
  与托盘启动器全部指向同一套端口与同一份 `src/`。
  - `start-dev.bat` 不再设 `DUMATE2API_PORT=9082` / `DUMATE_ADMIN_PORT=9083` /
    `DUMATE_ADMIN_GATEWAY_PORT=9082`；管理端默认即读 9080，无需任何 env。
  - 托盘启动器 `launcher/dumate2api-tray.ps1` 同步端口，并移除整套「启动/停止 9080 稳定版」按钮与函数。
  - 并行跑第二个实例时仍可用 `DUMATE2API_PORT` / `DUMATE_ADMIN_PORT` / `DUMATE_ADMIN_GATEWAY_PORT` 显式错开。

### Removed

- **`stable/` 冻结快照退役（破坏性）**：删除 `stable/`（106 文件）——它已落后主目录 133 个文件、
  且不含管理端，无法独立成一套服务。同步删除 `scripts/snapshot-closure.js` 与
  `docs/STABLE-SNAPSHOT.md`，发布流程随之取消。
  - `src/service-identity.js` 的 `-stable` 后缀判定保留（恒为 false，不破坏旧调用点），
    注释标注为历史遗留；`DUMATE_ROLE` 仍可显式指定任意 role。
  - 历史归档文档（`LANDING-ARCHIVE`、`GITHUB-*`、`FUSION-*` 等）保留原文，仅两份活指导文档
    （`LANDING-2026-11-16.md`、`DEV-CHECKLIST-2026-11-04.md`）加了退役横幅。

### Fixed

- `src/keepalive.js`：`require('../channel-pool')` 从 `src/` 出发会指向仓库根（路径错误），改为 `'./channel-pool'`。
- `test/integration.test.js`：桩补 `hasFunctionTools`，修复「播报即收尾」接线后该用例的 `TypeError`。
- `test/pool.test.js`：轮询用例显式钉住 `pickMode: 'rr'` 与 `pickGapMs: 0`，避免默认加权抽签与
  防撞号窗口让断言只在随机碰巧时通过。

## [1.1.0] - 2026-11（历史）

五通道（搭子 / 千问办公 / TRAE Work / Qoder / WorkBuddy）+ 三协议网关，逐批落地记录见
[docs/LANDING-ARCHIVE-2026-11.md](docs/LANDING-ARCHIVE-2026-11.md)。

[Unreleased]: https://github.com/wearetheone777/dumate2api/compare/v2.5.9...HEAD
[2.5.9]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.9
[2.5.8]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.8
[2.5.7]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.7
[2.5.6]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.6
[2.5.5]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.5
[2.5.4]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.4
[2.5.3]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.3
[2.5.2]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.2
[2.5.1]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.1
[2.5.0]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.5.0
[2.4.0]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.4.0
[2.3.0]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.3.0
[2.2.0]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.2.0
[2.1.0]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.1.0
[2.0.0]: https://github.com/wearetheone777/dumate2api/releases/tag/v2.0.0
