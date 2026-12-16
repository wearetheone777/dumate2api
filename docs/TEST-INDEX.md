# 离线验证脚本索引

> **这一页只回答两个问题**：改完某块代码该单点跑哪个脚本、那个脚本锁的是哪条不变量。
> 行为的**实测依据、口径推导、踩坑原文在对应通道文档**（见末尾「细节正文在哪」），本页不重述——
> 同一事实写两份迟早不一致。
>
> 覆盖面提醒：`npm run verify`（`node test/run-all.js`）会自动发现并跑
> `test/unit/*.test.js`、顶层 `test/*.test.js` 与全部 `test/verify-*.js`（顶层测试
> 2026-12-17 起纳入，此前只在 `npm test` 里跑）；`npm test` 只跑前两组单测。
> 所以本页是**定向复测用的索引**，不是手抄整套回归。全量跑偶有因并发负载/环境
> 串扰失败的，**单跑复核——单跑绿就不是回归**。

**通用前提**：下列脚本**全部离线**——不需要起任何服务，多数也不需要账号与网络。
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
| `node test/verify-stream-error-termination.js` | 直连通道失败必须让翻译器收尾而非裸 `res.end()`（崩溃级，11 项）。`FAKE_QODER_MODE=post\|pre` 两种错误形态：`post` 先吐一帧再报错（与 `err.sent` 同形），`pre` 一帧都不吐就报错（模拟额度耗尽） |
| `node test/verify-display-name.js` | 搭子账号显示名解析：占位名识别、优先级、空值边界 |
| `node test/verify-session-key-logging.js` | 四个协议入口都必须把会话键落进请求日志（12 项，起子进程网关 + 假后端）。锁两件事：**漏一个入口不会报错**，只会让那条通道的行恒空（2026-12-16 实测搭子占日志七成全是空键）；**跨协议同口径**——同一段对话经 OpenAI chat / Responses / Anthropic / Google 进来必须得到同一个键。另带两个反向对照：换 system 要换键、取不到首条 user 要留空 |

## 千问

| 命令 | 锁什么 |
|---|---|
| `node test/verify-qwen-discipline.js` | 「执行纪律」的注入条件与幂等 |
| `node test/verify-truncated-toolcall.js` | 工具参数截断判定；纯工具调用轮次不误报 `incomplete` |
| `node test/verify-qwen-daily-aggregate.js` | 每日额度多账号合计口径：分子分母同源、`/credits` 与 `/accounts` 两处相等、失败账号如实报出、每账号按各自峰值算 |
| `node test/verify-qwen-wallets-zero.js` | 「每日额度被读成 0」的两层纠错（拦截 https 层喂预设响应）：重试恢复、`account-context` 交叉验证还原真实 daily、真实归零如实上报并标 retried、免费扣完转付费不误判 |
| `node --test test/unit/qwen-billing.test.js` | 计费自检纯函数：三池差值口径、负值坏读、每千 token 成本、消耗归属 |
| `node --test test/unit/qwen-billing-probe.test.js` | 计费探针的路由编排打桩 |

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
