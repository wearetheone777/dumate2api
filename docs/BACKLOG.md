# 待办池（未完成事项，入库）

> 为什么有这个文件：`docs/*PLAN*.md` / `*RESEARCH*.md` 被 `.gitignore` 排除（本地底稿，不入库），
> 新克隆拿不到待办池。这里是**入库**的剩余事项入口；结案一条就把它挪到「已收口」并回写
> CHANGELOG。调研原文与推导仍留本地，不重复搬。

## 等用户拍板 / 需真机授权

| 事项 | 现状与阻塞 | 入口 |
|---|---|---|
| **千问 PAT 登录真机验证（P66 ①，2026-12-31）** | 免浏览器的 PAT 登录已实现（`POST /api/v1/jobToken/exchange`，前端有入口、离线 10 项绿），但**端点/请求头/响应字段只核实到社区源码**（VVVVVVVILK/QwenWork2API），本仓**未真机调用过**。阻塞点：需要 owner 提供一枚真实 PAT（千问办公网页端生成）。拿到后跑一次管理端「用 PAT 登录」即可收口：成功则补真机记录，失败则先查请求头组合（现用 device flow 那套已验证的 `X-QwenWork-*`） | `src/qwenwork/login.js` 的 `exchangePat`；`docs/CHANNEL-QWENWORK.md`「PAT 登录」节 |
| **确定性会话 UUID 的缓存收益量化（P66 ②）** | 稳定 `session_id` 已实现（默认关），但「稳定 id ⇒ 上游 Prompt Cache 命中率提升」只有社区证据（且社区验的是 MaaS 桌面会话，与本仓应用链路 SSE 端点不同源）。量化需成对的同前缀请求对比 usage 的缓存字段，**是计费请求**，留给 owner 决定是否跑 | `src/qwenwork/session-uuid.js`；`DUMATE_QWENWORK_STABLE_SESSION` |
| **能力扩展池**（逐条单独立项，不在当前批次） | 视频分镜 / 首尾帧（`video_elements/async`）、MCP connector 写入侧：第一批 `checkin` + `claim_rewards`、第二批 `checkin-all` / `pool` / `schedule` 已落地（见「已收口」），**仅剩 `config`（`update_config`）为候选、按拍板不实现**；另有 IM 桥、记忆库、云端 Agent SSE、企业版（无企业账号无法验证）、新号福利/兑换码（ToS 风险，需单独决策） | `docs/DEV-PLAN-NEXT-2026-12-23.md` P2-7 |
| **真实 `data/` 的账号加密迁移（P56，2026-12-30）** | 落盘加密已实现（五个账号文件走 `src/creds-crypto.js`，密钥 `data/.creds.key`），但**本轮不迁移真实 `data/`**：`GET /api/admin/creds/status` 看 `pendingMigration`，owner 确认后 `POST /api/admin/creds/migrate` 一次性加密（幂等、已加密跳过、坏文件如实报错不写）。**密钥文件必须与账号文件一起备份**——只拷账号文件没有密钥会解不开（会明确报错，不被当空库覆盖）。回收站 `*-accounts-trash.json` 已于 **2026-12-31 P69** 纳入同一加密信封与迁移清单（`CRED_FILES` 共 10 个文件，见「已收口」P69 条） | `src/creds-crypto.js`；`src/admin/routes/creds.js` |
| **搭子双端签到的「多 300」真机复测（P45，2026-12-29）** | 双端签到已实现（网页端 + PC 端各出结果、按端记账，见 `docs/LANDING-2026-12-29-P45.md`），但真机验收当天两个账号两端都 `has_issued=true`：服务端 00:00 自动发一笔 500 分 `login_bonus`，对已领端补发 PC POST 余额差额为 0。**需在某端 `has_issued=false` 的日子**跑 `node test/probe-dumate-dual-checkin.js --yes` 记录两端 `totalPoints` 差额，确认社区所说「网页端 200 + PC 端 300」是否成立；若服务端恒自动发 500 且两端 claim 均 no-op，则双端收益是可观测性而非多加 300，**owner 2026-12-29 拍板：保留双端动作，每天两端各打一次**；等 `has_issued=false` 的日子复跑探针再定去留 | `src/dumate-web.js` 的 `pcLoginBonusInfo`/`pcClaimLoginBonus`；`test/probe-dumate-dual-checkin.js` |

## 已知缺口（有代码证据，暂无法离线闭环）

| 缺口 | 说明 | 代码位置 |
|---|---|---|
| **搭子签到的上游版本闸门（P27 核实，2026-12-27）** | 上游对 `POST /api/dumate/points/loginBonus` 按客户端形状放行：web 头（或只加 version/UA/type/xrw/device/csrf 任一单变量）→ **410105**「您当前版本无法参加此活动」，整套桌面头才过（2026-12-21 真机 A/B，原始行在 `data/probe-dumate-checkin-30.json`）。v2.4.0 起 `claimLoginBonus` 已带桌面形状头；`DUMATE_DESKTOP_VERSION` 默认 `1.0.100` 是**模块加载时**读的常量，上游再提门槛时改 env 后要重启网关。失败已可观测（`error_code` + `CHECKIN_ERROR_HINTS` 的 410105 提示）；旧版（<v2.4.0）只能升级 | `src/dumate-web.js` 的 `desktopActivityHeaders` / `claimLoginBonus` / `CHECKIN_ERROR_HINTS` |
| `/v1/files/upload` 的 `file_uuid` | 需 ACP 会话下发，端点形状可用但对话中无法引用已上传文件 | `src/server.js` 的 `handleFileUpload` |
| `/v1/voice/polish` 真机 401 | 协议已就绪，上游按账号/灰度开放；开放即用 | `src/qwenwork/voice.js` |
| 需要官方机器身份的端点 | 订阅周期 `/algo/api/v3/user/status`、隐藏推理模型 —— device flow 账号不带 machine_id/machine_token，需真实指纹 | `CLAUDE.md`「调研缓办清单」 |
| 平台能力边界 | TRAE `remote.js` / `solo.js` 两条子链路图像仍是占位降级（千问办公图像已于 2026-12-30 P60 P0-1 改为 `imageUrls` + content 数组透传，Qoder 早已走 `imageUrls`）。**2026-12-30 P63 已在 README 如实标注**（主链路透传、两条子链路占位），代码能力未变 | `src/traework/remote.js` / `src/traework/solo.js` |
| **搭子每日奖励的两条真机路径待复测（P47，2026-12-29）** | 分享广场 claim 当天返回 `rewardCount=0`（无可领），未观测到「+10 入账」；新手引导 `progress/action` 未真机执行（偏好选择不代做，账号 stage 也未到 `start_task`）。**需在有可领分享奖励的日子**跑 `node test/probe-dumate-rewards.js --yes`，并另找一个 `stage=start_task` 的账号验证「action → status=completed → totalPoints 差额」。本轮真机预算记账有失误（管道截断可能导致 6→9 次），见 `docs/LANDING-2026-12-29-P47.md` §4 | `src/dumate-rewards.js`；`test/probe-dumate-rewards.js` |
| **P47 真机探针的预算纪律** | 探针输出**不要用 `| head` 截断**：EPIPE 发生前脚本可能已把后续写请求发出，事后无法证明请求数。以后一律 `> 文件` 再查看 | `test/probe-dumate-rewards.js` |

## 已具备能力（登记，非待办）

- **G6 可选真实设备 ID（P51，2026-12-30）**：搭子 `X-Dumate-Device-Id` 新增真实来源
  `DUMATE_DEVICE_ID`（显式值）→ `DUMATE_DEVICE_ID_FILE`（桌面 `device_id.json` 路径，
  `auto` 用平台默认位置）→ 现有每账号虚拟生成。真实值整机共享、不落账号库，读失败静默
  回退；两个变量都未设时默认路径逐字不变（文件来源显式 opt-in）。聊天/签到/参考图 BOS
  三条链路同源。**收益（严格模型少报 `required headers invalid`）仍是开源推测、未真机
  验证**；多账号共用一个 ID 的关联/连坐取舍见 `docs/LANDING-2026-12-30-P51.md`。**不是
  待办**，除非 owner 要改成默认自动读取桌面文件。
- **搭子每日奖励（P47，2026-12-29）**：分享广场每日奖励可一键/随自动签到领取，
  新手引导只领 `start_task` 之后的奖励；按 `totalPoints` 差额记账、`daily-rewards.jsonl`
  按天幂等；管理端有手动入口与批量明细。能自动/需手动的边界见
  `docs/LANDING-2026-12-29-P47.md` §0。**不是待办**，除非 owner 决定让用户在管理端
  显式选择新手引导偏好（当前刻意不代选）。

## 本地与远端同步状态

- **当前（2026-12-31，v2.5.9 已发布）**：`main` 已含 v2.5.9（tag `v2.5.9`、Release 出包），`develop` 含 P63/P64/P65/P66/P67；P68 在工作树分支 `feat/p68-20261231` 上完成（仅本地 commit，未 push、未开 PR、未发版）。P67 分支 `wearetheone777/p67-date-guard-residue`（Orca 工作树 `butterflyfish`）同流程，P65 已并回本地 `develop`、推送 `origin/develop`；P64 分支 `wearetheone777/p64-qwen-status-normalize`（Orca 工作树 `amphipod`），P63 再早一批（`feat/p63-20261230`）。
- 本仓库约定：push / 开 PR / 合并 / 发版 / 改远端 issue 状态都必须用户明确要求后才做。

### 历史：v2.5.1 发布前的领先记录（保留原文，数字是当时的）

- `develop` 已本地快进合入 P2–P8 链（P6 批 + P7 批 `feat/p7-gateway-hardening-20261225` + P8 批 `feat/p8-gateway-semantics-20261225`；当前 @ 本地 `develop` 最新提交，仍未 push）；P6/P7/P8 工作树（`.worktrees/feat-p6-protocol-parity-20261225`、`.worktrees/feat-p7-gateway-hardening-20261225`、`.worktrees/feat-p8-gateway-semantics-20261225`）保留未删。
- P21 批（`feat/p21-20251225` / `.worktrees/feat-p21-20251225`）合回后 `develop` 领先 `origin/develop` **85** 个提交（83 + 本批 2），仍未 push。
- P22 批（`feat/p22-20251225` / `.worktrees/feat-p22-20251225`）合回后 `develop` 领先 `origin/develop` **87** 个提交（85 + 本批 2），仍未 push。
- P23 批（feat/p23-20251225 / .worktrees/feat-p23-20251225）合回后 develop 领先 origin/develop **89** 个提交（87 + 本批 2），仍未 push。
- P25 批（feat/p25-20251225 / .worktrees/feat-p25-20251225）合回后 develop 领先 origin/develop **95** 个提交（93 + 本批 2），仍未 push。
- P26 批（feat/p26-20251225 / .worktrees/feat-p26-20251225）合回后 develop 领先 origin/develop **97** 个提交（95 + 本批 2），仍未 push。
- P27 批（issue #34，2026-12-27，分支 `feat/p27-20261227` / 工作树 `p27-issue34`）：**未合并回 develop**——2.5 导入问题的复核（引用 P2 修复）与 1.0 签到的可观测化只在分支上；详见 `docs/LANDING-2026-12-27-P27.md`。→ **2026-12-27 已随 v2.5.1 发布。**
- P30 批（v2.5.1 发版候选，2026-12-27，分支 `release/v2.5.1` / Orca 工作树 `release-v251`）：P27 / P28 / P29 按序合并 + 版本号 2.5.1 + 三处文档冲突手工解决 + 全量离线回归全绿；**未合并回 develop、未 push、未打 tag**，对外动作等 owner 点头。详见 `docs/LANDING-2026-12-27-P30.md`。→ **2026-12-27 已随 v2.5.1 发布**（见上方「当前」）。
- P9–P20 各批工作树（`.worktrees/feat-p9-*` … `.worktrees/feat-p20-20251225`）仍在本地，分支保留未删；P20 合回后 `develop` 领先 `origin/develop` **82** 个提交，仍未 push。
- P5 及之前的 `.worktrees/p1-*..p5-ops` 工作树仍在本地，分支保留未删。

## 已收口（本文件登记，不再重复做）
- **P69 · 账号回收站落盘加密（2026-12-31，收口 P56 §4，零真机请求）**：
  `*-accounts-trash.json`（五通道回收站，凭据原样保留）不再是明文——`src/admin/trash.js`
  的 `readEntries`/`writeEntries` 改走 `src/creds-crypto.js` 的 `readJSON`/`writeJSON`
  （AES-256-GCM 信封 + 0600 + 原子 rename）；旧明文回收站读兼容（一次性告警）；
  坏 JSON / 坏信封 / 错 key / 缺 key 一律 fail-closed（写路径拒绝、列表标 `corrupt:true`、
  文件字节不变）。`creds-crypto` 新增 `TRASH_FILES`（shape:'array'）与合并清单
  `CRED_FILES`（5 账号 + 5 回收站），`migrateAll()` 与 `/api/admin/creds/status`、
  `POST /api/admin/creds/migrate` 覆盖 10 个文件（幂等；状态接口按 shape 数条目数）。
  `test/unit/p69-trash-encrypt.test.js` 5 项先红后绿；`trash-store.test.js` 落盘断言改解信封
  （13 项语义断言保留），`verify-trash-api.js` 同改。全量 `npm test` / `npm run verify` 全绿。
  详见 `docs/LANDING-2026-12-31-P69.md`。
- **P68 · MaaS 默认路径补白名单与池闸门（2026-12-31，零真机请求）**：
  收 P61 §7 登记缺口：`DUMATE_QWENWORK_MAAS_POOL` 关闭（默认）时 `maas.send` 的
  `sendSingle` 只用 `authStore.preferred()`，Key 的 `account_allowlist` 与池的冷却/熔断/
  模型负缓存/凭证失效都不生效，结果也不喂池。换票前补两道**只读**闸门：① 白名单
  不放行（含显式 `opts.account`/`deps.account`）→ 不换票、不发 MaaS，原样回落应用链路；
  ② 非显式账号在池里 `availability` 不可用 → 回落，由应用链路按同一池状态选号。
  通过后仍**只打 preferred 一个号**（不换号、不读 `findUsable`、不写粘性/在途帽）；
  成功 `noteSuccess` + 清 `lastError`，真实上游 HTTP 错误（非探针）`noteError` + 写
  `lastError`，`NO_CRED`/网络层/探针/显式账号不喂池。顺带对齐 `channelPool.availability`
  候选过滤补 `!credentialDead(a)`（与 `pickCandidate`/`pickRetryCandidate` 同源）。
  `test/unit/p68-maas-default-allowlist-pool.test.js` 11 项新增（离线）；
  `qwen-maas-pool.test.js` 默认关用例随语义更新；夹具抽到
  `test/unit/helpers/maas-fixtures.js`。全量 `npm test` 3096 绿、`npm run verify` 全绿。
  详见 `docs/LANDING-2026-12-31-P68.md`。
- **P67 · 日期/时间守卫残留收口（2026-12-31，十一处，零真机请求）**：
  收 P35 §4 登记、P65 列为「刻意未改」的那批「不抛错、只产出 NaN 字段 / 窗口比较恒 false」
  的同类点，判据统一走 `src/time-value.js`：① `usage-agg` 的 `hourScope` / `dayScope`
  坏值回 `null`（不再造 `h:NaN-NaN-NaNTNaN` / `d:NaN-NaN-NaN` 假桶），`addEntry` 坏 ts 归 `now()`
  （`1e20` 也归入），`localHourFloor` 坏值回当前本地整点，`rollup` / `snapshot` 坏时钟回落；
  ② `stats.js` / `usage.js` 的 `dayKey` 坏 ts 回 `null`、按天循环跳过；③ `logarchive` 的
  `dateStrOf` 坏 ts 回落当前本地日（不再写 `run-NaN-NaN-NaN.jsonl`）、`dosDateTime` 回落到
  ZIP 规范下限（1980-01-01）；④ 千问日聚合坏 ts 跳过；⑤ `traework/makeup.windowState` 坏 now
  判**未开窗**（原先反而 `open:true` 会触发真实补签）；⑥ `traework/guard` 的 `dayKey` /
  `dayStart` 坏值回落当前时刻（`dayStart` 回 NaN 会把全部历史当成今日用量）；
  ⑦ `qoder/credits.dayKey` 坏值 `null` + `admin/routes/qoder.js` 按天循环跳过。
  `workbuddy/usage.js` 的 `rfc3339Cn` 已核不可达（唯一调用方传内部构造的有效 Date）故不改；
  `makeup.shouldCatchUp` / `plan` 的坏 now 也**已核不可达**（生产调用方不传 now），留作登记。
  `test/unit/p67-date-guards-nan.test.js` 18 项先红后绿（修前 15 红）。全量 `npm test` 3085 绿；
  `npm run verify` 68 项绿 + `verify-qoder-read-idle.js` 单跑绿（run-all 并发已知串扰）。
  详见 `docs/LANDING-2026-12-31-P67.md`。
- **P66 · 千问办公三项差距补齐（2026-12-31，零真机请求）**：
  ① **PAT 登录**（差距表 #14）：`login.exchangePat` + `POST /accounts/pat` + 账号页入口；缺 `refresh_token` 不落盘、错误文案脱敏 PAT。
  ② **确定性会话 UUID**（#12，`DUMATE_QWENWORK_STABLE_SESSION` 默认关）：由 system+首条 user 的既有粘性种子 + 账号 id 推导 v4 UUID，多轮共享 Prompt Cache；关闭时逐字不变。
  ③ **账号×模型矩阵 + 降级链**（#11）：成功自愈该格（`noteModelSuccess`）、矩阵可读（`modelMatrix` + `/status` 字段 + 只读卡片、`kind` 落盘）、模型降级链（`degrade.js`，默认关，仅「全账号模型不可用 + 一帧未下发」时换模型，事实进头/日志）。403 熔断本身已有、未改判据。
  测试新增 46 项（PAT 10 / 会话 10 / 矩阵 8 / 降级 18），全量 `npm test` 3067 绿、`npm run verify` 69 脚本绿、`web` 构建过。**PAT 真机与会话缓存收益量化未做**，已在上方「等用户拍板 / 需真机授权」登记。详见 `docs/LANDING-2026-12-31-P66.md`。
- **P65 · 时间戳/日期守卫残留收口（2026-12-31，六处，零真机请求）**：
  收 P32 §4 / P35 §4 登记未修的**高风险同类点**：① `records.dailySummary` 超界/坏时间戳跳过（原抛
  `RangeError` 让签到日历端点 500）；② `shouldCatchup`（keepalive / qoder / workbuddy）坏
  `last_run_at` 按未知处置**不补跑**（原多补一轮且每次重启再补；三通道同判据）；
  ③ `aggregateExpiring`、④ `expiryDistribution`、⑤ traework `dayKey` 坏值不产 `NaN-NaN-NaN` 日期键
  （归不进任何一天 → 跳过）；⑥ 千问收编坏 `expiresAt` 显式跳过写回（行为不变、日志说真原因）。
  判据抽成 `src/time-value.js`（`finiteMs` 判 `new Date(n).getTime()` 有限，覆盖 `1e20` 这种
  「有限但超 Date 范围」的值）。`test/unit/p65-date-guards.test.js` 12 项先红后绿（修前 6 红）。
  P35 §4 里「不抛错、只产出 NaN 字段」的那批在 P65 时**刻意未改**，→ **2026-12-31 P67 已收口**
  （`usage-agg` / `stats` / `usage` / `logarchive` / 千问日聚合 / `makeup.windowState` /
  `traework/guard` / `qoder/credits`；`workbuddy/usage` 已核不可达，
  `monthly-billing` / `alerts` / `anthropic-models` 判定非同类），见上方 P67 条。
  详见 `docs/LANDING-2026-12-31-P65.md`。
- **P64 · 千问应用链路 HTTP 状态码归一 + 搭子 embeddings 真机补证（2026-12-31）**：
  ① 应用链路 `index.runOnce` 补 `upstreamStatusError(res)`——非 2xx 且信封认不出（空体 / HTML / `{"success":false}`）时按上游错误抛，走既有协议封套；`{"code":401}` 的判错行为不变。流式分支同根：`chat.postStream` 对非 2xx 不吐帧、不补 `[DONE]`，只回 `{status,headers,raw}`。`test/unit/qwen-upstream-status.test.js` 9 项先红后绿（修前 6/9 失败）。
  ② embeddings 形状补齐（**2 次请求**）：维度 2560；批量 `input: string[]` 可用（3→3，index 0..2 对齐，各 2560 维）；usage 单条 6 / 三条 26 tokens；余额两位小数未见变化（不推断免费）。`probe-dumate-embed.js` 新增 `--probes=` / `--embed-input=batch`（默认不变）。详见 `docs/LANDING-2026-12-31-P64.md`。
- **P63 · 9084 `sendJSON` 已发头收口 + 过时注释/README 反向核对 + P62 未核实项真机收口（2026-12-30）**：
  ① 9084 `sendJSON` 在 `headersSent` 后不再静默 `return`（按 9080 `safeSendErrorJSON` 口径 `safeEnd` + 日志；当前不可达，防将来新增出口挂连接），`test/unit/p63-web-gateway-sendjson.test.js` 3 项先红后绿；
  ② `src/` 的 9082/9083 注释复核（5 处均为带说明的历史叙述，规则 G 已守）+ 5 处测试注释改为现役端口（网关 9080 / 管理端 9081）+ README 图像覆盖/TRAE 子链路/零依赖口径/ASR 前缀对齐代码；
  ③ P62 三项「未核实」真机收口：应用链路**流式**逐轮账单可查（-0.0017）、多轮同 `session_id` 不同 `turn_id` 的账单分开归属（各 -0.0024，修复重试轮离线锁同一形状）、多账号 `account_id` 归属正确（应用链路换票失败→账号 2；MaaS 池 401→201 真实故障转移）。每日积分保护仍只有离线测试（无真实日额度）。详见 `docs/LANDING-2026-12-30-P63.md`。
- **P62 · 千问 MaaS 池选号 + 应用链路逐轮账单（2026-12-30，①②③）**：
  ① MaaS 链路新增**默认关**开关 `DUMATE_QWENWORK_MAAS_POOL=1`，开启后与 `index.send` 共用同一套选号（`filterCandidatesByKey` 白名单 + `pickCandidate` 冷却/熔断/粘性/FEFO + 故障转移），关闭时行为与 P61 逐字一致；换票按账号缓存、流式已吐帧不换号、失败封套与主链路共用 `index.summarizeAccountErrors`。顺带修 `post`/`postJson` 只为 https 的问题（本地桩/自定义基址可用 http）与非流式 SSE 原文被消费导致聚合失败的问题。
  ② 9080 四协议全链路冒烟已入库：`test/p62-qwenwork-maas-gateway.test.js`（桩上游，OpenAI/Anthropic/Responses/Google × 流式/非流式，tools/reasoning/usage）；另真机 1 次 OpenAI 形状经 9080+MaaS 200（`qwen3.8-flash`）。
  ③ **应用链路 `session_id` 可查账单已真机核实**（P61 的「未核实」推翻）：一次应用链路请求后 `.../turns/{request_id}/details` 回 `-0.0011 credits`（随机 id 对照 404）。接线为**默认关**的 `DUMATE_QWENWORK_TURN_BILLING_APP=1`，打开后替代余额差值（不叠写，避免同一 req_id 重复计数），未结算不记。详见 `docs/LANDING-2026-12-30-P62.md`。
- **P61 · 千问 MaaS 原生能力（2026-12-30，⑦）**：`maas.js` 出站补齐 `reasoning_effort`（含 `模型@档位`）、`parallel_tool_calls`/`stop`/`seed`/采样惩罚、`developer→system`、流式 `include_usage`；图像走 `vision.normalize`+上限校验；聚合修「无 index 的整包 tool_calls 被并成一个」与 id 丢失；补桌面 `x-mm-*`/`x-session-id` 头与换票 `session_id`。**真机验过 OpenAI 形状的 tools/图片/流式 usage**；**Gemini / Anthropic 形状只有离线回路测试**，网关 9080 全链路未跑（需起网关，属用户决定）。详见 `docs/LANDING-2026-12-30-P61.md`。
- **P61 · 千问额度三桶 + 每日积分保护（2026-12-30，⑧-a，保护默认关）**：`wallet-buckets.js` 按 `valid_to` 距离推导 daily/30d/longterm 与到期；`protect.js` 在 `DUMATE_QWENWORK_DAILY_PROTECT=1` + 显式阈值下把 daily 见底的账号暂停到次日 0 点（CST）。与社区（cpa-qwenwork）两处刻意偏离：阈值必须显式、必须有可保护对象（真机 `daily=0/longterm=0` 时照抄会封整条通道）。**保护触发路径只有离线测试**——当前账号没有真实每日额度可烧。详见 `docs/LANDING-2026-12-30-P61.md` §3。
- **P61 · 千问逐轮账单归因（2026-12-30，⑧-b）**：MaaS 链路按 `x-mm-client-request-id` 查 `qwenwork.cn` 的 `.../turns/{tid}/details`，把 `transaction_amount`（0.0001 精度）写进 `qwenwork-credits.jsonl`（`source:'turn'`），请求日志加 `qw_source`/`qw_turn_amount`。**真机三次请求全部结算**（0.0056 / 0.002 / 0.0029 credits）。**应用链路未接**（`session_id` 不是桌面会话，归属未核实）。详见 `docs/LANDING-2026-12-30-P61.md` §4。
- **G9：搭子出站 `extra_parameters` 抬头（2026-12-30，P59，默认关）**：`DUMATE_DUMATE_EXTRA_PARAMS=1` + `DUMATE_DUMATE_REQUEST_SOURCE` / `DUMATE_DUMATE_USER_DOMAIN_ID` 时，往搭子 chat 请求体**顶层**加 `extra_parameters`（缺省不写键、两个都没配不加）；只对 `needsModelMap` 路径生效，默认行为逐字不变。**依据只有开源样例**（magpie-dumate-enterprise-neumate / magpie-dumate-plus）：字段存在确证，是否必要/被接受**未真机验证**——要收口到「有收益」需一次真机 A/B（本批零真实请求）。实现 `src/dumate-extra-params.js` + `src/dumate-outbound-options.js`；测试 `test/unit/p59-outbound-options.test.js`、`test/p59-outbound-options-e2e.test.js`。详见 `docs/LANDING-2026-12-30-P59.md`。
- **G11：自动路由模型默认关思考（2026-12-30，P59，默认关）**：`DUMATE_DUMATE_AUTO_NO_THINKING=1` 时，自动路由模型（`model-text` / `dm-auto-model/*`）且客户端没给档位才补 `thinking:{type:'disabled'}` + `enable_thinking:false`（与 `none` 档同口径）；显式档位/指定模型/非搭子通道不动。**效果只有开源观察（省积分、降延迟），L1/L2 后端是否认这组开关未验证**；默认关是因为会改变用户预期、可能影响质量。实现 `src/dumate-auto-nothink.js`（必须在 `dumateReasoning.apply` 之前调用）。详见 `docs/LANDING-2026-12-30-P59.md`。
- **MCP 写入侧第二批：`checkin-all` / `pool` / `schedule`（2026-12-30，P58，owner 逐项拍板通过）**：`--mcp-allow` 新增 `checkin-all`（`checkin_all`：一键签到 + 一键领奖励，复用 `doCheckinAll`/`doRewardsAll` 的并发 4 + 逐条兜底，两批各写审计）、`pool`（`pool_control`：单账号 freeze/revive/pause/resume/balance，**confirm 必填**、freeze 钳 ≤24h、无 all）、`schedule`（`get_schedule` 只读落盘配置 / `set_schedule` 改保活/自动签到/告警且**拒绝任何 rate+monitor 参数** / `run_keepalive` 单飞触发）。**`config`（`update_config`）按拍板不实现**——`config` token 仍按未知启动失败。排程类工具只写共享配置文件、不在 MCP 进程架定时器（管理端下次启动/重排采用），跨进程语义与偏离见 `docs/LANDING-2026-12-30-P58.md`。测试 `test/unit/mcp-write-tools-batch2.test.js` 16 项（零上游）。
- **MCP 写入侧第一批：`checkin` + `claim_rewards`（2026-12-30，P54，owner 对 P53 设计稿拍板通过）**：`src/mcp-server.js` 从「只有三只读工具」扩到**默认只读 + `--mcp-allow` 启动参数白名单**（不读 env；未知 token 启动失败；无该参数时 `tools/list` 逐字不变、写工具不注册）。本版两个 token：`checkin`（单账号双端签到）与 `rewards`（单账号每日奖励）；`get_status` 的 `accounts[]` 补非敏感 `id`；写工具惰性 require `admin/routes/accounts`，只读模式不拉起管理端依赖；返回只给白名单字段（不透传 `info`），错误码 `write_tool_disabled` / `invalid_args` / `invalid_kinds` / `unknown_account` / `upstream_error`（带 410105 等业务码）/ `internal_error`；成功与失败都落 `data/admin-audit.jsonl`（`actor='mcp'`）。测试 `test/unit/mcp-write-tools.test.js` 18 项（零上游）。**后续候选未实现**：`pool` / `config` / `schedule` / `checkin-all`——传对应 token 会按未知 token 启动失败，要开需另走设计/实现并在 `WRITE_CAPABILITIES` 登记。详见 docs/LANDING-2026-12-30-P54.md。
- **搭子 rerank / qianfan-ocr（2026-12-30 拍板：不接，只留 embeddings）**：P50 真机 4 次内确认两个能力都可用（`POST /gateway/apis/v1/rerank` 200、`POST /gateway/apis/v1/chat/completions` 带 `qianfan-ocr` + data URI 200，见 docs/LANDING-2026-12-30-P50.md）。owner 2026-12-30 拍板：**不接**——只留 embeddings（已接进 `/v1/embeddings`）；证据与协议形状留在 LANDING 与 BACKLOG 备查，将来要接无需重新探能力。
- **G4：管理端上传 auth.json + .cookie-key 导入账号 + 桌面 Cookie 自动同步（2026-12-29，P48，owner 拍板）**：Docker/服务器部署此前只能靠本机路径或手动粘贴。新增 `POST /api/admin/accounts/import-auth`（JSON 体：`auth` 文本/对象 + `cookieKey` base64；复用 `auth-import` 解密，同 bceAccountId 更新不重复新建；400 `cookie_key_required`/`invalid_cookie_key`/`decrypt_failed`/`invalid_auth_json`，413 走路由 `maxBody`）；新增 `src/desktop-auth-sync.js`（默认关，按 auth.json mtime 只续已有账号 cookie，不新增）与管理端点 `GET/POST /accounts/desktop-sync` + `/run`。响应/审计不含 cookie；顺带修 `accounts.cookieSummary.has_bduss` 曾外传整条 BDUSS 的既有泄露。详见 docs/LANDING-2026-12-29-P48.md。
- **OpenAI 标准 `/v1/images/edits`（multipart 参考图生图）（2026-12-29，P46，owner 拍板 OSS P0 三项之一）**：标准 OpenAI SDK 的 `images.edits()` 之前打不通本项目（旧 `/v1/images/generations` 只认 JSON + 私有 `image_urls`）。落地 `POST /v1/images/edits`：`multipart/form-data`（`image` 可多张 + `prompt` + `model`/`n`/`size`/`response_format`）→ 图片字节按魔数校验 PNG/JPEG/WEBP → 转 dataURL 喂现有 `media.generateImage`（复用 P42 A 路，未重写生图链路、未新增 BOS 上传）→ 回 `{created, data:[{url}|{b64_json}]}`。鉴权/配额/通道约束沿用统一鉴权段；只支持搭子生图，其它通道前缀如实 400 不静默回落；`mask` 不支持（400）。`src/media-edits.js` + `src/server.js` 路由/鉴权分支；`test/unit/media-edits.test.js` 21 项；真机 1 次计费生图 200。详见 docs/LANDING-2026-12-29-P46.md。**后续（未做）：`/v1/images/generations` 是否也接受 multipart、edits 的 `mask` 能力、多图参考的上游支持度未测。**
- **生图参考图（图生图）BOS 上传（2026-12-29，P42，owner 拍板）**：原「能力扩展池」条目收口。真机探针按「先判最便宜的路」顺序走完两条路：**A 路成立**——`image_generate_v3` 的 `imageUrls` 直接接受 dataURL（`data:image/...;base64,...`），1 次真机生图即通，**无需 BOS 即可用**；**B 路同样端到端可用**——`sessionToken` → BOS PUT 图片 → 预签名 GET URL → 生图，复用 ASR P1-4 的签名机制（`src/media-bos.js`，不重复造第二套签名）。落地：管理端 `POST /api/admin/media/reference-image`（admin-only、魔数白名单、400/413/415/503/401/502 错误码明确）+ 媒体页参考图上传最小交互；生图调用方传 dataURL 或 BOS URL 都直接透传（不自动上传，A 路已是最便宜路径）。详见 docs/LANDING-2026-12-29-P42.md。
- **P25 五秒残余窗口（2026-12-29 拍板：不修）**：`/v1/usage` 的额度视图已是「`key-quota.json` 落盘账本 + 本进程 pending」，跨进程偏低已消除；残余只影响**显示**——另一进程 `src/key-quota.js:24` 的 `FLUSH_MS = 5000` 防抖周期内还没落盘的增量看不到，而限额执行走各自进程内视图，不受该窗口影响。owner 决定**保持现状**：`quota_note` 里的偏差说明保留，不引入 IPC/共享内存（收益是让一个自查数字精确 5 秒，成本是新的一条跨进程依赖与故障面）。详见 docs/LANDING-2026-12-25-P25.md。
- **倍率自动重测的默认值（2026-12-28 拍板）**：保持**出厂关闭**、漂移阈值 15% 不变。理由：探针本身是计费请求，等真实有人被烧到再开；开启路径与日上限已在 P1-2 落地，需要时管理端一键打开。
- **v2.5.1 已发布（2026-12-27）**：PR #36 合入 `main`（`91f4e9e`）、tag `v2.5.1`、Release 出包（zip + sha256），正文按 CHANGELOG 的 2.5.1 段改写；`develop` 已并流并推送。issue #32 / #34 / #35 均已回复并按已修复关闭。
- **P2-6 交互窗口节流（2026-12-28 收口，owner 拍板）**：社区传说的「账号级 90s 窗口」经 P31 真机探针证伪（18 次请求零 429、同账号 2/4 并发正常），owner 决定**不实现**——默认值与开关都不加；要摊平消耗继续用 `throttle` 的 `dumate.inflightMax`（默认 4）与 `minIntervalMs`（默认 0），面板热改即可。`x-ratelimit-*` 已进埋点（P33）供后续判定共享桶。详见 docs/LANDING-2026-12-27-P31.md、docs/LANDING-2026-12-28-P33.md。
- **P2-5 live 真机冒烟收口（2026-12-28，P36 + P39，分支 feat/p36-20261227 / feat/p39-20261227）**：
  P36 把 `verify-live-smoke.js` 强化为**逐协议断言 401 封套**（OpenAI / Anthropic 两类形状 +
  `error.code='unknown_key'` + 401 不得带 `source`），新增 `test/verify-web-gateway-live.js`
  覆盖 **9084 入口**（独立端口闸门、`/health` 身份、鉴权 401 封套、模型清单同源与 Anthropic 分页，
  零计费；9084 默认不强制鉴权时只读清单、**一个 POST 都不发**），`test/helpers/live-gate.js`
  登记 9084 目标。P39 把**真调模型**那一段也纳入 `--live`：`verify-ccswitch.js` 重写为带断言、
  2 次真实请求（OpenAI chat + Anthropic 流式），新增 `verify-web-gateway-tools-live.js` 验
  **9084 工具调用往返**（1 次请求，2026-12-27 真机实测**通了**：`model-text` 344/40 tokens、
  `tool_use` + `stop_reason='tool_use'`）；预算 5 次封顶（`REAL_REQUEST_BUDGET`，P41 从 3 扩量）、
  默认不发（`DUMATE_LIVE=1` 才发）。**P41（2026-12-29）补齐 P39 剩下的两项**：① 9080 的
  `/v1/responses`（Codex 真实 wire_api，非流式）与 9084 的**流式**工具调用（Claude Code 实际
  发法）都已进 `--live`（ccswitch 3 次 + 工具脚本 2 次，顶格 5 次；`qwen38-flash` 经 1 次
  真机探针确认支持 tools，两条工具断言改用它）；② 真实消耗仍无法从余额差精确读出（同账号
  其它客户端流量会混入，本次 15s 空窗实测余额掉 6.28），只能按 token × 实测单价折算。详见
  `docs/LANDING-2026-12-28-P36.md`、`docs/LANDING-2026-12-28-P39.md` 与
  `docs/LANDING-2026-12-29-P41.md`。
- **P37 批：`/health` 新增 `gatewayPaused`（2026-12-28，分支 feat/p37-20261227）**：
  `/health`（含 `/ping`）**只新增** `gatewayPaused: boolean`，值来自 `traeRuntime.Load()`
  每请求热读；`status` 恒 `'ok'`、HTTP 仍 200、既有字段逐字不变（暂停不改 liveness）；
  9084 同口径；管理端仪表盘「上游状态 → 数据面」显示已暂停/正常。原先登记的
  「可选后续（P8 探针记录，未立项）」由此收口。补 `test/unit/p37-health-paused.test.js`
  4 项（先红后绿）。详见 docs/LANDING-2026-12-28-P37.md。
- **P38 批：非流式 1xx 保活默认值改关（2026-12-28，分支 feat/p38-20261227，owner 2026-12-27 拍板）**：
  `DUMATE_INFO_KEEPALIVE_NONSTREAM` 默认从「开」翻成「关」，语义收口为**白名单开**——
  只有显式 `1/on/true/yes` 才发非流式 102，未设置/空/`0/off/false/no`/任何非法值一律关
  （fail-safe）。依据仍是 P23 的实测：python 栈把 102 当最终响应、200ms 级返回空正文；
  流式保活不动，调用点零改动。补 `test/p38-nonstream-keepalive-default.test.js` 5 项
  （四组语义 + 真实网关端到端，先红后绿），并同步 p22/p23 测试与 verify 脚本的显式打开。
  详见 docs/LANDING-2026-12-28-P38.md。
- **P35 批：三处「时间戳/数值未守卫」缺口（2026-12-28，分支 feat/p35-20261227）**：
  P32 在 `docs/LANDING-2026-12-28-P32.md` §4 登记、按「只修一处稳健性」纪律留下的三处同类点已收口：
  `points-agg` 的 `granted_at`（`aggregateByDay` + `aggregateBySource`，外部数据可达、坏值抛 RangeError）、
  `langfuse-export` 的 `entry.ts`（坏值抛 RangeError 打挂整批导出）、`task-caps` 的 `beijingDay` /
  `dayStartMs`（前者抛、后者静默 NaN 让按日比较走错分支）。口径同 P32：`Number.isFinite` 守卫 +
  按各端点既有语义回落（跳过该条 / 回当前时刻），正常路径逐字不变。补
  `test/unit/p35-timestamp-guards.test.js` 7 项（先红后绿：修前 4 项红）。其余同类点只在落地记录里
  **登记未修**。详见 docs/LANDING-2026-12-28-P35.md。
  → **2026-12-31 P65 已把 §4 里风险最高的六处收口**（`records.dailySummary`、三通道
  `shouldCatchup`、`aggregateExpiring`、`expiryDistribution`、traework `dayKey`、千问收编
  `expiresAt`），见上方 P65 条与 `docs/LANDING-2026-12-31-P65.md`。
  → **同日 P67 把剩下的「不抛错、只产出 NaN」那批也收口了**（`usage-agg` / `stats` / `usage` /
  `logarchive` / 千问日聚合 / `makeup` / `guard` / `qoder`），§4 已无未处理项；
  `workbuddy/usage.rfc3339Cn` 与 `monthly-billing` / `alerts` / `anthropic-models` 见上方 P67 条的判定。
- **P33 批：`x-ratelimit-*` 上游限流余量可观测（2026-12-28，分支 feat/p33-20261227）**：
  搭子**流式**响应头的四个值原样落进 `requests.jsonl`（`up_ratelimit_*`），管理端请求日志
  详情展示；**只记录不改行为**（不降速/不排队/不动 429 与冷却），头不存在不写字段、非流式不产生、
  无新环境变量。补 `test/unit/p33-ratelimit-headers.test.js` 5 项 + 端到端
  `test/unit/p33-ratelimit-log.test.js` 1 项（先红后绿）。详见 docs/LANDING-2026-12-28-P33.md。
- **P32 批：非请求面的 `new Date(x).toISOString()` 空值守卫（2026-12-28，分支 feat/p32-20261227）**：
  `qwenwork` 的 `GET /status` 与 `keepalive` 的 `GET /health` 两处时间字段加 `Number.isFinite` 守卫
  （`system.js` 同口径），坏串不再抛 `RangeError`——前者从「整段账号信息丢失 + 通道报错」恢复为
  「账号信息照常、时间字段 null」，后者从 500 恢复为 200；保留原 falsy→null 语义（0/空串不变）。
  补 `test/unit/p32-null-timestamp-guard.test.js` 5 项（先红后绿）。详见 docs/LANDING-2026-12-28-P32.md。
- **CI（Node 22）把 2 个 pending 用例判成 cancelled（2026-12-27，PR #36）**：
  PR #36 两条 CI 均红但汇总 `fail 0 / cancelled 2`。按 CI 口径在 **Node 22（22.24.0）** 稳定复现，定位 `test/unit/body-limit.test.js` 的 `waitForBodyEnd…` 与 `drain()…`：`waitForBodyEnd()` 的兜底计时器是 `unref()` 的（生产上由 socket 持有事件循环），测试假流不占句柄 → Node 22 运行器把「事件循环已空、Promise 仍 pending」判 cancelled（Node 26 不会）。该函数是 P7-C（`58dc55d`，v2.5.0 之后）才加的，属 develop 从未进 CI 的提交，**不是 P27/P28/P29 引入**。修法只动测试：ref'd 保活句柄 + 每例 10s timeout，断言不变。证据与复验命令见 docs/LANDING-2026-12-27-P30.md §10。
- **P29 批：告警事件历史流水（#32「事后能翻账」）（2026-12-27，分支 feat/p29-20261227）**：
  - P1-2 的 `rate_drift` 告警只存 `alerts-state.json` 的活跃快照，恢复后即删，事后翻不到。
    补 `data/alert-events.jsonl` 只追加流水：`assess()` 把 **fired / silence / resolved**
    三种结局都落盘，每条带 `rule`/`object`/`level`/`message`/`ts` 与 `trigger`
    （`auto`=排程、`manual`=界面点评估，事后区分责任来源）。`silence` 这条是关键——
    没有它，事后分不清「命中但静默窗内没推」与「根本没命中」。
  - `assess()` 的历史写入**缺省 no-op**，生产上只有路由层（`tick` / 手动评估）显式传入
    带 trigger 的 recorder——避免直接调用者（含未隔离 `DUMATE_ADMIN_DATA` 的既有测试）
    往真实 `data/` 落盘（TEST-INDEX 的污染红线）。`GET /api/admin/alerts` 新增只读
    `history`（倒序、上限 100）；`storage.js` 登记 `alert-events.jsonl` 为 logs（可删）。
  - 管理端「运维告警」页新增「告警事件流水」面板（`OpsAlertsView.vue` + `AlertEvent` 类型
    + mock），三种动作红/橙/绿区分，事后逐条翻账。
  - **关闭状态行为逐字不变**：P1-2 的自动重测 `enabled` 出厂 false、零外呼未动；本批只加
    只读历史与界面，不新增到计费探针的网络请求、不改现有响应字段（`history` 是新增字段）。
  - 补离线测试 `test/unit/p29-alert-history.test.js` 8 项；`node test/run-all.js` 68 项全绿、
    `verify-release-hygiene` 6/6、`verify-web-invariants` 15/15。详见
    docs/LANDING-2026-12-27-P29.md。
- **P28 批：429 来源标记——区分「我们主动发的 429」与「上游来的 429」（2026-12-27，分支 feat/p28-20261227）**：
  - issue #35「dumate 只能发一条消息，然后就 429」。离线复现机制：第一次请求撞上游 429 → 账号进本地软冷却 → 第二次请求**没出网**，被 `web-pool.failoverSummary` 的「全池软冷却短路」挡成 429；两条 429 的响应体与日志完全同形，用户分不清是谁限的；
  - 改法：429 加来源标记（`source: 'upstream'|'gateway'`），出现在响应体（三协议 error 对象）、响应头（`X-Dumate-Rate-Limit-Source`）与埋点（`rate_limit_source` 字段）；`web-pool.failoverSummary` 区分两种 429 的来源；`fallback-web` 合成体带 `source`、透传体不动（P13-2 口径，来源靠头）；`server.js`/`web-gateway.js` 各 429 出口与 key 配额按来源标注；直连通道 provider 池选号失败标 `'gateway'`、上游限流翻译标 `'upstream'`；
  - 核对结论：**90s 窗口在代码里不存在**（P2-6 未实现）→ 无按 session_key 的豁免或排队；**单账号排队上限恒等于 1**（`maxAttempts=3` 但 `tried` 集合挡住后续，设计行为非 bug）；**闸门确实原样透传上游 429**（chat 透传分支，P13-2 口径），但本地闸门 429 与上游 429 同形才是根因；
  - 补离线测试 `test/unit/p28-rate-limit-source.test.js`（7 项，先红后绿 6 项）；同步 `contract-matrix` 的 `quota-exceeded-429` spec 与 `assertEnvelope`。验收：`npm test` 2628/2628、`npm run verify` 68 项全绿。
  详见 docs/LANDING-2026-12-27-P28.md。
- **P26 批：管理端输入面的抛错入口 + 请求错/服务错分类 + 用量统计的 499 口径（2026-12-25，分支 feat/p26-20251225 / .worktrees/feat-p26-20251225）**：
  - 条目①（P25 登记的 router 路径参数同类问题）：盘点 admin 侧「用户输入 → 会抛错的内置函数」共 51 处 `decodeURIComponent`（50 处会把坏编码变 500，含 Cookie 解析与路径段）；新增 `src/admin/qs.js`（`safeDecode` / `decodeParam`），40 处 query/Cookie + `router.find` 全部换掉，`reqlogs` 的实现收口进同一模块；另五类内置函数逐类判死（请求体 JSON.parse 已有 400、磁盘/上游解析全有 catch、`path.*` 有白名单/常量表、`new RegExp` 模式全是常量、`parseInt`/`Date.parse` 不抛）；
  - 条目②（异常封装口径）：`RequestError` + `classifyError` + `router.sendError` 唯一出口——请求体超限 413 `body_too_large`、漏网 URIError 400 `invalid_encoding`，未知异常仍 500 `internal_error`，**字段形状不动**；
  - 条目③（一处稳健性）：`admin/routes/stats.js` 把 499（客户端中断）算成 failed，与请求日志页/Key 自查矛盾 → 同判并单列 `cancelled`，无 499 时数值逐字不变；
  - 查证但不成立：`new RegExp` 注入面、备份/配置导入的路径穿越、`storage.js` 的清理白名单（已防护）、`parseInt`/`Date.parse` 坏值、坏路径段应回 404（不采纳）；
  详见 docs/LANDING-2026-12-25-P26.md。
- **P25 批：轮转路径的平台分隔符 + 额度视图跨进程合并读数 + reqlogs 参数解码（2026-12-25，分支 feat/p25-20251225 / .worktrees/feat-p25-20251225）**：
  - 条目①（P24 登记：rotated_file 反斜杠）：`src/admin/routes/reqlogs.js` 写死反斜杠拼归档路径，Linux/WSL 下返回 `/…/data` + 反斜杠 + `requests.jsonl.1` —— 既非 POSIX 正斜杠、也不是磁盘真实位置（轮转用 `path.join(LOG_DIR, FILE + '.1')`），`existsSync` 为 false。改为 `rotatedPathOf()` 按主机规则拼接（展示即落位），归档名从新导出的 `reqlog.FILE` 派生；轮转逻辑、文件名、容量与清理一字未动。补 2 项（含注入 `path.posix` / `path.win32` 覆盖两种分隔符）；
  - 条目②（P24 登记：额度视图跨进程偏低）：口径只读确认「谁写/谁读/桶在哪」——两个网关都写（`keys.validate → check`、`reqlog.record → addTokens`），`/v1/usage` 读本进程内存，管理端 keys 视图读磁盘，桶落盘在 `data/key-quota.json`（P8-B 锁内增量合并）。两端口实测（9080 三发 + 9084 一发，真值 4）：修前 3 与 1。修法**复用落盘文件**（不新造存储）：`readTodayMerged` = 磁盘 + pending，与 `todayOf` 逐维 max 保底；补 4 项（单进程逐字不变）+ 两端口 1 项（修前验红）。残余 5 秒窗口如实写进 `quota_note` 并登记；
  - 条目③（一处稳健性）：非法百分号编码 → `URIError` → 管理端 500 `internal_error`。改 `decodeParam`（坏值视同未给），17 处收敛；补 3 项，先红后绿；
  - 查证但不成立：`/sessions` 的 token 字符串拼接（真实账本 0 命中、写入侧已 `Number()`）、quotaExempt 是否烧配额（豁免时根本不进 `check()`）、9084 `sendJSON` 已发头静默 return（P21 已判不可达）。
  详见 docs/LANDING-2026-12-25-P25.md。
- **P24 批：run-all 偶发失败取证口径 + 容量文案单一来源 + /v1/usage 漏计中断（2026-12-25，分支 feat/p24-20251225 / .worktrees/feat-p24-20251225）**：
  - 条目①（P23 遗留：单测步偶发失败但没留全量日志）：问题不在结论而在**取证方式根本取不到证据**——run-all 只在失败时打尾部 30 行。改成每轮把 run-all / 单测全量 / 顶层单测全量三份日志落盘 + 退出码矩阵，8 轮 × 3 = 24 次采样 **0 失败**，每轮单测 281 文件 / 2206 用例、顶层 394 用例逐轮一致 → 判为**已收敛观察、未复现**，不产生测试端改动；
  - 条目②（原判据「恒为 0 / 显示最多 0MB」）：**查证不成立**——算式只有两次 `/1024` 得 32MB，与 `reqlog.MAX_BYTES` 一致，develop + 19 个 feat 分支同一份。真缺陷是数字抄两遍：导出 MAX_BYTES、文案派生并写出字节数，补 3 项回归（MB 数必须 == MAX_BYTES/1MiB，改上限即改文案）；
  - 条目③（一处稳健性）：`/v1/usage` 的 failed 漏 status 0（中断），同一行在请求日志页算 err、在自查端点三个桶都不进 → 中断被算成成功。补判据 + 3 项回归（含「两页必须同判」的跨页一致性断言），先红（1 vs 2）后绿。
  详见 docs/LANDING-2026-12-25-P24.md。
- **P23 批：1xx 保活的真实客户端验证 + Math.max 展开缺口 + 一处丢计数（2026-12-25，分支 feat/p23-20251225 / .worktrees/feat-p23-20251225）**：
  - 条目①（P22 明写的「离线无法验真实客户端」）：起延迟 1500ms 的上游桩，让 9080 非流式走延迟 1xx 保活，用**真实第三方客户端**逐个实测——curl 8.5（-v 里 5 行 102 Processing，退出码 0、最终 200、正文完好）、curl --http1.0（网关按规范不发 1xx）、GNU wget 1.21、Node http、undici、裸 socket **全部安全**；**python 栈（http.client 3.12 → urllib3 2.x → requests 2.31）把 102 当最终响应**，176~267ms 就返回 status=102 + 空正文。归因是 CPython 只跳过 100 Continue，上层只是继承。按 RFC 9110 §15.2 这是客户端违规，但网关不能因此把请求做废：新增 DUMATE_INFO_KEEPALIVE_NONSTREAM（0/off/false/no = 关，缺省保持 P22 口径），关掉时 startDeferredInfoKeepalive 返回同形状 no-op 句柄，9080 一处 + 9084 三处调用点零改动；实测关掉后 python 栈恢复 200 + 正文。**「降低频率」不是解法**（发过一个就够它结束）；默认值是否改关已挂待拍板（**2026-12-28 P38 已拍板改关，见本文件「已收口」首条**）；
  - 条目②（BACKLOG 里的未复现项）：先给证据——RangeError 精确落在 src/key-usage.js:88 的 Math.max(...hit.map(...))；机制上限随栈预算变化（--stack-size 600/984/1600 → 76318/125470/204318，深栈再降 13%），而账本轮转 32MB、最短一行 348B → 单 key 最密约 9.6 万行，**小栈/深栈部署落进重叠区会真 500**。改 reduce 单次遍历取最大，语义逐字不变（缺失/非法 ts 仍落 0、空窗口仍 null），补 4 项回归（机制/边界/20 万行回归/语义等价）；
  - 条目③（一处稳健性）：src/admin/routes/reqlogs.js 的 /sessions 自 P21-2 起就在累加 s.cancelled、failed 也排除了 499，但映射响应时**没有这个字段**——取消数在会话页等于没生效，turns 与 failed 之间永远差一截（列表页按 type=cancel、/v1/usage 按 cancelled 都能看出来）。补 cancelled 字段（无 499 时恒 0，只增字段不改口径），补 2 项回归，先红（3 红）后绿；
  - 查证但不成立：reqlogs.js 列表 note 的 Math.round(32*1024*1024/1024/1024) 恒为 0（展示文案问题，不影响判定/结构/计数，登记不改）、web-pool 773/912 的 4xx 分类、key-quota 的 check/evaluate 判据、undici 对 1xx 的处理。
  新增离线测试 3 个文件 / 15 项（p23-client-1xx-compat 9、unit/p23-key-usage-maxspread 4、unit/reqlogs-sessions +2）+ 1 个可重复执行的矩阵脚本（verify-client-1xx-compat.js，进 run-all 离线集合）。详见 docs/LANDING-2026-12-25-P23.md。
- **P21 批：1xx 保活推广 + 客户端中断口径 + 一处埋点归一（2026-12-25，分支 `feat/p21-20251225` / `.worktrees/feat-p21-20251225`）**：
  - 条目① 把 P20 的三条判据（首帧前零字节 / 客户端会因此超时 / 头未发仍能回 4xx/5xx）逐通路核过 8 条：**补** 9080 `forwardWithFallback` 的整段等待期（桌面探测 → 网页回落 → 上游首字节）与 9084 三个入口（整包缓冲式上游，首帧前静默 = 整个上游时长）；**不动** P20 已补的直连 Google、9080 直连 openai（5s 发头 + `: ping`）、anthropic/responses 翻译器（头在 t≈0 就发）、`traework` provider（不拥有 res）、`web-pool`（纯上游适配层）。共享 `startInfoKeepalive()`（`DUMATE_INFO_KEEPALIVE_MS` 默认 5s），**只对流式请求**发 1xx，零字节收尾仍回 502；
  - 条目② 中断埋点口径定为**单列**：**499 + `client_cancelled`**（不进 ok、不进 err；会话聚合计 `cancelled`；`type=cancel` 可筛；计费照上游真实 usage 记全）。改前「客户端中断后仍以 200 记成功」；
  - 条目③ 9084 OpenAI / Anthropic 失败分支把池返回的 `status 0`（账号在途已满 / 出站代理配置错误）原样写进埋点，而 0 在管理端的语义是「客户端中断」→ 统一归一 502，与响应体及 Google 分支（P17-2）同一判据。
  详见 `docs/LANDING-2026-12-25-P21.md`。
- **P20 批：并行 flaky 实测 + 直连 Google 首帧前保活（102）+ 一处流式伪成功（2026-12-25，分支 `feat/p20-20251225` / `.worktrees/feat-p20-20251225`）**：
  - 条目① 并行口径（`node --test test/*.test.js`）26 轮 + 扩大面 10 轮（2557 用例）+ 双套件争用 8×2 轮 = **44 轮约 4.1 万用例 0 失败**；端口/临时目录/全局状态/时钟/定时竞速五类风险逐条审计**均不成立**（含裸 `freePort()` 3200 次 0 重复、60 次并发 0 失败）；**无测试端改动**，只纠正 TEST-INDEX 旧口径。
  - 条目② 结论：首帧前发 `: ping` **做不到**（SSE 注释属响应体，必须先发 200；发了 200 就回到 P18 要消灭的「200 空体」）。改用 102 Processing 过渡响应：头前发 1xx、首字节即发头、头后发 `: ping`、零字节仍 502。
  - 条目③ `fallback-web.js` 流式分支补零字节判据（上游 200 + 0 字节不再被当成功，改 502 `upstream_error`）。
  新增离线测试 2 个文件 / 7 项。详见 `docs/LANDING-2026-12-25-P20.md`。
- **P19 批：9080 Anthropic 失败面封套 + traework lastErr 归因 + 一处流式误判（2026-12-25，分支 feat/p19-20251225 / .worktrees/feat-p19-20251225）**：条目① /v1/messages 失败面逐格对照（16 格：修 8 格 / 保留 8 格），并修掉 enforceImageBudget 返回假值导致「413 之后继续打上游 → 双响应 → 进程退出」的可用性缺陷；条目② traework lastErr 分档（鉴权类 401 + auth_error，真 5xx 保留可重试语义）；条目③ 流式 error 帧与零帧不再收成合法空回合。新增离线测试 3 个文件 / 22 项。详见 docs/LANDING-2026-12-25-P19.md。
- **P18 批：traework 软/硬冷却区分 + 直连 Google 流式不再 200 空体 + 一处稳健性（2026-12-25，分支 `feat/p18-20251225` / `.worktrees/feat-p18-20251225`）**：
  - 条目① `traework` 选号失败分档：软冷却 → 429 + `Retry-After`（客户端退避），禁用/熔断/在途满 → 503；与千问/Qoder/WorkBuddy 同口径（P17 遗留①结案）。
  - 条目② 直连 `:streamGenerateContent` 的 200 空体：根因是翻译器提前发头 + Google SSE 没有错误事件；改为延迟发头 + 零字节 502 + 首帧前失败走协议封套（P17 遗留②结案）。
  - 条目③ 搭子链路（P17 漏网）接入 `src/upstream-shape.js`：上游 200 `{}` 不再被翻成 200 伪成功。
  新增离线测试 3 个文件 / 7 项。详见 `docs/LANDING-2026-12-25-P18.md`。
- **P17 批：直连真实失败路径 + 两端口五类失败对照 + 一处稳健性（2026-12-25，分支 `feat/p17-20251225` / `.worktrees/feat-p17-20251225`）**：
  - P17-1（P16 留下的未闭环项：直连通道真凭证/签名失败路径一个都没测到）：**不用** `DUMATE_DIRECT_FAIL_INJECT`，用真实 HTTP 跑两类离线可构造的失败分支——①「没有账号」走路由层就绪判定（四通道 × 三协议全 503、封套按协议、不编 Retry-After）；②「账号齐全但全部软冷却」才真正进 provider 选号失败（`qwen/` 429+RA、`traework/` 503），并因此抓到两个真缺陷：`qoder.noAccountError()` 读了不在作用域的 `opts`（`ReferenceError` 被当 502 回出去，429 分支永远走不到）、`workbuddy` 全冷却时落到「没有可用账号」文案 + 默认 502。两处已修，`workbuddy` 软冷却改为 429+RA（与千问/Qoder 同口径）。wasm 缺失 / COSY 签名 / OAuth 过期 / 真排队超时四项**离线构造不出**，落地记录里逐条写明原因与人工验证步骤；
  - P17-2：9080 × 9084 × 三协议 × 五类上游失败（超时/重置/5xx/非 JSON/缺字段）= 30 格对照表（上游接缝用 `NODE_OPTIONS=--require` 预载桩，因为 9084 只打固定 https 云端域）；修三处不一致：9080 OpenAI 非 JSON 从 **200+HTML** 改 502 `upstream_error`（与 9084 P15-3 同判据）、9080 自拼失败体补稳定 `code`（429 → `rate_limit_exceeded`）、9084 Google 对非法 `status`（0/<400/>599）一律 502（旧代码 `writeHead(0)` 抛错 → 响应 0 字节、客户端挂到超时）。**9080 chat 的上游错误体原样透传口径未动**，并加了防回流守卫；
  - P17-3：上游 2xx + 合法 JSON 但**缺关键字段**（空对象 / 只有 id+usage）时两端口都回 200 空回答（一致地误判成功，六格全中）→ 新增 `src/upstream-shape.js` 单判据（只看内容载体字段在不在，不看是否非空），9084 三个 handler 与 9080 非流式网页链路接入，命中回 502 `upstream_error`；带 `error` 的 200 体仍走既有 `statusFromBodyError`，正常 choices 不误伤。
  新增离线测试 3 个文件 / 9 项（`p17-direct-real-failures` 2、`p17-upstream-failure-matrix` 3、`p17-upstream-shape` 4）+ 共用桩 `test/helpers/p17-web-pool-stub.js`。详见 `docs/LANDING-2026-12-25-P17.md`。
- **P16 批：直连通道错误封套 + 两端口封套一致性 + 一处稳健性（2026-12-25，分支 `feat/p16-20251225` / `.worktrees/feat-p16-20251225`）**：
  - P16-1（P15 留下的未闭环项）：`respondDirectError` 对 Anthropic / Google 路径固定回 OpenAI 形状 → 新增 `src/direct-error.js`（封套委托 `protocol-error.upstreamErrorBody`、`Retry-After` 走 `retryAfterHeaders`）；新增**仅测试**的失败注入 `src/direct-fail-inject.js`（env `DUMATE_DIRECT_FAIL_INJECT`，注入点在 `handleDirectChannel` 的 try 内、走既有捕获接缝）；先红证据：真实直连失败时 Anthropic 路径返回 `{"error":{"message":"qianfan 没有可用账号","type":"api_error"}}`，改后三协议各自形状 + 稳定 code + Retry-After；
  - P16-2：9080 三处「上游 200 非 JSON」手写体（OpenAI/Anthropic 无 code、Google `INTERNAL`）统一改调 `upstreamErrorBody`，与 9084 的 `sendUpstreamInvalidJson` 同文案同形状（Google 502 → `UNAVAILABLE` 可重试）；9080 Google 上游 4xx/5xx 手写体同样收口；**9080 chat 的 4xx/5xx 原样透传分支未动**；
  - P16-3：`sendJSON` 在 `headersSent` 后会抛 `ERR_HTTP_HEADERS_SENT`，而 `dispatchDirect` 的注释误以为「由它内部吞」——多成员组「已发头后失败」会让异常逃出 async 链（Node 15+ 默认 throw → 进程退出）；新增 `safeSendErrorJSON`（已发头只 `end()` 收尾，不再 writeHead）。
  新增离线测试 3 个文件 / 11 项（`p16-direct-error` 5、`p16-upstream-envelope-parity` 4、`p16-direct-inject` 2）。详见 `docs/LANDING-2026-12-25-P16.md`。
- **P15 批：413 关闭交接 + 测试端端口竞争/额度隔离 + 9084 上游非 JSON（2026-12-25，分支 `feat/p15-20251225` / `.worktrees/feat-p15-20251225`）**：
  - P15-1：9080 的 12 处 `sendBodyTooLarge(res)` 漏传 req（含 chat/Responses/媒体/搜索）导致跳过排空等待 → 恢复「等请求体走完再 413 + Connection: close」，`sendBodyTooLarge` 加 res.req/url 兜底，Google embed 413 走统一出口，`readBody/readBodyBuffer` 收尾清排空计时器；4 路并发 × 3 批 = 12 次矩阵 0 失败、413 格 72/72，测试内 24 路并发 24/24 拿到 413；
  - P15-2：查证 `key-quota.json` 实际就在 `DUMATE_ADMIN_DATA` 下（P14 假设不成立），真因是测试端 `freePort()` 端口竞争（8 路并发 3200 次分配 833 次重复；后起 9084 EADDRINUSE 退出但 waitUp 命中先起网关 → 「今日请求数 2/1」）；新增 `test/helpers/start-gateway.js`（随机端口 + 退出检测 + role 校验 + settle + 重试）并接入矩阵，补并发双实例额度隔离测试；
  - P15-3：9084 三协议 handler 把「上游 200 但响应体非 JSON 对象」当成功空回答 → 改 502 `upstreamErrorBody` 统一封套（先红：旧实现回 `200 null`）。
  新增离线单测 8 项。详见 `docs/LANDING-2026-12-25-P15.md`。
- **P14 批：备份原子化 + 413 被 RST 吞掉 + 临期快照缓存键（2026-12-25，分支 `feat/p14-20251225` / `.worktrees/feat-p14-20251225`）**：
  - P14-1（P12-C 线索）：`agent-setup.backupConfig` 改 tmp + 原子 rename（与同文件 `writeIndex` 同口径），补陈旧 tmp 清理，`entry.size` 取最终文件；「超出 10 份」兜底删除跳过 `.tmp`（不再删掉别的进程正在写的 tmp）；
  - P14-2（P13 并发抖动）：413 前的等待从固定 100ms 改成按 Content-Length 剩余量给预算（剩余 ≤8MB 等到请求体走完，上限 `min(DUMATE_BODY_DRAIN_MS, 2500ms)`）；**所有 413 + `Connection: close` 出口统一接上**（9080 请求体 + 三个音频上限、9084 请求体 + countTokens）；4 路并发复现 6/12 失败 → 修复后 0~1/16；
  - P14-3：`expiring.loadSnap` 缓存键改 `ino:mtimeMs:ctimeMs:size:birthtimeMs` + 单 fd fstat/read（键与内容同 inode，不撕裂），`update` 落盘后用真实读取结果刷新缓存。
  附带：既有单测 `web-gateway-key-constraints` 的 12s 就绪抖动改为换端口重试一次。
  详见 `docs/LANDING-2026-12-25-P14.md`。

- **P13 批：网关契约一致 + 错误/限流语义统一 + 临期快照账本一致性（2026-12-25，分支 `feat/p13-20251225` / `.worktrees/feat-p13-20251225`）**：
  - P13-1：9084 补 `GET /v1/usage`（抽出共享 `src/key-usage.js`，9080/9084 同一份聚合与额度视图；鉴权段加 `quotaExempt`，超限 key 仍可查且查询不烧配额）；
  - P13-2：错误与限流语义统一——9080 `/v1/responses` 路由组 503 补 `routeGroupErrorBody`（P9-A 补齐）；9084 三协议与 9080 Anthropic/Responses 上游失败统一走 `upstreamErrorBody`（稳定 `code`：429 `rate_limit_exceeded` / 其余 `upstream_error`；429 从 `retryAfterMs` 转 `Retry-After`；OpenAI 429 映射 `rate_limit_error`）；
  - P13-3：`expiring.update` 写盘失败不再污染进程内缓存（锁内读磁盘 + 成功后才用真实 stat 刷新缓存），整段 RMW 加 `filelock` + pid 唯一 tmp + 陈旧 tmp 清理 + `renameAtomic`。
  详见 `docs/LANDING-2026-12-25-P13.md`。

- **P12 批：P10 契约矩阵不一致修复 + 2 个鲁棒性条目（2026-12-25，分支 `feat/p12-20251225` / `.worktrees/feat-p12-20251225`）**：
  - P10-1：9080 仅 region Key 误返 503 → 预读门控加 `hasRegionRule`，区域规则鉴权段命中返 403 `region_not_available`（与 9084 同口径）；
  - P10-2：9084 补重复 `/v1` 前缀 404 的 `code`/`hint`，与 9080 同判据同文案；
  - P12-A：`dumate-billing` 速率缓存 `saveRateEntry` 跨进程 RMW 加 `filelock` + `renameAtomic` + 唯一 tmp + 陈旧 tmp 清理；
  - P12-B：`expiring` 快照 `update` 的 `renameSync` → `renameAtomic`，补 EPERM 重试。
  详见 `docs/LANDING-2026-12-25-P12.md`。

- **P9 批网关鲁棒性残余缺陷修复（2026-12-25，分支 `feat/p9-robustness-20261225` / `.worktrees/feat-p9-robustness-20261225`）**：
  - 路由组全不可用 503 用服务端错误封套（`routeGroupErrorBody`，OpenAI `api_error` / Google `UNAVAILABLE` / Anthropic `api_error`，不再误用客户端 `invalid_request_error`/`INVALID_ARGUMENT`）；
  - key-quota 落盘前清理崩溃/磁盘满残留的陈旧 tmp（`cleanupStaleTmp`，pid 不存活或 mtime 过老）；
  - SSE 收尾处理残留行（google/responses/server.js Anthropic 三处抽 `handleLine`，`end` 对残留 buffer 再解析，末帧无尾换行不丢事件）；
  - `body-limit.drainMs` 改 `intEnv` 严格解析（`12abc`/`1.5` 回落默认，不再静默取错）。
  详见 `docs/LANDING-2026-12-25-P11.md`。

- **P8 批网关语义一致性（2026-12-25，分支 `feat/p8-gateway-semantics-20261225` / `.worktrees/feat-p8-gateway-semantics-20261225`）**：
  - 路由组 × Key 约束同口径：`keys.keyAllowsTarget/keyTargetsReason`、`router.resolveWithGroup({key})` 按 channel/model_allowlist/region 过滤成员、组名鉴权走成员联合判定、清单按 key 收窄组与成员、`dispatchDirect` 换成员重过约束并跳过非直连成员（修掉 dumate→qwenwork 误路由）；
  - `key-quota` 跨进程落盘改为 filelock 锁内「读磁盘 + 本进程增量合并 + 唯一 tmp 原子替换」（新增 `flushNow()`），修复 9080/9084 双进程后写者整份覆盖丢计数；
  - `account_allowlist` 在搭子（web-pool/fallback-web/9080/9084）与千问/Qoder/TRAE（channel-pool）生效，全被挡回 403（此前仅 WorkBuddy 生效）；
  - Key 生命周期：`expires_at` 归一（ms / 数字串 / ISO 日期，非法值管理端 400；存量非法值 fail-closed）、`isExpired` 统一校验与父子级联；配额 429 两进程都带 `Retry-After` 头；
  - Qoder 瞬时重试改走 `channelPool.pickRetryCandidate`（保留 acquire/markPicked/sticky/白名单，只绕冷却），修复手工构造 sel 导致在途帽失效与 release 误减。
  详见 `docs/LANDING-2026-12-25-P9.md`。
- **P7 批网关边界加固与 9084 行为同口径（2026-12-25，分支 `feat/p7-gateway-hardening-20261225` / `.worktrees/feat-p7-gateway-hardening-20261225`）**：
  - 9080 失败请求落日志（鉴权 401/403、配额 429、重复 `/v1` 404、未知/Google 404、暂停 503、兜底 500；path 去 query、error 记原因）；
  - 入站 JSON 顶层必须非数组对象 + 协议字段类型校验（共享 `src/inbound-shape.js`，400 各协议形状，不再 500）；
  - 数值 env 校验 `src/env-num.js`、9084 复用 `src/body-limit.js`、上游体上限校验、413 前短等待排空防 RST（`waitForBodyEnd`）；
  - `src/protocol-error.js` 的 `gatewayErrorBody` 统一两进程网关错误封套（Google 5xx/503 用 Google 封套，401/403/429 保持 OpenAI）+ 9084 全站暂停闸门；
  - `src/sse-write.js` 安全写守卫（9084 三路流式 + 9080 Google 翻译器）；
  - 9084 Key 约束同口径（channel / model_allowlist / region 鉴权 + 清单/单取过滤）。
  详见 `docs/LANDING-2026-12-25-P8.md`。
- **P6 批协议一致性收口（2026-12-25，分支 `feat/p6-protocol-parity-20261225` / `.worktrees/feat-p6-protocol-parity-20261225`）**：
  - 9084 协议面补齐：Anthropic Models 形状/分页 + 单模型检索（共享 `src/anthropic-models.js`）、Anthropic `count_tokens`（共享 `src/anthropic-count.js`）、Google 清单/单模型/`:countTokens`（`toGoogleModel` 抽到 `src/google.js` 单一来源）、坏百分号编码 400；
  - 错误封套与状态码一致性：413/502 与 Google 上游失败按协议形状（共享 `src/protocol-error.js` 的 `googleErrorStatus` / `googleErrorBody` / `isGooglePath`）；
  - 9084 可观测性与读取健壮性：401/403/429/404/500 失败请求落 `requests.jsonl`、Google 流式 `stream:true` 修正、`readBody` 三路收尾。
  详见 `docs/LANDING-2026-12-25-P7.md`。
- **P5 批 Gemini 协议面与 9084 收口（2026-12-24，分支 `feat/p5-ops-2026-12-24` / `.worktrees/p5-ops`）**：
  - Gemini 鉴权兼容：`x-goog-api-key` 头 + `?key=` 查询参数（头优先、坏头不回落；
    CORS 两进程放行；日志不落 query）；
  - Google `:embedContent` / `:batchEmbedContents` 桥接 WorkBuddy `bge-m3` 嵌入
    （Google 形状、维度校验、batch 混合模型 400、通道归属 workbuddy）；
  - 9084 遗留入口 Anthropic 错误封套与状态映射（共享 `src/anthropic-error.js`）。
  详见 `docs/LANDING-2026-12-24-P6.md`。
- **P4 批客户端协议面补齐（2026-12-24，分支 `feat/p4-ops-2026-12-24` / `.worktrees/p4-ops`）**：
  - Anthropic Models API：带 `anthropic-version` 的 `GET /v1/models` / `GET /v1/models/{id}`
    返回 Anthropic 形状与 `limit`/`after_id`/`before_id` 分页，OpenAI 形状不变；
  - Key 约束下的模型发现同一口径：`buildModelRows` 按 key 的 `model_allowlist`
    （复用 `keys.modelMatches`）与 `region` 过滤，四种清单/单条检索同口径；
  - Anthropic 错误封套：鉴权/配额/暂停/404 在 `/messages*` 与带 `anthropic-version`
    的 `/v1/models*` 回 `{type:'error',error:{type,message}}`，OpenAI/Google 不变。
  详见 `docs/LANDING-2026-12-24-P5.md`。
- **P3 批协议边界补齐（2026-12-24，分支 `feat/p3-ops-2026-12-24` / `.worktrees/p3-ops`）**：
  - Google `POST /v1beta/models/{model}:countTokens`（Gemini SDK `count_tokens()`）；
    `GET /v1/models/{id}` 与 `GET /v1beta/models/{name}` 单模型检索（与清单同一
    `buildModelRows` / `toGoogleModel`，hiddenModels / key 通道绑定同口径）；
  - P2-5 收尾：`verify-live-smoke.js` 无 Key 段补齐四协议入口 + 单模型 + Google
    countTokens 未鉴权 401；有 Key 段加验单模型检索与 `:countTokens`（全零计费）。
  详见 `docs/LANDING-2026-12-24-P4.md`。
- **P0-2 发版卫生断言**：`test/verify-release-hygiene.js`（5 条规则 + 注入式自检；顺手修了
  CHANGELOG `[Unreleased]` 指向 v2.4.0、缺 `[2.5.0]` / `[2.3.0]` 链接两处漂移）— 2026-12-24。
- **P2-5 live 冒烟**：`test/verify-live-smoke.js`（零计费只读；无网关 SKIP exit 0；
  `DUMATE_LIVE_KEY` 加验模型清单同源 / count_tokens / 鉴权闸门 / 重复 `/v1` 提示）+
  `test/run-all.js --live` 先探端口、未监听记 skip — 2026-12-24。
- **P2-8 待办池入库**：本文件 + `CLAUDE.md` / `docs/TEST-INDEX.md` 入口 — 2026-12-24。
- P1-1 / P1-2 / P1-3 / P1-4、P2-1 / P2-2 / P2-3 / P2-4、千问 voice 换票刷新落盘 —
  见 `docs/LANDING-2026-12-24.md` 与 `docs/LANDING-2026-12-24-P2.md`。
