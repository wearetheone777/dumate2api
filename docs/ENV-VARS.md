# 环境变量全表

> 从 `CLAUDE.md` 的「环境变量」节**逐字搬入**（按通道分节，节内保持原表顺序），
> 搬动时只修了 1 处名实不符（见「搬入时修正的一处」）。CLAUDE.md 只留「误用会把行为说反」
> 或**别的规则要引用**的那几条，完整清单与每项默认值以本文件为准。
>
> **通用读法**：优先级普遍是**管理端面板 > 环境变量 > 代码默认**——风控类参数集中在
> 「通道风控」页，解析单一实现 `src/throttle.js`，面板值现读、改了不用重启。
> 三个例外：`DUMATE_POOL_CREDIT_FLOOR` 在 `createPool` 时定死（**改它必须重启网关**）；
> `DUMATE_TRAEWORK_LOGIN_PORT` 改了要重启管理端（`auth_callback_url` 跟着变）；
> `*_HOLD_CAP` 一族**刻意不进面板**（判据阈值不是节奏参数，上台只会被误调）。

## 动态拼出来的变量名族（按全名 grep 代码搜不到）

| 形状 | 拼接处 | 说明 |
|---|---|---|
| `DUMATE_<CHANNEL>_REPAIR_RETRY` / `DUMATE_<CHANNEL>_HOLD_CAP` | `src/repair.js` 的 `envCaps(prefix)` | **只有直连四通道**各一套（prefix = `TRAEWORK`/`QWENWORK`/`QODER`/`WORKBUDDY`），互不影响。`REPAIR_RETRY` 可被面板覆盖（`knob(prefix,'retryMax')`），`HOLD_CAP` 只在 env。搭子（`DUMATE_DUMATE_REPAIR_RETRY`）**刻意不存在**——它的链路里没有播报修复，见「搭子」节 |
| `DUMATE_<CHANNEL>_INFLIGHT_MAX` / `DUMATE_<CHANNEL>_MIN_INTERVAL_MS` | `src/throttle.js` 的 `envNameOf()` → `src/channel-pool.js`（直连四通道）/ `src/web-pool.js`（搭子） | 五通道各一套（含 `DUMATE_DUMATE_*` 双前缀）。面板「通道风控」优先于 env，两边都现读 |
| `DUMATE_<CHANNEL>_FEFO_DAYS` | `src/expiring.js` 的 `windowDays(channel)` | 临期窗口（天），默认 `dumate 30 / traework 7 / qwenwork 30 / workbuddy 7`，`0` 关闭。**env 每次现读**——Qoder read-idle 当年在模块加载时读死 env 的教训，这里不重犯 |
| `DUMATE_<CHANNEL>_PICK_STRATEGY` | `src/channel-pool.js` | 选号策略；认 `least-inflight`/`least_inflight`/`lifo` 三种写法，其余按未设。面板 `concurrency.pickStrategy` 优先 |
| `DUMATE_WORKBUDDY_RESTRICTION_*` 等九项 | `src/workbuddy/runtime.js` | 多数同时有运行期配置落盘 `data/workbuddy-runtime.json`，面板优先于 env |

> **数值容错（P7-C）**：`src/env-num.js` 的 `intEnv` 管住 `DUMATE_MAX_BODY_MB`、`DUMATE_MAX_UPSTREAM_MB`、`DUMATE_MIN_MAX_TOKENS`、`DUMATE_MAX_MAX_TOKENS`、`DUMATE_UPSTREAM_TIMEOUT_MS`、`DUMATE_LAG_WARN_MS`——未设/空串/非整数/越界一律回落默认值，不再变成 NaN 让上限或钳制静默失效；`DUMATE_BODY_DRAIN_MS` 的排空语义不变，另外 413 响应前最多等 100ms 让在途请求体排空（`body-limit.waitForBodyEnd`，避免 RST 吞 413）。

## 网关与平台（跨通道）

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE2API_PORT` / `DUMATE2API_HOST` | `9080` / `127.0.0.1` | 网关监听 |
| `DUMATE_REQUIRE_KEY` | 已废除 | **鉴权已强制**（2026-11-01），无 key 的模型请求一律 401；设 `0` 不再改变行为，仅启动日志告警 |
| `DUMATE_ADMIN_PORT` / `DUMATE_ADMIN_HOST` | `9081` / `127.0.0.1` | 管理端监听 |
| `DUMATE_ADMIN_DATA` | `<repo>/data` | 覆盖数据目录（管理端与网关必须一致） |
| `DUMATE_CREDS_KEY_FILE` | `<DUMATE_ADMIN_DATA>/.creds.key` | 账号文件落盘加密（P56）的本机密钥文件路径（32 字节、0600，首次加密写时生成）。**密钥与账号文件必须一起备份/恢复**；换了路径但要读旧密文时，旧密钥文件仍在原处。只认路径，不给则不读这个变量 |
| `DUMATE_MIN_MAX_TOKENS` / `DUMATE_MAX_MAX_TOKENS` | `65536` / `131072` | 输出预算钳制区间（`0` 关闭下限策略） |
| `DUMATE_AUTOSTART` | `auto` | `auto`=无实例才拉起 / `always`=总是自己拉起 / `off`=只用已有实例 |
| `DUMATE_UPSTREAM_PORT` | `8980` | 自建后端端口 |
| `DUMATE_INSTALL_DIR` | DuMate 默认安装路径 | 安装目录不在默认位置时设置 |
| `DUMATE_UPSTREAM_TIMEOUT_MS` | `600000` | 上游请求超时 |
| `DUMATE_UPSTREAM_LOG` / `DUMATE_DEBUG` | - | 设为 `1` 输出后端日志 / 发现过程调试信息 |
| `DUMATE_ADMIN_GATEWAY_PORT` | `9080` | **管理端去读哪个网关的状态**。端口已统一，默认即对；并行跑第二个实例时才需要错开 |
| `DUMATE_BROWSER_PATH` | 自动探测 Edge/Chrome | 登录器找不到浏览器时手动指定 |
| WorkBuddy 融合批（2026-11-08）九项 | 见文档 | 连坐四参数（`DUMATE_WORKBUDDY_RESTRICTION_*` / `_RESTRICTED_ROTATE_MAX`，**运行期配置**`data/workbuddy-runtime.json`）、取证（`DUMATE_WORKBUDDY_DUMP_11_128` = `1` 摘要 / `full` 原文、`_DUMP_CODES`）、护栏快照（`_CREDITS_TTL_MS` / `_CREDITS_SNAPSHOT_FILE`）、签到排程（`_CHECKIN_HOUR` / `_MINUTE`）——**逐项口径见 `docs/CHANNEL-WORKBUDDY.md` 第 11 条** |
| `DUMATE_BODY_DRAIN_MS` | `5000` | 请求体超限后「先回 413」的排空时限（ms），到期 destroy。`0` = 立即断开。原实现读完才回，大包上传中的 RST 会把 413 吞成「连接被重置」 |
| `DUMATE_INFO_KEEPALIVE_MS` | `5000` | 首帧前零字节时的 1xx（`102 Processing`）保活间隔（ms，下限取 10）。只发过渡响应、不提交最终状态码，所以零字节收尾照样能回 4xx/5xx；流式（SSE）客户端默认就能吃。直连 Google 用 `DUMATE_GOOGLE_KEEPALIVE_MS` |
| `DUMATE_INFO_KEEPALIVE_GRACE_MS` | `3000` | **非流式**长等待的延迟启动窗口（ms）：窗口内返回的请求一个 1xx 都不发，只有真慢的才收到 102；显式 `0` = 不延迟（退回流式口径）。见 `src/sse-write.js` 的 `startDeferredInfoKeepalive` |
| `DUMATE_INFO_KEEPALIVE_NONSTREAM` | 未设（关闭） | 非流式 1xx 保活的整段开关：**只有显式 `1` / `on` / `true` / `yes` 才发**（大小写与首尾空白不敏感）；未设置、空值、`0`/`off`/`false`/`no` 及其它任何非法值一律不发（fail-safe，写错值不会反而打开）。默认关的原因：2026-12-25 真实客户端实测 python 的 `http.client` → `urllib3` → `requests` 栈会把 102 当最终响应，200~300ms 返回空正文；2026-12-27 owner 拍板默认改关（P38）。只作用于非流式，流式那份不受它管 |
| `DUMATE_GOOGLE_KEEPALIVE_MS` | `5000` | 直连 Google `:streamGenerateContent` 首帧前的 102 保活间隔（ms，下限取 10）：头发出前发 102，头发出后改发 `: ping`（此时 200 已定）。实际按 `max(5, ms/2)` 定时检查「距上次写入」是否超时 |
| `DUMATE_KEY_QUOTA` | 开 | 设 `0` 整体关闭 **Key 每日配额**闸门（`keys.daily_limit` 不再判额、计数器不再累加）。`GET /v1/usage` 会回 `quota.disabled: true` 且**不给 resets_at**——此刻 used 停在关机时刻，任何「还剩多少 / 零点重置」都是假话。`enabled()` 每次调用现读 `process.env`（不缓存），但变量本身要在进程启动前设好，故实践上等同于重启网关 |
| `DUMATE_POOL_CREDIT_FLOOR` | 未设（`0` 关闭） | pool 层**保留积分下限**：写进池的余额低于它时该账号不进候选（`floorBlockedFor`）。数据源是 `channel-pool.noteCredits`（WorkBuddy 由 `keepalive.persistSnapshots` 顺带写入）。**`createPool` 时定死，改它要重启网关**——`/api/admin/workbuddy/guard` 会回 `poolFloor` 报当前实际生效值，界面在两边不一致时标红提示。与 `guard.threshold` 不是一回事（那个是快照级选号过滤、有 6h TTL） |
| `DUMATE_PORT_PROBE` | 未设（开启） | 启动前端口占用检查（能连上即算占用，`/health` 不回话也算）。`0` 关闭——容器/编排里端口由外部占用时用 |
| `DUMATE_CONTINUE_RETRY` | 未设（开启） | 设 `0` 关闭搭子的**长度截断无缝续写**（批次二十三，`src/continue.js`）：网页凭证链路上 `finish_reason=length` 且纯文本时同账号补发续写、帧接进同一条 SSE；工具参数截断不续；续写失败降级放出已扣收尾帧（截断但完整收口） |
| `DUMATE_CONTINUE_MAX` | `3` | 续写的最大追加段数（每段都是完整的一轮上游调用，撞各自的单次输出上限）。`0` = 关闭续写 |
| `DUMATE_THROTTLE_MAX_MS` | `600000` | 排队/限流冷却的**上限**（ms，千问与 Qoder 共用）。上游按自己的队列长度给 `waitTime`（实测 7015 秒），照单全收会把账号锁近两小时；封顶后最多等这么久再探一次。**管理端「通道风控」页可热改覆盖**（面板 > env > 默认，解析单一实现 `src/throttle.js`），改完不需要重启任何进程 |
| `DUMATE_IMAGE_MAX_MB` | 未设（不限） | **单张内联图片**上限（MB）。超限回 413 并指认「第几张、多大、上限多少」，默认不限（没有实测依据的阈值只会挡住能用的场景）。管理端「通道风控」页可覆盖（面板按字节存，优先级 面板 > env > 不限），解析在 `src/image-budget.js` |
| `DUMATE_IMAGE_MAX_TOTAL_MB` | 未设（不限） | **单请求内联图片合计**上限（MB）。与单张上限是两回事：多张小图加起来照样能把请求体撑到 32MB 的 `DUMATE_MAX_BODY_MB` 线上 |
| `DUMATE_IMAGE_MAX_EDGE` | 未设（不缩） | **长边像素**上限。设了才会压缩：超限的内联 **PNG** 就地缩到这个长边并重编码（`src/png.js`，纯 JS + 内置 zlib）。**JPEG 不缩**（要 huffman 解码，另开一批）。管理端「通道风控」页可覆盖 |
| `DUMATE_IMAGE_CACHE_MB` | `32` | 图片压缩结果的缓存上限（MB，`0` = 关缓存）。键是**原图指纹**，会话每轮重发同一张图时直接复用——实测同一张 1.3MB 截图：首次 264ms（含缩放+重编码），命中后 11ms |
| `DUMATE_LAG_MONITOR` | 未设（开启） | 设 `0` 关闭事件循环卡顿监控（`startLagMonitor`）。开启时同步代码卡顿超阈值会打日志 |
| `DUMATE_LAG_WARN_MS` | `2000` | 卡顿监控的告警阈值（ms）。低于此值的 GC 停顿与大请求编码不报 |
| `DUMATE_UPSTREAM_CWD` | DuMate 安装根 | 拉起 `dumate-main-server.exe` 时的工作目录。后端读相对路径配置时用得上 |
| `DUMATE_ADMIN_SECURE_COOKIE` | 未设（不置 Secure） | 设 `1` 才给会话 cookie 加 Secure（本地 http 下会被浏览器丢弃） |
| `DUMATE_DESENSITIZE` | 未设（关闭） | 设 `1` 开启系统提示词合规词零宽空格脱敏（词表 `data/desensitize-words.txt`，见 prompt-guard.js） |
| `DUMATE_TOOL_OUTPUT_CAP` | 未设（关闭） | 历史 role:'tool' 输出超过此字符数截断并标注原始长度（0/未设关闭） |
| `DUMATE_ALERTS_SCHEDULE_MINUTES` | `0`（关闭） | 运维告警后台规则评估间隔；`0` 只在管理端手动评估时跑。推送仍受 `/keepalive/notify` 的 webhook 配置控制 |
| `DUMATE_METRICS_TOKEN` | 未设 | 设了才要求 `/api/admin/metrics` 带 `Bearer <token>`；未设时沿用管理端会话鉴权 |
| `DUMATE_METRICS_WINDOW_MS` | `86400000` | `/metrics` 默认回看窗口（ms）；端点 `?hours=` 可单次覆盖 |

## 搭子（DuMate）

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE_WEB_GATEWAY_PORT` / `_HOST` | `9084` / `127.0.0.1` | 多账号网关（网页凭证）监听 |
| `DUMATE_TASK_POLL_MINUTES` | `30` | 任务自动轮询间隔（`0` 关闭）；**低于 5 分钟会被拒绝**——过密轮询无收益只有封号风险 |
| `DUMATE_AUTO_CHECKIN_HOUR` / `_MINUTE` | `9` / `17` | 每日自动签到时刻（**两个都要**，只设 HOUR 不生效） |
| `DUMATE_DUMATE_SOURCE` | 未设（`web`） | 搭子凭证来源。未设 = **只用网页凭证**（桌面链路不参与，跳过启动那次约 3 秒的探测；池子不可用时路由层直接拒绝并说明原因，不静默退回桌面链路）。设 `auto`（别名 `desktop`）= 桌面优先、不可用时回落网页池。**无法识别的值按 `web` 处理并在启动日志告警** |
| `DUMATE_WEB_FALLBACK` | 未设（开启） | 设 `0` 关闭「桌面凭证不可用时回落到网页池」（见 `docs/CREDENTIALS-ACCOUNTS.md`）。关闭后桌面凭证失效即请求全失败 |
| `DUMATE_POINTS_METER` | 未设（开启） | 设 `0` 关闭搭子的余额游标采集（`points-cursor.js`）。关闭后请求日志不再有逐条消耗 |
| `DUMATE_WEB_BASE` | `https://www.dumate.cn` | 搭子网页端基址。只在需要指向测试环境时改。**生产域下 `src/dumate-web.js` 遇到网关层裸 403 `{"error":"forbidden"}`（如 growth-plan 的 tasks/draw）会自动换 `dumate.baidu.com` 重试一次**（issue #19）；自建/测试 base 不追加生产域 |
| `DUMATE_WEB_TIMEOUT` | `20000` | 搭子网页接口超时（ms）。**注意前端 axios 是 30s**，改大这里会让整页请求先超时 |
| `DUMATE_PC_BASE` | `https://console.bce.baidu.com` | 搭子 **PC/客户端端**签到基址（2026-12-29 P45 双端签到）。PC 端与网页端是彼此独立的签到端，同一份账号 cookie 里带 `bce-sessionid` 即可签；只在需要指向测试环境时改。**PC 端请求走绝对 URL，不参与 `DUMATE_WEB_BASE` 的换域回落** |
| `DUMATE_GATEWAY_HOST` | `dumate-svc.baidu.com` | 网页凭证换模型 token 的目标主机。上游换域名时改这里 |
| `DUMATE_EXPOSE_CATALOG` | 未设（开启） | 设 `0` 关闭「/v1/models 追加桌面端模型清单条目」（回到只列 exposed 三条）。只在 `DUMATE_SOURCE=web` 云端链路生效 |
| `DUMATE_OPENCODE_CONFIG` | 自动探测 | 钉死桌面客户端 `opencode.json` 绝对路径（桌面链路模型清单；网页凭据同步优先走云端 `/gateway/apis/v1/models`） |
| `DUMATE_DUMATE_MODELS_CACHE_MS` | `60000` | 网页凭据拉取云端模型目录的缓存时长；管理端「刷新」会 `force` 跳过 |
| `DUMATE_DUMATE_MODELS_BUDGET_MS` | `20000` | 网页凭据刷新云端目录的**总时间预算**（整池账号挨个试的上限）；超预算即返回错误、走本地降级，避免账号多/网络慢时刷新被拖住 |
| `DUMATE_DUMATE_CAPS_FILE` | 未设 | 搭子按模型 max_tokens 上限学习表的落盘路径覆盖（测试用） |
| `DUMATE_DUMATE_STREAM_IDLE_MS` | `90000` | 流式正文空闲看门狗（ms）：上游回 200 SSE 后只发 `: keepalive`/空 `data:` 行不算正文，超时按 504 `sse_idle_timeout` 收尾（错误体/错误帧由上层发）；`0` 关闭。单次调用可用 `opts.streamIdleMs` 覆盖（测试用） |
| `DUMATE_SOFT_429_TOLERANCE` | `1` | **上游 429 的容忍次数**（P34，`src/soft-429.js`）：连续前 N 次 429 不冷却，第 N+1 次起才进入指数退避。`0` = 严格模式（首次即冷却）。每次 429 现读；非法值回落默认 |
| `DUMATE_SOFT_429_BASE_MS` | `30000` | 429 指数退避**基数**（ms）：不带 Retry-After 时 `clamp(base·2^(连续次数-1), base, max)`。**面板「软冷却基数（毫秒）」`softCooldownMs` > 0 时优先于本变量**（同一条优先级：面板 > env > 默认；它同时管直连通道的旧口径基数） |
| `DUMATE_SOFT_429_RA_MIN_MS` | `10000` | 上游 Retry-After 的**下限**（ms）：上游说 1s 也不立刻回打 |
| `DUMATE_SOFT_429_MAX_MS` | `300000`（5min） | 429 单次冷却**上限**（ms，指数与 Retry-After 共用）。上游 `guard-retry-after-ms` 实测可给 1h~14h——那是上游队列估算，照单全收会把账号钉死半天，所以仍封顶 |
| `DUMATE_SOFT_429_JITTER` | `0.1` | 冷却抖动上限（比例，0~1）：`delay × (1 + rand×jitter)`，**只加不减**（防多账号同拍重试） |
| `DUMATE_SOFT_429_OK_RESET` | `3` | 连续成功多少次才把「连续 429 计数」清零（单次成功不清，避免退避被偶然成功反复重置） |
| `DUMATE_DUMATE_RATE_MAX_MS` | `7200000`（2h） | 显式限流头 `guard-retry-after-ms` → 池软冷却的**封顶**（上游实测可给 1h~14h；默认沿用 `pool.js` 的 2h 封顶，设更大值才放行更久冷却）。**自 P34 起不再封顶搭子 429 的 RA**——搭子走 `DUMATE_SOFT_429_MAX_MS`（默认 300s）；本变量仍作用于直连四通道的显式时长冷却。`pool.js` 单例创建时读取，**改它需重启网关**；非法/0 回默认 |
| `DUMATE_IMAGE_INLINE` | 未设（开启） | 设 `0` 关闭远程 http(s) 图片内联（P0-4）：转发前把 `image_url` / `input_image` 外链下载为 data URI，失败保留原 URL 交上游报错。仅 `needsModelMap`（搭子）路径 |
| `DUMATE_IMAGE_INLINE_MAX_MB` | `10` | 单张远程图片下载上限（MB），超 `Content-Length` 或流式累计超限即放弃内联 |
| `DUMATE_IMAGE_INLINE_TIMEOUT_MS` | `15000` | 单张远程图片下载超时（ms），重定向每一跳各自计时 |
| `DUMATE_IMAGE_INLINE_MAX_IMAGES` | `20` | 单请求最多尝试内联的远程图片数，其余计入 `skipped` 保留原 URL |
| `DUMATE_IMAGE_INLINE_ALLOW_PRIVATE` | 未设（拒绝） | 设 `1` 才允许内联私网/环回/链路本地/云元数据地址（含 DNS 解析结果）；默认拒绝防 SSRF，自建图床/测试才开 |
| `DUMATE_CLIENT_SHAPE` | `official`（2026-12-17 探针后切换） | 搭子出站聊天头形状：`official`（默认：官方聊天 UA + 每账号 `bceAccountId` + 虚拟设备头 `X-Dumate-Device-Id` + 每次尝试新 `X-Dumate-Request-Id`/`Traceparent` + `Baggage` + `X-Dumate-Session-Id`）或 `web`（旧形状：`X-Dumate-Client-Type: web` + `X-Dumate-Account-Id: global`，出问题时一键退回）。真机 A/B：两账号 `model-text` 都 200；`ernie-v55-flash-preview`/`doubao-seed-2-1-lite` 在 `official` 下 200（`web` 下 400 required headers invalid），`minimax-m4`/`glm-54` 从 400 变 403 model_access_denied。每次调用现读；设备 ID 落 `web-accounts.json` 的 `deviceId` 字段（虚拟来源） |
| `DUMATE_DEVICE_ID` | 未设 | 搭子 `X-Dumate-Device-Id` 的**显式真实设备 ID**（P51 / G6）。**整机共享：所有账号发同一个值**，不按账号生成、不写 `web-accounts.json`；未设/非法则落到下一来源。同一值也用于签到/双端签到的桌面形状头与管理端参考图 BOS 会话票据。优先级：本变量 > `DUMATE_DEVICE_ID_FILE` > 现有每账号虚拟设备。每次调用现读 |
| `DUMATE_DEVICE_ID_FILE` | 未设（**不读任何文件**） | 桌面 `device_id.json` 路径（P51 / G6）；`auto`/`desktop`/`default`/`1`/`true`/`on` = 平台默认位置（`0`/`false`/`off`/`no` = 关，不当相对路径） `%APPDATA%\qianfan-desktop-app\qianfan_desk_xdg\data\sts\device_id.json`（WSL 下探测 `/mnt/c/Users/*` 唯一命中；`DUMATE_USER_DATA_DIR` 优先于 `APPDATA`，与 `dumate-catalog` 同口径）。内容认 `{"device_id":"..."}` / JSON 字符串 / 纯文本；**读失败/坏 JSON/无有效字段一律静默回退虚拟设备**。默认不读是刻意的——自动读会让装了客户端的机器在用户不知情时变成「多账号同一设备身份」（见 `docs/LANDING-2026-12-30-P51.md` §2） |
| `DUMATE_DESKTOP_VERSION` | `1.0.100` | 搭子 ASR `sessionToken` 请求的 `dumate-version` 头（桌面 console 形态；上游是否校验未实测） |
| `DUMATE_DUMATE_BODY_DEDUPE` | 未设（关闭） | 设 `1` 开启搭子出站请求体无损去重（`src/body-slim.js`）：只折叠相邻逐字节相同的普通消息/连续重复 system；`tool`/`function`/带 `tool_calls` 的 assistant 永远豁免。默认关（重复消息有时是用户有意为之） |
| `DUMATE_DUMATE_EXTRA_PARAMS` | 未设（关闭） | 设 `1/on/true/yes` 开启**搭子出站请求体的 `extra_parameters` 抬头**（G9，2026-12-30，`src/dumate-extra-params.js`）：在 body **顶层**加 `extra_parameters: { request_source, user_domain_id }`，值分别来自下面两个变量；**缺省不写该键**，两个都没配 = 什么都不加。只增这一个顶层键、与 body 里已有的同名对象合并（配置值优先）。仅 `needsModelMap`（搭子 chat）路径生效，直连四通道与 `qianfan/` 原生透传不受影响。**依据是开源实现（magpie-dumate-enterprise-neumate / magpie-dumate-plus），上游是否接受/需要该字段本仓未验证**（本轮零真实请求）；默认关＝行为逐字不变 |
| `DUMATE_DUMATE_REQUEST_SOURCE` | 未设 | `extra_parameters.request_source` 的值（G9）；只在 `DUMATE_DUMATE_EXTRA_PARAMS` 开启时读，空白/非字符串忽略 |
| `DUMATE_DUMATE_USER_DOMAIN_ID` | 未设 | `extra_parameters.user_domain_id` 的值（G9）；同上 |
| `DUMATE_DUMATE_AUTO_NO_THINKING` | 未设（关闭） | 设 `1/on/true/yes` 开启**自动路由模型默认关思考**（G11，2026-12-30，`src/dumate-auto-nothink.js`）：对**映射后**为 `model-text` / `dm-auto-model/*` 且 body 里没有 `reasoning_effort` / `thinking` / `enable_thinking` 的搭子请求，补 `thinking:{type:'disabled'}` + `enable_thinking:false`（与 `dumate-reasoning` 的 `none` 档逐字同口径，不写 reasoning_effort）。客户端显式给了档位、指定模型（如 `glm-5`）、非搭子通道一律不动。**默认关**：省积分/降延迟是开源观察，但会改变用户预期的思考行为、可能影响质量；L1/L2 后端（kimi-k3 / qwen3.8-max）是否认这组开关未验证 |
| `DUMATE_DUMATE_INFLIGHT_MAX` | `0`（= 池默认 4） | **搭子单号在途并发帽**（P1-1，消费点 `src/web-pool.js`）。上游暗改倍率时唯一可操作面是把消耗摊平、别让号被打爆（issue #32）；设 `1` = 单号串行。`0` 与未设同义（0 个在途名额是死锁）。面板「通道风控 → 搭子」优先于本变量 |
| `DUMATE_DUMATE_MIN_INTERVAL_MS` | `0`（关） | 搭子单号**最小发射间隔**（ms）。判据是「上次被选中发射」的时刻（`pool.js` 的 `last_pick_at`，不是请求结束），所以约束的是节奏不是时长。**只约束新会话首轮**：带 exclude 的故障转移/换号轮完全不看它（否则两个号会变成「没有可用账号」）；且全部候选都在间隔内时**放宽一次照常给号**——搭子号少，硬拦会把「慢点发」变成用户看得见的 503。面板优先于本变量 |
| （**没有** `DUMATE_DUMATE_REPAIR_RETRY`） | — | 不是遗漏：`retryMax` 喂的是 `src/repair.js` 的**播报修复重试**，而搭子链路（`web-pool.js` / `fallback-web.js`）里根本没有 repair 环节——已 grep 确认只有千问/TRAE/Qoder/WorkBuddy 四个 provider 在用。所以面板与 env 都不给这个旋钮（`throttle.KNOBS_BY_CHANNEL.dumate` 只有两条），设了也不读、写面板会被 strict 清洗拒绝。**将来若给搭子接上播报修复，再同时加旋钮 + 消费点 + 界面列**，别先留个空位 |
| `DUMATE_RATE_MONITOR_INTERVAL_DAYS` | `7` | 实测倍率自动重测周期（天，1-90）。**只在没保存过配置时生效**——管理端 PUT `/dumate-rate-monitor/config` 一旦保存就以落盘的 `data/dumate-rate-monitor.json` 为准。默认 7 的依据：#32 那次真机调价是「一次 +16.6%」量级，7 天足够早发现，又不至于让监控自己成为新的消耗源 |
| `DUMATE_RATE_MONITOR_HOUR` / `DUMATE_RATE_MONITOR_MINUTE` | `4` / `30` | 重测时点（本地时区，**两个都要设**，同 `DUMATE_AUTO_CHECKIN_*` 的规矩）。排程抖动只在 0~10%（上限 12h）之间**延后**、绝不提前——提前会让「刚保存配置」立刻撞上一次计费探针 |
| `DUMATE_RATE_MONITOR_DAILY_CAP` | `2` | **每账号每日探针次数上限**（1-20）。独立计数落 `data/dumate-rate-caps.json`，按**北京日界**归零（没复用 `task-caps` 的 KINDS——那套是给任务/抽奖的，混用会让两个语义互相踩）。成本账：出厂值下最坏约 17 次调用/月、<2 积分 |
| `DUMATE_RATE_MONITOR_MAX_PER_ROUND` | `4` | 单轮最多重测几个模型（1-20）。**与日上限相互作用**：模型数 > 账号数 × 日上限时一轮测不完，多出的记 `capped` 等下一轮——界面 `rationale` 里有这句，别只看到「一直触顶」 |
| `DUMATE_RATE_MONITOR_MODELS` | `qwen38-flash` | 默认待测清单（逗号分隔，取前 `MAX_PER_ROUND` 个）。只影响未保存配置时的默认值。探针走网页池，清单路由名直传并记在**真实后端**上（与 `dumate-rate-cache.json` 的键归一口径一致） |
| （**没有** `DUMATE_RATE_MONITOR=1` 这类强制开启项） | — | 不是遗漏：`enabled` 出厂 `false`，**唯一开启入口**是管理端 `PUT /api/admin/dumate-rate-monitor/config`（且落审计）。`DUMATE_BALANCE_REFRESH` 有 env 后门，但那条是纯读接口不花钱；本模块每跑一次都是真实计费请求，所以刻意不提供「用环境变量默默打开」的路径 |

## 千问办公

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE_QWENWORK_AUTOSTART` | `auto` | `auto`=启用千问通道 / `off`=关闭（进程内直连，不拉起外部服务） |
| `DUMATE_QWENWORK_USE_WASM` | 未设（本地签名） | 设 `1` 切回官方 wasm 签名（本地签名被上游拒时的退路；需要装千问办公客户端） |
| `DUMATE_QWENWORK_INSTALL` | 自动探测 | 千问办公安装根（**仅 wasm 模式用**；wasm 探测失败时手动指定） |
| `CB_QWENWORK_WASM` | 自动探测 | 直接指定 `qoder_auth_wasm_bg.wasm` 的完整路径（**仅 wasm 模式用**） |
| ~~`DUMATE_QWENWORK_DAILY_CREDITS`~~ | 已停用 | 千问每日免费额度的配置兜底。**2026-11-01 起上游不再发放每日额度**（实测 `daily_credits` 恒 0），整套「观测峰值 + 配置兜底推断上限」已删除，该变量不再被读取 |
| `DUMATE_QWENWORK_MIN_MAX_TOKENS` | `16384` | 千问输出预算下限（与搭子的 `DUMATE_MIN_MAX_TOKENS` 分开） |
| `DUMATE_QWENWORK_DEFAULT_MAX_TOKENS` | `131072` | 千问**默认**输出预算（客户端未给 `max_tokens` 时；搭子用 `DEFAULT_BUDGET=32768`，但会被 FLOOR 抬到 65536——**下限优先于默认值**）。取上游上限，见 `docs/CHANNEL-QWENWORK.md` |
| `DUMATE_QWENWORK_AGENT_DISCIPLINE` | 未设（注入） | 设 `0` 关闭「执行纪律」注入（见 `docs/CHANNEL-QWENWORK.md`） |
| `DUMATE_QWENWORK_CREDIT_CACHE_MS` | `30000` | 千问余额缓存时长，避免每次请求都打站点接口 |
| `DUMATE_QWENWORK_ACCOUNT` | 未设 | 千问指定用哪个账号（填账号 **id**）。优先级：**环境变量 > 账号文件里的 `preferred` 标记 > 池里第一个**。环境变量是临时覆盖（改启动参数不改文件），删号后「第一个」会变，所以只作兜底 |
| `DUMATE_QWENWORK_REPAIR_RETRY` / `DUMATE_QODER_REPAIR_RETRY` | `1` | 同上，千问与 Qoder 各一套（`src/repair.js` 的 `envCaps`）。互不影响。**可被管理端「通道风控」面板覆盖** |
| `DUMATE_QWENWORK_HOLD_CAP` / `DUMATE_QODER_HOLD_CAP` | `600` | 同上，千问与 Qoder 各一套 |
| `DUMATE_DUMATE_FEFO_DAYS` / `DUMATE_TRAEWORK_FEFO_DAYS` / `DUMATE_QWENWORK_FEFO_DAYS` / `DUMATE_WORKBUDDY_FEFO_DAYS` | `30` / `7` / `30` / `7` | 各通道的 FEFO 窗口（天），`0` 关闭。数据源是管理端刷新的临期快照 `data/expiring-snapshot.json`（`DUMATE_EXPIRING_SNAPSHOT_TTL_MS` 默认 6 小时陈旧退回普通轮询；`DUMATE_EXPIRING_SNAPSHOT_FILE` 改路径，测试用） |
| `DUMATE_QWENWORK_COSY_VERSION` | `1.1.71` | 千问的 cosy 版本（进 payload 与请求头，2026-10-31 对齐官方 1.4.0）。上游做版本门时可覆盖回退 |
| `DUMATE_QWENWORK_IDE_VERSION` / `_RELEASE_VERSION` / `_BUILD` | `1.4.0` / `1.4.0-26102705` / `26102705` | 千问客户端身份（进 `X-QwenWork-*` 头）。release 与 build **必须成对改**（build 由 release 派生） |
| `DUMATE_QWENWORK_OS_HEADERS` | 未设（发送） | 设 `0` 关闭 `X-QwenWork-*` 六个身份头（排障对照用） |
| `DUMATE_QWENWORK_MAAS` | 未设（关闭） | 设 `1` 启用千问 MaaS 直连备选链路。默认走应用链路；凭证不可用时如实回落。凭证顺序：**账号 OAuth token → `POST /api/desktop-sessions` 换 2 小时票（跨平台，2026-12-30 P60 P1-⑥）** → 旧 DPAPI 文件（Windows/WSL：`%USERPROFILE%\.qwenworkcn\engine-maas-key.dat` + `%APPDATA%\QwenWorkCN\Local State`）→ 应用链路。关闭时绝不碰凭证 |
| `DUMATE_QWENWORK_MAAS_MINT_ORIGIN` | `https://gateway.qwenwork.cn` | MaaS 换票 origin（`POST {origin}/api/desktop-sessions`）。国际版部署可设 `https://gateway.qwenwork.ai`（路径/字段核实自 magpie-qwenwork 0.4.0） |
| `DUMATE_QWENWORK_MAAS_BASE` | `https://api9.qwenwork.cn/v1` | MaaS 基址覆盖（换票返回的 `base_url` 或缓存文件里的 `baseUrl` 优先）。URL 协议决定传输层（http/https 都支持，本地桩可用） |
| `DUMATE_QWENWORK_MAAS_POOL` | 未设（**关闭**） | 设 `1`/`on`/`true`/`yes` 时，MaaS 链路也走**池选号**：Key 的 `account_allowlist`、池的冷却/熔断、会话粘性、FEFO、故障转移全部生效（复用 `index.send` 的同一套选号）。**关闭（默认）时仍只用 `authStore.preferred()` 一个账号、不读 `findUsable`**，但 P68 起换票前也应用白名单与池可用性只读闸门（不通过即回落应用链路），成功/真实上游错误按同口径喂池（探针不写型）。显式给了账号（单测/探针）时不进池、不受池冷却拦截，但白名单仍约束 |
| `DUMATE_QWENWORK_DYNAMIC_CATALOG` | 未设（**默认开**） | 动态模型目录 `GET /api/desktop/chat-modes`（TTL 10 分钟 / 超时 5 秒 / 失败回落静态表）。设 `0`/`off` 关闭；**现读 env**，改开关不必重启。CN 网关 2026-12-30 真机验证通过（16 条目，零积分） |
| `DUMATE_QWENWORK_DAILY_PROTECT` | 未设（关闭） | 设 `1` 启用**每日积分保护**：账号 `daily` 余额 ≤ 阈值时，该账号整体暂停到次日 00:00（Asia/Shanghai），期间请求回 429 + `Retry-After`（可退避重试），保护不可再生的 longterm 充值包。**阈值必须另设且 > 0 才生效**；默认关时不读任何余额。仅影响对话请求（`index.send` 选号前 / MaaS 请求前），探针与只读接口不受影响。口径与实际差异见 `docs/CHANNEL-QWENWORK.md` |
| `DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD` | 未设（=0，不生效） | 每日积分保护的阈值（credits）。`0`/未设/非法值 = 保护不生效（社区实现默认 1.0，本仓刻意要求显式设置，避免「只开了开关」的部署被一个看不见的阈值判定） |
| `DUMATE_QWENWORK_TURN_BILLING` | 未设（**默认开**） | MaaS 链路的**逐轮账单归因**：请求结束后异步 `GET https://qwenwork.cn/user/billings/sessions/{sid}/turns/{tid}/details`（2s/5s/10s 三次，取不到静默放弃），把 `transaction_amount`（带符号、0.0001 精度）写进 `data/qwenwork-credits.jsonl`（`source:'turn'`）。设 `0`/`off` 关闭。只对有换票会话（`session_id`）且非免费档的请求生效 |
| `DUMATE_QWENWORK_TURN_BILLING_APP` | 未设（**关闭**） | 应用链路（`index.runOnce`）也改用逐轮账单归因。**真机已核实**应用链路自造的 `session_id`/`request_id` 能被同一账单接口命中（2026-12-30，-0.0011 credits）。打开后**替代**余额差值口径（同一 `req_id` 不写两条账）；未结算不记、不估算。主开关 `DUMATE_QWENWORK_TURN_BILLING` 仍须开着 |
| `DUMATE_QWENWORK_STABLE_SESSION` | 未设（**关闭**） | P66 ②：客户端没给 `session_id` 时，由「system 全文 + 首条 user」的粘性种子 + 账号 id 推导**确定性 v4 UUID**（多轮共享上游 Prompt Cache）。关闭时回落到原来的 `crypto.randomUUID()`（每请求一个新会话，行为逐字不变）。显式 `payload.session_id` 永远优先。**现读 env**，改开关不必重启。缓存收益未真机量化（见 `docs/CHANNEL-QWENWORK.md`） |
| `DUMATE_QWENWORK_MODEL_DEGRADE` | 未设（**关闭**） | P66 ③：开启**模型降级链**。仅当请求模型对**所有**候选账号都不可用（403「模型不可用」类；402 额度不算）且一帧都没下发给客户端时，按链自动换下一个模型。事实写入日志与 `X-QwenWork-Degraded` 响应头。关闭时行为逐字不变。**现读 env** |
| `DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN` | 未设（空 = 不生效） | 降级链配置，两种写法：`"pro:flash,flash:lite"`（边表，可传递展开）或 JSON `{"pro":["flash"]}`。模型名按上游键书写（别名会经 `chat.resolveModelKey` 归一）；单条链最多 5 环、自动去重防环、跳过管理端已禁用的模型。坏值/空链一律按「不生效」处理，不抛 |
| `DUMATE_QWENWORK_MAAS_CRED` / `_CRED_WIN` | `%USERPROFILE%\.qwenworkcn\engine-maas-key.dat` | PowerShell 侧缓存文件路径覆盖（两个变量都认；`_CRED_WIN` 优先）。WSL 下要写 Windows 可见路径 |
| `DUMATE_QWENWORK_LANGFUSE` / `DUMATE_LANGFUSE` | 未设（关闭） | 设 `1` 开启请求埋点导出到 Langfuse。需同时设 URL 与 KEY；失败吞掉，不影响网关 |
| `DUMATE_LANGFUSE_QWENWORK_ONLY` | `1` | 默认只导 qwenwork 通道；设 `0` 导出全部通道 |

## TRAE Work

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE_TRAEWORK_AUTOSTART` | `auto` | `auto`=启用 TRAE 通道 / `off`=关闭（与 `DUMATE_QWENWORK_AUTOSTART` 同形） |
| `DUMATE_TRAEWORK_MIN_MAX_TOKENS` | `16384` | TRAE 输出预算下限（三通道各一套，不要互相套用） |
| `DUMATE_TRAEWORK_MODELS_CACHE_MS` | `300000` | TRAE 模型表缓存时长（5 分钟）。模型表只在登录/刷新时变，不必每次打上游 |
| `DUMATE_TRAEWORK_MODELS_CACHE_SCOPES` | `8` | 模型表缓存的**作用域条数上限**（每区每账号一条，LRU 淘汰最久未用）。作用域 = 区域+账号+`raw_chat_function`+客户端版本；写小会让账号多的人反复重拉，写大只多内存 |
| `DUMATE_TRAEWORK_MODELS_WARM_MAX` | `3` | 启动预热时**每区**按账号预热的个数上限。预热是批量请求，账号多不能变成上游风暴；没预热的号在它第一次接请求时按需拉（带单飞） |
| `DUMATE_TRAEWORK_LOGIN_PORT` | `18080` | 登录**回环回调**的监听端口（`oauth-callback.js`）。默认 18080 = 2026-11-03 真机验证过的那条 `auth_callback_url`；**改了要重启管理端**，`auth_callback_url` 会跟着变。被占用时 `/login/start` 明确返回 503 并让前端退回手动粘贴，**不静默换端口** |
| `DUMATE_TRAEWORK_REPAIR_RETRY` | `1` | 「播报即收尾」的重试次数上限。`0` 关闭整个修复（见 `docs/CROSS-CHANNEL.md`）。**可被管理端「通道风控」面板覆盖，面板值现读、无需重启** |
| `DUMATE_TRAEWORK_HOLD_CAP` | `600` | 正文缓冲门的阈值（字符）。超过就转直发，避免长回答被扣住等判定 |
| `DUMATE_TRAEWORK_CONNECT_TIMEOUT_MS` | `10000` | TRAE 基址候选轮转的连接超时（tnc.js 候选链；黑洞主机不占满 600s） |
| `DUMATE_TRAEWORK_REMOTE` | 未设（关闭） | 设 `1` 开启 TRAE Remote 链路（auto 档纯文本）；设 `2` 显式模型走 manual 策略。详见 `docs/CHANNEL-TRAEWORK.md`「TRAE Remote 链路已通」节与 `docs/LANDING-ARCHIVE-2026-11.md` 11-05 批次。utils_chat 仍是默认主力 |
| `DUMATE_TRAEWORK_SOLO` | 未设（关闭） | 设 `1` 开启 TRAE SOLO/IDE raw 链路（`llm_raw_chat`，显式模型纯文本；原生 tools 槽待证据暂不接）。**纯国内链路**——启用时池层强制国内选号 |
| `DUMATE_TRAEWORK_SESSION_BILLING` | 开启 | TRAE 逐轮精确账单（`get_session_usage` 查单请求扣费 + 缓存计数）异步 enrichment；设 `0` 关闭（退回纯差值口径） |
| `DUMATE_TRAEWORK_REMOTE_MAX_MODE` | 未设（关闭） | 设 `1` 全局开启 remote 1M Max 档（descriptor `max_mode` 硬门仍生效）；`_MAX_MODELS` 白名单（逗号分隔，`*` 全放行）；`_MAX_MODE_TYPE` 默认 `1` |
| `DUMATE_TRAEWORK_9074_RETRY_SECONDS` / `_MAX_BACKOFF_SECONDS` | `60` / `3600` | 签到 9074 自愈的退避基数 / 封顶（换一代设备立即重试一次，仍失败才进退避） |
| `DUMATE_TRAEWORK_REMOTE_CONNECT_MS` / `_FIRST_EVENT_MS` | `15000` / `120000` | Remote 建会话连接超时 / 首模型事件超时（排队与心跳帧不算模型活动） |
| （无独立变量） | `data/traework-runtime.json` | TRAE 运行期配置落盘位置：降级 / Max / 选号策略 / 护栏 / 全站暂停。路径 = `DUMATE_ADMIN_DATA` + 常量文件名（`src/trae-runtime.js` 的 `FILE`），**没有单独指向这个文件的 env**；管理端 `#/trae-runtime` 写入，网关按 mtime 热读，全部默认关闭。WorkBuddy 同款 `data/workbuddy-runtime.json` |

## Qoder

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE_QODER_FIRST_BYTE_MS` | `60000` | Qoder 上游**首字节**超时（ms），挡「连响应头都不给」的挂起。`0` 关闭 |
| `DUMATE_QODER_CONTENT_MS` | `90000` | Qoder 上游**无内容**超时（ms）：排队时上游先回一个空 ack 帧再沉默，首字节计时器会被它清掉，只有这个计时器兜底。只在**还没转发过真实内容**时计时，有内容即撤销。**90s 的依据是成功请求首字实测 > 6s 占 14.4%、> 30s 占 7.6%、max 63.9s**——旧的 12s/6s 会把大上下文 prefill 当成排队误杀（详见 `docs/CHANNEL-QODER.md`）。真排队由 10605 信封在 200~680ms 内识别，不走这个计时器。`0` 关闭 |
| `DUMATE_QODER_QUEUE_PATIENCE_MS` | `6000` | 排队重试的**总预算**（ms）。实测推翻了「按上游时长耐心等」的旧结论：排队是请求级随机，等 30 秒也不保证放行，所以改为快速轮询几轮（信封本身 150~1000ms 就到）仍失败就如实回 429。`0` = 拿到限流立刻回 429 |
| `DUMATE_QODER_QUEUE_STEP_MS` | `1500` | 排队轮询间隔（ms）。过长恰恰是用户感知的「慢」（原 3000ms × 5 轮 = 15 秒纯等待） |
| `DUMATE_QODER_READ_IDLE_MS` | `120000` | Qoder 上游**读空闲**超时（ms），每块数据重置，挡「先响应后沉默」的限流排队（见 `docs/CHANNEL-QODER.md`）。**必须大于首字节超时**，否则两计时器抢跑。`0` 关闭 |
| `DUMATE_QODER_COSY_VERSION` | `1.1.75` | Qoder 的 cosy 版本（进 payload 与请求头）。默认对齐官方 CLI；上游行为变化时可覆盖回退，不用改代码 |
| `DUMATE_QODER_UA` | `undici` | Qoder 推理请求的 User-Agent（官方 CLI 由 undici 补默认值） |
| `DUMATE_QODER_MACHINE_OS` | 按 Windows/其他取 `x86_64_win32` / `x86_64_linux` | `cosy-machineos` 头的值。`auto` 按当前系统与架构识别，也可直接指定 |
| `DUMATE_QODER_OS_HEADERS` | 未设（发送） | 设 `0` 关闭 `cosy-machineos` / `cosy-machinehostname` 两个身份头（见 `docs/CHANNEL-QODER.md`） |
| `DUMATE_QODER_INTL_GATEWAY` | 未设（候选链） | 钉死国际版推理主机（替代 api3→api2→api1 候选链）。上游服务端「选举」导流端点时用它 |
| `DUMATE_QODER_FEFO_DAYS` | `3` | FEFO 选号的临期窗口（天）：账号有 N 天内到期的积分批次时优先接流量。`0` 关闭 |
| `DUMATE_QODER_QUEUE_POLL` | 未设（开启） | 设 `0` 关闭官方排队轮询协议（信封型限流按 `retryAfterSeconds` 睡眠后重发 + queue/status 放行信号），回到纯快速轮询（429 交还客户端） |
| `DUMATE_QODER_QUEUE_POLL_BUDGET_MS` | `60000` | 排队等待的**整次请求**预算（ms，所有账号共享）。耗尽后 throttle 错误按旧路交回（429） |
| `DUMATE_QODER_QUEUE_POLL_INTERVAL_MS` | 按 `retryAfterSeconds`（夹 [5s, 20s]） | 每轮排队等待的睡眠时长。仅供测试注入短间隔，生产别调小——上游明说的等待要尊重 |
| `DUMATE_QODER_INFLIGHT_MAX` | `0`（= 池默认 4） | **单号并发闸门**（`channel-pool` 的通道级在途帽）。Qoder 的 10605 排队是请求级随机，并发越高越容易撞；设 `1` = 单号串行、超出在**本地排队**。调大无意义（超过上游并发窗口就是撞限流）。面板 `concurrency.inflightMax` 优先于本变量 |
| `DUMATE_QODER_MIN_INTERVAL_MS` | `0`（关） | 单号最小请求间隔（ms）：上次选号后不足间隔的账号本轮跳过（busy，不惩罚）。约束**发射节奏**不是请求时长。面板 `concurrency.minIntervalMs` 优先 |
| `DUMATE_QODER_PICK_STRATEGY` | 未设（池默认加权抽签） | 设 `least-inflight` = **最少在途优先**（同分按最久未被选）。加权抽签会把流量压到余额高的号，那恰是最容易排队的时候。**粘性优先于本策略**（前缀缓存命中率比排队概率更值钱）。面板 `concurrency.pickStrategy` 优先 |
| `DUMATE_QODER_CHECKIN_HOUR` / `_MINUTE` | `10` / `15` | 自动签到排程的每日时点。**取 10:15 而不是 00:00**：上游活动 `Daily reset: 10:00 (UTC+8)`，00:00 去签会撞在「昨天已领、今天没开」的格子里。开关默认关，面板 `#/qoder-runtime` 打开 |

## WorkBuddy

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE_WORKBUDDY_REPAIR_RETRY` / `_HOLD_CAP` | `1` / `600` | 同上，WorkBuddy 一套（2026-11-04 接入共享修复） |
| `DUMATE_WORKBUDDY_TASKS_SWEEP` | 未设（关闭） | 成长任务补领清扫的**自动化**开关（autocheckin 第四腿：accept 幂等报名 + claim 完成未领 + 连登兑换）。默认关——写操作独立开关纪律；管理端 `/tasks/*` 手动按钮不受它管。端点定案与安全形状见 `docs/CHANNEL-WORKBUDDY.md` 11.5 |
| `DUMATE_WORKBUDDY_WINDOW_PROBE` | 未设（开启） | 设 `0` 关闭 6004 模型额度窗口探针（批次十，`src/workbuddy/windowprobe.js`）：登记侧在 model_cap 分支（带重置墙钟才登记），执行侧网关进程内 30s 巡检、到点发最小请求（auxiliary，真实计费）钉住窗口起点；探针过选号闸门、不喂池。管理端 `/api/admin/workbuddy/windows[/run]` 可查表/立即探针。见 `docs/CHANNEL-WORKBUDDY.md` 11.12 |
| `DUMATE_WORKBUDDY_DAILY_MODELS` | 未设（自动） | 网页打卡候选模型序列（批次十一，逗号/分号/换行分隔）。显式序列**整体优先且不重排**；未设 = 自动模式：实时目录免费模型在先（探针实证 `hy4flash-free` 被沙箱接受，rate 0）+ `deepseek-v4.1-flash` 收尾保连登；目录拉不到 → [flash] 兜底。额度/限流失败自动换候选，11140/401 立即停。见 `docs/CHANNEL-WORKBUDDY.md` 11.13 |
| `DUMATE_WORKBUDDY_WEB_BUDGET_MS` | `600000` | 单账号网页打卡总预算（ms），0 不限：每轮等待与退避都从它里扣，剩余 <30s 不再开新轮，用尽回 phase=budget 明确结论 |
| `DUMATE_WORKBUDDY_WEB_RETRY_BACKOFF` / `_MAX` | `5` / `30` | 打卡候选轮次间退避基数/封顶（**秒**，指数 ×2^n）；只补 create/session 阶段（turn 已等满 waitMs）。0 = 关退避 |
| `DUMATE_WORKBUDDY_MIN_MAX_TOKENS` | `16384` | WorkBuddy 输出预算下限（`budget.js` 的 `WB_FLOOR`，reasoning 与正文抢预算） |
| `DUMATE_WORKBUDDY_MODELS_CACHE_MS` | `600000` | WorkBuddy 模型表缓存时长（10 分钟，按区域分缓存） |
| `DUMATE_WORKBUDDY_APP_VERSION` | 未设（按区域兜底 5.5.6 / 5.5.2） | 覆盖客户端版本号（进 `X-IDE-Version` 与 chat UA） |
| `DUMATE_WORKBUDDY_CLI_UA` | `CLI/2.63.2 CodeBuddy/2.63.2` | 模型目录/刷新请求的 UA（上游按它识别 CLI 客户端形态） |

## 媒体任务（生图 / TTS / 视频轮询）

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE_MEDIA_POLL_TIMEOUT_MS` | `120000` | 生图异步任务的轮询总超时（ms），超时回 504 |
| `DUMATE_MEDIA_POLL_INTERVAL_MS` | `1500` | 生图轮询间隔（ms） |
| `DUMATE_MEDIA_VIDEO_POLL_TIMEOUT_MS` | `900000` | 视频生成轮询总超时（ms）——视频是分钟级任务，与生图的 120s 分开。超时回 504 + taskId，任务在上游继续 |
| `DUMATE_MEDIA_VIDEO_POLL_INTERVAL_MS` | `10000` | 视频轮询间隔（ms） |
| `DUMATE_MEDIA_REF_MAX_BYTES` | `10485760`（10 MiB） | 参考图（图生图）上传的字节上限（`src/media-bos.js`）。管理端 `POST /api/admin/media/reference-image` 与模块直调都按此判 413；类型白名单按魔数判定（PNG / JPEG / WEBP），不受此变量影响 |

## Langfuse 埋点导出

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE_LANGFUSE_URL` / `_KEY` | 未设 | Langfuse 基址与 API key。POST `{URL}/api/public/ingestion`，不导出正文/token/IP/UA |
| `DUMATE_LANGFUSE_LOCAL_LOG` | `<data>/langfuse-local.jsonl` | Langfuse 投递失败时的本地日志（只记事件 id 与时间，不记正文/凭证）；1MB 轮转留最近 500 条 |

## 搬入时修正的一处

**TRAE 运行期配置那行原写 `DUMATE_ADMIN_DATA`（TRAE 运行期配置）**——名实不符：`DUMATE_ADMIN_DATA`
只决定数据目录，`traework-runtime.json` 是 `src/trae-runtime.js` 的常量 `FILE`，没有单独指向该文件的 env。
已改写成「（无独立变量）」并把机制说清；`DUMATE_ADMIN_DATA` 本身在「网关与平台」节照原样保留。
**除此之外本文件未改写任何一行**，默认值与作用全部照原文。

## 命名陷阱（会让 grep 白跑 / 设了不生效）

- **搭子凭证来源全名是 `DUMATE_DUMATE_SOURCE`**（通道名 `dumate` 拼在 `DUMATE_` 前缀后），
  代码只读这个（`src/upstream-router.js`、`src/server.js`）。`DUMATE_SOURCE` 只活在注释与旧文案里
  （`src/modelmap.js` 注释、`DUMATE_EXPOSE_CATALOG` 那条的作用描述），**设 `DUMATE_SOURCE=auto` 不生效**。
- 表里 `_RELEASE_VERSION` / `_MINUTE` 这类缩写接前一个全名读（`DUMATE_QWENWORK_RELEASE_VERSION`、
  `DUMATE_QODER_CHECKIN_MINUTE`）；直接 grep 下划线开头的片段搜不到。
- `DUMATE_WORKBUDDY_DUMP_11_128` 含数字段，写正则别用 `[A-Z_]+$` 收尾漏掉它。
- **倍率监控的变量名不带通道前缀**：是 `DUMATE_RATE_MONITOR_*`，**不是** `DUMATE_DUMATE_RATE_MONITOR_*`。
  同族的 `DUMATE_DUMATE_INFLIGHT_MAX` / `DUMATE_DUMATE_MIN_INTERVAL_MS` 走的是 throttle.js 的
  「`DUMATE_<通道大写>_<旋钮>`」动态拼接规则（所以下面会双写 DUMATE），而倍率监控是独立模块、
  自己直接读固定名。**两种命名并存是事实**，别去"统一"它们：throttle 那族是自动派生的
  （加通道不用改代码），监控这族是手写死的（六个变量各有语义，不值得为它建一套规则）。
- **`--mcp-allow` 是命令行参数、不是环境变量**（P54/P58，2026-12-30）：MCP 写工具授权**刻意只认启动参数**
  （`node src/mcp-server.js --mcp --mcp-allow=checkin,rewards,checkin-all,pool,schedule`），不读任何 env——env 会被宿主继承或
  全局 shell 设置无意打开写面。所以本表没有、也不应该有 `DUMATE_MCP_ALLOW`；搜不到它不是缺口。

## 还没进这份表的变量（如实记缺口，不是遗漏的 bug）

`src/` 里实际被读的 `DUMATE_*` / `CB_*` 标识符约 **231 个**，本表覆盖会在部署时被手设的那批。
剩下的多是内部调参，只有代码里没有文档：

- 余额刷新与巡检：`DUMATE_BALANCE_REFRESH` / `_MINUTES` / `_DELAY_MS`、`DUMATE_CHANNEL_BALANCE_TTL_MS`、`DUMATE_PING_QUIET_MS`
- 请求日志与聚合：`DUMATE_REQLOG_MAX_LINES` / `_RETENTION_DAYS`、`DUMATE_USAGE_AGG` / `_FLUSH_MS` / `_MAX_BUCKETS`、`DUMATE_FULL_PRICE_PROMPT_MIN`
- 池选号细节：`DUMATE_POOL_PICK_MODE` / `_PICK_GAP_MS` / `_CREDIT_WEIGHT` / `_IDLE_BONUS_*`、`DUMATE_POOL_STATE`（测试隔离，CLAUDE.md 已提）
- 代理：`DUMATE_PROXY` / `DUMATE_PROXY_POOL`
- 桌面登录注入四件套：`DUMATE_LOGIN_MODE` / `_USER_ID` / `_USER_NAME` / `_BCE_ACCOUNT_ID`（见 CLAUDE.md「无 GUI 运行的前提」）
- 千问细节：`DUMATE_QWENWORK_ACP_*`、`_VOICE_TIMEOUT_MS`、`_REASONING`、`_BUILD`、`_RELEASE_VERSION`、`_MACHINE_OS`、`_OVERRIDES_FILE`
- WorkBuddy 细节：`_THINKING` / `_THINKING_EFFORT` / `_SYSTEM_TAIL` / `_STOP_AT_DONE` / `_LEGACY_DEVICE_HEADERS` / `_PRESERVE_CONTRACT` / `_WEB_ORIGIN*` / `_WEB_PROMPTS` / `_WB_MSGSTAT_SHARDS`
- 其它：`DUMATE_CORS_ORIGINS`、`DUMATE_MAX_BODY_MB` / `_MAX_UPSTREAM_MB`、`DUMATE_REAL` / `DUMATE_ROLE`、`DUMATE_NOTE`、`DUMATE_CCSWITCH_PATH`、`DUMATE_AGENT_SETUP_DIR`、`DUMATE_WSL_CDP_PORT`、`DUMATE_STORAGE_SNAPSHOT_TTL_MS`

重扫缺口（只读，不改任何东西）：

```bash
grep -rhoE '\b(DUMATE|CB)_[A-Z0-9_]+\b' src --include="*.js" | sort -u > /tmp/env-src.txt
grep -oE  '\b(DUMATE|CB)_[A-Z0-9_]+\b' docs/ENV-VARS.md        | sort -u > /tmp/env-doc.txt
comm -23 /tmp/env-src.txt /tmp/env-doc.txt    # 代码里读、表里没有
comm -13 /tmp/env-src.txt /tmp/env-doc.txt    # 表里写、代码已不读（真删掉的要划掉）
```

要补就按上面的分节插进**本文件**对应通道，不要在 CLAUDE.md 里再抄一份。
