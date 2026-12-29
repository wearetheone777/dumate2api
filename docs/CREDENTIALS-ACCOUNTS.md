# 凭证、账号显示名与回落机制

> 本文件从 `CLAUDE.md` 的「项目定位」章节按主题拆出，内容为原文照搬（未改写）。
> 改通道细节请改这里；`CLAUDE.md` 只保留核心架构与索引。

**三套凭证，互不干扰**：

| 凭证 | 存储 | 特点 |
|---|---|---|
| 桌面凭证 | `%APPDATA%\qianfan-desktop-app\auth.json` | 客户端登录态，**同一时刻只有一份**；cookie 由 Go 后端读，本项目不接触 |
| 网页凭证 | `data/web-accounts.json` | 浏览器 cookie，**明文存**（必须原样重放），可多账号并存 |
| API Key | `data/keys.json` | 我们签发给调用方的，**存 sha256（校验用）+ plain 明文（2026-11-01 起支持管理端查看/复制）** |

**关键分界**：桌面端同一时刻只有一个账号可用，网页端可以管多个。所以「两个账号都有效」只在网页端成立——仪表盘的「账号状态」表（桌面）与「账号健康快照」（网页）是两套数据，**不要互相替代**。

**网页账号的显示名一律走 `accounts.displayName()`，不要直接用 `a.name`**（2026-09-29 修）。`accounts.create()` 在用户没填名字时会写入占位名「账号 N」，而 `nickname` 早先**只在浏览器登录那条路径**（`/login/poll`）回填——手动粘贴 cookie 添加的账号走 `POST /web-accounts`，那条路径从不写 `nickname`。结果：这些账号的显示名永久停在「账号 1」，哪怕上游 `user/info` 明明返回了「张三」。用户报的「为什么显示账号 1 而不是真实用户名」就是这个。

两半修法，缺一不可：

1. **自愈回填**（`backfillNickname` / `backfillAll`，`admin/routes/accounts.js`）：触达上游的路径顺手补一次 `nickname`/`uid`。**三层保护，都因为这是读路径**：幂等（已有昵称不打上游）、**负缓存**（取不到昵称的账号 10 分钟内不重试——桌面凭证失效的账号永远取不到，没有这层每次进仪表盘都要白等一次超时）、**并发去重**（同账号并发只打一次）、**显式超时 8s**（`userInfo` 自身 20s 而前端 axios 30s，几个失效账号叠加就能把整页拖垮）。挂载点：`/dashboard`、`/checkin-all`、`/points-all`——只挂一处的话，「只签到不开仪表盘」的账号昵称永远补不上，`activity.jsonl` 会一直记「账号 N」。
2. **显示名解析**（`displayName` + `toPublic`，`accounts.js`）：优先级 **用户填的名字 > 上游昵称 > 占位名**。关键是识别占位名 `^账号\s*\d+$` 并跳过——**只匹配这一种形态**，用户真想起名叫「账号 1 号机」时不该被覆盖。

**`accounts.js` 的所有访问器必须经过 `toPublic()`**，这是「改了 9 个模块漏了 3 个调用点」的根因所在：早先 `list()` 解析了显示名而 `get()` 没有，同一个账号在两个接口里叫两个名字。收敛到一处后 `list`/`get`/`create`/`update` 必然给出同一个 `name`（原始标签在 `label`）。

**`get()` 现在返回对外形状（cookie 被抹掉），内部改盘一律用 `getRaw()`**——拿 `get()` 的返回值回写会把显示名写进 `name`、把 cookie 抹成 undefined。两者不要混用。

前端直接渲染 `a.name` 即可，**不要再写 `nickname || name` 兜底**——那会把优先级反过来（昵称压过用户填的名字）。

**历史记录（`activity.jsonl`）里的 `account` 是写入当时冻结的字符串**，改昵称前写的行会永远停在占位名。记录本身是既成事实不该改写，但**显示名是账号的属性**——所以 `/records` 读取时按 `account_id` 重解析一次（账号已删除则回落到冻结值）。

注意 TRAE/千问账号是另一套存储（`traework/auth.js`、`qwenwork/auth.js`），它们的 `nickname || uid` 兜底是合法的，不要一起改。离线验证：`node test/verify-display-name.js`。

**桌面凭证不可用时，搭子会自动回落到网页凭证池**（`src/fallback-web.js`）。
回落把网页池包装成伪上游响应交给四个协议处理器复用，所以**能力与桌面链路
一致**——四条协议（含 Codex 只认的 `responses`）与 `count_tokens` 都实测通过
（2026-10-14）。**别再把「网页链路没有 responses」当成回落的局限**：那是
**9084 独立网关**（`web-gateway.js`）的，两者常被混为一谈。
桌面凭证唯一的硬伤是「同一时刻只有一份登录态、过期必须开客户端重登」，
回落正好补上。两边是同一个账号，不会造成额度混用。

**默认就是「不要客户端」（2026-10-22 改）**：`DUMATE_DUMATE_SOURCE` 未设时
凭证来源是 `web`——桌面链路完全不参与，跳过启动那次 `discoverPort`（PowerShell
查询，实测约 3 秒），池子不可用时由路由层（`router.availability`）给出明确原因
而不是笼统的 502。依据是实测而非偏好：客户端卸载后桌面链路必然失败
（`auth.json` 不存在），`auto` 只是让它先探测再撞 ECONNREFUSED 才回落；而
网页链路首字 p50 **826ms**，比桌面链路的 **1570ms** 快近一倍（少了本地 Go 中转
那一跳），长尾差距更大（p90 2819ms vs 12569ms）。桌面链路保留为显式退路：
`DUMATE_DUMATE_SOURCE=auto`（别名 `desktop`）恢复「桌面优先、不可用回落」。
它唯一的独占价值是「凭证明文不进网关进程」，留着是为了网页接口被风控时还有
一条路。无法识别的取值按默认（web）处理并在启动日志告警，**不静默当 auto**。

**一个容易误判的点（2026-10-14 实测）**：客户端没装时，回落路径上**每个请求
并不会跑探测链**。`upstream-router` 给 dumate 的 `defaultPort` 是 8980 且
`portOf()` 保证返回有效数字，所以 `target.port` 恒有值，`forwardWithFallback`
里 `!t.port` 那条分支（会调 `ensureUpstream` → `discoverPort`）**走不到**
（默认 `web` 模式下更早就在来源分支返回了；`auto` 模式下它同样走不到）。
真实路径是 `startForward` → 连一次本地 8980 → ECONNREFUSED（回环，毫秒级）
→ 回调里 `tryWebFallback()`。所以**不需要给探测失败加缓存**——曾经加过一版
静默窗口，打桩 discovery 计数实测（连发 5 个请求，`discoverPort` 一次都没被
调用）证明是死代码，已移除。真正的探测开销只在启动那一次，且只有 `auto` 模式会跑。

回落把网页池包装成**伪上游响应**（EventEmitter + statusCode + headers），
四个协议处理器原样复用——**不要为它重写翻译层**，那三套 SSE 状态机是踩了
十几个坑才稳定的。三个易错点：

- **状态码时序**：处理器拿到上游响应会立刻 `res.writeHead(statusCode)`，
  而网页池的状态码要等云端响应头。所以必须「缓冲 → 等 ready → 交出去 → flush」，
  否则失败时头已按 200 发出，客户端收到空的 200（静默失败）。
- **伪响应没有 `pipe`**：OpenAI 直通分支曾经无条件 `upstreamRes.pipe(res)`，
  回落时抛未捕获的 TypeError **打挂整个进程**（2026-10-14 修，
  `test/verify-fallback-stream-pipe.js` 锁定）。
- **`!t.port` 那条分支默认走不到**（见上），但保留着——它是为「target 没有
  端口」的形态准备的，删掉会让那种情况在调用点先抛错、走不到回落。

触发条件严格限定为「还没交给回调」：后端连不上（fakeResponse）或回 4xx/5xx。
一旦开始写下游就不再换链路（半截响应 + 换链路会让客户端收到两段拼接的内容）。
埋点带 `credential_source`（仅回落时有值）；`/health` 的
`channels.dumate.fallback` 报回落是否可用——桌面 `ready=false` 而
`fallback.available=true` 时请求仍能成功但走的是网页池，排障时必须知道这点。
`DUMATE_WEB_FALLBACK=0` 可关掉。

**千问没有网页凭证这个概念**：它的「两套」是**先后两代**（早期版本直接读客户端
`auth-v2.dat` 当凭证源 → 现在的自持凭证账号池），不是并行两条链路。所以上面那张表里
「网页凭证」只适用于搭子。**但两代之间不是干净的替换**：官方文件到今天仍有两个在读
入口（设备指纹 + 收编兜底），其中收编路径还会写回一次，见下一段。

**千问不需要「走客户端」，安装目录也不再是必需**（2026-10-14 起）：

1. **签名默认本地算**，不读 wasm（见上文「千问通道的硬约束」第 1 条）。
   只有 `DUMATE_QWENWORK_USE_WASM=1` 才回到官方 wasm 那条路：它运行时从安装目录读
   （`wasm-path.js` 取版本号最大的目录），**不复制进仓库**。
   客户端升级后新 wasm 若签名规则变了，wasm 路径会失效——但实测 1.1.0 与 1.2.0 的
   wasm **完全相同**（同 md5），所以升级客户端本身不影响签名。
2. **machineId**（`credentials.machineId()` 读 `~/.qoderworkcn/.auth/machine_id`）——
   登录时生成，之后每账号固定不变（改了等于换设备）。**装过客户端才有这个值**；
   没装就退回随机 UUID，实测也能登录与推理。注意本机两个账号**共用同一个
   machineId**（都取自客户端那份），这是预期行为，不是 bug。

凭证本身（access/refresh token）走 `login.js` 的 **OAuth device flow + PKCE** 自取，
存在 `data/qwenwork-accounts.json`——所以换账号不需要开客户端，两个账号也能并存。
**日常换票链路完全不读写客户端的 `auth-v2.dat`**。

`credentials.js` 未被自持化淘汰，它现在恰好三个用途点（核验命令
`grep -rn "require('./credentials')" src/` → 只应命中 `src/qwenwork/auth.js` 的两处：
收编函数与 `genMachineId`；多一个命中就是口径漂移）：

| 调用方 | 用途 | 是否写盘 |
|---|---|---|
| `auth.genMachineId()` → `credentials.machineId()` | 读设备指纹（`~/.qoderworkcn/.auth/machine_id`，与 `auth-v2.dat` 不是同一个文件） | 否 |
| `auth.adoptOfficialAndRefresh()` 收编判据 | 读官方 `auth-v2.dat` 一次，取「客户端有没有比我们新的 refreshToken」 | 否 |
| 同函数的写回分支 | 换票成功后**重读通过**才原子写回一次，把新 token 交还官方客户端 | **是——全仓唯一的官方文件写方** |

判定清单以 `src/qwenwork/auth.js` 的 `adoptOfficialAndRefresh` 函数头为准（改判定
跟着代码走）；「为什么不写不行、为什么写前要重读、当初谁写的」唯一陈述在
`docs/CHANNEL-QWENWORK.md`「官方登录态收编与写回守卫」一节——本文件只登记调用方，不重抄判据。

**`lastError` 是「最近一次结果」，不是「历史故障」**（2026-10-02 修）。三条不变量：

- **成功即清除**：`send()` 里一次请求成功就清掉该账号的 `lastError`（只在确实
  有值时写盘）。早先只在换票成功时清，于是一次瞬时失败（上游抖动的 403）会
  **永远挂着**——账号页显示的 403 其实几小时前就自愈了，用户被误导成「当前坏了」。
- **带时间戳**：`patch()` 集中给 `lastError` 打 `lastErrorAt`（写入 `lastError`
  时同步写入时刻，清空时置 null）。时间戳逻辑收敛在 `patch()` 一处：所有写
  `lastError` 的调用方（`index.js` 的 `markFailure`、`chat.js` 的换票失败）都走它，
  漏一处就会出现两种形状。
- **无时间戳 = 陈旧**（`web/src/utils/lastError.ts` 的 `lastErrorFresh`）。判据是
  「有 `lastErrorAt` 且未过 30 分钟」才算新鲜。**旧数据（本功能上线前写入的）没有
  时间戳，一律当陈旧**——第一版实现写反了（把「无时间戳」保守当成新鲜），结果
  acc2 那条修复前的旧 403 一直被标红，用户再次报「为什么还显示这个 403」。
  陈旧错误降级为灰色警告（`errorWhen` 显示「较早：」），仍显示错误串供排查。

  **为什么必须「无时间戳 = 陈旧」而不是「新鲜」**：`lastError` 只在**换票成功**或
  **请求成功**时才清——一个**不被使用**的账号（非主账号、主账号一直成功）永远
  拿不到这两次清空机会，一次瞬时失败就永久挂在那里，且永远不会有时间戳。
  把无时间戳当新鲜 = 把这类遗留错误永久标红。**宁可少报，也不要凭空报一个旧故障。**

  两个界面（仪表盘账号卡、账号管理页）共用这个工具，不要各写一份——上一版就是
  因为各写一份且判据写反，才出现「同一账号一处红一处不红」的漂移。旧的无时间戳
  遗留值已一次性清理（2026-10-02）。

**多 profile 桌面导入 / 账号身份口径（2026-12-17 P1-2，社区 auth / nircikt / plus 同款）**：

- **`auth-import.js` 读全部个人版 profile**：`auth.accountProfiles[]` 每项
  `{profileId, loginType, bceAccountId, bceUserId, displayName, encryptedCookies}`
  各自解密（深一层 `encryptedCookies` 优先；激活 profile 缺失时回退顶层
  `auth.cookies`；无 `accountProfiles` 的旧版仍解顶层 cookies）。单个 profile
  解密失败/无凭据只进 `failed` 列表，不拖垮其余；`loginType` 非 `bce` 跳过；
  已过期 cookie（`expirationDate <= now`）过滤。`/api/admin/web-accounts/import-desktop`
  支持 `all: true`（全部 profile）或 `profileId` 指定；默认仍只导当前激活 profile
  （旧前端兼容）。导入时把 `uid`（`bceAccountId` 优先）与 `nickname`（`displayName`）
  真正落进账号记录——旧实现只塞进响应、没写库。
- **身份判重与防串号**：`accounts.cookieSummary` 增加 `account_id`（来自 cookie 的
  `bce-login-accountid`，与 `bceAccountId` 同值）、`has_session`、`has_user_info`。
  `accounts.findDuplicate`（create / update / account-transfer 共用）**优先比 uid**，
  没有 uid 才退回 BDUSS 尾。`accounts.update` 换 cookie 时：已有账号身份（`uid` 或旧
  cookie 的 `bce-login-accountid`）与新 cookie 身份冲突 → 拒绝（防把 A 的 cookie 写进
  B）；`backfillNickname` 遇到 `user/info` 返回的 `bceAccountId` 与记录 uid 不一致时
  只记 `last_error` 不覆盖。`userInfo` 的 `uid` 优先取 `bceAccountId`。
- **Cookie 工具收口到 `src/cookie.js`**：引号感知切分（`bce-user-info="a;b=c"` 不再被
  `;` 撕开）、只剥成对的外层引号、`O'Brien` 之类撇号不误伤；`normalizeCookie`、
  `mergeSetCookies`（同名替换/多份同名清旧/`Max-Age<=0` 或过期 `Expires` 删除）、
  `buildCookieHeader`（域过滤 + 按值特殊字符加引号）、`extractCsrfToken`（只读，当前
  **不默认发送** csrf 头——未实测上游是否需要）。
- **302 + Set-Cookie 轮换**：`dumate-web.js` 的 GET 请求遇到 3xx 且带 `Set-Cookie` 时
  合并后**同域重试一次**（POST 不重放副作用；302 也不触发换域，仍只认裸 403 / GET
  空 200）；3xx 判 `expired: true`（失效会话会被 302 到登录页）。`userInfo` 把轮换后的
  cookie 带出（`cookie` 字段），`backfillNickname` 写回账号记录。`web-pool.getToken`
  的 `token/get`（只读 GET）同样处理并在成功后写回 `web-accounts.json`。

**搭子出站请求头形状与虚拟设备（2026-12-17 P1-1 离线脚手架）**：`src/client-shape.js`
的 `dumateChatHeaders(account, opts)` 是 `callModel`/`streamOnce` 共用唯一构造点。
2026-12-17 真机 A/B 后**默认已切 `official`**（`DUMATE_CLIENT_SHAPE=web` 可一键退回旧的
`X-Dumate-Client-Type: web` + `X-Dumate-Account-Id: global`）；`official` 发官方聊天 UA、per-account `bceAccountId` 账号头（**cookie 的 `bce-login-accountid` 优先于记录上可能是旧 userId UUID 的 `uid`**）、`X-Dumate-Prd-Source: personal`、
每次尝试新 `X-Dumate-Request-Id`/`Traceparent`、`Baggage`、虚拟设备头
`X-Dumate-Device-Id: 1|windows.<64hex>` 与 `X-Dumate-Session-Id`（进站 `x-dumate-session-id`
优先，否则本仓 `session_key` 短 hash）。设备 ID 按账号随机 GUID → HMAC-SHA256(key=GUID,
msg="qianfan") 派生，首次经 `accounts.ensureDeviceId` 文件锁内写进 `web-accounts.json` 的
`deviceId`（不同账号不共享，不用真实 MachineGuid）。真机 A/B（2026-12-17，两个账号）：`model-text` 两形状都 200；`official` 解锁
`ernie-v55-flash-preview`/`doubao-seed-2-1-lite`（web 下 400 required headers invalid），
`minimax-m4`/`glm-54` 从 400 变 403 `model_access_denied`（两账号均无权限）。

**可选真实设备 ID（2026-12-30 P51 / G6）**：设备 ID 的来源优先级变为
`DUMATE_DEVICE_ID`（显式值）→ `DUMATE_DEVICE_ID_FILE`（桌面 `device_id.json` 路径，
`auto` 用平台默认位置）→ 上述每账号虚拟生成。**真实值整机共享、所有账号发同一个，
且不写进 `web-accounts.json`**；未设两个变量时虚拟路径逐字不变。读取实现集中在
`src/dumate-device.js`，聊天（official）、签到/双端签到、参考图 BOS 三条链路共用
`client-shape.ensureDeviceId` 这一个取用点。多账号共用真实设备 ID 会让上游把账号看成
同一台机器（更接近官方客户端行为，也意味着账号间可关联/可能连坐），默认不开；取舍与
读取失败的回退口径见 `docs/LANDING-2026-12-30-P51.md`。
