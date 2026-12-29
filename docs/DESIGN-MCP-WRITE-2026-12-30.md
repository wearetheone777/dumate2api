# MCP 写入侧权限模型设计稿（P53，2026-12-30）

- 日期：2026-12-30　批次：P53（owner 拍板：先设计、不写代码）
- 分支：`feat/p53-20261230`（基线本地 `develop` @ `ff96611`）
- 状态：**纯设计，待 owner 拍板**。本轮不改任何 `src/` 代码，不跑真机、不打上游。
- 依据：`src/mcp-server.js`、`src/server.js`（Key 鉴权/配额）、`src/admin/server.js`、`src/admin/auth.js`、`src/admin/router.js`、`src/admin/routes/*` 的写操作、`docs/LANDING-2026-12-2*.md` / `docs/LANDING-2026-12-30-*.md` 里 P21–P51 的安全修复。

## 0. 结论摘要（先给）

| 问题 | 结论 |
|---|---|
| 默认形态 | **只读默认**。不带 `--mcp-allow` 启动时，`tools/list` 与现在逐字一致（`chat` / `list_models` / `get_status`），写工具**根本不注册** |
| 怎么授权 | **启动参数 allowlist**：`node src/mcp-server.js --mcp --mcp-allow=checkin,rewards`。写在 MCP 宿主的 server 配置里，逐进程显式、逐次启动生效；不读环境变量、不接受调用参数授权、不借 HTTP admin 会话 |
| 调用参数里的 `confirm: true` | **只是防误触**，不是授权；服务端先验 allowlist，再看 confirm。第一批幂等工具不需要 confirm，后续变更/影响可用性的工具要求 confirm |
| 第一批写工具 | 只做 **1 个必做 + 1 个可选第二**：`checkin`（单账号签到）→ `claim_rewards`（单账号每日奖励）。先不做一键全量 |
| 永不开放 | 凭证导出/导入、备份/还原、Key 管理、账号增删与登录器、环境变量、通知 webhook、抽奖/计费探针、清理删除、本机客户端配置写入、管理员用户/会话 |
| 审计 | 写工具统一调既有 `admin/auth.audit()` 落 `data/admin-audit.jsonl`，`actor='mcp'`，成功与失败都记；管理端既有 `GET /api/admin/auth/audit`（admin-only）即可回看，不新增读接口 |

一句话：**stdio 边界不是权限边界，宿主进程就是用户本人；真正的边界是「用户启动时显式开了哪几个能力」与「模型上下文里永远不出现凭证」**。

## 1. 现状与威胁模型

### 1.1 现状（事实）

- `src/mcp-server.js` 是零运行时依赖的 stdio 服务，newline-delimited JSON，协议面只实现 `initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`（其余 `-32601`）。
- 现有三个工具全部只读：`chat`（走 `web-pool.callWithFailover`）、`list_models`、`get_status`（`pool.snapshot()` 的切片）。
- 文件头明写：**stdio 边界即信任边界**——本机进程直接进程内调 `web-pool`，**不经** `keys.js` 鉴权；HTTP 鉴权对 stdio 无意义。
- `get_status` 目前**不返回账号 `id`**（只有 `name` / `enabled` / `state` / `cooling` / token 余量 / 成败计数）——写工具要定位账号，第一批需补一个非敏感的 `id` 字段。
- HTTP 管理端的权限口径：`src/admin/router.js:102` 一刀切「非 GET 且非 admin → 403 `admin_only` 并落 `forbidden_write` 审计」；敏感 GET 在 handler 内显式判 admin（`/auth/audit`、`/account-transfer/*`、`/accounts/desktop-sync`）；写动作普遍 `audit(...)`。
- 网关侧 `keys.js` 管的是**调用方 Key**（角色、通道/模型/账号/IP 白名单、日配额），与 MCP 无关；MCP 进程不持有、也不应索取任何 Key。

### 1.2 信任边界说清：谁在调用，谁在授权

- MCP 宿主（Claude Desktop、Claude Code 等）由用户本人启动，MCP server 是它的子进程，跑在**同一个 OS 用户**下、能读同一份 `data/`、能直接改配置文件。能启动 `node src/mcp-server.js --mcp --mcp-allow=...` 的人，本来就有用户本人的全部文件权限。
- 所以 MCP 写入**不是**防「本机另一个用户」的边界（那是 `data/` 文件 0600 + 管理端默认绑回环的事），而是防**模型**：宿主里的模型可能被网页/文件/工具输出里的不可信内容影响（prompt injection），去调用它本不该调的工具。
- 设计目标因此收敛成三条：
  1. **模型能做的事 ≤ 用户在启动配置里显式开的能力**（默认零写）；
  2. **凭证永不进入模型上下文/对话记录**（MCP 工具参数与返回值都不含 cookie、明文 Key、口令哈希、备份体）；
  3. **每个写动作可回看**（谁、何时、对哪个账号、成功还是失败）。

## 2. 能写什么、不能写什么

### 2.1 三档判据

- **建议开放**：可逆或幂等、不触碰凭证、爆炸半径限于单个账号或少量运行参数、已有 HTTP 侧 admin-only + 审计先例，且失败不会让数据不可恢复。
- **仅读**：不产生副作用，但当前 MCP 已够用或价值低；列为后续只读扩展，不占写 allowlist。
- **永不开放**：满足任一即永不开放——(a) 回显/接收凭证；(b) 整机级不可逆或可越权（备份/还原/清理）；(c) 能造成对外任意请求（SSRF）；(d) 计费/消耗不可逆次数；(e) 改本机其他程序或 Agent 自身配置（持久化注入面）；(f) 改进程/环境/管理员权限。

### 2.2 候选写操作逐项结论

| 候选操作 | 对应 HTTP 侧入口 | 结论 | 理由 |
|---|---|---|---|
| 单账号签到（搭子双端） | `POST /api/admin/web-accounts/:id/checkin` → `doCheckin` | **建议开放（第一批）** | 按天按端幂等；`doCheckin` 已有同账号单飞（`checkinInflight`）、已领不打发放接口；不碰凭证、返回无 cookie；失败只影响当天记录 |
| 单账号每日奖励 | `POST /api/admin/web-accounts/:id/rewards` → `doRewards` | **建议开放（第二批 / 第一批可选第二）** | 按天+种类幂等（`daily-rewards.jsonl`）；新手引导只在 `stage=start_task` 领奖，**不代选偏好**；不碰凭证 |
| 单账号状态/积分（读） | `GET /web-accounts/:id/status`、`GET /:id/points` | **仅读** | 只读扩展可做（先补 `get_status` 的 `id`）；注意只走 `accounts.toPublic` 口径，不含 cookie/代理口令 |
| 一键签到所有账号 | `POST /web-accounts/checkin-all` | **建议开放（后续批次，独立 token `checkin-all`）** | 已有并发上限 4 与逐条兜底，但一次影响全部账号、放大上游风控面；不放进第一批 |
| 一键领每日奖励 | `POST /web-accounts/rewards-all` | **建议开放（后续批次，独立 token）** | 同上 |
| 账号池控制：冻结/暂停/恢复/复活/余额刷新 | `POST /web-accounts/pool/:id/freeze|revive|pause|resume|balance` | **建议开放（后续批次，token `pool`，需 `confirm:true`）** | 可逆的状态变更，但可造成网关不可用（暂停/冻结全部账号）；需 confirm 防误触，且冻结时长要钳制上限 |
| 通道风控旋钮（livecfg） | `PUT /api/admin/system/config`（白名单 `FIELDS`：`throttle` / `softCooldownMs` / `throttleMaxMs` / `imageBudget` / `hiddenModels` / `recordClientInfo` / `reqlogRetention`） | **建议开放（后续批次，token `config`，仅白名单键，需 `confirm:true`）** | 可逆热配置，已有严格白名单校验；但改错会放大上游 429/封号风险或提前清理日志，需 confirm + 值域钳制 |
| 保活/自动签到/告警/倍率监控的**排程配置** | `PUT /keepalive/config`、`POST /auto-checkin`、`PUT /alerts/config`、`PUT /dumate-rate-monitor/config` | **建议开放（后续批次，token `schedule`，需 `confirm:true`）** | 只是开关与时刻，可逆；但 `dumate-rate-monitor` 的 `enabled=true` 会周期性发计费探针，需单独告警/确认 |
| 手动触发保活轮 | `POST /keepalive/run` | **建议开放（后续批次，token `schedule`）** | 免费链路（余额/签到/解冻），已有 `already_running` 单飞；仍需 allowlist |
| 手动触发计费探针 | `POST /dumate-rate-monitor/run`、`POST /qwenwork/billing-check`、`POST /models/probe`、`POST /web-accounts/:id/probe-model` | **永不开放** | 直接消耗积分/计费请求；HTTP 侧已要求显式点击、单飞、日上限，MCP 里模型可循环触发——预算边界守不住 |
| 抽奖 / 领奖 | `POST /web-accounts/:id/draw`、`/:id/claim-prize`、`/draw-all` | **永不开放** | 消耗次数且不可逆（`autotask.js` 头注释：抽奖只做手动触发，不做定时）；结果不可撤销 |
| 加账号 / 删账号 / 导入 auth.json / 跨通道导入导出 | `POST /web-accounts`、`DELETE /:id`、`POST /accounts/import-auth`、`POST /account-transfer/import`、`GET /account-transfer/export` | **永不开放** | 参数或返回值含 BDUSS/cookie/密文；P48 刚修掉 `cookie_summary.has_bduss` 整条泄露；MCP 参数会进入宿主对话记录，等于把凭证写进模型上下文。删账号还改变池成员 |
| 登录器（浏览器/扫码/轮询） | `POST /web-accounts/login/start` 等、`qwenwork/traework/qoder/workbuddy` 的 `login/*` | **永不开放** | 弹窗抓 cookie、落库凭证；且需要人机交互，模型代跑只会把凭证带回上下文 |
| Key 管理（增/改/删/查明文） | `POST/PATCH/DELETE /api/admin/keys`、`GET /keys`（admin 才见 `plain`） | **永不开放** | 创建即产出可用网关凭证，删除即断调用方；等于权限发放/吊销，必须是人在管理端做 |
| 备份 / 还原 / 配置恢复 / 备份导入 | `POST /system/backup`、`POST /system/restore`、`POST /backup/export|preview|import` | **永不开放** | 整包配置（含 `keys.json` 明文与口令哈希的敏感分区）、可整体替换 `livecfg`/`keys`/`admin-users`；审计 2026-12-28（admin-verified #82）专门把 `/backup` 从 GET 改 POST + 显式 admin + 默认脱敏，MCP 绝不能成为绕回它的通道 |
| 导出凭证 / 读取明文 | `/account-transfer/export`、`/backup/export?includeCredentials`、`GET /keys` 的 `plain` | **永不开放** | 任何回显凭证的接口都不得暴露给模型；P48 的测试已断言响应/审计不含 BDUSS 与 key base64 |
| 改环境变量 | 无 HTTP 入口（有意） | **永不开放** | 环境变量是进程启动配置，改它需要重启/操纵进程；且会绕过 livecfg 白名单。MCP 不新增任何 env 写入面 |
| 通知 webhook 配置 / 测试推送 | `PUT /keepalive/notify`、`POST /keepalive/notify/test` | **永不开放** | **SSRF 面**：`notify.validate` 只校验 `^https?://`，不拦内网/回环/元数据地址；模型可把 url 改成内网地址再触发 `/test` 让服务端发请求。与 P0-4 `image-inline.js` 的私网拒绝纪律直接冲突 |
| 清理数据 / 清缓存 | `POST /storage/cleanup`、`POST /system/image-cache/clear` | **永不开放**（`image-cache/clear` 低价值，暂不开放） | `storage/cleanup` 是不可逆 unlink，模型无法核对清单；缓存清理收益低、不值得开写面 |
| 写本机客户端配置 | `POST /agent-setup/apply|restore`、`POST /api/admin/cc-switch/*` | **永不开放** | 写的是用户 `~/.claude/settings.json`、Codex `config.toml`、cc-switch SQLite——**改到 Agent 自身配置**，可被 prompt injection 用来持久化；爆炸半径在仓库与 `data/` 之外 |
| 重启/拉起上游、全局复活 | `POST /system/upstream-relaunch`、`POST /system/pool-revive-all` | **永不开放**（`pool-revive-all` 后续随 `pool` 另议） | 进程级控制/全局状态；`pool-revive-all` 一次影响全部账号，先不开放 |
| 管理员用户/会话管理 | `POST/PATCH/DELETE /auth/users`、`POST /auth/sessions/revoke` | **永不开放** | 权限管理（admin/viewer、口令、会话），绝不能由模型发起 |
| 模型映射 / 模型探测 | `POST /models/map`、`/map/reset`、`/probe` | **永不开放**（映射配置可后续随 `config` 另议，探针永不） | `/probe` 打上游；映射写错会让全部流量走错模型 |
| 读审计日志 | `GET /auth/audit` | **仅读，暂不开放** | admin-only，含用户名/IP；模型不需要看 |

### 2.3 与既有安全修复对应的红线

- **凭证零回显**（P48，`accounts.js` `cookieSummary` 曾把整条 BDUSS 当布尔外传；`accounts.toPublic` 抹 cookie；`auth-import` 错误不转发 `JSON.parse` 原文）→ MCP 写工具**只接受账号 id**，不接受 cookie/token；返回值走白名单字段，不透传 `doCheckin` 的 `info` 原始对象。
- **敏感 GET 必须显式 admin**（`account-transfer`、`backup`、`auth/audit`）→ 这些能力一律不进 MCP，避免「绕过 HTTP 角色层」。
- **SSRF 白名单**（`image-inline.js` 默认拒绝私网/环回/链路本地/云元数据，重定向逐跳复检）→ 不开任何「让服务端请求任意 URL」的写工具（notify 是现成反例）。
- **并发闸/单飞**（2026-12-28 审计：批量上游调用限并发、计费探针单飞）→ 第一批只开单账号动作；一键全量即便后续开放也走既有 `mapLimit(..., 4)`。
- **请求错/服务错分类**（P26）→ MCP 侧同样给稳定错误码，不把内部异常栈丢给模型。

## 3. 谁来授权、怎么授权

### 3.1 推荐方案：启动参数 allowlist，只读默认，fail-closed

```
node src/mcp-server.js --mcp                                   # 只读（现状不变）
node src/mcp-server.js --mcp --mcp-allow=checkin               # 仅开放单账号签到
node src/mcp-server.js --mcp --mcp-allow=checkin,rewards       # 第一批完整
```

- **授权主体**：启动 MCP server 的用户本人。allowlist 写在宿主的 MCP server 配置（如 `mcpServers.<name>.args`）里，和「装了这个 MCP server」是同一份显式配置，逐 server 可见、逐次启动生效。
- **授权载体**：仅 `--mcp-allow` 一个入口。**不读环境变量**——env 会被宿主继承或全局 shell 设置，容易无意打开写面；CLI 参数必须写在配置里，更显式。
- **fail-closed**：
  - 未给 `--mcp-allow` / 值为空 → 只读，写工具不注册。
  - 出现未知 token（拼写错、旧版本不认识的）→ stderr 报错并**非零退出**，不静默降级也不「部分生效」——避免用户以为开了实际没开。
  - allowlist 只在启动时解析一次；`initialize` 的 `clientInfo` 不可信，只用于审计备注，不参与授权。
- **能力粒度**：allowlist 的 token 是能力名（`checkin`、`rewards`、后续 `pool`、`config`、`schedule`），不是工具名；一个 token 对应一组明确工具，未来加同能力工具也要同步改 token 表（单测锁）。
- **运行期**：`tools/list` 只返回已启用的工具（含原有三只读）；`tools/call` 命中未启用工具返回 `isError:true` + `write_tool_disabled`，而不是「未知工具」，便于宿主/用户区分「没开」与「打错」。

### 3.2 为什么不是其他方案（逐条否掉）

| 备选 | 否决理由 |
|---|---|
| 调用参数里带口令/口令校验 | 口令必须存在宿主配置或对话里，等于多存一份明文；模型被注入时同样能读到并传；不增加任何边界，只增加泄露面 |
| 单次 `yes:true` 当作授权 | 它和调用参数同源，模型同样能填；只能防「模型手滑」，不能防「被诱导」。保留为防误触字段，不充当授权 |
| 复用 HTTP admin 会话 / 让 MCP 调 9081 | MCP 进程不持有会话，要求它登录等于在配置里放管理员口令；还会引入本机端口依赖与网络面。进程内直调模块（与现有 `web-pool` 一致）更小、更稳 |
| 首次运行在管理端点「批准」生成长期 token | 多一套密钥存储/轮换/失效机制，收益仅是「同一个 OS 用户要再点一次」；与本机单用户模型不匹配。若将来要多用户/远程 MCP 再立项 |
| 管理端 UI 开关热切换 | MCP 进程是独立进程，热开关需要 IPC/轮询文件，且会把「谁有权打开」重新变成管理端权限问题；启动参数已足够 |

### 3.3 allow token 表（最终形态）

| token | 工具 | 状态 |
|---|---|---|
| `checkin` | `checkin`（单账号） | 第一批 |
| `rewards` | `claim_rewards`（单账号） | 第一批可选第二 |
| `checkin-all` | `checkin_all` | 后续，未定 |
| `pool` | `pool_control`（freeze/revive/pause/resume/balance） | 后续，未定 |
| `config` | `update_config`（livecfg 白名单子集） | 后续，未定 |
| `schedule` | `get/set_schedule`、`run_keepalive` | 后续，未定 |

## 4. 风险面

### 4.1 开放项的最坏后果

| 工具 | 最坏后果 | 可恢复性 | 缓解 |
|---|---|---|---|
| `checkin` | 模型循环调用 → 多余上游请求，触发风控/限流；单账号当天已签则只读 `loginBonusInfo` 不打发放接口 | 可恢复（冷却/时间） | 既有同账号单飞 `checkinInflight`；按天幂等；allowlist 默认关；审计可发现循环 |
| `claim_rewards` | 同上；新手引导只在 `start_task` 才领，不会替用户选偏好 | 可恢复 | 同 checkin；`daily-rewards.jsonl` 按天幂等 |
| `pool`（后续） | 冻结/暂停全部账号 → 网关 503/429，直到人工恢复；`balance` 打上游 | 可恢复（revive/resume） | `confirm:true`；冻结时长上限；单次只作用一个账号（不提供 all） |
| `config`（后续） | `throttle` 调成极端值 → 上游 429/封号风险；`softCooldownMs=0` 削弱 429 退避；`reqlogRetention` 缩短导致日志提前轮转 | 可恢复（改回），但上游风控损失不可逆 | 仅白名单键 + 值域钳制；`confirm:true`；不允许任意键；不允许 env |
| `schedule`（后续） | 打开 `dumate-rate-monitor.enabled` 会周期性发**计费探针**；打开自动签到会每日打上游 | 可恢复 | `confirm:true`；`dumate-rate-monitor` 的 enabled 建议单独二次确认或干脆不开放 |

### 4.2 冲突红线（永不开放的硬约束）

1. 任何回显/接收凭证的接口（`toPublic` 之外的账号字段、`keys.plain`、备份敏感分区、`account-transfer`、`import-auth`、登录器）**不得**成为 MCP 工具。
2. `/backup`、`/restore`、`backup/import`、`config-restore`、`account-transfer/import` 这类整包替换/越权入口**绝不能**成为 MCP 工具。
3. 任何「让服务端向任意 URL 发请求」的入口（notify 配置+测试、登录回调）**不得**经 MCP 暴露。
4. 任何写本机 Agent/客户端配置的入口（`agent-setup`、`cc-switch`）**不得**经 MCP 暴露——这是 prompt injection 持久化面。
5. 任何计费/消耗次数动作（计费探针、抽奖、领奖）**不得**经 MCP 暴露。
6. 环境变量、进程控制（`upstream-relaunch`）、管理员用户/会话管理**不得**经 MCP 暴露。

## 5. 审计与可观测

### 5.1 记到哪

- **权限/操作审计**：沿用 `src/admin/auth.js` 的 `audit(actor, action, target, detail)`，落 `data/admin-audit.jsonl`（`jsonl.append`：跨进程文件锁 + 单次 Buffer 写入 + 16MB 轮转，`fileperm.harden` 0600）。与 HTTP 管理端写操作同一本账，不另造第二份审计文件。
- **业务账本**：`doCheckin` / `doRewards` 自己会写 `data/activity.jsonl`（以及 `daily-rewards.jsonl` / `checkin-ledger`），MCP 层**不重复写**，只补审计行。
- **不落**：工具参数里的任何凭证（第一批根本没有）、上游原始响应体、账号 cookie/代理口令。

### 5.2 字段约定

| 字段 | 值 |
|---|---|
| `actor` | 固定 `mcp`（便于 `GET /auth/audit?actor=mcp` 一次筛出全部 MCP 动作；不在 actor 里拼 pid，避免筛选分裂） |
| `action` | `mcp_checkin`、`mcp_rewards`、后续 `mcp_pool_freeze`、`mcp_config_update` …（统一 `mcp_` 前缀） |
| `target` | 账号显示名（`accounts.displayName`）或配置键名；不写账号 cookie/uid |
| `detail` | `ok` / `error:<code>`、`pid=<pid>`、`client=<clientInfo.name 截断>`（仅备注，不可信）、耗时、双端结果摘要（`web=claimed pc=already`） |

### 5.3 失败也留、怎么回看

- 每次工具调用在返回前写一行审计：成功写 `ok`，业务失败写 `error:<code>`（如 `upstream_410105`、`unknown_account`），**未授权/参数错也写**（`mcp_write_disabled` / `invalid_args`）——这样「模型试图调没开的写工具」本身可观测。
- 审计写入沿用既有约定：`try/catch` 包裹，审计失败不影响动作本身（但 stderr 留痕）；写操作先执行审计记录再返回（失败结果也记）。
- 回看：管理端「审计日志」页即 `GET /api/admin/auth/audit`（admin-only），支持 `action` / `actor` 过滤；`actions` 列表自动出现 `mcp_*`，无需新增端点。
- 运行期可观测：MCP server stderr 打印启动时解析出的 allowlist（只打 token，不打其他）；`--mcp-allow` 拼错直接启动失败。

## 6. 最小第一批

### 6.1 推荐序

1. **`checkin`（必做）**：单账号签到。理由：幂等、已有单飞、无凭证、失败影响最小、用户价值直接（「帮我签一下到」是最自然的 MCP 写诉求）。
2. **`claim_rewards`（可选第二）**：单账号每日奖励。与 `checkin` 同型（幂等账本 + 单飞 + 不代选偏好），复用同一套写框架。

不做一键全量、不做池控制、不做配置：第一批的目标是**把写框架（allowlist + 审计 + 错误码 + 输出脱敏）跑通并用最小风险工具验证**，不是一次开齐。

### 6.2 接口形状

**前置（只读侧小改）**：`get_status` 的 `accounts[]` 补 `id`（数字，非敏感），否则写工具无法稳定定位账号；仍不返回 cookie/uid。

**工具 `checkin`**（`--mcp-allow=checkin` 时注册）：

```jsonc
// inputSchema
{
  "type": "object",
  "properties": {
    "account": { "type": "integer", "description": "账号 id（来自 get_status 的 accounts[].id）" }
  },
  "required": ["account"]
}
```

- 只接受数字 `account`（稳定）；不接受名字（可改、可重复）。
- 内部：`accounts.getRaw(id)` 取原始账号（仅内部，不回显）→ 不存在返回 `unknown_account`；复用 `require('./admin/routes/accounts').doCheckin(acc)`（与 `src/keepalive.js:296` 同款惰性 require，避免只读模式拉起管理端路由依赖）。
- 返回（`content[0].text` 为 JSON 字符串，白名单字段）：

```jsonc
{
  "ok": true,
  "account": { "id": 1, "name": "张三" },
  "already": false,
  "web": { "result": "claimed", "points": 500, "error": "" },
  "pc":  { "result": "already", "points": null, "error": "" },
  "points_delta": 500,
  "error": "",
  "error_code": null
}
```

- 不透传 `doCheckin` 的 `info` 原始对象（上游字段多且随版本变）；`points_delta` 按既有 `totalPoints` 差额口径，测不到为 `null` 不编 0。

**工具 `claim_rewards`**（`--mcp-allow=rewards` 时注册）：

```jsonc
// inputSchema
{
  "type": "object",
  "properties": {
    "account": { "type": "integer" },
    "kinds": { "type": "array", "items": { "enum": ["share", "newbie"] }, "description": "缺省=两类都试" }
  },
  "required": ["account"]
}
```

- 返回 `{ ok, account:{id,name}, share:{state,points,points_confirmed,error}, newbie:{state,points,points_confirmed,error,note}, error }`；`newbie.state='manual'` 如实带 `note`，不视为失败。
- `kinds` 非白名单值 → `invalid_kinds`。

### 6.3 错误码（MCP `isError:true` + JSON 文本）

| code | 场景 |
|---|---|
| `write_tool_disabled` | 工具存在但未在 `--mcp-allow` 中启用（防御性兜底；正常 tools/list 已不列） |
| `invalid_args` | `account` 非正整数 / `kinds` 非法 / 多余参数 |
| `unknown_account` | `accounts.getRaw(id)` 为空 |
| `upstream_error` | 上游失败；带 `error_code`（如 410105 版本闸门）与既有可读文案 |
| `internal_error` | 未预期异常；只回通用文案，细节进 stderr，不把栈给模型 |

HTTP 状态码不适用（stdio 无 HTTP）；成功/失败用 `isError` + JSON `ok` 双标记，与现有 `chat` 的 `isError` 语义一致。

### 6.4 拍板通过的判据

owner 明确以下 5 条即算通过，可进入实现批次：

1. 默认只读 + `--mcp-allow` 启动参数 allowlist（不读 env、未知 token 启动失败）；
2. 第一批只做 `checkin`（+ 可选 `claim_rewards`），不做全量/池/配置；
3. 第 2.2 节的「永不开放」清单（尤其凭证、备份、Key、登录器、notify、agent-setup、计费/抽奖、清理、env）；
4. 审计口径：`admin-audit.jsonl`、`actor=mcp`、`action=mcp_*`、成功与失败都记、不新增读接口；
5. 验收测试（离线、零上游）：默认 `tools/list` 不含写工具且 `tools/call` 拒绝；启用后 `checkin` 幂等/单飞/未知账号/上游失败各一条；输出与审计不含 cookie/BDUSS；子进程 stdio 冒烟验证 `--mcp-allow` 解析。

### 6.5 为什么其余暂不做

- 全量动作放大上游风控面，且失败/部分成功更难向用户解释；
- 池控制与配置写改变网关可用性/风控行为，需要 `confirm` 与值域钳制，值得在第一批写框架验证后单独设计；
- 其余类别触及凭证、不可逆、SSRF、自修改或计费，属于「永不开放」或需另行论证，不在本轮范围。

## 7. 落地路线（拍板后才动代码）

| 步骤 | 内容 | 测试怎么验 |
|---|---|---|
| 1 | `get_status` 补账号 `id`；抽 allowlist 解析纯函数 `parseAllowlist(argv)` | 单测：默认空、合法 token、未知 token 抛错、重复/空白容错 |
| 2 | 写框架：启动时按 allowlist 生成 `TOOLS`（只读三只 + 启用写工具）；`callTool` 分发；统一审计 helper（`auditMCP(action, target, detail)`）；错误码封装 | 单测：未启用时 `tools/list` 仍 3 项、`tools/call` 未知写工具返回 `write_tool_disabled`/未知工具；启用时可见；审计调用打桩断言成功/失败各写一行、detail 不含凭证 |
| 3 | `checkin` 工具：`accounts.getRaw` + 惰性 require `doCheckin`（打桩），输出白名单整形 | 单测：claimed/already/failed/unknown/invalid_args；输出无 cookie/BDUSS/`info`；`doCheckin` 单飞沿用；审计行断言 |
| 4 | `claim_rewards` 工具：惰性 require `doRewards`，`kinds` 校验，`manual` 透出 | 单测：share/newbie/manual/invalid_kinds/unknown；审计行断言 |
| 5 | 子进程冒烟：spawn `node src/mcp-server.js --mcp --mcp-allow=checkin` 走一遍 newline JSON `initialize → tools/list → tools/call`；再测未知 token 启动失败 | `test/unit/mcp-server.test.js` 扩项 + 子进程用例（离线，`DUMATE_ADMIN_DATA` 临时目录，零上游） |
| 6 | 文档：README「MCP / CLI」补写权限模型；`McpAccessCard.vue` 复制配置说明保持默认只读（若要提供带 `--mcp-allow` 的示例，仅作为注释/说明，不默认写入）；`docs/BACKLOG.md` / `CHANGELOG` 回写；`docs/TEST-INDEX.md` 登记 | `npm test`、`npm run verify`、`verify-release-hygiene` |

每步都不打真实上游；测试统一用临时 `DUMATE_ADMIN_DATA` 与打桩的 `doCheckin`/`doRewards`。

## 8. 需要 owner 拍板的点

1. **授权载体**：是否接受「只认 `--mcp-allow` 启动参数、不读环境变量、未知 token 启动失败」？
2. **第一批范围**：`checkin` 单做，还是 `checkin` + `claim_rewards` 一起？
3. **后续批次清单**：`pool` / `config` / `schedule` 是否保留为候选，还是直接归入永不开放（尤其 `dumate-rate-monitor` 的计费排程）？
4. **`confirm` 口径**：第一批幂等工具不加 `confirm`，后续变更类工具要求 `confirm:true`——是否同意？
5. **审计可见性**：MCP 动作混在管理端审计页（`actor=mcp`）即可，还是需要单独的 MCP 审计筛选/页面？
