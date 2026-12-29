# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目定位

把百度搭子（DuMate）桌面客户端内部的本地 OpenAI 兼容端点，转成 **OpenAI / Anthropic / Google 三协议网关**，供 Codex CLI、Claude Code、cc-switch 使用。它同时是一个**进程管理器**——负责无 GUI 拉起 DuMate 的 Go 后端。

仓库里跑着几个**互不代理对方的独立进程**（外加一个自建上游）：

| 进程 | 端口 | 入口 | 职责 |
|---|---|---|---|
| DuMate 后端 | 8980 | `upstream-launcher.js` 拉起 | 真实模型链路 |
| **网关** | 9080 | **`src/server.js`** | 对外服务，给 cc-switch / Codex / Claude Code 长期用 |
| 管理端 | 9081 | `src/admin/server.js` | 管理 API（`/api/admin/*`）+ 托管 `web/dist`，读 9080 |
| 多账号网关（遗留） | 9084 | `src/web-gateway.js` | 网页凭证跑模型的遗留独立入口（按需启动；主网关 `DUMATE_DUMATE_SOURCE=web` 默认已承接同链路。对外 OpenAI / Anthropic / Google，不含 Responses；Anthropic 工具调用 2026-12-17 起请求侧也走 native） |
| MCP / CLI | stdio（无端口） | `src/mcp-server.js` | MCP 宿主 / 终端管道直用搭子：进程内调 web-pool（多账号轮询 + 故障转移全套复用），**不经 keys.js 鉴权**——stdio 边界即信任边界 |

> **端口只有一套默认值：网关 9080 / 管理端 9081。** 2026-11 起取消了「稳定版 9080 / 开发版 9082」双轨：
> `stable/` 冻结快照目录已整体删除（它早已落后主目录一百多个文件、且不含管理端，无法独立成一套服务），
> 同步脚本 `scripts/snapshot-closure.js` 与发布流程 `docs/STABLE-SNAPSHOT.md` 一并退役。
> 现在 `npm start` / `npm run admin` / `start.bat` / `start-dev.bat` 全部指向同一套端口与同一份 `src/`。
> `DUMATE2API_PORT` / `DUMATE_ADMIN_PORT` 仍可显式覆盖（并行跑多个实例时用），但**不再是默认行为**。

> **9080 是对外端口，不一定是常驻进程**：动手前先 `netstat -ano | grep ":9080"` 确认是否在跑；
> 要不要启动/重启一个对外服务是用户的决定，不是随手操作的一部分。

**四条上游通道，靠模型名前缀分流**（`src/upstream-router.js`）：

| 调用方传的模型名 | 路由到 |
|---|---|
| `glm-5` / `gpt-4o` 等（无前缀） | DuMate 8980，**现有客户端零改动** |
| `qwen/pro` / `qwen/flash` / `qwen/auto` | 千问办公（`src/qwenwork/` 直连 `gateway.qwenwork.cn`） |
| `traework/glm-5.2` | TRAE Work（`src/traework/` 直连，凭证自持） |
| `qoder/gfmodel` | Qoder（`src/qoder/` 直连，**签名纯本地、不需要客户端**） |
| `dm-auto-model/text.L0` / `auto-l0` 等 | DuMate（router 显式认领该前缀并**全名透传**——档位编码在模型名里，斜杠不是通道分隔符，见下文「搭子的真实模型」节） |
| `qianfan/qwen3.5-35b-a3b` | **千帆原生透传**（`src/qianfan-raw.js`）：与搭子共用网页凭证与额度，但走 `/gateway/v2/chat/completions`。**只有这个端点支持 `response_format`（JSON mode）**；模型名必须是千帆原生名，应用别名（glm-5 等）在这里会 401 |
| 未知前缀（如 `qwn/pro`） | **400 报错，不静默回落** |

**通道 id 的单一来源是 `src/channels.js`**（`dumate` / `qwenwork` / `traework` / `qoder` / `workbuddy`）。
`keys.js`（网关鉴权）、`admin/routes/keys.js`（校验）、`usage.js` / `reqlogs.js`
（筛选参数）四处都 require 同一份——加一条通道只改这一个文件。

**千问与 TRAE 都是直连通道，且都是多账号自持凭证**（千问自 `0ebffbc`，2026-09-27）：
千问登录态由本项目走 device flow 自取、存 `data/qwenwork-accounts.json`，三个积分池；
TRAE 单一 credits + 签到体系。两者差别不在「能不能加账号」，在池子结构与签到。
前端 `isDirectChannel()` 只分「搭子 vs 直连」，页面内部还要用 `isTraework()` /
`isQwenwork()` 再分一次——共用一套模板会把「额度分几池」「有没有签到」
这类问题说反。千问凭证与官方客户端 `auth-v2.dat` 的关系见下文「千问凭证：自持为主」一节。

### 通道详细文档（按需查阅）

「项目定位」原本在这里堆了 1500 行通道细节，已按主题拆到 `docs/` 下。**改某个通道前先读对应文档**——里面是实测定案与「别再试」清单，不要凭直觉改。

| 主题 | 文档 |
|---|---|
| Qoder：限流排队、积分账本、缓存亲和、倍率账本 | `docs/CHANNEL-QODER.md` |
| TRAE Work：账单/签到、Remote/SOLO/宝、国际版、错误码 | `docs/CHANNEL-TRAEWORK.md` |
| 千问办公：预算、执行纪律、搜索/ACP/barn、客户端解包 | `docs/CHANNEL-QWENWORK.md` |
| WorkBuddy：双区域、风控连坐、签到与网页打卡 | `docs/CHANNEL-WORKBUDDY.md` |
| 跨通道共用：DSML/工具回显修复、播报即收尾、编码性能、埋点 | `docs/CROSS-CHANNEL.md` |
| 国内/国际区域切换（整页切换约定） | `docs/REGION-SWITCH.md` |
| ~~`stable/` 冻结快照与发布流程~~ | 已退役（2026-11 端口统一，目录与 `docs/STABLE-SNAPSHOT.md` 均已删除） |
| 凭证、账号显示名、桌面→网页回落 | `docs/CREDENTIALS-ACCOUNTS.md` |
| 模型清单 / 思考档位 / 积分分池（2026-11-15 融合） | `docs/FUSION-LANDING-2026-11-15.md`（调研：`docs/GITHUB-DUMATE-RESEARCH-2026-11-15.md`） |
| **TRAE 调研（2026-11-16）的落地总览 + 发布评估** | `docs/LANDING-2026-11-16.md`（调研：`docs/GITHUB-TRAE-RESEARCH-2026-11-16.md`）。**问「这一轮做了什么/能不能发版」先看它** |
| **搭子生态调研（2026-12-17）的落地总览** | `docs/LANDING-2026-12-17.md`（P0 限流/看门狗/修形/图内联/签到回读 + P1-1 官方头默认 + P1-2 账号/Cookie/302 轮换 + P1-3 可用性探针 + P1-6 任务抽奖加固；真机探针已执行） |
| 完整使用说明（面向使用者，非开发向） | `docs/USER_MANUAL.md` |
| **2026-11 各落地批次全文**（实测依据、验证命令、踩坑细节；2026-11-23 从 CLAUDE.md 逐字归档） | `docs/LANDING-ARCHIVE-2026-11.md`。**查某项行为「为什么是这样」先看它** |
| **离线验证脚本索引**（改完哪块该单点跑哪个脚本、它锁哪条不变量、两个共同坑） | `docs/TEST-INDEX.md`。全部 `test/verify-*.js` 由 `npm run verify` 自动发现，**不用照它手抄整套回归** |
| **未完成待办池**（入库，新克隆可见；计划底稿 `docs/*PLAN*.md` 不入库） | `docs/BACKLOG.md` |
| 新上游接入模板（通道七件套骨架 + 五步清单） | `templates/channel-skel/README.md`（底本 `src/qoder/`） |

### 改动前必读的五条

这几条跨所有通道，违反任何一条都会造成静默故障（不报错、返回 200、结果错）。细节见「必须知道的约定与陷阱」与各通道文档：

1. **通道 id 单一来源是 `src/channels.js`**——新增通道只改这一处，`keys.js`、管理端校验、用量筛选都 require 它。
2. **翻译层禁止 `mapModel`**——直连通道的前缀（`qwen/`、`traework/`、`qoder/`、`workbuddy/`）会在映射后丢失并静默落到搭子。
3. **直连通道失败必须让翻译器收尾，不能裸 `res.end()`**——否则 `ERR_STREAM_WRITE_AFTER_END` 直接打挂网关进程。
4. **流式解析必须用 `StringDecoder`**，不能逐块 `toString('utf8')`——跨 chunk 的多字节汉字会变成 U+FFFD。
5. **余额 `null` ≠ 0**——读成 0 会把「查不到」显示成「用完了」，然后被当故障排查。

**2026-11-15 又加两条**（都是「踩错会静默故障」级）：

6. **桌面端模型清单的名字只能按链路直传**（`modelmap.mapModel(name, {catalog})`）。
   清单里 22 个是**云端网关路由名**（`kimi-k31`/`glm-53`…），本地 8980 只认三个。
   云端链路（`DUMATE_SOURCE=web`，默认）直传，桌面链路仍落 fallback——无条件直传会
   推翻 `test/unit/cloud-model-map.test.js` 的回归守卫，让桌面链路把 8980 不认识的名字
   发过去吃 404。清单降级顺序（**网页凭据云端目录** `GET /gateway/apis/v1/models`
   （source=server，2026-12-16 真机 200：raw 45 → 过滤后 22，`src/dumate-models.js`
   同步并写快照）→ 桌面客户端配置 → `data/dumate-catalog.json` → 包内默认
   `src/dumate-catalog.default.json`）见 `src/dumate-catalog.js`（包内默认必须随代码入库，
   不能放 gitignore 的 `data/`）。真机差集（2026-12-16）：云端目录里有 `kimi-k31`，
   **没有** `glm-53`/`glm-53-flash`/`deepseek-v4-pro`/`deepseek-v41-flash`/`minimax-m4`/
   `BG-*` 这批旧桌面条目——同步后快照从 36 缩到 22。`DEFAULT_CLOUD_UPSTREAM` 仍留着
   这些名字（历史实测集合），映射判据不受影响，但模型页来源列会如实标「未实测」。
   **三处判据必须一致**：四个协议入口 require 的是 `anthropic.js` 的 `mapModel` 包装
   （必须转发第二个 `opts` 实参）、`server.js` 的 `catalogLink()`（auto 模式下网页池
   可回落也算云端）、`fallback-web` 用的 `toCloudModel`（也要认同一份清单）。任一处漏了，
   清单名都会在链路中途被静默改写成 `model-text`，响应仍是 200。
7. **搭子思考档位只对同后端白名单生效**（`src/dumate-reasoning.js`）：只认 `none/low/high/max`，
   只对 `deepseek-v41-flash` / `model-text` / `dm-auto-model/{text,mm}.L0` 等同一后端生效；
   `minimal`/`medium`（翻译层五档词表里的）刻意不映射。改之前先读该文件头三个边界。
8. **四通道共用「凭证退场」口径，判废只有一处**（2026-11-28）：换票被上游**明确拒绝**
   才标 `refreshRetiredAt`（判据各通道一份：TRAE/WorkBuddy 认原文措辞、Qoder 认
   `exchange` 的 `expired:true`、千问认 401/403 或 `INVALID_REFRESH_TOKEN`/`invalid_grant`；
   **认不出不猜**——网络抖误标要人工重新登录才能解）。标记的语义是「换不了票」**不是**
   「号不能用」：access 未过期时照样能跑，所以判废是**双条件**（标记 + access 已过期）
   且只在 `channel-pool.pickCandidate` 入口做一次（`credentialDead()`）。别在通道里各写
   一遍——TRAE 与 WorkBuddy 曾各自实现，第三第四份必然漂移。`upsert` 带新 refreshToken
   时必须清标记，否则重新登录了也用不了。

## 命令

```bash
npm start                  # 启动网关（默认 9080，会自动拉起 DuMate 后端）
npm run admin              # 启动管理端（默认 9081）
npm test                   # 全量单测（test/*.test.js + test/unit/*.test.js）——**离线**，不需要任何运行中的服务
npm run test:smoke         # 旧 smoke 断言套件（node test/smoke.js），直接打 9080，需先起网关
npm run verify             # 全量回归聚合器（node test/run-all.js）：unit + 顶层 test/*.test.js + 全部离线 verify 脚本，全绿才算过
node test/run-all.js --live        # 追加 live 脚本：先探端口，未监听 skip；真调模型的脚本合计最多 5 次真实请求
node test/verify-live-smoke.js     # 9080 真机冒烟（零计费只读；无网关自动 SKIP；逐协议断言 401 封套）
node test/verify-web-gateway-live.js # 9084 真机冒烟（零计费；独立端口闸门；未启鉴权时不发 POST）
node test/verify-ccswitch.js       # 9080 三条客户端路径的真实调用（3 次请求，要 DUMATE_LIVE=1 + Key）
node test/verify-web-gateway-tools-live.js # 9084 真实工具往返（2 次：非流式 + 流式，要 DUMATE_LIVE=1）
node test/run-all.js --only qoder  # 只跑名字含 qoder 的 verify 脚本
npm run mcp                # MCP stdio 模式（挂进 Claude Desktop 等 MCP 宿主）
npm run cli "问题"         # CLI 单次问答 / 交互 REPL（进程内走 web-pool，不经 HTTP 鉴权）
npm run mock               # 启动假上游（端口 52890），离线自测用
node test/probe-oai.js         # 只打 OpenAI 格式的流式探测，直接看原始 SSE
node test/probe-anth.js        # 只打 Anthropic 格式的流式探测（含 x-api-key / anthropic-version 头）
node src/admin/server.js --reset-admin --password=xxxxxx   # 重设管理员口令
node src/web-gateway.js    # 启动遗留多账号网关（默认 9084，按需）
node test/traework-login.js login|checkin|chat   # TRAE 命令行自测（交互式，见下）
node test/qoder-cli.js login [cn|global]|status|models|quota|checkin|chat|remove   # Qoder 命令行自测（同定位；先 login）
cd web && npm run dev      # 前端开发（Vite 5173，/api 代理到 9081）
cd web && npm run build    # 前端构建（vue-tsc 类型检查 + vite build → web/dist）
```

**单测与 verify 全部离线**：每个用例自带 `DUMATE_POOL_STATE` 临时文件隔离（读 livecfg 的模块在测试里必须钉住 `DUMATE_ADMIN_DATA`，否则本机面板配置会让断言机器相关）。**覆盖面**：`npm test` = 顶层 `test/*.test.js` + `test/unit/*.test.js`；`npm run verify`（`node test/run-all.js`）现包含同一批单测 + 顶层测试 + 全部 `verify-*.js`（2026-12-17 前漏了顶层约 17 个，只有 `npm test` 跑它们；PR/push CI `.github/workflows/ci.yml` 与 release 共用这条命令，并在 UTC / Asia/Shanghai 双时区各跑一遍）。全量跑偶有因并发负载/环境串扰失败的，**单跑复核——单跑绿就不是回归**（多次验证过的模式）。

**发版卫生由 `test/verify-release-hygiene.js` 守门**（`run-all` 自动发现，5 条规则 + 注入式自检）：`package.json` 版本 == CHANGELOG 最新发布小节；`[Unreleased]` 链接指向 `compare/v<最新发布>...HEAD`；最新发布小节（及 2.x 各节）有底部链接定义；README 的 `dumate2api-v<版本>` 示例 == 当前版本。**合并回 develop 后立刻把版本号 / CHANGELOG / README 带回**——v2.3.0 与 v2.4.0 两次发版都没带，这就是它存在的原因。live 脚本（`verify-ccswitch.js` / `verify-live-smoke.js` / `verify-web-gateway-live.js` / `verify-web-gateway-tools-live.js`）默认不进离线回归；`--live` 时先在 `test/helpers/live-gate.js` 探端口，未监听记 skip（9084 走自己的 `DUMATE_WEB_GATEWAY_PORT`，与 9080 互不拖累）。**其中两条会真调模型、消耗积分**（P39，P41 扩量）：`verify-ccswitch.js` 3 次（chat + Anthropic 流式 + Responses 非流式）+ `verify-web-gateway-tools-live.js` 2 次（非流式 + 流式工具调用），合计顶格 5 次，额度登记在 `live-gate.js` 的 `REAL_REQUEST_BUDGET`；`run-all --live` 会给 live 子进程带 `DUMATE_LIVE=1`，而脚本自身没有它只做零计费检查并 skip——**不带 `--live` 时一条真实请求都不会发**（`test/unit/p39-live-real-budget.test.js` 锁住）。**未完成的待办池在 `docs/BACKLOG.md`（入库，新克隆可见）**，`docs/*PLAN*.md` 是本地底稿、不入库。

**`test/traework-login.js` 是不开管理端也能验证 TRAE 通道的入口**：`login` 生成授权链接（粘回调落盘）→ `checkin` 签到并查额度 → `chat "你好"` 发一条对话。凭证由它自己走 OAuth 换取，不依赖 TRAE 客户端。排查「TRAE 到底通不通」时比在界面里点更快。

**需要真流量的三个单点探针**：`test/smoke.js`（全套断言）、`test/probe-oai.js`、`test/probe-anth.js`——后两者各只打一种协议、把原始 SSE 打到 stdout，用来区分「网关翻译错」还是「上游返回错」。三者都硬编码打 9080。要在别的端口跑同一套断言，临时把 `port: 9080` 换成读环境变量即可——不要改文件本身。**live 集里的两条真调模型脚本改用 `--port=` > 环境变量**（`verify-ccswitch.js` 读 `DUMATE2API_PORT`，工具往返读 `DUMATE_WEB_GATEWAY_PORT`），不必再改文件。

**端口已统一（2026-11）**：网关 9080 / 管理端 9081，全仓库只有这一套默认值。`start-dev.bat` 与 `start.bat` 行为一致，都起 9080 + 9081；管理端默认读 `DUMATE_ADMIN_GATEWAY_PORT`，未设即 9080，因此**不需要再手动指定**。并行跑第二个实例时才用 `DUMATE2API_PORT` / `DUMATE_ADMIN_PORT` / `DUMATE_ADMIN_GATEWAY_PORT` 显式错开。

`start.bat` / `stop.bat` / `restart.bat` 是 Windows 生命周期脚本。`stop.bat` 用 `taskkill /T` 杀进程树（后端是网关的子进程），**不动 DuMate GUI 和 cc-switch**，可重复执行；`stop.bat nopause` 供 `restart.bat` 内部调用。

**桌面快捷方式走的是托盘应用，不是 `start-dev.bat`**：`launcher/dumate2api-tray.vbs`
（隐藏启动）→ `launcher/dumate2api-tray.ps1`（PowerShell + WinForms，零第三方依赖）。
提供启动/关闭服务、打开管理端、完全退出；前台窗口滚动显示两个进程的实时日志；
**点关闭按钮只收进托盘、服务继续跑**，退出必须走「完全退出」。托盘右键是同一套功能。

三个实现细节，改之前先读：

1. **`.ps1` 存成 UTF-8 带 BOM**。PowerShell 5.1 读无 BOM 的 `.ps1` 会按 ANSI
   解码，中文全乱码甚至解析失败。这与仓库其他文本文件（`.md` 等无 BOM UTF-8）的惯例相反，
   但 PS 5.1 是硬要求——别「顺手修正」掉。（`.vbs` 反过来必须**纯 ASCII**，
   wscript 按 ANSI 读。）
2. **必须显式 `ShowWindow(SW_SHOW)`**。启动器用窗口样式 0 隐藏控制台，而 Windows
   会把 `STARTUPINFO` 的 `SW_HIDE` 应用到该进程的**第一次 ShowWindow**——那一次
   恰好是 WinForms 显示主窗体。不覆盖就会出现「服务起来了、进程活着、窗口永不出现」
   （`MainWindowHandle = 0`）。所以在 `add_Shown` 里再调一次。
3. **日志靠「重定向到文件 + 轮询字节偏移」**（`data/launcher-9080.log` /
   `-9081.log`），不是抓 stdout：两个进程的输出要合并加前缀，在 PowerShell 里
   跨线程改 UI 很容易死锁；落文件还能事后翻。

`start-dev.bat` 保留，仍是无界面 / 需要看原始终端输出时的入口。

**`.bat` 文件必须保持纯 ASCII——中文提示语会让脚本随机执行乱码片段。**
cmd.exe 按**字节偏移**读取批处理文件；在 `chcp 65001`（UTF-8）下多字节字符
会让偏移失步，某一行从错误位置被读出、尾部被当成命令执行。**且非确定性**：
同一个文件、同一条命令，实测 3 次里 1 次失败 2 次成功。真实损害是
`echo  供 cc-switch / Codex / Claude Code 使用` 的残片 `Code 使用` 被当命令执行，
把 `claude` 当可执行文件启动，**凭空派生出游离的 claude.exe 会话**（表现为
多出几个空终端窗口）。

`chcp` 解决不了：代码页必须在文件被解析之前设好，而 `chcp` 那行本身就是被
解析的文件的一部分。所以规则是**文件内容纯 ASCII**，不是「设对代码页」。
脚本里 `chcp 65001` 仍要保留——它让 **node 子进程**的中文日志正常显示，
与脚本自身文本是两回事。新增脚本请照 `start.bat` / `stop.bat` 的写法。

**改完后端代码必须重启对应的管理端/网关进程。** 后端路由在进程启动时 `require` 一次，不会热更新；而 `web/dist` 是每次请求读磁盘。这个不对称会造成「前端看着是新的、接口返回旧数据」的假象——排查时先看进程启动时间（`netstat -ano | grep ":9081"` 找 pid，再查 `StartTime`），不要先怀疑构建。

重启命令：

```bash
# 管理端（9081）
DUMATE_ADMIN_PORT=9081 DUMATE_ADMIN_GATEWAY_PORT=9080 node src/admin/server.js
# 网关（9080）
DUMATE2API_PORT=9080 node src/server.js
```

纯前端改动才需要 `npm run build`；**纯后端改动不必重新构建**。

另有两个一键脚本：`start-dev.bat`（同时起网关 9080 + 管理端 9081）、`start-web-gateway.bat`（起 9084）。

**专项离线验证脚本的索引在 `docs/TEST-INDEX.md`**——改完某块代码该单点跑哪个脚本、
它锁的是哪条不变量、以及两个共同坑（repair 系列**用例之间要 `pool.revive()`**，
`verify-qoder-error-surface.js` **必须自带临时池文件**否则后续用例选不到账号）。
**不需要照它手动执行**：全部 `test/verify-*.js` 由 `npm run verify` 自动发现并跑，
`test/unit/*.test.js` 与顶层 `test/*.test.js` 由 `npm test` 跑（两者 2026-12-17 起也已纳入 `npm run verify`）。每项行为的实测依据与
口径推导在对应通道文档（Qoder 2026-11-08 融合批、P2-19/P2-20、P2-24 协议杂项批、
P1-10 订阅周期、P2-17 用量分析、P2-21 安全加固——全在 `docs/CHANNEL-QODER.md` 同名节）。
两个**行为回归锚**值得单记：`verify-qoder-read-idle.js` 锚住「运行期配置改成现读」，
`verify-stream-error-termination.js` 锚住「直连通道失败让翻译器收尾」——改这两块行为前先看断言。

**`node test/qoder-cli.js` 是不开管理端也能验证 Qoder 通道的入口**（与 `traework-login.js` 同定位）：
`login [cn|global]` 生成授权链接 → `status` → `models`（带倍率排序）→ `quota` →
`checkin`（领积分）→ `chat "你好" [model]`（**默认用最省的 gfmodel**）→ `remove <id>`。
排查「Qoder 到底通不通」时比在界面里点更快。

离线自测的完整流程（无需安装 DuMate）：`npm test` 与 `npm run verify` 离线直跑，**不需要起任何服务**；需要真流量验证网关链路时才起网关（打 9080 的只有 `npm run test:smoke` / probe 脚本 / `verify-ccswitch`，最后一条仅在 `run-all --live` 且给了 Key 时才真发请求）。

## 架构

依赖方向单向、无循环：

```
server.js ──→ discovery.js ──→ upstream-launcher.js
    ├──────→ anthropic.js ──→ budget.js
    ├──────→ google.js ─────→ budget.js
    ├──────→ responses.js ──→ budget.js + anthropic.js(modelmap)
    ├──────→ reqlog.js / modelmap.js / keys.js
    ├──────→ upstream-router.js ──→ channels.js（通道 id 单一来源）
    │                    ├──→ qwenwork/（直连，进程内）
    │                    └──→ traework/（直连，自持凭证）
    └──────→ fallback-web.js ──→ web-pool.js ──→ accounts.js
                              （桌面凭证不可用时把网页池包装成伪上游响应）
```

**`fallback-web.js` 是「伪上游」而不是第二条链路**：它把网页凭证池包装成带 `statusCode`/`headers` 的 EventEmitter，四个协议处理器原样复用——**不要为它重写翻译层**，那三套 SSE 状态机是踩了十几个坑才稳定的。

**`web-pool.js` 是 9084 与回落机制共用的账号池**，所以它同时被 `web-gateway.js`（独立进程）和 `fallback-web.js`（9080 进程内）依赖。改动它等于同时影响两个入口。

数据流：

```
Codex CLI ── OpenAI/Responses ──┐
Claude Code ── Anthropic ───────┼──→ 网关 :9080 ──→ dumate-main-server :8980 ──→ 百度千帆
任意客户端 ── Google ───────────┘
```

### 网关路由（`src/server.js`）

按 `url`（去 query）精确匹配，未命中返回 404：

| 路径 | 处理方式 |
|---|---|
| `/health` `/ping` | 内联，返回 `{status, gatewayPaused, upstream_port, upstream_managed, channels…}`。**`status` 恒 `'ok'`、HTTP 恒 200**——这是 liveness 语义（P7 锁定），全站暂停只体现在 `gatewayPaused: true` 与数据面 503；P37 只新增 `gatewayPaused` 字段（热配置现读），不改既有字段 |
| `GET /v1/models` / `GET /v1/models/{id}` | 清单/单模型检索（P3/P4）：两者都走同一个 `buildModelRows`（hiddenModels / 可用性判死 / key 约束同口径——通道绑定、`model_allowlist`（复用 `keys.modelMatches` 通配语义）、`region` 三条都与 `keys.validate` 同源，受限的模型在清单里看不到、单取 404）。清单从 `modelmap.load()` 读 `exposed`，`owned_by` 区分上游真实模型（`dumate`）与别名（`dumate-proxy`）；单条返回清单里的同一条，未知 id 404（OpenAI `model_not_found` / Anthropic `not_found_error`），`qwen/pro` 原样或 `%2F` 编码都认。**带 `anthropic-version` 请求头时返回 Anthropic Models API 形状**（`{type:'model',id,display_name,created_at}`；清单 `{data,has_more,first_id,last_id}`，支持 `limit` 默认 20/上限 1000、`after_id`/`before_id`，非法参数 400）；判据只认 `anthropic-version`，不认 `x-api-key`（后者本仓也给 OpenAI 客户端用） |
| `POST /v1/chat/completions` | **最小干预透传**：只改 `model` 和 `max_tokens`，响应不重打包 |
| `POST /v1/images/generations` | 搭子生图（`src/media.js`）：标准 OpenAI 形状 → 上游异步提交 + 轮询；凭证走网页池 |
| `POST /v1/audio/speech` | 搭子 TTS（`t2a_v2/sync`）：回二进制音频，不回转链接 |
| `POST /v1/search/web` | 千问联网搜索（`src/qwenwork/search.js`）：`{query, allowed_domains?, blocked_domains?}` → `{items:[{title,link,snippet,publishedTime,hostname}]}`。**通道专属**，不占用 `/v1/images/*`（那是搭子的生图） |
| `POST /v1/search/images` | 千问图搜：`{query, count 1~10}` → `{items:[{imageUrl,...}]}` |
| `POST /v1/files/upload` | 千问 barn 附件上传：`{name, content_base64, mime_type?}` → `{path, file_uuid, reference_note?}`。file_uuid 由 ACP 会话下发，当前 HTTP 链路拿不到时如实 null |
| `POST /v1/voice/polish` | 千问语音润色（`{text}` → `{text}`）：把 ASR 转写润色成可直接发送的话。**真机 401（端点疑似按账号/灰度开放）**，协议取证自解包（纯 Bearer、`<transcription>` 包裹、响应十个文本候选位），上游开放即用 |
| `POST /v1/responses` 或 `/responses` | 全量翻译（Responses ↔ Chat），Codex CLI 0.155+ 只认 `wire_api="responses"` |
| `POST /v1/messages` 或 `/messages` 或 `/api/v1/messages` | 全量翻译 Anthropic ↔ OpenAI |
| `POST .../count_tokens` | `字符数/4` 估算（`String.length`，汉字与 ASCII 同等计 1），仅供客户端算上下文预算。含 Google 形态 `POST /v1beta/models/{model}:countTokens`（P3，Gemini SDK `count_tokens()`）：估算逻辑在 `src/google.js` 的 `estimateGoogleTokens`（纯函数、零上游调用），响应 `{ totalTokens }` |
| `GET/POST /v1beta/models/...` | Google Generative Language 翻译。四个 GET/POST 子路径：清单 `GET /v1beta/models`、单条 `GET /v1beta/models/{name}`（P3，与清单同一个 `toGoogleModel` 形状函数；未知 404 `NOT_FOUND`）、生成 `:generateContent` / `:streamGenerateContent`（`:countTokens` 见上一行）。**清单与 `/v1/models` 同一个构建函数**（`buildModelRows`，P1-4）：五通道 + 路由组 + 清单名 + 可用性探针判死 + hiddenModels + key 约束（通道绑定 / model_allowlist / region）全部共用一份判据，不再各写一份。带通道前缀的调用名含 `/`（`models/qwen/pro`），路径正则刻意用 `([^:?]+)` 而不是 `([^/:?]+)`——排掉斜杠会把名字截断成 `qwen` 撞 `unknown_channel`。`dumate-points` 伪模型不在这里列（只有 OpenAI / Anthropic 入口有 `handlePointsModel`），列出来等于给客户端一个选了必失败的名字。**P5 批 B 项**：`POST /v1beta/models/{model}:embedContent` / `:batchEmbedContents` 桥接 WorkBuddy `bge-m3` 嵌入（`src/google.js` 的 `parseGoogleEmbedRequest` / `openAIEmbedToGoogle` 纯函数；模型名归一去 `models/`、`workbuddy/` 前缀，空→`bge-m3`；`outputDimensionality` 与实际维度不符 400；batch 混合模型/维度不一致 400）；鉴权段通道归属 `workbuddy` 且先于 body.model resolve；`/v1beta/models` 清单**不**列 `bge-m3`（嵌入与对话两套注册表） |

**裸路径 `/messages` 必须保留**：Claude Code 打的是不带 `/v1` 的路径，只认带前缀的版本会直接 404。

**Anthropic 错误封套（P4）**：统一鉴权段的 401/403/429、全站暂停 503、未命中 404 与兜底 500 在 `/messages*`（含 `/v1`、`/api/v1`、`/messages/count_tokens`）及带 `anthropic-version` 的 `/v1/models*` 上回 Anthropic 形状 `{type:'error', error:{type, message}}`（`error.type` 走 `anthErrorType`：401 `authentication_error` / 403 `permission_error` / 429 `rate_limit_error` / 404 `not_found_error` / 503 `api_error`，`code` 保留便于程序判据）；OpenAI / Google 路径仍保持 `{error:{message,type,code}}` 形状不变（单测回归锁定）。**9084 遗留入口同口径（P5 批 C 项）**：判据与映射抽到 `src/anthropic-error.js` 两进程共用；9084 的 `/v1/messages*` 与带 `anthropic-version` 的 `/v1/models*` 上鉴权 401/403、配额 429、413、404、兜底 500 均为 Anthropic 封套，上游失败按状态码映射 `error.type`（429→`rate_limit_error`、排队/超时→`overloaded_error`），OpenAI / Google 路径形状不变。

**9084 协议面补齐与两进程错误封套（P6 批）**：9084 与 9080 共用 `src/anthropic-models.js`（Anthropic Models 形状/分页）、`src/anthropic-count.js`（Anthropic `count_tokens` 本地估算）、`src/google.js` 的 `toGoogleModel`（Google 清单/单模型形状）与 `src/protocol-error.js`（`googleErrorStatus` / `googleErrorBody` / `isGooglePath`）。9084 新增 Anthropic Models API 形状/分页与单模型检索、Anthropic 三条 `count_tokens` 路径、Google `GET /v1beta/models` / `GET /v1beta/models/{name}` / `:countTokens`；413/502 在两进程都按协议形状出口（OpenAI 路径逐字段不变）。9084 的 401/403/429/404/500 失败请求也落 `requests.jsonl`（`path` 去 query、`error` 记原因），Google 流式 `stream:true` 标记修正，`readBody` 在 `end`/`error`/`aborted` 三路统一 resolve。Google 路径的**鉴权失败**（401/403/429）仍保持原 OpenAI 形状（P5 回归锁住，不要顺手改）。

**网关边界加固与 9084 行为同口径（P7 批）**：9080 的鉴权失败/配额 429/重复 `/v1` 404/未知 404/暂停 503/兜底 500 也落 `requests.jsonl`（`path` 去 query、`error` 记原因，与 9084 P6-E 同口径）；入站 JSON 要求顶层为非数组对象并由 `src/inbound-shape.js` 校验协议核心字段类型（错类型回 400 各协议形状，不再 500）；`src/env-num.js` 统一数值 env 校验（非法值回落默认，不再 NaN 取消上限/超时），9084 复用 `src/body-limit.js`（413 带 `Connection: close`，`waitForBodyEnd` 最多等 100ms 排空避免 RST 吞 413）；`src/protocol-error.js` 的 `gatewayErrorBody` 统一两进程网关错误封套（Google 5xx/503 用 Google 封套，401/403/429 保持 P5 的 OpenAI 形状），9084 也受 `gatewayPaused` 全站暂停控制；`src/sse-write.js` 守住流式/响应写入（客户端断开不抛异常）；9084 鉴权与清单/单取接入 `channel` / `model_allowlist`（别名映射可命中）/ `region` 约束，与 9080 同口径。

### 协议翻译层

- `src/anthropic.js` — Anthropic ↔ OpenAI 双向，含 SSE 状态机
- `src/responses.js` — OpenAI Responses API ↔ Chat Completions（Codex CLI）
- `src/google.js` — Google Generative Language ↔ OpenAI
- `src/budget.js` — 输出预算策略，**三个入口共用同一个 `resolveMaxTokens`**

**四条通道都支持原生 function calling**（2026-10-31 实测推翻旧结论）。搭子
`glm-5` + tools 在应用链路 `/gateway/apis/v1/chat/completions` 上非流式返回
`tool_calls`、流式返回完整 `delta.tool_calls`（`id`/`name`/`arguments`）与
`finish_reason:"tool_calls"`——所以 Anthropic 入口**一律** `nativeTools: true`，
工具调用转成结构化 `tool_use` 块交给 Claude Code。旧实现把搭子当「上游不支持
function calling」而降级成 `[Tool Use: 名字]` 文本，那是历史能力误判，不是上游边界。

**9084 多账号网关的 Anthropic 工具调用也已补齐**（`src/web-gateway.js`）：
2026-11-04 补了响应侧 `translateStreamToAnthropic` 的 `tool_use` 块，但请求侧
`anthropicToOpenAI(anthropicReq)` 仍漏传 `{ nativeTools: true }`——tools 继续被
缺省降级成文本（2026-12-17 修正）。`src/anthropic.js` 的文本降级模式现网已无
调用方，仅留作兼容/测试（`test/verify-anth-tools.js` 覆盖两模式；9084 整条非流式
链路由 `test/unit/web-gateway-anthropic-tools.test.js` 锁住）。**真机入口冒烟已有自动化**
（2026-12-28，P36）：`test/verify-web-gateway-live.js` 在 9084 在跑时验 `/health` 身份、
鉴权 401 封套与模型清单（零计费，未启鉴权时不发 POST）。**真实工具调用往返也进了
`--live`**（P39，2026-12-28）：`test/verify-web-gateway-tools-live.js` 发 1 次带 `tools`
的 `/v1/messages`，断言上游 tool_call 被翻成 `tool_use` + `stop_reason='tool_use'`；
2026-12-27 真机实测**通了**（`model-text`，344 in / 40 out tokens，1 个 tool_use）；
默认 skip，要 `DUMATE_LIVE=1`，详见 `docs/LANDING-2026-12-28-P39.md`。

**图像同样全入口保真**：2026-10-31 真机实证上游认 OpenAI 标准 `image_url` part
（data URI，网页凭证与桌面链路一致、能正确识别图像内容），四个翻译入口全部保真
透传，`flattenImageParts` 压回已删除（见下文「搭子的真实模型」节）。

**usage 的缓存命中要在协议出口换算，不能只搬 input/output**（2026-10-31 修）。
OpenAI 的 `prompt_tokens` **含**缓存，Anthropic 的 `input_tokens` **不含**
（缓存单独报 `cache_read_input_tokens`），Gemini 的 `promptTokenCount` 含、
另列 `cachedContentTokenCount` 子集。取值统一走 `usage-norm.cachedTokensOf`
（认标准位 / DeepSeek / Qwen / Anthropic 四种形状）。此前 Anthropic 与 Google
两个出口漏了这一步：Claude Code 既把缓存算进上下文、又看不到命中。
真机复核（`glm-5`，同一段长 system 连发两次）：首次 `input 3017 / cache 0`，
第二次 `input 201 / cache 2816`，201+2816=3017。

## 搭子的真实模型、自动档与上限（2026-10-31 深度逆向定案）

搭子云网关本质是**按模型转发到四家上游的调度器**，客户端的 `glm-5` 只是逻辑
别名。全部结论经真机实测（网页凭证直打 + 装回的桌面客户端 Gateway.log +
安装包解包静态分析），推翻了三个旧认知：上游不止 3 个模型、max_tokens 范围
不是全局 131072、上游支持图像输入。

**真实模型与各家上限**（`X-Dumate-Gw-Realmodel` 响应头 + 400 错误体泄漏——
错误体会原样透传上游声明，是免费的协议情报来源）：

| 调用名 | 真实模型 | 上游端点 | max_tokens | 输入上限 |
|---|---|---|---|---|
| `model-text` / `dm-auto-model/text.L0` | deepseek-v4.1-flash-low-latency | qianfan.baidubce.com/v2 | [1, 393216] | **1,048,576**（错误体明示） |
| `glm-5` | glm-5.2 | tp.sdns.baidu.com/api/paas/v4 | [1, 131072] | ≈1,048,576（二分夹逼，错误只说「Prompt 超长」） |
| `dm-auto-model/text.L1` | kimi-k3 | 未泄漏（没报过错） | ≥2,000,000（实测） | ≥1M（未探顶） |
| `dm-auto-model/text.L2` | qwen3.8-max | cn-beijing.maas.aliyuncs.com（阿里百炼） | [1, 131072] | **983,616**（错误体明示） |

**自动三档**：`dm-auto-model/text.L0/L1/L2`（客户端 UI 档 standard/turbo/ultra），
**模型名即档位，不需要任何请求头**——`X-Dumate-AutoModel-Level` /
`-Target` / `X-Dumate-Model-Target` 三个头只是客户端运行态信息（OpenCode
运行时 `dumate-opencode.exe` 构造，ID 生成式 `dm-auto-model/{text|mm}.{L0|L1|L2}`），
网关接受但不改变路由。**接入三件套**：`data/model-map.json` 登记自映射 +
免斜杠别名 `auto-l0/l1/l2`（mtime 热加载）；`upstream-router.js` 的 `resolve()`
显式认领 `dm-auto-model` 前缀并**全名透传**（模型名里的 `/` 会被通道前缀路由
误判成 `unknown_channel`——任何带斜杠的新搭子模型名都要在 router 里显式认领，
单测在 `test/unit/router-auto-model.test.js`）；`modelmap.js` 的 `MODEL_NAMES`
带真实后端标注。`mm` 命名空间（`model-mm` / `dm-auto-model/mm.*`）在本账号
路由到 deepseek 低延迟——**视觉由文本模型直接承担**，Kimi-K2.6 只是客户端
显示映射（二进制 gT0 表），别照抄。

**图像输入已支持**（推翻「上游不支持图像」）：上游认 OpenAI 标准 `image_url`
part（data URI），网页凭证与桌面链路一致且能正确识别内容。翻译层全入口保真
（含 anthropic 搭子分支），压回逻辑已删。测试图别用 8x8 退化尺寸（撞千帆
internal_error）。**原生工具调用也已支持**（2026-10-31 实测，推翻旧结论）：
Anthropic 入口一律 `nativeTools: true`（9084 请求侧 2026-12-17 已补齐），细节见上文「协议翻译层」节。

**第二条端点：千帆原生透传 `/gateway/v2/chat/completions`**（2026-10-31 实测）。
与应用链路 `/gateway/apis/v1/chat/completions` 的能力边界不同：

| 端点 | 原生 tools | JSON mode | 视觉 | 模型名 |
|---|---|---|---|---|
| `apis/v1`（应用链路） | 支持 | 400 | 支持 | 应用别名（`glm-5`、`model-text` 等） |
| `v2`（千帆原生） | 支持 | 支持 | 支持 | 千帆原生模型（如 `qwen3.5-35b-a3b`）；应用别名 401 |

两者都带 `Authorization: Bearer <app token>`；`v2` 另需 `X-Appbuilder-From: openclaw`。
app token 来自 `GET https://www.dumate.cn/api/dumate/app/token/get`（带网页 cookie），
与现有网页凭证池同一份。

**v2 端点已接入为 `qianfan/` 前缀**（`src/qianfan-raw.js`，2026-10-31）：它按
provider 接口（`send`）挂进 `handleDirectChannel`，所以四个协议入口（OpenAI /
Responses / Anthropic / Google）都能用，流式/非流式/工具调用全部透传。
三个设计约束别改：

- **通道归属仍是 `dumate`**（同一份凭证、同一份额度、同一套冷却），不是第五个通道；
- **不做预算钳制**（`needsBudget: false`）——透传语义是「调用方给什么发什么」；
- **模型名必须显式**：应用别名在这个端点上回 401 `invalid_model`。`/v1/models`
  只列实测可用的 `qwen3.5-35b-a3b`（**千帆原生 v2 端点**没有模型列表接口，
  `/gateway/v2/models` 回 404；应用链路 apis/v1 的 `/models` 是有的，见上文
  清单降级顺序——两者不是一个端点，别混），其它名字原样透传由上游报错。

**工具类网关 `/gateway/v2/tools/dumate/*` 用同一份凭证**（2026-10-31 实测）：生图 `image_generate_v3/async`（提交 POST + 查询 GET `?task_id=`）、TTS
`t2a_v2/sync`、视频 `video_generate/async`、BOS 上传
`appbuilder.baidu.com/v2/tools/bos/upload`。**生图 / TTS / 视频已暴露成网关端点**
（`src/media.js` + `POST /v1/images/generations` / `POST /v1/audio/speech` / `POST /v1/videos/generations`）：

- 凭证复用 `web-pool`（同一套选号/冷却/熔断），不要另建 token 缓存。
- 生图是**异步任务**：提交拿 `task_id` → 同路径 GET 轮询到 `imageUrls`。
  默认 `dumate-image2.2`（v3 端点），另有 2.1 / 1.2 / 0.1 三套端点。
- TTS 走 minimax `t2a_v2/sync`，`output_format=url` 拿链接后**下载成字节**
  再回给客户端（OpenAI 的 speech 语义是二进制，不是链接）。
- 视频生成已接入文生视频最小版（2026-11-01）：`POST /v1/videos/generations`，
  模型 `dumate-video2.9`/`3.0`，实测提交到出片 ~20s。请求形状经**探测循环**定案
  （`model_parameters` 必填、`prompt` 顶层与内层双写——哪处被上游消费未实测，
  同值无害）；终态判据 `task_status:"succeed"` + `task_result.videos[].url`。
  轮询超时回 504 + taskId（任务在上游继续）。分镜/首尾帧/对白
  （`video_elements/async`）未做，见 `docs/FUSION-BACKLOG-2026-10-31.md` §13。

**搭子计费自检探针（2026-11-01，`GET /api/admin/dumate/billing-check?model=`）**：
小请求 + **网页余额前后差**（与 chatlab 同一份 `costOf` 实现，从 chatlab 导出
复用——第二份余额口径必然漂移），报实测「每千 token 积分成本」。搭子**没有
标称倍率**（上游不吐 price_factor，连模型列表接口都没有），`expected` 恒 null
不是缺失是如实；四态 verdict 在 `src/dumate-billing.js`（`negative`=结算异常
如实标注、`zero`=低于余额精度不是没花钱、`unmeasured`=并发混入不补 0）。
真机首批：model-text ≈3.73 积分/千token。模型页「模型信息」卡有按钮。

**实测倍率落缓存并显示在倍率列（2026-11-01，用户明确要求）**：探针成功后写
`data/dumate-rate-cache.json`（`DUMATE_DUMATE_RATE_FILE` 可覆盖，7 天 TTL、
原子写），`model-info.dumateRows` 按 **target** 读缓存填 `rate`
（`rateSource:'measured'`，单位**积分/千token**——与 TRAE/Qoder 的 price_factor
不同单位，前端对搭子行不显示「×」后缀防止跨通道比大小）。过期如实回落「—」
——过期数字比缺失更害人。真机五档（2026-11-01）：L2 2.67 / model-text 3.51 /
L0 3.59 / glm-5 6.55 / L1 7.97 积分每千 token（综合输入+输出，余额两位小数
限制精度；未实测的 model-artifact-validate 仍显示「未实测」）。

**搭子的只读查询接口在 `www.dumate.cn`，不是模型网关**（2026-10-31 实测定案，
`src/dumate-web-api.js` + `src/admin/routes/dumate.js`）。清单里记的
`/api/dumate/session/list` 等路径打在 `dumate-svc.baidu.com` 上**一律 nginx 404**
——它们是网页端接口，鉴权是**网页 cookie**（与 web-pool 同一份凭证），
不是 Bearer app token。真机结果：会话列表 9 条、connector 模板 **50 个**、
projects 与已装 connector 均为 0（空列表是真实结果）。

三个细节，改之前先看：

1. **`session/detail` 的参数名是 `sessionID` / `sessionId`**，传 `id` 回
   `{"code":400,"message":"参数错误:SessionID"}` 且 **HTTP 仍是 200**——
   不读 `code`/`success` 就会把「参数错」当成「会话不存在」。统一判据在
   `apiError()`：`code !== 0` 或 `success === false` 都算失败。
2. **detail 只回元数据，不含消息历史**。消息在本地
   `~/.qianfan/workspace/sessions/<uid>/<date>/<slug>/`，上游没有拉整段对话的
   接口——所以它**不能**给 `previous_response_id` 提供真历史，别指望。
3. **`GET /api/dumate/skills/square/list` 是 404**——清单里「技能广场 101 个」
   这条在网页端不成立（技能是桌面客户端内部资产）。`skillsSquare()` 如实返回
   `unsupported: true` 而不是让调用方猜 URL。

全部**只读**且失败**不喂池**：不打模型、不消耗额度、不改账号状态，读接口的
失败与账号健康无关，罚号只会让对话请求被无辜跳过。

**千问探活 `/algo/api/v1/ping`**（`src/qwenwork/search.js` 的 `ping()`）：
真机 164ms 回纯文本 `pong`，**带不带 COSY 签名都 200**（裸 Bearer 即可）。
价值是区分「凭证被整体拒（401/403）」与「额度耗尽（对话 402 但探活仍 200）」
——处置完全不同（换号 vs 等重置）。

**千问区域端点发现没做成（缺证据，别翻出来重试）**：
`/api/v3/service/region/endpoints` 与 `/algo/api/v5/service/region/endpoints`
实测都 **404**。客户端代码显示 v5 需要
`withBearerToken().withMachineIdentity().withResponseDecryption()`——**机器身份
与响应解密**我们都没有（device flow 账号不带机器身份）。v3 只需 wasm 签名但
仍 404（可能按 region/灰度路由）。按纪律不猜 header。

**按模型 max_tokens 钳制**（`src/dumate-caps.js`）：静态实测表 + 自学习（撞
400 时从错误体解析各家范围声明，7 天 TTL 落 `data/dumate-caps.json`），
`budget.resolveMaxTokens(requested, cap)` 接入，四个协议入口都带映射后模型名；
学习钩子挂在 web-pool 的 400 路径。cap 低于 floor 时上游范围优先。

**real_model 埋点**：web-pool 在响应头到达时捕获 `X-Dumate-Gw-Realmodel` 写进
请求日志——上游静默改路由从此可见。桌面链路拿不到该头，如实留空。

**桌面客户端链路备忘**（2026-10-31 装回 `D:/dsh-data/apps/DuMate`）：桌面后端
就是 OpenAI 体**原样转发** + 身份头（真实 uid 的 `X-Dumate-Account-Id`、设备
指纹 `X-Dumate-Device-Id`、AB 位 `X-Dumate-Abexpids`）；调用方传的档位头被
原样中继；本地代理端口**动态分配**（本轮实测 52806 而非 8980），必须走
discovery；鉴权固定 `Bearer nokey`。排障第一入口是
`%APPDATA%/qianfan-desktop-app/log/desktop-main/Gateway.log`（记录完整上游
请求/响应头与 body 摘要）。

## 必须知道的约定与陷阱

**输出预算下限是硬需求，不是可选优化。** GLM 的思维链（`reasoning_content`）和正文**共用同一个 `max_tokens`**，且 reasoning 长度实测在 57~8492 tokens 之间浮动。Claude Code 默认传 150/1024 这类小值，不兜底就会拿到空正文或半句截断（客户端表现为「能快就停」）。`src/budget.js` 把预算钳到 `[DUMATE_MIN_MAX_TOKENS, DUMATE_MAX_MAX_TOKENS]`，默认下限 **65536**（原为 32768，2026-09-26 上调）。

**下限取 65536 的依据是「思维链失控」实测**：Codex 写小说时（一次 3 章 + 完整项目上下文），模型会在 reasoning 里做「全景回顾」——逐条罗列全部素材，停不下来。该轮零工具调用、零正文输出，`output` 恰好撞满上限：
- 预算 32768 → `output=32768 / reasoning=32768 / 正文 0`，耗时 7.5 分钟，整轮空转
- 实测 reasoning 峰值约 28743（占 32768 的 88%）→ 65536 下降到 44%，留出余量

~~上游搭子自身接受 `[1, 131072]`~~（**2026-10-31 推翻**：那是 glm-5/GLM 系一家的约束，不是全局的——云网关按模型转发，各家范围不同，见下文「搭子的真实模型」节与 `src/dumate-caps.js`）。**32768 从来不是上游限制，是本地默认值**。

**「思维链失控」必须报错而不是 incomplete**（`src/responses.js` 收尾处）。Codex 收到 `status: "incomplete"` 会当成正常收尾（会话日志里 `model_needs_follow_up=false`），前端不提示，用户只看到界面卡回初始态——静默失败，最难排查。现在这种情形发 `response.failed` + `error.code = "reasoning_budget_exhausted"`，客户端会明确报错，埋点也带上 `error` 字段。

**提示词形状会改变是否触发**：若明确要求「落盘到文件」，模型直接调 `exec_command` 写文件，工具调用打断 reasoning，反而不触发；越接近「你想清楚再动手」的指令越容易撞上。

**配置读盘按 mtime 失效，不需要重启网关。** `src/modelmap.js` 和 `src/keys.js` 都落在 `data/` 下，网关与管理端是两个进程，所以两者都在每次调用时比对 mtime 重读。改完模型映射或 API key 立即生效——如果加了启动时读一次的缓存，管理端改完必须重启网关，界面无法解释。

**写盘一律原子。** `store.js` 的 `writeJSON` / `keys.js` 的 `save` / `modelmap.js` 的 `save` 都是先写 `.tmp` 再 `rename`。直接 `writeFileSync` 中途被 kill 会留下半个 JSON，用户表/配置全丢。

**SSE 事件顺序被实测修正过，不要改回去。** Anthropic 规范要求 `message_delta` 在 `content_block_stop` **之后**。早期版本收到 `finish_reason` 就立刻发 `message_delta`，顺序违规。现在只记录 `lastFinishReason`，等流结束统一补发——既修正顺序也保证只发一次。同理 `usage` 只从 `message_delta` 取：`message_start` 里也有一个全 0 的 usage 占位，正则取第一个匹配会误判成 0。

**Responses 路径的 output item 顺序也是硬要求（踩过）。** `reasoning` 与 `function_call` 是并列 item，reasoning 的 `output_item.done` **必须在 function_call 的 `arguments.delta` 之前发出**。原实现只在正文出现时关 reasoning，纯工具调用场景（reasoning 之后直接出工具、没有正文）会把 reasoning 的 done 拖到流末尾——Codex 收到那个 done 后以为 item 已结束，紧接着又收到 `arguments.done`，报 `failed to parse function arguments: trailing characters`，**工具调用直接失败**。修法：开 function_call 前先 `closeReasoningLater()`（`src/responses.js`）。

**流式解析必须用 `StringDecoder`，不能逐块 `toString('utf8')`。** TCP chunk 不按字符边界切，逐块解码会让跨 chunk 的多字节汉字变成 U+FFFD（流式输出里随机出现「�」）。四个解析点都要用：`src/qwenwork/chat.js`（流式 + 非流式）、`src/google.js`、`src/responses.js`、`src/server.js`。

**响应写完后必须停手，否则打挂进程。** `send()` 直接 `res.write()` 时，若 `res.end()` 之后还有收尾逻辑补发事件（如 reasoning 的 done），会触发 `ERR_STREAM_WRITE_AFTER_END`——这是**未捕获的 error 事件，会直接让网关进程退出**（网关进程整个挂掉，不是单个请求失败）。修法：`send()` 带 `ended` / `res.writableEnded` / `res.destroyed` 守卫，两处 `res.end()` 都标记 `ended`。

**直连通道失败时必须让翻译器收尾，不能裸 `res.end()`（2026-10-03 修，崩溃级）。**
`handleDirectChannel` 的 catch 原来无条件 `shim.end()` + `res.end()`，有两处后果，
且**三个直连通道（千问/TRAE/Qoder）全部中招**——实测触发它的是千问额度耗尽（402）：

1. 翻译器的 `upstreamRes.on('end')` 是**异步**触发的，在 catch 同步 `res.end()` 之后
   才跑，于是 `sendEvent` 调 `res.write()` 抛 `ERR_STREAM_WRITE_AFTER_END`。
   流式 res 的 `'error'` 事件**没有监听者** → 未捕获异常 → **网关进程直接退出**。
   实测：网关进程于 23:51 退出、00:03 才重启，期间 cc-switch 连报 8 次
   「502 上游连接失败」；对旧代码跑 `test/verify-stream-error-termination.js`
   可稳定复现该崩溃。
2. 翻译器想补发的终结事件（`response.completed` / `message_stop`）因 res 已结束
   被丢弃 → Codex 报 `stream disconnected before completion: stream closed before
   response.completed`，用户看到「思考很久然后失败」，且那一轮记成 0 token
   （因为没收到任何 item）。

**关键认知：翻译器一进入就 `writeHead(200)` 并写 `response.created`，所以
`res.headersSent` 恒为 true**——「首帧前失败就回 4xx JSON」那条分支对翻译器路径
**永远不会走到**（只对 OpenAI 路径有效，它才延迟发头）。

修法（按路径分三种，不要合并成一种）：
- **有翻译器 + 已发头** → `shim.emit('error', e)`，让翻译器发它自己的失败终结事件
  （Responses 的 `response.failed`、Anthropic 的 `message_delta`+`message_stop`、
  Google 的裸关流）。**必须先补一个空 `error` 监听兜底**——翻译器若没有
  `'error'` 监听者，Node 会抛未捕获异常打挂进程（与上面第 1 条同一机制）。
- **无翻译器（OpenAI 路径）+ 已发头** → 写 `data: {"error":...}` + `data: [DONE]` 再关流。
  不写就是裸关闭，客户端只能报「响应未完成」。
- **未发头** → 回正经的 4xx JSON（只有 OpenAI 路径会走到）。

离线验证：`node test/verify-stream-error-termination.js`（11 项）。支持
`FAKE_QODER_MODE=post|pre` 两种错误形态——`post` 是「先吐一帧再报错」（与
`err.sent` 同形），`pre` 是「一帧都不吐就报错」（模拟额度耗尽）。

**失败原因必须一路传到客户端，不能在中途被抹成一句通用文案（2026-10-27 修）。**
两个翻译器各自丢过一次，症状都是「用户只知道失败了，不知道为什么」：

- `translateStreamToResponses`（Codex）原来硬编码
  `error: { code: 'upstream_error', message: 'upstream stream error' }` 且 `finish(502)`。
  改成一透传 `e.message`、状态码透传（`429` → `code: 'rate_limit_exceeded'`，
  其余 `server_error`）。否则排队限流、额度耗尽、凭证失效在 Codex 里长得一模一样。
- `translateStreamToAnthropic`（Claude Code）在**一个内容块都没发出去**时，
  原来收成「正常但空」的 `message_delta` + `message_stop`（0 token）。Claude Code
  会把它当成一次合法的空回合，**不重试**，用户看到的是「模型什么都不回答」。
  现在改发 Anthropic SSE 的 `event: error`
  （`{type:'error', error:{type: anthErrorType(status, message), message}}`）：
  429/529/排队挂起 → `rate_limit_error` / `overloaded_error`（客户端会退避重试），
  401/403/400 各按自己的类型。**已经吐过内容时不走这条**——协议上收不回去，
  只能按 `message_delta` + `message_stop` 正常收尾。

离线验证：`node test/unit/stream-error-surface.test.js`（3 项，锁定 Responses
那条的真实 message 与状态码）。Anthropic 那条是 `server.js` 内的脚本函数、
不可 require，靠实机验证（喂一个不存在的模型名，应看到 `event: error` +
真实 message）。

**上游转发只回调一次。** `forwardToUpstream` 用 `settled` 标志 + `once()` 包装；`collectAndFinish` 把 `end`/`aborted`/`error` 三路收拢到同一入口。上游 socket 出错时 Node 会同时触发 error 与后续事件，重复回调会让响应被写两次、客户端永久挂在半开的流上（表现为「输出突然停止」）。

**模型名兜底是唯一可行的容错，也是最容易静默吞模型的闸。** 上游接受的模型名远不止三个（`dm-auto-model/text.L0/L1/L2` 三档已登记，见下文「搭子的真实模型」节），但 `mapModel` 查不到一律回落 `fallback`（默认 `model-text`）——**任何新模型名必须显式登记进 `data/model-map.json` 的 `aliases`，否则被静默兜底且响应 200 无从察觉**。改 `fallback` 会影响全部未知模型名。注意它与 router 的 `unknown_channel` 是两道不同的闸：router 拦「带斜杠的未知前缀」，mapModel 兜「无前缀/已认领前缀的未知名字」。

**`DUMATE2API_KEY` 与 `DUMATE_REQUIRE_KEY` 的现状（2026-11-01）**：`DUMATE2API_KEY` 已接线（命中 env 密钥或任一登记 key 即放行）；`DUMATE_REQUIRE_KEY` 则**因鉴权强制而废除**——「不鉴权」形态已删除，模型端点一律要求 key，设 0/1 都不改变行为（显式设 0 时启动日志告警）。启动脚本里的设置保留（对新代码无害）。

**鉴权 token 来源（P5 批 A 项）**：`keys.tokenFromHeaders` 依次认 `Authorization: Bearer`、`x-api-key` / `api-key` / `apikey`、`x-goog-api-key`（Gemini SDK / Gemini CLI 默认头）；查询串 `?key=` 由 `keys.tokenFromQuery` 解析（Google 官方 REST 传法）。调用处是 `tokenFromHeaders(...) || tokenFromQuery(req.url)`——**头优先，头给了但无效不回落 query**；请求日志只记去 query 的 `req._logPath`，密钥不落盘。9080/9084 的 CORS `Access-Control-Allow-Headers` 都已放行 `x-goog-api-key`。

**`model_allowlist` 只在配了白名单时才读请求体。** 网关鉴权段先判断 `key.model_allowlist` 非空才预读 body 取 `model`——否则给默认路径凭空加一次完整读取。结果存 `req._rawBody`，`readBody` 直接复用，**流只能读一次，重复读会拿到空串**。Google 路径的模型名在 URL 里，走正则从路径提取。

**引用代码位置时不要写行号。** 本文件历史上写过 `src/server.js:14` / `:709` 这类行号，改动几次后全部失效——后来者照着行号去看会读到无关代码。写函数名或常量名（`API_KEY`、`model_allowlist`），它们靠 grep 就能定位且不会漂移。

**请求埋点失败必须吞掉。** `reqlog.record` 是同步写 JSONL，出错只报一次然后自禁用——埋点绝不能影响正在转发的响应。`logRequest` 用 `res._logged` 去重，因为流式路径会同时挂 `end`/`error`/`aborted` 三个收尾点。

**`req_id` 是埋点与异步采集的唯一关联键。** `logRequest` 生成（或复用 `req._reqId`），写进埋点；千问的积分归因也带同一个值。归因要等 1.5s 结算，`ts` 必然晚于埋点——靠时间戳配对会让同一秒内的两条请求互相串账。`handleDirectChannel` 在进入时就把 `req_id` 定下来并传给 provider，就是这个原因。请求日志按 `indexByReqId()` 把积分明细附到行上。

**流式请求必须显式要 usage 帧，且注入点必须在 `target.direct` 之后。** 云端网关 `dumate-svc.baidu.com` 只在 body 带 `stream_options: {include_usage: true}` 时才在流尾补一个 `choices: []` + `usage` 的块；8980 桌面后端默认就发。所以漏注入的症状是「请求全部 200、token 全记 0」，且**只在网页凭证链路上暴露**（实测网页凭证 `/v1/responses` 流式 134/134 条 output_tokens 为 0）。四个协议入口（`handleOpenAIChat` / `handleOpenAIResponses` / `handleGoogleGenerateContent` / `handleAnthropicMessages`）都要注入，一个都不能省。位置要求：**必须放在 `if (target.direct) return ...` 之后**——千问/TRAE/Qoder 的 `buildBody` 不认识这个字段，提前注入等于给它塞脏数据。

**`first_token_ms` 由 `reqlog.markFirstToken` 统一实现，四个协议入口都要调。** 它原先私有在 `server.js` 里，只有透传分支和直连通道调得到，三个翻译器（`translateStreamToResponses` / `translateStreamToAnthropic` / `translateStreamToGoogle`）拿不到——于是 `/v1/responses` 与 `/v1/messages` 的流式请求一条首字都记不下来（实测 dumate `/v1/responses` 1295 条全为 null，而直连通道 1987/1987 正常；这是长期缺口，与凭证来源无关）。现在函数归 `reqlog` 导出，三个翻译器在 `upstreamRes.on('data')` 的第一行调用它。**口径是「上游第一个字节到达」，不是「我们写出第一个 SSE 事件」**——后者会把翻译器自己造的事件（如 Responses 的 `response.created`）也算进去，量出来的只是本地耗时。

**千问（直连通道）的 OpenAI 路径要自己补埋点。** 翻译器分支各自在 `done` 回调里记，只有 OpenAI 分支没有翻译器——漏了就一条都不记。补埋点时扫 usage 要注意：`provider.send` 回调给的是解信封后的裸 JSON，拼进 `seen` 时必须补上 `data: ` 前缀，否则 `usageFromSSE`（按 `data:` 行扫描）扫不到，token 恒为 0。

**`index.html` 必须 `no-cache`，带 hash 的 chunk 才能长缓存（2026-11-08 踩过）。**
管理端静态托管原来对两类资源一视同仁，什么缓存头都不发——浏览器于是启发式缓存
`index.html`。而它是**入口清单**，里面写死本次构建的 chunk hash；新构建把旧 hash
的 js 删掉后，用户浏览器仍按旧清单请求已不存在的文件，表现为「后端明明加了功能，
界面上一个都没有」，而且普通刷新也不会好（只有 Ctrl+Shift+R 能救）。现在
`sendFile` 按扩展名分流：`.html` → `Cache-Control: no-cache` + 内容 sha1 ETag
（命中回 304，不整包重下）；其余 → `public, max-age=31536000, immutable`。
ETag 用内容哈希而不是 `statSync` 的 mtime：后者在异步回调里阻塞事件循环、文件被外部删掉时还会抛。

**小尺寸 `a-switch` 不渲染 `checked-children` 文字。** 两个 `size="small"` 的开关
上下相邻、外观完全相同时，**DOM 里是两个、人眼里只有一个**——判定「功能没做」会
误判，判定「做了」也是假的。多开关必须把标签写在开关外面（`<label><span>启用</span>
<a-switch/></label>`），并给关闭态一个不同颜色的标签。同理：改完前端别只看接口
返回，要用真实浏览器截图核对可见性（本次两处问题都是接口 200、界面无感）。

**`tools/ui-shot.js` 在 WSL 里要经 Windows node 跑（2026-11-28 实测）。** 本机
WSL 没有 Linux 浏览器，工具默认起的是 Windows Edge——而 WSL node 会把
`os.tmpdir()`（`/tmp/...`）当 `--user-data-dir` 传给 Edge，**Windows 程序读不了
Linux 路径，Edge 起不来、devtools 端口永远无响应**（WSL networkMode=mirrored
不是问题，路径才是）。正确姿势：

```bash
"/mnt/c/Users/zhou/AppData/Local/Author Software/nvm/.nodejs/node.exe" \
  '\\wsl.localhost\Ubuntu-24.04\home\zhou\code\claude\demo\dumate2api\tools\ui-shot.js' \
  --url "http://127.0.0.1:9085/#/页面" --user admin --pass "$PW" \
  --channel workbuddy --out 'C:\Users\zhou\AppData\Local\Temp\x.png' ...
```

脚本经 UNC 访问、profile/输出全落 Windows 侧，Windows→WSL 的 localhost 在
mirrored 模式下可达。要截图的页面若需要登录，用**隔离数据目录** +
`DUMATE_ADMIN_PORT=9085 ... node src/admin/server.js --reset-admin` 起临时管理端，
别在真 9081 上试密码。另：`--click` 匹配按钮 innerText，**AntD 两字按钮自动插
空格**（渲染成「编 辑」「配 置」），--click 传带空格的形态；断言文本避开会自动
换行的长句（innerText 换行会断开 includes 匹配）。

**新增运行态配置字段要改三处，不是一处（2026-11-16 踩过）。**
`src/trae-runtime.js` 里 `defaults()`、`FIELDS`、以及 **`Load()` 的返回体**是三份
独立的字段清单——只加前两个，`Store()` 写盘成功、接口读出来却恒 `undefined`
（`crossRegionFailover` 就是这么"存进去了但看不见"的）。单测锁在
`test/unit/trae-auth-reject.test.js` 的「Load() 覆盖全部 FIELDS」。
这和「通道 id 单一来源」「模型能力三处判据一致」是同一类坑：**同一事实写了两份，
迟早不一致**。

**`count_tokens` 是字符数/4，不是字节数/4。** `estimateTokens` 用的是 `String.length`，即 UTF-16 码元数：100 个汉字和 100 个 ASCII 都算出 29 token（实测一致）。中文按真分词约 1 字 1 token，所以这个估算在中文场景下偏小约 4 倍——只够给客户端做上下文预算，不能当计费依据。文档里写「字节数/4」的地方都是错的。

**测试断言校验「形状」而非字面值。** 早期断言写死 mock 的固定返回（"Hello world"、token 11/7），接真上游时一批失败。现在只断言「非空」「大于 0」这类形状，mock 和真上游都能过。新增断言请沿用这个原则。

**出站提示词卫生（2026-10-31，`src/prompt-guard.js`，两项都是默认关闭的选通
开关）**：① 合规词零宽空格脱敏（`DUMATE_DESENSITIZE=1` 开启）——上游关键词
审查会把系统提示词里的敏感词整轮拒掉，在命中词的字符间插 U+200B 让匹配失效
而肉眼不变；词表在 `data/desensitize-words.txt`（一行一词，# 注释），长词优先，
天然幂等；**只动 system，user 消息不碰**。② 超大工具输出截断
（`DUMATE_TOOL_OUTPUT_CAP=<字符数>` 开启）——历史里 role:'tool' 的超限输出
截断并显式标注原始长度（客户端看得见截断发生，不是静默丢失）。两项只对搭子
路径生效（四个协议入口的 needsModelMap 分支）。离线验证：
`node --test test/unit/prompt-guard.test.js`（5 项）。

**2026-10-31 调研缓办清单（每项都有明确的阻塞原因，别翻出来重做）**：
`/algo/api/v3/user/status` 订阅周期端点与「新版推理协议解锁隐藏模型」（两者都
要官方**机器身份** machine_id/machine_token——device flow 账号不带，需真实
指纹；EchoPing07 实现里 userType 是 AES 签进 bearer 的）；~~TRAE 国际版直连的
活验证~~（**2026-11-03 已完成**，见 `docs/CHANNEL-TRAEWORK.md`——全链路真机
验证过，从缓办清单移除）；ASR 语音
转写（搭子要 BOS AK/SK 证据、千问要 WS 协议逆向）；飞书推送（要 webhook
配置与产品设计）；账号级限额护栏（要存储与界面设计）；remote 端点备选链路
（要 Max 账号）；Qoder intl 活动域 center.qoder.sh（要国际账号——添加
Qoder 国际账号走登录弹窗「国际 qoder.sh」）；多时段签到、
per-key 限流（低价值场景）。

## 环境变量

**全表在 `docs/ENV-VARS.md`**（115 行逐字搬入，按通道分节，另含动态拼名族、命名陷阱、
未覆盖的缺口清单与重扫命令）。本节只留「**误用会把行为说反**」的 13 条——要查某个
`DUMATE_*` 的默认值去全表，**别在本节再抄一份**（同一事实写两份迟早不一致）。

先记住三条全表通用的读法：

1. **优先级普遍是「管理端面板 > 环境变量 > 代码默认」**：风控类参数（重试次数、限流冷却上限、
   并发闸门、选号策略、图片上限）都能在「通道风控」页热改，解析单一实现 `src/throttle.js`，
   改完不需要重启任何进程。反例只有两个，都会在本节或全表的行里标注：
   `DUMATE_POOL_CREDIT_FLOOR`（createPool 定死、改要重启网关）与
   `DUMATE_TRAEWORK_LOGIN_PORT`（改要重启管理端）。另有一族**刻意不进面板**：`*_HOLD_CAP`
   （它是「多长算真回答」的判据阈值，不是节奏参数，上台只会被误调）。
2. **有些名字 grep 不到**：三族变量名是运行时拼出来的——`DUMATE_<CHANNEL>_REPAIR_RETRY` 与
   `_HOLD_CAP`（`src/repair.js` 的 `envCaps`）、`DUMATE_<CHANNEL>_FEFO_DAYS`（`src/expiring.js`，
   **env 每次现读**）、`DUMATE_<CHANNEL>_PICK_STRATEGY`（`src/channel-pool.js`）。
   还有一个设了不生效的：搭子凭证来源全名是 `DUMATE_DUMATE_SOURCE`（通道名拼在 `DUMATE_` 后），
   `DUMATE_SOURCE` 只活在注释里。
3. **新增变量同步改三处**：代码读取点、`docs/ENV-VARS.md` 对应通道节、若属运行期配置还要进面板。
   **`data/*-runtime.json` 那批没有独立 env**——路径 = `DUMATE_ADMIN_DATA` + 代码里的常量文件名
   （如 `src/trae-runtime.js` 的 `FILE`）；旧表把 TRAE 运行期配置写成「`DUMATE_ADMIN_DATA`（TRAE
   运行期配置）」是名实不符，已在全表里改正。

| 变量 | 默认 | 作用 |
|---|---|---|
| `DUMATE2API_PORT` / `DUMATE2API_HOST` | `9080` / `127.0.0.1` | 网关监听 |
| `DUMATE_REQUIRE_KEY` | 已废除 | **鉴权已强制**（2026-11-01），无 key 的模型请求一律 401；设 `0` 不再改变行为，仅启动日志告警 |
| `DUMATE_ADMIN_PORT` / `DUMATE_ADMIN_HOST` | `9081` / `127.0.0.1` | 管理端监听 |
| `DUMATE_ADMIN_DATA` | `<repo>/data` | 覆盖数据目录（管理端与网关必须一致） |
| `DUMATE_MIN_MAX_TOKENS` / `DUMATE_MAX_MAX_TOKENS` | `65536` / `131072` | 输出预算钳制区间（`0` 关闭下限策略） |
| `DUMATE_AUTOSTART` | `auto` | `auto`=无实例才拉起 / `always`=总是自己拉起 / `off`=只用已有实例 |
| `DUMATE_ADMIN_GATEWAY_PORT` | `9080` | **管理端去读哪个网关的状态**。端口已统一，默认即对；并行跑第二个实例时才需要错开 |
| `DUMATE_WEB_GATEWAY_PORT` / `_HOST` | `9084` / `127.0.0.1` | 多账号网关（网页凭证）监听 |
| `DUMATE_AUTO_CHECKIN_HOUR` / `_MINUTE` | `9` / `17` | 每日自动签到时刻（**两个都要**，只设 HOUR 不生效） |
| `DUMATE_THROTTLE_MAX_MS` | `600000` | 排队/限流冷却的**上限**（ms，千问与 Qoder 共用）。上游按自己的队列长度给 `waitTime`（实测 7015 秒），照单全收会把账号锁近两小时；封顶后最多等这么久再探一次。**管理端「通道风控」页可热改覆盖**（面板 > env > 默认，解析单一实现 `src/throttle.js`），改完不需要重启任何进程 |
| `DUMATE_POOL_CREDIT_FLOOR` | 未设（`0` 关闭） | pool 层**保留积分下限**：写进池的余额低于它时该账号不进候选（`floorBlockedFor`）。数据源是 `channel-pool.noteCredits`（WorkBuddy 由 `keepalive.persistSnapshots` 顺带写入）。**`createPool` 时定死，改它要重启网关**——`/api/admin/workbuddy/guard` 会回 `poolFloor` 报当前实际生效值，界面在两边不一致时标红提示。与 `guard.threshold` 不是一回事（那个是快照级选号过滤、有 6h TTL） |
| `DUMATE_DUMATE_SOURCE` | 未设（`web`） | 搭子凭证来源。未设 = **只用网页凭证**（桌面链路不参与，跳过启动那次约 3 秒的探测；池子不可用时路由层直接拒绝并说明原因，不静默退回桌面链路）。设 `auto`（别名 `desktop`）= 桌面优先、不可用时回落网页池。**无法识别的值按 `web` 处理并在启动日志告警** |
| `DUMATE_QWENWORK_ACCOUNT` | 未设 | 千问指定用哪个账号（填账号 **id**）。优先级：**环境变量 > 账号文件里的 `preferred` 标记 > 池里第一个**。环境变量是临时覆盖（改启动参数不改文件），删号后「第一个」会变，所以只作兜底 |

> 单独提醒一次：`DUMATE_ADMIN_DATA` **管理端与网关必须一致**，不一致的症状是「管理端显示空账号、
> 但请求明明成功」——先核对两边的数据目录，别先怀疑代码。任何把代码复制到别处启动的做法都要显式带它。

## 数据文件（`data/`，已 gitignore）

> 凭证文件即全部上游权限的边界：`src/fileperm.js` 在创建时收紧权限（POSIX 0600 /
> Windows icacls 目录继承断开），每进程每目录一次、失败静默（尽力而为不碍转发）。
> **`os.tmpdir()` 刻意不收紧**——测试的池状态文件落 Temp，icacls 的 ACE 传播会卡住
> rename 窗口造成锁文件孤儿化（`verify-qoder-throttle.js` 六连败的实测根因）。

| 文件 | 内容 |
|---|---|
| `keys.json` | API key，**存 sha256（校验用）+ plain 明文**（2026-11-01 起管理端可随时查看复制；旧策略「明文仅创建时返回一次」已废，启用前创建的旧 key 明文无法回填，界面标「明文未存」） |
| `model-map.json` | `aliases` / `upstream_models` / `exposed` / `fallback` |
| `admin-users.json` | 管理端账户表（多账户，2026-11-01 起）：`{ username: {username, role: admin/viewer, hash(scrypt N=2^18), session_version} }` |
| `admin.secret` | 会话签名密钥，与用户表分开存 |
| `admin-audit.jsonl` | 管理操作审计 |
| `requests.jsonl` | 网关埋点，超 32MB 轮转一次留 `.1` |
| `web-accounts.json` | 网页账号，**落盘加密**（2026-12-30 P56：`{enc:'v1',alg:'aes-256-gcm',…}` 信封，密钥见 `.creds.key`；旧明文仍可读，`POST /api/admin/creds/migrate` 迁移） |
| `.creds.key`（或 `DUMATE_CREDS_KEY_FILE`） | 五个 `*-accounts.json` 的**本机加密密钥**（32 字节、0600）。**必须与账号文件一起备份/恢复**；只拷账号文件没有密钥会明确报错（不当空库覆盖） |
| `*-trash.json` | 五个账号回收站（批次十六，`web-accounts-trash.json` / `qwenwork-` / `traework-` / `qoder-` / `workbuddy-accounts-trash.json`）：软删除的记录整体搬到这里（**凭据原样保留**，30 天可恢复），live 账号文件根本不含回收站成员——pool/keepalive/FEFO 等消费方零改动。不在备份分区表里（trash 是暂存区不是配置）；解析失败时全部写路径拒绝（宁可不写） |
| `activity.jsonl` | 统一操作记录（签到/任务/抽奖），按时间排序 |
| `task-runs.jsonl` / `task-scheduler.json` | 任务执行历史 / 轮询配置 |
| `task-caps.json` | 任务/抽奖每账号每日上限计数（北京日界；complete 10 / query 3 / draw 3，过日自动归零，`src/task-caps.js`） |
| `auto-checkin.json` | 自动签到配置 |
| `qwenwork-credits.jsonl` | 千问积分归因（每请求一条，带 `req_id` 与请求日志配对） |
| `qwenwork-daypeak.json` | 千问每日额度观测峰值的**历史遗留文件**（用于推断「每日上限」）。2026-11-02 起不再读写——上游已停发每日额度，峰值法的前提不成立。文件可安全删除 |
| `qwenwork-accounts.json` | 千问自持凭证账号池（**含 refresh token，等同密码**） |
| `qoder-accounts.json` | Qoder 自持凭证账号池（device flow 换取，含 refresh token） |
| `qoder-grants.jsonl` | Qoder 积分批次账本（**签到领取记录**，用于过期提醒；上游无逐批余额接口） |
| `expiring-snapshot.json` | 四家通道（搭子/TRAE/千问/WorkBuddy）的临期积分快照：管理端 /credits 顺带写、网关选号读（FEFO）。WorkBuddy 的到期来自套餐 `CycleEndTime`（北京时间，2026-11-04 接入）。陈旧即退回普通轮询，进程间靠它通信，不通过 IPC（`src/expiring.js`）。批次二十一补了第三个读方：`/api/admin/expiring` 只读出仓 → 五个账号卡视图的临期角标（`view()` 与 `accountIds()` 同判据；**快照只记时刻不记金额**——qoder 不在快照里，它的角标从 /qoder/credits 行的 expiring* 字段出）；界面在快照陈旧（fresh=false）时隐藏角标 |
| `dumate-caps.json` | 搭子按模型 max_tokens 上限的自学习记录（7 天 TTL，`src/dumate-caps.js`；静态实测表在代码里） |
| `desktop-auth-sync.json` / `desktop-auth-sync-state.json` | 桌面 auth.json 自动同步的配置（`{enabled:false, dir, intervalMs}`，默认关）与状态（`{at, mtimeMs, dir, 计数}`，**不含凭证**）。本体 `src/desktop-auth-sync.js`，只在管理端进程跑；删掉即回到默认关（P48） |
| `traework-accounts.json` | TRAE 自持凭证账号池（OAuth 换取，含轮换的 refreshToken） |
| `workbuddy-accounts.json` | WorkBuddy 自持凭证账号池（客户端认证文件导入或手动粘贴 token，含 refresh token；区域字段 cn/global） |
| `traework-credits.jsonl` | TRAE 逐请求积分归因（按账号的 consumed 游标，见 `traework/credits.js`） |
| `points-cursor.jsonl` | 搭子的余额游标（每请求一条，相邻差值即该请求成本） |
| `balance-hist.jsonl` | 各账号余额变动流水（观测式记账：变动即留痕，无变动不记；首见写 delta=null 基线行）。消费方：余额趋势页的采样折线（30 分钟网格 carry-forward，估计段虚线——期间若有消耗，估计值是上界、窗口消耗是下界） |
| `points-usage-cache.json` | 搭子积分账单的预热缓存（批次二十）：窗口账单与今日实付两部分独立判新鲜（TTL 默认 30 分钟，`DUMATE_POINTS_USAGE_CACHE_TTL_MS` 可覆盖）。keepalive 空闲收尾每日预热；`/usage/overview` 命中即回、陈旧则现算 + 后台预热，**缓存数字必带 `cached_at` 出仓**（前端标注「缓存于」，缓存与实时混看不标时间＝编数据）。删除无损，keepalive/页面加载会重建 |
| `browser-profile/` | 浏览器登录器用的受控 profile 目录（`DUMATE_BROWSER_PATH` 找不到浏览器时才用） |
| `logs/run-YYYY-MM-DD.jsonl` | 运行日志每日归档（批次十八）：管理端进程把脱敏后的 console 行按本地日追加一份（`jsonl.append` 单次写），30 天滚动清理挂在日期翻转上。`/api/admin/logs/export?days=N` 打包成 ZIP 下载。**只有管理端进程在写**（网关未 install logbuffer）；存储页只列 data/ 顶层条目，这个目录以一行聚合行出现且不可删 |

**`DUMATE_ADMIN_DATA` 决定数据目录，管理端与网关必须一致**，否则读到的账号/埋点不同。默认都是 `<repo>/data`，正常启动无需设置。容器/自定义部署里如果改了一边没改另一边，症状是「管理端显示空账号、但请求明明成功」——先核对两边的数据目录。

> 历史坑（`stable/` 快照时代）：快照副本的 `__dirname` 是 `stable/src`，未设变量时埋点会落到 `stable/data/`，与管理端读的 `<repo>/data` 分家。目录已删除，该风险不再存在；但**任何把代码复制到别处启动的做法都要显式带 `DUMATE_ADMIN_DATA`**，这个教训仍然适用。

`keys.js` 的 CIDR 匹配是 **fail-closed**：非法条目返回 false（写错一条 CIDR 会让这把 key 对所有来源拒绝，而非意外放行）。token 比对逐条走 `timingSafeEqual`，避免通过响应耗时逐字节猜 token。

## 平台与依赖

- **平台分层，别一概而论**：**网关与四条直连通道（千问/TRAE/Qoder/WorkBuddy）是纯 Node，任何平台都能跑**——`npm test` 与 `npm run verify` 在 Linux/WSL2 实测全绿（verify 的 `verify-channel.js` 有已知的 run-all 串扰，单跑即绿；前提 `npm install` 已跑）。**仅 Windows 的部分**：DuMate 桌面后端链路（`upstream-launcher.js` 拉起 `dumate-main-server.exe`、读 `%APPDATA%\qianfan-desktop-app\auth.json`、依赖 PowerShell/CIM 探测与 `taskkill`）、全部 `.bat`/托盘生命周期脚本、凭证目录的 icacls 收紧（`src/fileperm.js` 在 POSIX 下用 0600，在 Windows 下用 icacls——它自己按平台分流，不用改）。另有两个仅-Windows 功能在 Linux 下**静默跳过、不影响其余功能**（排障时别找错方向）：千问 refresh 被拒后的官方客户端收编（`src/qwenwork/credentials.js` spawn PowerShell 做 DPAPI，失败被吞返回 null）与 WorkBuddy 客户端认证文件导入（`src/workbuddy/constants.js` 的 APPDATA 候选路径，Linux 下改手动粘贴 token）。
- **网关本身零第三方依赖**，只用 Node 内置 `http`/`net`/`child_process`/`fs`/`crypto`。Node >= 18。
- **根 `package.json` 有 `playwright-core`**，但只被管理端的浏览器登录器 `src/login-browser.js` 用到——用来打开受控窗口抓 cookie（系统浏览器 cookies 库运行时被独占锁，读不到）。复用系统已装的 Edge/Chrome，不下载 Chromium。
- **前端有依赖**（Vue 3 + ant-design-vue + Tailwind + ECharts），在 `web/` 下单独 `npm install`。

## 管理端模块（`src/` 下除网关外的部分）

**端口统一后不再有快照同步**（2026-11）：所有进程都直接从 `src/` 加载，改完代码只需重启对应进程，不存在「主目录改了、快照没同步」这类漂移。下面两类只用于**理解加载边界**（哪些模块会被网关进程加载、哪些只在管理端进程里）：

- **网关进程会加载的**（`server.js` 依赖闭包可达）：`dumate-web.js`、`accounts.js`、`web-pool.js`、`points-cursor.js`，以及 `boot.js` 接线带来的 `boot.js` / `cors.js`、`reqlog-hook.js` / `usage-agg.js` / `keepalive.js`、`admin/store.js` / `balance-hist.js`，和 keepalive 签到适配器懒加载可达的 `admin/auth.js` / `admin/router.js` / `admin/routes/accounts.js` / `records.js` / `points-agg.js` / `task-runner.js` / `task-scheduler.js` / `login-browser.js`。
- **只在管理端进程加载的**：`web-gateway.js`（9084 独立网关）、`mcp-server.js`（stdio/CLI 入口）、`desktop-auth-sync.js`（桌面 auth.json 自动同步）、`admin/iputil.js`、`admin/routes/` 下其余管理路由（traework / qwenwork / qoder / keys / models / usage / reqlogs / chatlab / autotask / keepalive 面板等）。

判断某个模块属于哪边，**从 `src/server.js` 看 require 闭包**，别凭直觉——历史上就出过「以为 admin/ 都只在管理端，结果 keepalive 顶层依赖把它们拉进网关」的判断失误。

| 模块 | 职责 |
|---|---|
| `dumate-web.js` | 网页端 API 封装（签到 / 任务 / 抽奖 / 积分）。**网关闭包内**——回落链路靠它调网页接口 |
| `accounts.js` | 网页账号存储，cookie **落盘加密**（P56 起经 `creds-crypto.js`；解密后原样取用）。**网关闭包内**（`web-pool.js` 依赖）。显示名解析 `displayName()` / 对外序列化 `toPublic()` 都在这里，见 `docs/CREDENTIALS-ACCOUNTS.md` |
| `web-pool.js` | 网页凭证账号池，轮询 + 故障转移。**被两个入口共用**：9084 遗留独立网关 + 9080 的回落链路 |
| `web-gateway.js` | 9084 遗留独立网关（按需启动），用网页凭证跑模型（独立进程，不进网关加载闭包） |
| `task-runner.js` / `task-scheduler.js` | 任务自动跑 + 后台轮询（纯管理端） |
| `records.js` | 统一操作记录（签到/任务/抽奖）。**纯管理端**——网关不加载它 |
| `points-agg.js` | 额度包聚合（按来源 / 按发放日 / 临期 / 已过期未用完）。**纯管理端**。本地后端与网页账号拿到的是同一份额度包结构但字段来源不同，两份都要得出同样的派生视图——收敛在这里，否则「一边按到期日、一边按发放日判断还在不在发」这种口径漂移必然发生 |
| `points-cursor.js` | 单请求积分成本（余额游标差）。上游账单无法归因到具体请求（同一时间窗有 1~3 条候选扣费，硬挑一条等于编数字），改用「每条请求结束后记一次余额、相邻两次差值即后一条的成本」。**每账号一条串行队列**——丢一条游标会让下一条的差值跨过两条请求，静默算错，所以宁可排队也不缺档 |
| `login-browser.js` | 浏览器登录器（唯一依赖 playwright-core 的地方，纯管理端）。**WSL 下走 CDP 桥接**：用 PowerShell 在 Windows 宿主拉起 Edge（独立 profile + `--remote-debugging-port`），再用 `chromium.connectOverCDP` 连上去读 cookie——playwright 的 stdio 管道跨不了 WSL/Windows 边界，CDP 走 TCP 可以。端口默认 9333（`DUMATE_WSL_CDP_PORT` 可改）。`%TEMP%` 必须用 PowerShell `Join-Path $env:TEMP` 拼，写进单引号字符串不会展开 |
| `admin/router.js` | `/api/admin/*` 路由分发。**路径匹配锚定整串**，所以 `/models/map` 不会误吞 `/models/map/reset`；注册时 `path: ''` 与前缀拼成 `/api/admin/web-accounts`，`mount` 做了去尾斜杠 |
| `admin/store.js` | JSON / JSONL 原子持久化（先写 `.tmp` 再 `rename`）。管理端的配置写盘都走它 |
| `admin/iputil.js` | 客户端来源 IP。管理端只监听 127.0.0.1，所以直接取 TCP 对端；**没有 TRUST_PROXY 判定**——挂反代前必须先补，否则限流/锁定会按代理 IP 统计 |
| `admin/routes/traework.js` | TRAE Work 通道的管理接口：`/status` 通道健康+账号列表（mode=multi，可增删）、`/models` 模型表（只读）、`/credits` 各账号额度与签到状态、`/checkin` 手动签到（幂等）、`/billing-check` 计费自检探针、**`/login/url` + `/login/callback` 两步 OAuth 登录**、`DELETE/PATCH /accounts/:id` |
| `admin/routes/qwenwork.js` | 千问办公通道的管理接口：`/status` 通道健康、`/credits` 三个池、`/credits/daily` 按天聚合、`/credits/records` 逐笔明细、`/billing-check` 计费自检探针、`/models` 模型表、`/account` 当前登录态详情（只读视图）、**`/accounts` 账号（`mode='multi'`：自持凭证多账号池，可增删、可导入，换账号不需要打开客户端）** |
| `admin/routes/accounts.js` | 搭子网页账号的管理接口（签到/抽奖/积分/记录）。**回填与显示名的逻辑都在这里**（`backfillNickname` / `backfillAll`），属于管理端 |
| `admin/routes/accounts-import.js` | 上传 `auth.json` + `.cookie-key` 导入账号（`POST /accounts/import-auth`，复用 `auth-import.profilesFromAuth`，同 bceAccountId 更新）+ 桌面 auth.json 自动同步开关（`GET/POST /accounts/desktop-sync`、`POST .../run`）。响应/审计不回显 cookie（P48） |
| `admin/routes/backup.js` | 备份分区表（批次十四，qoder-trae-workbuddy-switch 移植）：`GET /sections` + `/export` `/preview` `/import`。**SECTION_TABLE 是唯一分区清单**（5 账号分区按身份键合并、其余按顶层键合并），新增可备份类型 = 加一行；预览零写盘；导出默认脱敏（sensitive 分区必须显式含凭据+confirm）；**脱敏记录覆盖本地时保留本地凭据字段**。细节见 `docs/PLAN-WORKBUDDY-GITHUB-MERGE-2026-11-28.md` 批次十四行 |
| `admin/routes/storage.js` | 存储管理（批次十七）：data/ 四类视图 + 先预览再确认的清理 + 60s 快照。**白名单根只收裸文件名**（分隔符/`..` 参数形状上就拒）；**未识别文件一律 other/protected**——分类表（KNOWN）只登记认识的文件名，新增可清理文件 = 在 KNOWN 加一行标 `deletable:true`，绝不给未知文件放行；可删的只有 logs/cache 两类，checkin-ledger/qoder-grants/usage-agg/pool-state/admin-audit 这类「删了有行为后果或不可再生」的刻意归 config 保护。preview 响应不下发 fullPath。新增 data/ 文件后**它默认是保护的**——想让存储页能清理它必须显式登记 |
| `admin/trash.js` | 账号回收站（批次十六）：五通道共用一套（SPECS 表驱动），**软删除搬移到独立回收站文件**而不是 live 里加标记——消费方零改动。写顺序「新增侧先落」（中途失败是两边都有不是数据丢失）；恢复 fail-closed（未知 key 拒/live 已有同 id 拒/preferred 排他归一）；30 天 + 200 条先到先出；损坏时全部写路径拒绝。`routesFor(channel)` 工厂四路由（GET /trash、POST /trash/clear、POST /trash/:key/restore、DELETE /trash/:key），**必须展开在各通道 routes 数组最前**（字面 /trash 先于 /:id 参数路由被匹配）；purge/clear 服务端强制 confirm。清扫循环挂管理端进程（`startSweep`，boot + 每小时）——网关进程从不写回收站文件，**别把清扫挪进网关 keepalive**（会引入跨进程写竞争） |
| `admin/logbuffer.js` / `admin/logarchive.js` | 运行日志（调研 P1-9 + 批次十八）：内存环按行首特征分 **chat/task/sys 三频道**（每频道独立 500 行；`[chat]` 等显式标签直接命中、`[keepalive]` 等巡检前缀归 task、其余 sys；剥 ISO 时间戳前缀后再判，未知频道返回空不回落）。**脱敏在入缓冲之前、中文标签也要认**（密码/口令/密钥/秘钥/令牌/凭据 + 显式分隔符——`--reset-admin` 横幅打「密码:  值」，只认 ASCII 键名时整行漏过，2026-11-28 实测）；敏感行整行丢弃、不进环不落盘。归档走 **sink 管道**（`addSink`，不占 SSE 4 路订阅名额）→ `logarchive.js` 每日一份 JSONL + 30 天清理 + 零依赖 ZIP 导出（手拼 CRC32/本地头/EOCD，`unzip -t` 交叉验证过） |
| `admin/routes/*.js` | 其余管理 API，按 `mount()` 挂载到 `/api/admin/<前缀>` |

**千问凭证：自持为主，`auth-v2.dat` 只有一条收编兜底路径会写它。**（口径统一于 2026-12-24，此前本节写的是「只读、管理端绝不写入」——那是千问自持化（`0ebffbc`，2026-09-27）之前的遗留描述，与代码矛盾已有一个多季度。裁决全文与理由在 `docs/CHANNEL-QWENWORK.md`「官方登录态收编与写回守卫」一节，本节只给结论。）

- **主凭证源是 `data/qwenwork-accounts.json`**：本项目自己走 OAuth device flow 换取 access/refresh token，多账号并存、可增删，换账号不需要打开千问客户端（管理端 `/api/admin/qwenwork/accounts`，`/accounts` 返回 `mode='multi'`）。日常换票链路的落盘走 `auth.patch`，**不碰官方文件**。
- **唯一写方**是 `src/qwenwork/auth.js` 的 `adoptOfficialAndRefresh()`：refresh 被上游明确判死、且本机官方客户端恰好重新登录过（它的 `auth-v2.dat` 里有一份我们没有的新 refreshToken）时，收编那份凭证再刷一次，省掉人工重登。换票成功后它会**原子写回一次**官方文件，且必须先通过「写前重读守卫」（只在官方文件仍是收编时那份 refreshToken 时才写）。可执行判据写在 `auth.js` 该函数头注释，**为什么这样裁决的唯一陈述**在 `docs/CHANNEL-QWENWORK.md`「官方登录态收编与写回守卫」一节，本节只给结论。
- **`auth-v2.dat` 仍是官方客户端的文件，不是我们的**：Electron safeStorage 加密（DPAPI 解 `Local State` 的 `encrypted_key` → 32B AES key → AES-256-GCM）。**不复制这个文件到 `data/`**——它会过期，复制一份立刻失效。除 `credentials.js` 的 `machineId()` 与上面那条收编路径外，不给它加新的调用方。
- `refresh_token` 过期（`refreshExpired`）要提前告警：这条仍然成立，但**主体是自持存档**——refresh 过期后自持链路也无法自动续期，只能重新走一次 device flow 登录。`refreshExpired` 由管理端按账号的 `refreshExpiresAt` 现算（`/api/admin/qwenwork/accounts` 与 `/status` 的账号行、`admin/routes/system.js` 的通道汇总），`src/keepalive.js` 的 `warn_hours` 窗口管的是**另一件事**（access 到期前主动续期，防的是「到期那一刻恰好没流量」），两者不要混成一个告警。

**API Key 区域绑定（2026-11-01 落地；2026-11-03/04 随 TRAE 国际版与 WorkBuddy 补全，
五通道 × 国内/国际）**：`keys.js` 的 `region`
字段（`''` 不限 / `cn` / `intl`）。**intl key 打纯国内通道（dumate/qwenwork）
在 validate 直接拒** `region_not_available`——上游连国际端点都不存在；qoder/
traework/workbuddy 的区域约束落在**账号池选择**（`accountsForRegion`，send 里过滤——
模型名不编码区域，约束只能落在这里；qoder 与 workbuddy 的 intl 映射到 global
术语，**TRAE 国际版 2026-11-03 起已全链路接入，traework-intl key 不再是空预留**）。
无 model 字段的工具端点按路径归通道
（搜索/语音润色/文件上传=千问、媒体=搭子），否则区域 key 可绕过判定。
**区域约束随鉴权强制生效**（2026-11-01 起鉴权恒开，不存在未校验形态）
预留六把 key：dumate / qwenwork / qoder-cn / qoder-intl / traework-cn /
traework-intl（明文已交付；traework-intl 自国际版接入起可用）。WorkBuddy 未单独
预留——用通用 key + `channel`/`region` 字段绑定即可。搭子与千问**没有国际版**
（纯国内产品）。

**API Key 可选绑定通道**（`keys.js` 的 `channel` 字段，`''` = 不限）。网关鉴权段用 `upstream-router.resolve(model).channel` 解析请求走哪条通道再传给 `validate()`——设了 `qwenwork` 的 key 调搭子模型会被 403 `channel_not_allowed`。注意鉴权段**只在 key 真的配了模型白名单或通道绑定时才预读请求体**，否则给默认路径凭空加一次完整读取。key 用量按通道分开统计（`usage.channels`），因为网关按模型名前缀分流、不按 key 分流，同一把 key 可能两条通道都在用。

**两套「用量」视图不要互相替代**：`stats.js` 与 `usage.js` 都读 `data/requests.jsonl`，但 `usage.js` 还额外查上游计费记录——本地只知道「发了多少 token」，不知道「扣了多少积分」，计费规则在上游。`reqlogs.js` 则是逐条明细与单条详情（聚合看趋势、明细查个案）。

**`chatlab.js` 刻意绕过密钥与 IP 管控**：它只要求管理员会话，走的是与 9084 同一套账号池、消耗真实积分。定位是「在管理端里验证某个模型名能不能跑通」，不必先去签发密钥。与 9084 的分工是：9084 面向外部客户端、带鉴权、做协议兼容；chatlab 是内部试调、返回便于展示的结构化数据（含每条回答的实测消耗）、不做协议翻译。

**`media.js`（2026-11-29）给生图 / TTS / 视频 / 联网搜索 / 图搜一个管理端入口**（`/api/admin/media/*`，页面 `#/media`「媒体与搜索」）。此前这五条端点只有 OpenAI 协议入口，管理端没有任何页面。与 chatlab 同模式：进程内直调 `src/media.js` 与 `src/qwenwork/search.js`，admin 专属（非 GET 由路由器拦 viewer），前端对视频单独放开 axios 超时（默认 30s 会掐死分钟级任务）。坑：`buildTtsPayload` 读的是 OpenAI speech 语义的 `input` 字段不是 `text`。表单元数据（模型/音色）从 `media.js` 常量透出（`/meta`），界面不另抄一份。

**WorkBuddy 的 /windows 与 /tasks/* 手动入口（2026-11-29 补前端）**：后端 `windowprobe`（6004 额度窗口）与成长任务补领（accept/claim/连登兑换）此前只有端点没有界面——窗口表卡加在积分明细页 WorkBuddy 分支（本地 JSON 读数进页自动带出，「探到点窗口」按钮只发已到点的、真实计费），「成长任务补领」按钮加在账号管理页（企业号跳过在后端闸门，结果里如实带出）。

**`autotask.js` 只给签到做定时，抽奖只留手动**：签到幂等（当天已签就跳过），多跑无害；抽奖消耗次数且不可逆。定时配置落盘到 `data/auto-checkin.json`——定时器只活在进程内，重启后得知道上次开没开、几点跑。

## 前端（`web/`）

Vue 3 + Vite + ant-design-vue 4 + Tailwind + ECharts（按需引入，不用全量，省约 1MB 首屏）。开发时 Vite 把 `/api` 代理到 9081（`vite.config.ts`），**改的是哪个管理端端口就要对应改这里**——代理写死 9081（即现在的默认管理端端口，无需改）。

**设计方向是深色控制台，不是浅色后台。** 这套系统的本体是「模型网关的控制室」：请求量、账号池、上游健康、积分流水，信息密度高、看数时间长。三层共享设施各管一段，**改一处全站生效**：

| 位置 | 管什么 | 为什么必须在这一层 |
|---|---|---|
| `App.vue` 的 `ConfigProvider` | AntD `darkAlgorithm` + token | Select 下拉、Modal、DatePicker、Message 这些浮层不在卡片内，scoped 样式够不到，只有 token 能一次改干净 |
| `src/style.css` 的 `--lab-*` | 分层底色、青色信号色、卡片/表格/按钮基线 | 各页面各写一遍圆角阴影必然漂移 |
| `tailwind.config.js` | **`darkMode: 'class'`（`dark:` 变体跟 `theme.ts` 写的 `html.dark` 类走）+ 字体栈** | 不配这项 `dark:` 会按系统媒体查询解析，「应用浅色 + 系统深色」时渲染出错配样式（SessionBrowser/McpAccessCard 踩过）。**新增页面继续用 `slate-*` 工具类**——2026-11 起 slate 已恢复 Tailwind 原生语义（config 注释为准，旧的「整体重映射为控制台灰阶」描述作废），全站 100+ 处 `text-slate-400` 仍成立，别为了「准确」改成语义色名 |
| `src/utils/chartTheme.ts` | 图表色板与轴样式 | 分类色按固定槽位取用、不按排名重排（否则筛掉一条序列会让其余序列换色，读者刚建立的对应关系就废了） |

**2026-11-30 又一批共享设施（新页面照用，别各写各的）**：

- **`utils/statPrecision.ts` 的 `smartPrecision(n, digits)`**——`a-statistic` 的 `precision` 是固定位数，整数会渲染成 `0.00`/`3,074.0000`。口径：整数不加尾巴、小数按通道位数保留（千问归因 4 位、其余 2 位）。全站统计卡已统一，新卡用函数别写死。
- **`utils/quietToast.ts` 的 `quietError/clearQuietError`**——挂在 `useAutoRefresh` 上的 load() 报错必须去重（同一失败键连续失败只弹第一次），否则坏接口 = 每 10s 一条同样的 toast。手动按钮的报错不走它。
- **`utils/useTabQuery.ts` 的 `useTabQuery(tabs)`**——聚合壳页（Usage/Points/Keys/Ops/DataTabs 五个 *TabsView）的 tab ↔ `?tab=` 双向同步单一来源：初始取 query、深链/重定向可落指定 tab、切换 replace 写回不堆历史。新聚合壳直接用它，别再抄那份 25 行同步脚本。
- **`utils/format.ts` 的 `fmtTime` / `fmtTimeShort` / `fmtMs` / `compact` / `fmtQw` / `fmtBytes`**——展示格式化单一来源（时间一律 24h、耗时秒/毫秒自动切换、紧凑数 B/M 两位 / K 一位、千问积分 4 位、字节含 GB 档）。新页面直接 import，别再写本地拷贝；**轴刻度用的仍是 `chartTheme.compactNum`**（轴需要整数刻度语义，与文本版口径不同，别混用）。两个刻意保留的本地实现：`ReqLogsView` 的 compact（阈值 1e4、小写 k——日志表 4 位数按 1e3 缩写是那一页的刻意行为）与 `ReqLogsView` 的 fmtBytes（逐字对齐后端 image-budget.human，前端单方面改会两处失配）。
- **`main.ts` 的全局错误兜底**（errorHandler + unhandledrejection，限频 10s）——视图里的 async load 若没 catch 会漏到这里。写新视图时仍应自己 catch 并给横幅/空态（横幅比 toast 更可定位），兜底只是最后的网。
- **AntD 是按需注册的（`components/antd.ts` 的 `registerAntd`）**：模板里新用一种 `<a-*>` 标签，必须先在这张表加一行——少注册的后果是该标签渲染成未知元素，**不报错、只是空白**。
- **长表粘性表头**：`:sticky="{ offsetHeader: 58 }"`（58 = 顶栏实高）。sticky 落在 `.ant-table-sticky-holder` 容器上不是 th；≤1366px 顶栏换行后由 style.css 统一禁用，无需页面自己处理。已接 19 张长表，新长表照抄一行；行数少（≤10 行）的表别接——无收益还引入对齐负担。
- **顶栏高度不变量（2026-12-06）**：>1366px 顶栏**恒为单行 58px**——高度靠 `min-height` 兜底、单行时**不给上下内边距**（内容垂直居中，高度 = max(58px, 内容高)）：桌面内容 36px、触屏下按钮被 `style.css` 放大到 44px 档，两种情况都是 58px，长表的 `offsetHeader: 58` 严格成立（写死 `padding: 11px 0` 会得到 59px / 72px）。放不下时先隐藏「控制台 /」前缀、再压缩页名，绝不换行。≤1366px 才允许换成两行（约 91px），同一断点粘性表头已禁用，页名在这一档压缩到放不下完整标题就整体隐藏（见下方「顶栏页名」一条）。实测顶栏高度：1280px 单行、1024px 两行、390px 约 120px（改造前分别是 110 / 110 / 252~302px）。新页面**不要往顶栏加常驻控件**：右侧控件组每宽几十像素，窄一档的顶栏就多换一行。769~900px 通道切换器自身横滚（`revealActiveChannel` 把选中的滚回可见）；≤768px 顶栏固定两行，侧栏移出视口，页面导航走顶栏 ≡ 把**同一份侧栏**拉回成浮层（遮罩 / Esc / 焦点归还都在 `MainLayout.vue`）。
- **≤1366px 下右侧控件组换不换行，不随页名长度变（2026-12-06）**：`.lab-crumb` 在这一档**定宽 `width: 112px`**（可缩）。flex 容器判断换行看的是子项的 max-content，而 flex 项对父级内容宽度的贡献取「内容宽度 / `width`」、**不取 `flex-basis`**——只写 `flex: 0 1000 112px` 时，1160px 下「仪表盘」单行（59px）、「聊天测试台」两行（91px），切页时整页上下跳 32px（实测）。
- **顶栏页名「放不下就隐藏」（2026-12-06）**：两行布局下，左区分不到「切换器 + 最长页名」时面包屑整体 `display:none`，不再留「用…」这种省略号残片（实测 769~962px 带区域切换器的通道必现）。规则是顶栏上的容器查询 `(max-width: 566px)`，带区域切换器（顶栏 `.has-region`）为 `718px`。**容器查询量的是内容盒**（不含顶栏左右各 14px 内边距）——改内边距时两个阈值要跟着动。单行布局（>1366px）里页名仍走省略号，那里的可用宽度还取决于右侧控件组，容器查询表达不了。
- **移动端浮层打开时 `visibility` 不走过渡**（`MainLayout.vue` 的 `.lab-sider.mobile-open`，2026-12-06）：过渡属性按「变化后的状态」取。打开方向若也沿用 0.22s，`mobile-open` 类名生效的同一刻计算值仍是 `hidden`，而不可见元素拿不到焦点——`toggleMobileNav` 在 `nextTick` 里 `focus()` 第一个菜单项就成了空操作，注释里写的「打开后把焦点送进菜单」没有兑现。关闭方向保留过渡（滑出动画期间保持可见）。
- **表格空态文字与输入占位符统一用 `--lab-text-mute`（2026-12-06）**：AntD 默认拿 `colorTextQuaternary` 画它们（浅色 `#bfc9d5`，白底对比 **≈1.7:1**），各页按三态写的空态说明（「所选天数内没有请求日志…」）落在 `.ant-table-placeholder` 里，等于写了没人看得见。`style.css` 已统一抬到 `--lab-text-mute`（浅色 4.76:1 / 深色 ≈5.7:1，仍比实际填入的值浅两档），别「顺手」改回 AntD 默认。对比度是用页面内脚本按「文字色 × 逐层合成的背景色」量出来的，不是目测；同一次审计里还量到两个**没动**的全站级取值——浅色主色 `#0891b2`（选中态/主按钮 3.3~3.7:1）与 `text-slate-400`（白底 2.56:1）——它们是品牌色与信息层级的决定，要改需用户拍板，别当成漏网之鱼顺手改掉。
- **表格比卡片宽时**：不设 `:sticky` 的表由 `style.css` 让 `.ant-table-wrapper` 自己横滚（任何宽度）；设了 `:sticky` 的只在 ≤1366px 横滚——宽屏上 sticky 表头要钉在视口上，wrapper 不能变成滚动容器。所以**半宽列里的小表别接 `:sticky`**（接了溢出就只能撑破页面）。表里的 `a-tag` 保持不换行：给表内标签开换行会让单元格 min-content 缩到一个字宽，整列被压成「仅/Wo/rkB/uddy」（踩过）；表格外的长标签才允许换行。**自由文本的表内标签**（来源名、包名这类不保证短的值）还要加 `max-w-full truncate` 封顶并给 `title`——不封顶时一个超长值就把整页撑出横向滚动（仪表盘到期表的来源列，1440px 下多出 16px，2026-12-07 用假数据复现）。
- **接口回 `200 + {ok:false,error}` 不算成功**：千问 `/credits` 在未添加账号时就是这样回的，整体赋值会让模板里的 `qw?.today.total` 渲染崩溃（可选链只护了第一层）。按模型管理页的写法先判 `!data.ok`，并把 `error` 文案作为提示条显示出来。
- **空态区分「筛选太窄」「正在读取」「真没数据」**——三种情况用户该做的动作不同，generic 的「暂无数据」会把加载窗口读成故障（TRAE 段曾把加载中显示成「通道不可用」）。参照 `ReqLogsView` 的 `reqlogsEmpty` 与 `PointsView` 的三态 description。
- **通道与区域都要 watch 重拉**：页面把 `regionParam()` 传给接口却不 watch `regionStore.current`，切区域就看到旧区域残留（2026-11-30 补了 Usage/ReqLogs/Points/QoderRuntime 四处）。新页面带 region 参数的，通道与区域两个 watch 一个都不能省；搭子/千问没有国际版，用 `regionParam()` 真值守卫避免空拉。
- **深色下的 Tailwind 状态色**：`text-*-600/700` 是为白底校准的，近黑底上对比不足——style.css 的 `html.dark` 块已按 slate 同款模式重映射 15 个槽位（与 `--lab-*` 深色信号色同值）。新增状态色若不在清单里，先在 `html.dark` 补映射再使用。
- **开发态假数据：`cd web && npm run dev:mock`**（2026-12-06）：有数据才看得出的布局问题（超长账号名、几十列日志、坏行）靠它复现，不用拿生产 9081 的数据试。做法是在 axios 适配器层拦截（`web/src/mock/`，契约见 `mock/types.ts`，各页数据在 `mock/handlers/*.ts`）。三条硬约定：① 只在 dev server + `--mode mock` 下装载——`main.ts` 里 `import.meta.env.DEV && import.meta.env.MODE === 'mock'` 两个条件在生产构建里都被静态折叠成 false，产物里搜不到 `__mockMisses`；别把它改成运行时条件。② 该模式下 `vite.config.ts` 把 `/api` 代理指向死端口 9，没被假数据覆盖的接口只会得到 501 +「假数据没覆盖这个接口（METHOD path）」，并在控制台与 `window.__mockMisses` 各记一笔，照着补即可——**任何请求都不可能漏到真实的 9081**。③ 假数据要故意放空库永远不会给的形态：80+ 字符的长串、CJK + emoji、超大数字、空值、失败行。已覆盖登录、仪表盘全部、请求日志 / 积分记录 / 操作流水；模型、账号管理、Key、运维等页还没写（打开会看到「假数据没覆盖」提示条）。
- **触屏命中尺寸是「宽高都不小于 44px」**：`style.css` 的触屏规则只给按钮补了 `min-height`，文字标签一隐藏就只剩图标宽（主题按钮在 ≤768px 下实测 29×44）。图标按钮要同时补 `min-width`（见 `MainLayout.vue` 的 `.theme-btn`）。

**通道切换是全局状态，不是各页各存一份。** `web/src/stores/channel.ts` 管「当前在看哪个通道」，持久化到 localStorage，顶栏切（不是侧栏——侧栏可折叠，折叠后切换器会消失，而通道是任何时候都不该丢的上下文）。`CHANNELS` 里的 `menuKeys` 是该通道**有意义**的菜单白名单：千问与 TRAE 都没有「操作流水」（无签到/抽奖/任务体系），账号管理只做只读展示。

**「任务记录」已并入「积分明细」，不再是独立页**（2026-09-29）。判定依据是**职责而非数据来源**：

- 签到 / 任务 / 抽奖 / 自动发放这四类记录，**全都是积分的来源**。积分明细页其余区块（额度包、按来源、每日发放、逐笔发放）回答的是同一个问题——「积分从哪来、怎么没的」。拆成两页会让「查一笔积分的来历」在页面之间来回跳。
- 账号管理页保留的是**操作台**：增删账号、跑任务、开轮询。记录是结果，不该堆在操作台上。它原来那块「任务执行记录」与任务记录页的「操作明细」是**同一份数据**（`task-runner.js` 的 `appendLog` 同时写 `task-runs.jsonl` 与统一记录流 `records.append`），留着就是同一件事三个视图，已删掉；本页只留「跑完的即时反馈」提示条，历史去积分明细查。
- 因此 `/records` 路由、`RecordsView.vue`、侧栏菜单项、`menuKeys` 里的 `records` 全部移除。后端接口（`/web-accounts/records`、`/web-accounts/checkin-calendar`）**保持不变**，只是换了调用方。

**别按「数据存哪个文件」划页面，按「用户要回答什么问题」划。** 同一个 `records.js` 的数据既支撑「操作流水」也支撑签到日历，它们是同一页的两个视图；而 `task-runs.jsonl` 虽然单独落盘，内容却是 `records` 的真子集——按文件划分会把一条任务拆到两个页面。

**各页面必须 `watch` 通道变化并重新拉数据**，不能只在 `onMounted` 读一次——否则顶栏切了、页面还是旧通道的内容。两个数据源结构不同的页面（登录态、积分明细、账号管理、模型管理、API Key）用 `v-if="isQw"` / `<template v-else>` 分开两套模板，共用同一个路由；只差筛选条件的页面（用量统计、请求日志、聊天测试台）同一套模板，只换请求参数。

**千问办公的账与搭子完全不同，界面必须分开显示**：搭子靠上游账单 + 余额游标（`points-cursor.js`），千问是三个积分池按 `req_id` 归因。两边数字**不能相加**。

**千问的积分体系 2026-11-01 变过一次，代码与界面都已按新体系重写**（当天实测：`daily_credits.total_balance` 两个账号都恒为 0，`monthly_credits` 从 0 变成 100 左右、`active_wallets` 只剩一条且 `valid_to = 2026-12-01`；归因账本一致——11-01 起每条请求 `free=0`、`paid>0`，10-31 之前大量 `free>0`）：

| 池子 | 现状 | 界面口径 |
|---|---|---|
| `daily_credits` | **上游已停止发放**，恒 0 | **已从接口与界面整体移除**（用户 2026-11-02 明确要求「可以删除，不要再显示」）。留一张永远显示 0 的卡会被读成「今天用光了」，进而被当故障排查 |
| `monthly_credits` | **唯一有余额的池**，Free 号月初刷新（`active_wallet` 的 `valid_to`，实测 12-01） | 「月度额度 · 按有效期（N 月 N 日刷新）」 |
| `longterm_credits` | 充值/赠送，按有效期 | 「长期积分」 |

`/credits` 的 `wallets` 数组现在只有两项（monthly / longterm）；`today` 只有 `total` 与 `requests`（不再拆 `free`/`paid`）；`/credits/records` 只有 `total`（不再透出 `free`/`paid`/`pool`）；`/credits/daily` 只有 `total`（图上一条线）。归因账本 `qwenwork-credits.jsonl` 里 `free`/`paid`/`pool` **仍然照写**——那是历史与当时的事实，只是不再对外透出。

随之**整体删除**的东西（别再翻出来做）：`credits.dailyUsageFromBalance` 的观测峰值推断、`DUMATE_QWENWORK_DAILY_CREDITS`、`data/qwenwork-daypeak.json` 的读写、响应里的 `limit` / `limitSource` / `peak` / `calibrated` / `freeUsed` / `dailyCap` / `dailyCapPerAccount` / `daily` / `free`，以及界面上的「每日额度 x / 100」「今日已用 N / 上限」「免费/付费」两列。「今日全部消耗（含客户端内对话）」也一并删除——它靠「上限 − 余额」，没有上限就推不出来，**宁可不出这个数也不编**。

现在**唯一有实测依据的消耗口径是「经本网关」**（`today`，按 `req_id` 逐条前后余额差值）。界面上要写清「客户端/网页里直接对话的消耗不经过本网关，这里看不到」。

**余额未知（`null`）不等于 0，这是改版后最容易写错的一条**。`fetchWallets` 在「三池全 0 且重试也没恢复」时会去打 `account-context` 的 `quota.remaining`（权威总数），校正成功后 `daily/monthly/longterm` 一律 `null`、`total` 用权威值、标 `misread` + `poolsUnknown`——`remaining` 分不出池子分配，硬拆回某个池就是编数字（旧实现正是这么做的，daily 版）。聚合时 `(a.total || 0)` 或 `n(null)=0` 会把「不知道」写成「没有」，所以合计只累加已知值，并给 `partial` / `totalKnown` 让「部分和」看得见。

**交叉验证的触发条件也从「daily 读数为 0」改成「三池全 0」**：daily 现在常态就是 0，按旧条件每次余额查询都会多打一次 `account-context`（把每条请求的归因从 2 次上游调用放大成 3 次），而它想救的「daily 被谎报成 0」已经不存在了。

**`/credits` 与 `/accounts` 的账号范围必须同源**（都走 `authStore.list()` 全量，不只 `usable`），否则「顶部合计」与「池子合计」还是会差。余额查询失败的账号不计入合计，但必须在 `failedAccounts` 里如实报出——否则部分和被读成全量。聚合值统一 4 位小数（与归因记录口径一致），否则浮点累加会外传 `90.11019999999999` 这种噪声。离线验证：`node test/verify-qwen-daily-aggregate.js`（含「余额未知不参与求和」「坏读校正的账号池子 null 但 total 可信」两类）。

**FEFO 的临期数据只认 `expiring_soon`，不要把 `active_wallets` 的 `valid_to` 当临期**：后者是月度额度的**刷新点**（实测 12-01，两账号一致），不是「会作废」。拿它当临期会让 FEFO 常驻开启、天天把流量钉在同几个账号上（`admin/routes/qwenwork.js` 的 `expiringSnap.update` 只喂 `expiringSoon.count > 0` 的账号）。

**模型管理页的三条通道共用一套骨架，但账各自独立**（2026-09-29 对齐）。页面结构固定为「通道元信息行 → 模型信息表 → 该通道的额度卡 → 通道专有区块」：

- **通道元信息行**（`.qw-channel-row` 三联卡）：TRAE 给「可用账号 / 当前账号 / token 状态」，千问给「账号 / 套餐 / token 状态」，搭子给「上游端口 / 桌面登录账号 / 凭证来源」。放的是**通道级**信息，不随模型变。
- **模型信息表**：三条通道共用 `ModelInfoTable.vue` + 后端 `/models/info?channel=`。**倍率只有 TRAE 有**（上游下发），搭子与千问如实 `null` → 显示「—」，**不估算**——编一个单价会让人以为真能按那个价扣。
- **额度卡**：回答「这些模型花的是哪份额度」。TRAE 是单 credits（签到补充）、千问是三池、搭子是上游账单 + 余额游标。**三套账的数字不能相加**，所以各写各的卡片，不抽成一个通用组件。

**搭子模型页的「凭证来源」必须区分「未加载」与「已回落」**：`channelStore.infos['dumate']` 为空时显示 `—`，不能默认成任一侧。桌面凭证不可用时会自动回落到网页池（`fallback-web.js`），把一次「还没拉到状态」显示成「网页凭证回落」等于凭空报一个不存在的故障。

**搭子的「今日消耗」取 `/usage/overview` 的 `cards.today.consumed_points`**（来自上游账单，`points-cursor.js` 的余额游标差）。这个字段**只有搭子有**，直连通道为 `null`——界面据此显示「上游未给出账单」而不是 0，0 会被读成「今天没花钱」。

**新页面的骨架约定**：

- 外层用 `.page`，页头用 `PageHeader.vue`。`.page` 用 `gap` 统管间距并清掉直接子元素自带的 `mt/mb`——否则「gap + margin」会叠成双倍间距，且各页面各不相同。
- 所有数值加 `.num`（或 `mono`）类：等宽 + `tabular-nums`。比例字体下数字宽度不一，逐行累加会让整列看起来在抖。
- 状态色用 AntD 的语义名（`color="green" | "red" | "orange"`），不写十六进制。深色下这些色值已在 `tailwind.config.js` 里提亮（默认的 `#52c41a` 压不住近黑底）。
- 载入动效是 `.page > *` 的错峰浮起，一次编排好过满屏微动效；已用 `prefers-reduced-motion` 兜住。

## 排查 Codex / 客户端侧问题

**先分清「网关错」还是「客户端侧错」**，否则会改错地方：

1. **看 Codex 的会话日志**：`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`。每条都是完整交互记录（含 system 提示词、工具调用、上游返回）。用第一行的 `payload.cwd` 认出是哪次会话。
2. **看网关埋点**：`data/requests.jsonl` 有 `channel` / `model` / `mapped_model` / `real_model` / `input_tokens` / `output_tokens`。`mapped_model` 能立刻看出前缀有没有生效（`qwen/flash` 应映射成 `flash`，若变成 `model-text` 说明路由错了）。`real_model` 是上游真实执行的模型（网页链路云端回传 `X-Dumate-Gw-Realmodel`，桌面链路拿不到如实留空）——上游会静默改路由（`model-text` 实跑 `deepseek-v4.1-flash-low-latency`、`glm-5` 实跑 `glm-5.2`），排「请求的模型和回答的模型对不上」时先看它。
3. **看进程存活**：网关崩溃（如 `ERR_STREAM_WRITE_AFTER_END`）会让端口直接消失，表现为客户端「连接被拒」而不是报错。

**Codex 的本地工具走 PowerShell（`pwsh.exe`），不是 bash。** 排查 Codex 工具行为（读文件乱码、命令语法、路径）要按 PowerShell 语义判断。一个真实坑：项目里的 `.md` 是**无 BOM 的 UTF-8**，中文 Windows 上 PowerShell 的 `Get-Content` 默认按 GBK 解码，会把中文读成乱码（`世界观` → `涓栫晫瑙?`），让 Codex 基于垃圾输入工作、反复纠结编码。这是客户端/环境侧的事，网关改不了。

**HTTP 402 是额度问题，不是代码问题。** 千问额度耗尽时所有请求（含最简单的 `hi`）都返回 402。判断方法：拿一个极小请求做对照——若它也 402，就是额度；若小请求成功而大请求失败，才是上下文/格式问题。查余额：`require('./src/qwenwork/credits').fetchWallets({force:true})`。

**`is_reasoning` 是硬编码的 `false`**（`src/qwenwork/chat.js`），`reasoning_effort` 也不透传给上游。实测搭子对 `reasoning_effort` 不敏感（none/low/medium/high/xhigh 的 reasoning token 数不单调：922/503/434/426/829，属噪声）。**想提升推理深度只能靠提示词，调参数无效。**

## 无 GUI 运行的前提

`src/upstream-launcher.js` 是整个项目唯一的逆向成果：`dumate-main-server.exe` 平时由 Electron 通过 IPC 注入登录态，单独启动会报 `loginMode is required`；逆向发现它支持从 `DUMATE_LOGIN_MODE=standalone` 等 4 个环境变量读登录上下文，账户信息从 `auth.json` 的 `activeProfileId` 取。

**cookie 本身不由本项目处理**——它仍留在 `auth.json` 里由 Go 后端自己读，本项目不接触也不复制凭证。因此 **cookie 过期后必须打开一次 DuMate 客户端重新登录**，这个绕不过去。

更细的逆向结论与实测数据见 [ARCHITECTURE.md](ARCHITECTURE.md)（含端口发现三级降级、预算实测表、SSE 状态机细节）。

## 落地批次索引（2026-11，全文在 docs/LANDING-ARCHIVE-2026-11.md）

> 2026-11 各批次的完整落地记录（实测依据、验证、踩坑）已整体移入
> `docs/LANDING-ARCHIVE-2026-11.md`，此处只留钩子。**改某项行为前先到归档里读对应批次**——
> 每条「纪律 / 别再试」都是实测换来的。

| 批次 | 做了什么 | 关键钩子 |
|---|---|---|
| 11-05 GitHub 融合 | Qoder 节奏闸门（inflight/min-interval，默认关，面板热改）；probe 无副作用；工具回显修复（`DUMATE_TOOL_ECHO_MODE`）；积分三段拆分（`credit-split.js`）+ 全价请求；**千问 ACP 会话通道**（`qwen-acp/` 前缀）；TRAE remote manual（`REMOTE=2` 显式模型）；WorkBuddy 每日活跃双通道（activity + webagent） | 千问 ACP 与 chat 桥可用性分离；`session/set_model` RPC 不存在，档位由账号决定；ACP 每请求新会话、同账号并发建会话 409、单条 32768 字节上限 |
| 11-06 WorkBuddy 融合 | 11-128 指纹清洗（`sanitize.js`，DSH 生态必撞）；风控连坐（11140 不换号→整区暂停 1800s）；6004 model_cap（按模型冷却）；401 先刷新再换号；`[DONE]` 即终态 | 清洗规则照 hub 移植别自己措辞；6004 换号继续打同模型，不封整号 |
| 11-06 第二批 | sticky 暖账号列表（front + 2 fallback，防前缀缓存丢失）；账号档位权威来源（`billing.js`，无字段=null 绝不编「免费」）；网页打卡随机提示词池 | front 不可用先试会话暖账号再池轮询 |
| 11-07 融合三批 | `dumate-points` 伪模型；/v1/models 实测元数据；/health 身份（`service-identity.js`）；智能体一键配置（`agent-setup.js`，TOML 托管键合并 + diff 预览见 P2-10）；低频余额刷新（默认关）；首启凭证自举；子 Key（`key-quota.js`）；跨通道额度总览卡（不跨通道相加） | 伪模型拦截在 resolve 之后、availability 之前（早于 needsModelMap）；子 Key 请求计入父配额桶 |
| 11-08 TRAE 调研融合 | 20 项全落地：运行期配置（`trae-runtime.js`，**新字段改三处**）、显式降级（只认确证错误码）、Max 档、七类告警、配置恢复、运行日志脱敏、`/metrics`、kill switch；第四批补 P2-15 代理池稳定分配、P2-16 每日用量护栏（未知不拦） | 降级排除凭证被拒；`X-Trae-Degraded` 头 |
| 11-16 P0-1 | 模型表缓存按作用域隔离（region+account+fn+version，单飞 + LRU），聚合合并方向各异（multimodal OR / maxMode AND / 上下文 min / 倍率不一致标 ambiguous） | 能力判断错先查 `/traework/models/cache`；拉失败不覆盖旧缓存 |
| 11-16 P0-3 | 凭证被拒处置：裸 403 保持 breaker、401=session_dead；单号人工恢复 `POST /api/admin/traework/accounts/:id/recover`；跨区容灾默认关 | **改 403 口径前先跑 `verify-qoder-throttle.js` / `verify-qoder-error-surface.js`**（Qoder 403 还表达额度/限流） |
| 11-16 P1-5 | 请求尝试链（`attempts.js`，最多 8 条；路由闸门拒绝也记 `gate:` 一行） | 吞异常的 catch 只包埋点本身，判据字符串用当前作用域确实存在的变量 |
| 11-16 P1-8 | 签到补签（`makeup.js` + `shouldCatchUp` 睡眠唤醒补跑）；「已签」= 账本行（含 already）+ `lastCheckin` 两证据缺一不可 | `POST /api/admin/traework/checkin/makeup` 默认 dryRun；窗口 09:17–23:30，窗口外如实报不静默空 |
| 11-16 P0-2a | 登录回环自动回调（`oauth-callback.js`，127.0.0.1:18080，state 单次消费 + 10 分钟） | 端口占用明确报错退回手动粘贴，不静默换端口；trace 带了就必须对、没带放行并标 `trace_verified:false` |
| 11-16 P0-4 | 每模型默认思考档（`reasoning-apply.js`：客户端优先、无 descriptor 不套、只向下钳） | 档位词表复用 `remote.js` 单一来源；`defaultReasoning` 整体替换不深合并 |
| 11-16 P1-9 | 通道风控参数上台（`src/throttle.js` 唯一解析点：面板 > env > 默认） | 三个 0 语义不同（inflightMax 的 0=没填回落池默认；minIntervalMs/retryMax 的 0=显式关断）；HOLD_CAP 刻意不进面板 |
| 11-16 P1-6 | 图片体量观测 + 上限 + **PNG 真压缩**（`png.js` 面积平均缩放）+ 原图 data URI sha1 缓存 | JPEG 不缩；没缩小就不重编码（稀疏图会变大）；`image_compressed=0` 且字节变小只有「命中缓存」一种解释，两字段必须分开记 |
| 11-16 P1-7 | 自定义路由组（组名显式命中、不带斜杠、成员非组名、坏文件整体按无组）+ 运行时换成员（**只对非流式**，判据 `res.headersSent===false`） | 换成员同步改 `payload.model` / `req._channel` / 组头，尝试链复用 `req._attempts`；**流式不换成员**（shim 收尾权未查清，宁可 400 不留挂死） |
| 11-16 P2-13 | 用量补 TTFB 分桶（8 段直方图，分母只数报了首字的请求）+ 命中率剔缓存写入；桶字段是**三份**（addEntry / mergeInto / normalizeBucket） | 无样本一律 null 不是 0；分位数是段上界近似值，必须自带区间 |
| 11-16 P2-10 | 接入配置写入前 diff 预览（预览与写入同一 `buildNext`、预览零写盘、密钥打码） | diff 用行级 LCS（零依赖）；超 1200 行只给统计 |
| 11-16 P2-12 | 看板自动刷新（一个共享定时器、页面不可见不刷、单飞、回调抛错只记不炸）+ 阅读模式 | 阅读模式只改排版不藏数据；页面侧用 `useAutoRefresh(load)` 自动注销 |
| 11-16 P2-11 | 会话粘性键含 system（全文不截断、parts 空串拼接、OpenAI/Anthropic 两协议同口径）+ 补批把会话键写进请求日志 | 键只认首条 user（2048）+ system 全文；换键不断在跑会话（粘性绑定只在内存）；`sessionKeyFor` 把键产生与上报绑在同一函数 |
| 11-29 issue #9 | Qoder 活动模型 HungerG（hub v1.10.1 同款设计 + 官方 0.5.21 包解包实锤）：`catalog.js` SUPPLEMENTS 静态表 + /v1/models 三出口合并 + 管理端模型页/chatlab（`qoderRows`）+ MODEL_ALIASES + runOnce meta 兜底 + send() 区域提示 | **key 是 `hmodel` 不是 "HungerG"**（presentation 键=API key，`lmodel`=QoDuck 同表互证）；p4 排队信封在模型校验之前、不能当 key 有效性证据（要有无效对照）；过期只隐藏不删条目；快照不收活动模型；**qoderRows 是管理端页/chatlab/billing-check 三方的共同消费面，接补充条目只改它一处**——细节与验证命令见 `docs/CHANNEL-QODER.md` 活动模型补充节 |
