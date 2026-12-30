# dumate2api

> **交流群：QQ 群 `1070104991`**（搜群号直接进，不需要验证）—— 装不上、报错、429 排查、版本更新都在群里，提问前先看文末[「交流与反馈」](#交流与反馈)。

> 架构与代码详解见 [ARCHITECTURE.md](ARCHITECTURE.md)，开发约定与踩坑清单见 [CLAUDE.md](CLAUDE.md)，面向使用者的完整说明见 **[用户使用手册](docs/USER_MANUAL.md)**。

![license](https://img.shields.io/badge/license-MIT-green)
![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Docker-blue)
![deps](https://img.shields.io/badge/gateway%20deps-0-brightgreen)
![QQ群](https://img.shields.io/badge/QQ群-1070104991-1EBAFC)

**五条上游 → 三协议网关（含 Responses）。** 把百度搭子（DuMate）、千问办公、TRAE Work、Qoder、WorkBuddy 统一转成 **OpenAI / Anthropic / Google 兼容 API**，供 Codex CLI、Claude Code、cc-switch 等客户端使用；附带深色控制台管理账号、签到、积分与请求埋点，另有 **MCP stdio / CLI** 两种免 HTTP 的使用形态。

<p align="center">
  <img src="assets/screenshots/dashboard.png" alt="管理端仪表盘" width="860" />
</p>

```
Codex CLI ──── OpenAI / Responses ─┐
Claude Code ──── Anthropic ────────┼──→ DuMate2API :9080 ──┬──→ 百度搭子（网页凭证 / 本地 :8980）
任意客户端 ──── Google ────────────┘                       ├──→ 千问办公（进程内直连）
                                                          ├──→ TRAE Work（进程内直连，cn / intl）
                                                          ├──→ Qoder（进程内直连，cn / global）
                                                          └──→ WorkBuddy（进程内直连，cn / global）
```

## 特性

- **三协议 + Responses** —— OpenAI / Anthropic / Google 全覆盖，含 Codex CLI 0.155+ 只认的 `responses` 线格式；流式输出、原生工具调用、缓存命中用量全链路保真。图像输入**按通道不同**（一句「全链路保真」概括不住）：搭子 / WorkBuddy 走标准 `image_url` 透传；**千问办公同样透传图片**（网关自动把各家图像块归一成 `image_url`，并同时填 `chat_context.imageUrls`——上游两个条件缺一不可，见 `src/qwenwork/vision.js`）；Qoder 转成它自己的 `imageUrls` dataURL 数组；TRAE Work 只有**主链路**（`src/traework/chat.js`）透传图片，`remote`（Remote 模式）与 `solo`（SOLO / 宝链路）两条子链路仍是**占位降级**——图片被替换成 `[图片：本链路暂不支持…]` 的文字占位（`src/traework/remote.js` / `src/traework/solo.js`）
- **五通道前缀分流** —— 靠模型名前缀显式路由，未知前缀直接 400，不静默回落；另有 `qianfan/` 千帆原生透传（唯一支持 JSON mode 的端点）、`qwen-acp/` 千问 ACP 会话、`traebao/` TRAE 宝链路、`dm-auto-model/` 搭子自动三档
- **零客户端依赖** —— 五条通道凭证均自持；千问与 Qoder 的签名是纯本地算法，WorkBuddy 的浏览器只是授权面，都不需要官方客户端常驻
- **网关进程零第三方依赖** —— `src/server.js`（9080）的加载闭包只用 Node 内置模块；`playwright-core` 是**管理端进程**的运行期依赖（全仓唯一 `require` 在 `src/login-browser.js`，用于浏览器登录抓 cookie），网关进程不需要它
- **深色控制台** —— 仪表盘、用量统计（含请求日志）、积分明细（含余额趋势与倍率账本）、模型管理、媒体与搜索、聊天测试台、运维（日志 + 告警 + 告警事件流水）、通道风控、数据管理（备份 + 存储）、账户管理（admin / viewer 双角色）
- **签到与积分** —— 签到幂等、可定时、支持补签；**搭子双端签到**（网页端 + PC 端各自独立、一次签到两端各出结果、按端记账，一端失败不连累另一端）；签到失败会把上游业务码与已实测码的提示一并带出（如 410105 会提示该升级网关版本），不再只给一句「签到失败」；抽奖消耗不可逆，只留手动。另有**搭子每日奖励**：分享广场奖励可一键/定时领取（幂等，按 `totalPoints` 差额记账）；新手引导只领「偏好已选完」的奖励——选择助手人设/风格/称呼/技能包属于用户操作，网关不代做，更早阶段会如实显示「需手动」
- **账号迁移工具** —— 备份与还原、账号导入导出、五通道软删除回收站（30 天可恢复）
- **失败面可诊断** —— 429 带来源标记（错误体 `source` + 响应头 `X-Dumate-Rate-Limit-Source` + 请求日志 `rate_limit_source`），一眼分清「上游限流」与「网关自己挡的」；客户端主动中断按 499 `client_cancelled` 单列（请求日志 `type=cancel`、用量统计 `cancelled` 桶），不混进失败率；上游长时间零字节时发 `102 Processing` 保活（流式默认开；非流式**默认关**——python 的 `http.client` → `urllib3` → `requests` 栈会把 102 当最终响应，需要时显式设 `DUMATE_INFO_KEEPALIVE_NONSTREAM=1` 才按 3 秒延迟窗口启用），避免分钟级等待被客户端/代理先掐断
- **积分与告警可回溯** —— 余额趋势 + 倍率账本（实测倍率历史与漂移）；可开低频自动倍率重测（默认关，管理端打开，每账号每日有上限，漂移 ≥15% 触发 `rate_drift` 告警）；告警事件流水落 `data/alert-events.jsonl`（fired / silence / resolved 三种结局 + auto / manual 触发来源），告警恢复后仍能回看

## 快速开始

**方式一：下载发行包（推荐）**——[Releases](https://github.com/wearetheone777/dumate2api/releases) 里的 `dumate2api-v<版本>.zip` 解压即跑，只需本机有 **Node 18+**（前端已构建、唯一运行期依赖 `playwright-core` 已打进包，不需要 git / pnpm）：

```bash
unzip dumate2api-v2.5.9.zip && cd dumate2api-v2.5.9
./start.sh              # macOS / Linux（Windows 双击 start.bat）
```

包内布局与仓库根一致（`src/` + `web/dist/` + 启动脚本 + `data/` 运行时生成），缺的是 `test/` / `tools/` / `web/src` 与根目录探针脚本——要改代码或跑测试请用下面的方式二。每个包附 `.sha256`，`sha256sum -c` 可校验。

**方式二：从源码跑**：

```bash
git clone <repo-url> && cd dumate2api
pnpm install               # 推荐：仓库锁文件是 pnpm-lock.yaml
pnpm start                 # 网关 http://127.0.0.1:9080
pnpm admin                 # 管理端 http://127.0.0.1:9081（另开终端）
```

首次启动管理端会打印随机管理员口令，**只显示一次**。

> **npm 也能用**：`npm install` / `npm start` / `npm run admin` 与 pnpm 等价（scripts 是通用的，没有 pnpm 专属字段）。区别只在依赖树：pnpm 用内容寻址存储 + 符号链接，npm 是扁平 `node_modules`。
> **但不要混用**——两套锁文件并存会让「装到哪个版本」取决于谁最后跑过 install。仓库入库的是 `pnpm-lock.yaml`（`package-lock.json` 已在 `.gitignore` 里）。选定一种就一路用到底；用 npm 时把生成的 `package-lock.json` 留在本地即可，别提交。
>
> 没装 pnpm？`npm install -g pnpm@12`（`web/pnpm-workspace.yaml` 用的是 pnpm 12 的 `allowBuilds` 语法，pnpm 9 会报 `packages field missing or empty`）。

> 端口只有一套默认值：网关 `9080` / 管理端 `9081`。`start-dev.bat` 与 `start.bat` 行为一致（同起这两个端口）。要并行跑第二个实例时，用 `DUMATE2API_PORT` / `DUMATE_ADMIN_PORT` / `DUMATE_ADMIN_GATEWAY_PORT` 显式错开。

**macOS / Linux 启动脚本**：仓库自带 `start.sh` / `stop.sh` / `restart.sh`，与 Windows 的 `.bat` 同语义（起网关 + 管理端、按端口停、不动其它进程）：

```bash
./start.sh              # 后台起网关 + 管理端（幂等：端口已在监听则跳过；日志与 PID 落 data/）
./start.sh --foreground # 前台跑网关，日志直接打终端，Ctrl+C 停止
./stop.sh               # 停网关 + 管理端（先按 PID 文件，再按端口兜底）
./restart.sh            # 先停后起
```

**平台边界**：网关本体与四条直连通道（千问 / TRAE / Qoder / WorkBuddy）是纯 Node，macOS / Linux **全功能可用**，默认走**网页凭证链路**（不依赖任何桌面客户端）。唯一跑不了的是**桌面后端链路**（`DUMATE_DUMATE_SOURCE=auto/desktop`）——它要拉起 `dumate-main-server.exe`（DuMate 桌面客户端的 Windows 后端），macOS / Linux 没有这个安装包；管理端「登录态」页在该平台会明确标注「桌面客户端仅支持 Windows」，不会给出 `D:\` 假路径让你排查。

自检：

```bash
curl http://127.0.0.1:9080/health     # 看 channels 各通道 ready 与 gatewayPaused（status 恒 ok）

curl http://127.0.0.1:9080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"model-text","messages":[{"role":"user","content":"hello"}]}'
```

`/health` 是 **liveness** 语义：只要进程在就回 200 且 `status:"ok"`。管理端全站暂停期间也一样——暂停的可见性是新增的 `gatewayPaused: true`（以及 `/v1` 数据面的 503 `service_paused`），`status` 刻意不跟着变，避免监控把「暂停」当成「进程死了」去重启。监控要告警暂停请自己读这个字段。

**默认凭证来源是网页池**：网关启动时不探测、也不拉起桌面后端。要跑搭子通道，先在管理端「账号管理」登录一个网页账号、粘贴 cookie，或**上传 DuMate 客户端的 `auth.json` + `.cookie-key`**（Docker / 服务器上本机没有客户端时用后者，见下文 Docker 部署）；想用桌面登录态则设 `DUMATE_DUMATE_SOURCE=auto`。千问 / TRAE / Qoder 走 OAuth；WorkBuddy 在「账号管理」页用「浏览器登录」（浏览器只是授权面，token 由上游签发），多账号每个账号各走一遍。全部无需官方客户端。

**管理端界面需要先构建前端**（`web/dist` 不进仓库）：

```bash
cd web && pnpm install && pnpm build    # npm 亦可；开发时用 pnpm dev（Vite HMR，5173 端口）
```

没构建时管理端仍能启动，只是页面 404 并在日志提示 `web/dist/index.html missing`。

**MCP / CLI（不经 HTTP，stdio 即信任边界）**：

```bash
pnpm mcp                   # MCP stdio 模式（默认只读），挂进 Claude Desktop 等宿主
pnpm cli "问题"            # CLI 单次问答；不带参数进交互式 REPL
```

两者进程内走网页凭证池（多账号轮询 + 故障转移全套复用），**不经 API Key 鉴权**——stdin/stdout 边界就是信任边界，只在本机使用。

**MCP 写工具默认关闭，只认启动参数白名单。** 默认 `tools/list` 只有三个只读工具
（`chat` / `list_models` / `get_status`）；要开放写能力，在宿主的 MCP server 配置里把
`--mcp-allow=<能力>` 加进 `args`（**不读环境变量**，未知 token 启动即失败）：

```jsonc
// Claude Desktop / Claude Code 的 mcpServers 配置示例
{
  "mcpServers": {
    "dumate2api": {
      "command": "node",
      "args": ["<项目路径>/src/mcp-server.js", "--mcp",
               "--mcp-allow=checkin,rewards"]
    }
  }
}
```

写能力按 token 分组（`checkin` / `rewards` 单账号、幂等、不碰凭证）：

| token | 工具 | 作用 |
|---|---|---|
| `checkin` | `checkin` | 单个账号双端签到（`{account: <id>}`，`id` 来自 `get_status` 的 `accounts[].id`） |
| `rewards` | `claim_rewards` | 单个账号每日奖励（`{account, kinds?: ["share","newbie"]}`；新手引导需用户先选偏好时返回 `state:"manual"`，不算失败） |
| `checkin-all` | `checkin_all` | 一键签到**所有启用账号**并接着一键领每日奖励；每批并发上限 4、逐条兜底，返回逐账号 `{id,name,ok,error}` |
| `pool` | `pool_control` | 单账号池运维：`freeze`（时长**钳到 ≤24h**）/ `revive` / `pause` / `resume` / `balance`（打上游刷新余额）。**必须 `confirm:true`**；不提供 all |
| `schedule` | `get_schedule` / `set_schedule` / `run_keepalive` | 读排程、改保活/自动签到/告警的开关与时刻（`set_schedule` 需 `confirm:true`）、触发一轮保活。**倍率监控 `dumate-rate-monitor` 只读展示，任何设置它的参数都会被拒（`rate_monitor_not_allowed`）** |

- **确认字段 `confirm:true` 只是防误触，不是授权**；授权只认启动参数里的 token。
- `schedule` 写的是**共享配置文件**：MCP 进程不持有定时器（排程只由管理端进程持有，见 `src/boot.js`），
  因此**改动在管理端下次启动时生效**——管理端目前没有对这几个文件的 mtime 热加载。
- `config`（`update_config`）**刻意不实现**，传这个 token 仍然启动失败。
- 写工具成功与失败都写 `data/admin-audit.jsonl`（`actor='mcp'`、`action='mcp_*'`），可在管理端
  「审计日志」按 `actor=mcp` 回看；返回值只给白名单字段，凭证/uid/cookie 不会进入模型上下文。

## Docker 部署

```bash
docker compose up -d --build
docker compose logs | grep -A3 "初始管理员"   # 首次启动的管理员口令只打印一次
```

镜像分两阶段构建（前端 pnpm 构建 → 纯 Node 运行时），单容器跑两个进程——管理端查网关状态硬编码 `127.0.0.1`，拆成两个容器就读不到网关，不能拆。

| 端口 | 用途 |
|---|---|
| 9080 | 网关（OpenAI / Anthropic / Google） |
| 9081 | 管理端网页控制台 |
| 18080 | TRAE OAuth 回环回调（compose 里默认注释：宿主端口空闲且浏览器与 Docker 同机时取消注释才有自动回调，否则登录时手动粘贴） |

端口默认只绑宿主回环（`127.0.0.1:` 前缀），要局域网/公网访问改映射地址或上反向代理。鉴权强制开启——启动后在管理端「API Key」页签发，或设 `DUMATE2API_KEY`。客户端用 `Authorization: Bearer`、`x-api-key` 或 Gemini SDK 默认的 `x-goog-api-key` 头都认（Google 官方 REST 的 `?key=` 查询参数也认；头优先）。

- 数据（凭证、埋点、密钥）在 named volume `dumate2api-data`，升级镜像不丢；**凭证敏感，不要导出、不要打进镜像**
- 容器内可用：五条通道全部功能 + 管理端。搭子走网页凭证；千问 / TRAE / Qoder 走 OAuth；WorkBuddy 走浏览器授权（服务端轮询）——点授权链接后用服务端轮询拿 token，容器内照常可用（`src/workbuddy/login.js` 的 `startLogin` / `pollLogin`）
- **搭子账号三种进法**：粘贴 cookie（最省事）、浏览器登录（需本机浏览器）或**上传 `auth.json` + `.cookie-key`**——后者专为 Docker / 服务器准备：在装了 DuMate 客户端的机器上取 `%APPDATA%\qianfan-desktop-app\auth.json` 与同目录隐藏文件 `.cookie-key`，到管理端「账号管理 → 添加账号 → 桌面端直读」下方选择这两个文件上传即可（同 bceAccountId 更新、不重复新建；响应与审计不回显 cookie）。同一页面还有**桌面 auth.json 变化自动续 cookie** 的开关（默认关，只更新已有账号）
- 容器内不可用：Windows 桌面后端链路（`DUMATE_DUMATE_SOURCE=auto` 无意义）；搭子「浏览器登录」抓 cookie（需要本机浏览器，改用「粘贴 cookie」或上传 auth.json）

## 五条通道

| 通道 | 上游 | 凭证 | 需要官方客户端 |
|---|---|---|---|
| **百度搭子**（DuMate） | 网页接口 / 本地 :8980 | 网页 cookie（默认）/ 桌面登录态 | **否**（`DUMATE_DUMATE_SOURCE=auto` 才用桌面链路） |
| **千问办公**（QwenWork） | 云端网关，进程内直连 | 自持（OAuth Device Flow） | **否**（签名纯本地） |
| **TRAE Work** | 云端网关，进程内直连 | 自持（OAuth，国内 / 国际双区域） | 否 |
| **Qoder** | 云端网关，进程内直连 | 自持（OAuth Device Flow，国内 / 国际） | **否**（签名纯本地） |
| **WorkBuddy** | 云端网关，进程内直连 | 自持（浏览器授权——服务端轮询，见 `src/workbuddy/login.js`；或导入客户端认证文件 / 粘贴 token） | **否**（浏览器只是授权面） |

| 调用方传的模型名 | 路由到 |
|---|---|
| `model-text` / `glm-5` 等（无前缀） | 百度搭子 |
| `qwen/pro` / `qwen/flash` | 千问办公 |
| `traework/glm-5.2` | TRAE Work |
| `qoder/gfmodel` | Qoder |
| `workbuddy/glm-5.3` | WorkBuddy |
| `qianfan/qwen3.5-35b-a3b` | 千帆原生透传（唯一支持 `response_format` JSON mode；模型名必须是千帆原生名） |
| `dm-auto-model/text.L0` 等 | 搭子自动三档（档位编码在模型名里，全名透传） |
| `qwen-acp/<模型>` / `traebao/<模型>` | 千问 ACP 会话 / TRAE 宝链路（进阶用法见 [CLAUDE.md](CLAUDE.md)） |
| 未知前缀（如 `qwn/pro`） | **400 报错，不静默回落** |

> 千问与 Qoder 共用同一套 COSY 协议和一份本地签名实现（`src/cosy.js`）。千问做重创作/长任务用 `pro`（`flash` 会播报进度就收尾）；Qoder 零额度时聊天会挂起，**签到是通道可用的前提**，且倍率差 14 倍、调试用 0.1 档（`gfmodel` 等）。细节与实测数据见 [CLAUDE.md](CLAUDE.md)。

> **WorkBuddy** 是腾讯 Copilot 系 AI 编程助手（与 CodeBuddy 同源），**双区域独立账号池**：国内 WorkBuddy（`copilot.tencent.com`）与国际 WorkBuddy AI（`workbuddy.ai`），端点、模型表、凭证域都不通用。模型名前缀 `workbuddy/`（如 `workbuddy/glm-5.3`），上游是标准 OpenAI SSE，流式原样透传；图像输入透传天然支持。要点：
>
> - **登录走浏览器授权**（账号管理页「浏览器登录」）：浏览器只是授权面，token 由上游按 CLI 形态签发——多账号即每个账号各走一遍（换账号或无痕窗口），不依赖官方客户端的单一登录态。实现是点授权链接 + 服务端轮询结果（`src/workbuddy/login.js` 的 `startLogin` / `pollLogin`）
> - **签到仅国内版**（幂等、可定时）；国际版如实显示「不支持」，不是错误
> - **风控连坐保护**：账号级受限（11140）默认**不换号**、整区域暂停一段时间——出口指纹被上游扫到时，换号等于把同一指纹挨个报给风控；宁可少服务一会儿，也别把账号送走
> - **国内 CLI 对话当前不实时扣套餐**（公测/活动口径）：计费探针 `delta=null` 是如实测量，不是故障；FEFO 临期优先仍有意义（套餐包会到期作废）
> - 另有模型目录外的**成长任务补领**与 6004 额度窗口探针（管理端手动入口，自动清扫默认关）
>
> 细节与实测数据见 [docs/CHANNEL-WORKBUDDY.md](docs/CHANNEL-WORKBUDDY.md)。

## 客户端配置

| 标签 | API 格式 | Base URL | Key | 模型 |
|---|---|---|---|---|
| Claude | `anthropic` | `http://127.0.0.1:9080` ← 不加 `/v1` | 管理端签发的 key | `model-text` |
| Codex | `openai_responses` | `http://127.0.0.1:9080/v1` ← 要加 `/v1` | 管理端签发的 key | `model-text` |

Codex 的 `config.toml`：

```toml
model_provider = "dumate"

[model_providers.dumate]
name = "DuMate local proxy"
base_url = "http://127.0.0.1:9080/v1"
wire_api = "responses"          # 0.155+ 只认 responses
requires_openai_auth = true     # 鉴权强制开启：网关校验 Authorization: Bearer <key>
env_key = "DUMATE_API_KEY"      # Codex 从该环境变量取 key（填管理端签发的值）
```

> 管理端「API Key」页的「接入配置」tab 可一键写入 Claude Code / Codex CLI / cc-switch 的本机配置（写入前有 diff 预览，密钥展示打码）。

## 端点一览

**LLM 协议入口**（每条都按模型名前缀分流五通道）：

| 端点 | 协议 |
|---|---|
| `POST /v1/chat/completions` | 聊天补全（OpenAI） |
| `POST /v1/responses` 或 `/responses` | Responses（Codex CLI） |
| `POST /v1/messages` 或 `/messages` 或 `/api/v1/messages` | Anthropic Messages |
| `POST .../count_tokens` / `POST /v1beta/models/{model}:countTokens` | Anthropic / Google token 估算（字符数 / 4，本地计算、零计费，仅够客户端算预算） |
| `GET /v1beta/models` / `GET /v1beta/models/{name}` / `POST ...:generateContent` / `POST ...:embedContent` / `POST ...:batchEmbedContents` | Google Generative Language（清单 / 单条 / 生成 / 嵌入——嵌入走 WorkBuddy `bge-m3`） |
| `GET /v1/models` / `GET /v1/models/{id}` / `GET /health` / `GET /v1/usage` | 模型列表 / 单模型检索（带 `anthropic-version` 时返回 Anthropic Models 形状与分页）/ 健康检查 / key 用量 |

> **9084 遗留入口（网页凭证独立网关）**：同名 OpenAI / Anthropic / Google 端点保持同口径——含 Anthropic Models API（`/v1/models` 带 `anthropic-version` 形状/分页与单模型检索）、Anthropic `count_tokens`、Google 清单/单模型/`:countTokens`、413/502 按协议错误封套、全站暂停与失败请求日志；Key 自查 `GET /v1/usage`（与 9080 同一份聚合与额度视图）；鉴权与模型清单/单取按 key 的 `channel` / `model_allowlist` / `region` 同口径过滤；它只打云端搭子通道（`cloud_upstream`），不含 Responses / 媒体 / 语音端点。

> **429 的来源标记**：429 错误体多一个 `source` 字段——`upstream` = 上游限流（我们透传或翻译），`gateway` = 本网关闸门挡的（全池软冷却短路 / Key 每日配额 / 直连通道选号失败）；同时带响应头 `X-Dumate-Rate-Limit-Source`，请求日志记 `rate_limit_source`。透传上游错误体的分支**体保持逐字节透传**（来源只由头表达），非 429 不引入该字段。
>
> **key 用量视图跨进程合并**：`GET /v1/usage` 读的是落盘账本 + 本进程未落盘增量的合并值，9080 / 9084 两个进程看到同一份当日用量；仍有一个防抖周期（5 秒）内的残余偏差，`quota_note` 会如实注明。

**媒体与工具**（通道专属，语义互不抢）：

| 端点 | 通道 |
|---|---|
| `POST /v1/images/generations` · `/v1/images/edits` · `/v1/audio/speech` · `/v1/videos/generations` | 搭子（生图 / TTS / 视频，异步任务自动轮询）。生图支持**参考图（图生图）**：`image_urls` 传 dataURL 或 BOS 预签名 URL 均可（2026-12-29 真机探针两条路都通）；**OpenAI 标准 `POST /v1/images/edits` 也可用**——`multipart/form-data` 传 `image`（可多张）+ `prompt`，网关把图片字节转 dataURL 后走同一生图链路（见下） |
| `POST /v1/search/web` · `/v1/search/images` · `/v1/voice/polish` · `/v1/files/upload` | 千问（联网搜索 / 图搜 / 语音润色 / 附件上传） |
| `POST /v1/search/agenttool` · `/v1/webfetch` · `/v1/embeddings` | WorkBuddy（工具面） |
| `POST /v1/audio/transcriptions` | **双通道**：`model` 命中 `dumate-asr*` / `dumate/asr*` / `dumate:asr*`（含裸 `asr`）走搭子 ASR，其余（缺省、`whisper-1`、`workbuddy/` 前缀）仍走 WorkBuddy——保持既有调用方零改动 |

管理端「媒体与搜索」页为**生图（含参考图上传）/ TTS / 视频 / ASR（搭子）+ 联网搜索 / 图搜（千问）** 这六个卡片提供免 key 试调入口（与聊天测试台同定位，走管理端登录态、真实消耗积分）；生图卡可先上传参考图（`POST /api/admin/media/reference-image`，BOS 预签名 URL）再带图生成，参考图上传本身不消耗积分、生图那一步才消耗。语音润色与附件上传目前没有卡片——前者真机 401（上游按账号/灰度开放），后者的 `file_uuid` 需 ACP 会话下发，闭环未成。

**参考图（图生图）怎么用**（两条路 2026-12-29 都真机验过）：
- **媒体页**：生图卡「选择参考图」→「上传参考图」，拿到 BOS 预签名 URL（缩略图可确认）→ 填提示词「生成」，该 URL 自动作为 `image_urls` 传入。上传不计费，生成才计费。
- **API**：`POST /v1/images/generations` 带 `image_urls: ["data:image/png;base64,..."]`（**直接贴 dataURL，最省事**）或 `["https://<BOS 预签名 URL>"]`；两种都原样透传，**不需要先上传**。
- **标准 OpenAI SDK**：`POST /v1/images/edits`（`multipart/form-data`，字段 `image`（可多张，`image[]` 也认）、`prompt`、`model`、`n`、`size`、`response_format`）——图片字节直接进请求体，网关按**魔数**校验 PNG/JPEG/WEBP 后转 dataURL 喂给生图链路，回 `{created, data:[{url}|{b64_json}]}`。只支持搭子生图模型（`dumate-image*` / 无前缀 / `dall-e-2` 等标准 OpenAI 名都归搭子）；`qwen/`、`traework/` 等其它通道前缀如实 400，不静默回落。`mask` 不支持（上游无遮罩能力，给了会 400）。

## 管理端

<p align="center">
  <img src="assets/screenshots/usage.png" alt="用量统计" width="420" />
  <img src="assets/screenshots/points.png" alt="积分明细" width="420" />
</p>

<p align="center">
  <img src="assets/screenshots/balance-trend.png" alt="余额趋势（全通道）" width="860" />
</p>

<p align="center"><sub>余额趋势：30 分钟网格抽样 + 逐条余额流水，实测段实线、估计段虚线；窗口消耗是下界、估计值是上界，两者不混算。</sub></p>

<p align="center">
  <img src="assets/screenshots/checkin.png" alt="签到详情（按月/按年）" width="860" />
</p>

<p align="center"><sub>签到详情：每个账号的当月日历 + 全年各月汇总，切换月份即可回看。搭子 / TRAE / Qoder / WorkBuddy 共用同一视图，本地账本覆盖起点如实标出。</sub></p>

<p align="center">
  <img src="assets/screenshots/tasks-lottery.png" alt="签到、任务与抽奖" width="860" />
</p>

<p align="center"><sub>账号管理页：一键签到 / 单账号签到与抽奖 / 跑任务 / 一键抽奖，后台自动轮询的间隔策略如实展示；任务记录并入积分明细的操作流水。</sub></p>

<p align="center">
  <img src="assets/screenshots/models.png" alt="模型管理（通道元信息 / 模型信息表 / 额度卡）" width="860" />
</p>

顶栏切换通道与区域，各页面据此显示对应数据；页面按「用户要回答什么问题」组织，相关的合并为 tab：

| 页面 | 回答什么问题 |
|---|---|
| 仪表盘 | 各通道健康、用量、账号状态、即将过期积分 |
| 模型管理 | 有哪些模型、上下文/输出上限、倍率（可开低频自动重测，默认关）、额度还剩多少 |
| 积分明细 | 积分从哪来、怎么没的；签到详情按月/按年查看，余额趋势（含临期筛选）、倍率账本（实测倍率历史与漂移） |
| 用量统计 / 请求日志 | 同一页两个 tab：趋势（含 TTFB 分布、缓存命中率）与逐条明细（含每条请求花的积分、上游真实模型）；客户端中断（499）单列，不计入失败率 |
| 媒体与搜索 | 生图（含参考图上传）/ TTS / 视频 / 联网搜索 / 图搜的免 key 试调台 |
| 聊天测试台 | 验证某个模型名能不能跑通（真实计费） |
| API Key | 签发密钥、子 Key 配额、接入配置一键写入（含 diff 预览） |
| 登录态 / 账号管理 | 各通道账号池增删、签到任务、导入导出、回收站 |
| 通道风控 | 并发 / 最小间隔 / 重试 / 限流上限，面板值热生效（网关无需重启）；搭子通道只露并发与最小间隔、不露 `retryMax`（`KNOBS_BY_CHANNEL` 口径——搭子链路没有 repair 环节，露出来就是假旋钮） |
| 运维 | 运行日志（SSE 实时 + 按天归档导出）、告警（含 fired / silence / resolved 事件流水）与 `/metrics` |
| 数据管理 | 备份与还原（分区导出、脱敏可选项）、存储管理（预览后清理） |
| 账户管理 | 管理员 / 只读（viewer）双角色，操作审计 |

> 管理端 API 的请求级错误回 4xx：请求体超限 `413 body_too_large`、非法百分号编码 `400 invalid_encoding`，未知异常仍是 `500 internal_error`（形状沿用 `{error:<code>}`）；URL / query / Cookie 解码失败按「该参数没给」回落默认值，不再冒成 500。

> **五条通道的账各自独立，不能相加**：搭子靠上游账单 + 余额游标，千问是「月度 + 长期」两池，TRAE 是每账号独立 credits，Qoder 是订阅 + 赠送两块（含到期批次账本），WorkBuddy 是套餐剩余额（精确到小数；国内 CLI 对话当前不实时扣套餐）。

## 常用环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DUMATE2API_PORT` / `_HOST` | `9080` / `127.0.0.1` | 网关监听（容器镜像内已绑 `0.0.0.0`） |
| `DUMATE2API_KEY` | 未设 | env 兜底 API key（命中即放行）；正式签发与管理在管理端「API Key」页。**鉴权强制开启**，无 key 的模型请求一律 401，`DUMATE_REQUIRE_KEY` 已废除 |
| `DUMATE_DUMATE_SOURCE` | `web` | 搭子凭证来源。默认 `web` = 只用网页凭证，不需要客户端；`auto`（别名 `desktop`）= 桌面优先、不可用回落网页池 |
| `DUMATE_ADMIN_PORT` / `DUMATE_ADMIN_GATEWAY_PORT` | `9081` / `9080` | 管理端监听 / 管理端读哪个网关（默认即对；并行多实例时才需错开） |
| `DUMATE_ADMIN_DATA` | `<repo>/data` | 数据目录，管理端与网关必须一致 |
| `DUMATE_MIN_MAX_TOKENS` | `65536` | 搭子输出预算下限（思维链与正文共用预算，低于它会被 reasoning 吃光正文） |
| `DUMATE_QWENWORK_AUTOSTART` / `DUMATE_TRAEWORK_AUTOSTART` | `auto` | 设 `off` 关闭对应通道 |
| `DUMATE_THROTTLE_MAX_MS` | `600000` | 排队限流冷却上限；管理端「通道风控」页可热改 |
| `DUMATE_AUTO_CHECKIN_HOUR` / `_MINUTE` | `9` / `17` | 每日自动签到（搭子；**两个都要设**） |
| `DUMATE_QODER_CHECKIN_HOUR` / `_MINUTE` | `10` / `15` | Qoder 自动签到（面板开关默认关；取 10:15 避开上游 10:00 日切） |
| `DUMATE_WORKBUDDY_CHECKIN_HOUR` / `_MINUTE` | `0` / `0` | WorkBuddy 国内版自动签到（默认关；**两个都要设**） |
| `DUMATE_TRAEWORK_LOGIN_PORT` | `18080` | TRAE OAuth 回环回调端口；被占用时明确报错并退回手动粘贴 |
| `DUMATE_METRICS_TOKEN` | 未设 | 设了才要求 `/api/admin/metrics` 带 `Bearer <token>` |
| `DUMATE_INFO_KEEPALIVE_NONSTREAM` | 未设（关） | 非流式 1xx（102 Processing）保活开关：**只有显式 `1/on/true/yes` 才开**，未设置 / 空值 / `0/off/false/no` / 任何非法值一律关（fail-safe）。默认关的原因：python 的 http.client → urllib3 → requests 栈会把 102 当最终响应，200~300ms 返回空正文（P23 实测，owner 2026-12-27 拍板改关）；流式不受它管。相关旋钮：`DUMATE_INFO_KEEPALIVE_MS`（默认 5000）、`DUMATE_INFO_KEEPALIVE_GRACE_MS`（非流式延迟窗口，默认 3000）、`DUMATE_GOOGLE_KEEPALIVE_MS`（直连 Google，默认 5000） |
| `DUMATE_DESENSITIZE` / `DUMATE_TOOL_OUTPUT_CAP` | 未设（关） | 出站提示词合规词脱敏 / 超大工具输出截断（都只对搭子路径生效） |
| `DUMATE_DUMATE_EXTRA_PARAMS` / `DUMATE_DUMATE_AUTO_NO_THINKING` | 未设（关） | 搭子出站请求体的两个可选抬头（P59）：前者配合 `DUMATE_DUMATE_REQUEST_SOURCE` / `DUMATE_DUMATE_USER_DOMAIN_ID` 往 body 顶层加 `extra_parameters`（上游是否认未验证）；后者对自动路由模型（`model-text` / `dm-auto-model/*`）在客户端没给档位时补 `thinking:{type:'disabled'}`（省积分、降延迟，但可能影响质量）。都只对搭子通道生效 |
| `DUMATE_LANGFUSE` / `_URL` / `_KEY` | 未设（关） | 请求埋点导出到 Langfuse（失败吞掉，不影响转发） |

> 完整列表（近 100 项，含每项的依据与联动关系）见 [CLAUDE.md](CLAUDE.md) 的「环境变量」节。`DUMATE_REQUIRE_KEY` 是已废除的死变量（鉴权恒开），真实开关就是 `DUMATE2API_KEY` 本身。

## 测试

全部离线用例（单测 + verify 脚本）**不需要任何运行中的服务**：

```bash
pnpm test                                 # 单测：test/*.test.js + test/unit/*.test.js
pnpm verify                               # 全量回归聚合器：unit + 顶层 test/*.test.js + 全部离线 verify 脚本，全绿才算过
node test/run-all.js --only qoder         # 只跑名字含 qoder 的 verify 脚本
node test/run-all.js --live               # 追加需要运行中服务的用例
pnpm test:smoke                           # 旧 smoke 断言（需网关在线，默认打 9080）
```

单点探针与专项（都离线，改对应模块先跑它们）：

```bash
node test/verify-ccswitch.js              # Codex / Claude / 裸路径 / 模型映射四条链路（需网关在线）
node test/verify-checkin-detail.js        # 签到账本与按月/按年查询
node test/verify-qoder-cosy.js            # 签名算法逐字节比对（Go 参考实现向量）
node test/verify-qoder-throttle.js        # Qoder 限流处置（改 403 口径前必跑）
node test/verify-workbuddy-repair.js      # WorkBuddy「播报即收尾」修复门
node test/verify-stream-error-termination.js  # 直连通道失败不能让网关崩溃
node test/probe-oai.js / probe-anth.js    # 原始 SSE 探针（需网关在线），区分「网关翻译错」和「上游返回错」
```

> `npm test` / `npm run test:smoke` 同样可用。PR 与 `main`/`develop` 推送由 `.github/workflows/ci.yml` 自动跑同一套离线回归（UTC + Asia/Shanghai 双时区）。全量跑偶有因并发负载/环境串扰失败的，**单跑复核——单跑绿就不是回归**。

## 发行

维护者发版：`pnpm release:package` 产出 `release/dumate2api-v<版本>.zip` + `.sha256`（版本取 `package.json`，`--version=` 可覆盖，`--no-deps` 不打包 `playwright-core`）。打 tag 推上来后，`.github/workflows/release.yml` 会装依赖 → 构建前端 → 跑全量离线回归 → 打包 → 建 GitHub Release 并挂资产（已存在同名 Release 时先删再建，可安全重跑）。

脚本会先查 `web/dist` 是否比 `web/src` 新，旧了给警告但不阻断——纯后端发版不必重建前端。

## 数据与凭证

| 文件 | 内容 | 敏感度 |
|---|---|---|
| `keys.json` | API Key（sha256 + 明文，明文供管理端查看复制） | 中 |
| `web-accounts.json` | 网页账号，**落盘加密**（AES-256-GCM 信封） | **高（等同密码）** |
| `*-accounts.json`（qwenwork / traework / qoder / workbuddy） | 直连凭证（含 refresh token），**落盘加密** | **高（等同密码）** |
| `.creds.key`（或 `DUMATE_CREDS_KEY_FILE`） | 上述账号文件的**本机加密密钥**（32 字节，0600） | **最高（丢失即账号库不可解，泄露即全部账号可解）** |
| `admin-users.json` / `admin.secret` | 管理员口令（scrypt）与会话密钥 | **高** |
| `*-trash.json` | 五通道回收站（凭据原样保留，30 天可恢复） | **高** |
| `requests.jsonl` / `activity.jsonl` / `*-credits.jsonl` / `alert-events.jsonl` | 埋点、操作记录、积分归因、告警事件流水（fired / silence / resolved） | 低（含调用来源 IP/UA，可在通道风控页关闭记录） |

> `data/` 已在 `.gitignore`。**不要提交，不要放进任何备份镜像**——凭证被复制走是直接可用的。账号凭据文件**落盘加密**（2026-12-30 起）：密文是 `{ enc:'v1', alg:'aes-256-gcm', … }` 信封，密钥在 `data/.creds.key`（或 `DUMATE_CREDS_KEY_FILE` 指向的文件），**密钥与账号文件必须一起备份/一起恢复**——只拷账号文件而没有密钥，账号库解不开（会明确报错，不会被当成空库覆盖）。旧明文账号文件仍可直接读，用管理端 `POST /api/admin/creds/migrate`（或 `GET /api/admin/creds/status` 查看待迁移）一次性加密。**加密只防「磁盘备份 / 云端同步 / 误传」拿到文件，防不了本机被读**：进程运行时密钥与明文都在内存里。权限仍收紧到当前用户（POSIX 0600 / Windows ACL），但这不替代「不要外传」的纪律。管理端「数据管理」页导出备份默认脱敏，含凭据需显式确认；**备份文件本身不含密钥**。

## 交流与反馈

QQ 群：**1070104991**（搜群号直接进，不需要验证）

- 提问前先看 [Releases](https://github.com/wearetheone777/dumate2api/releases)，并把 **版本号 / 操作系统 / 用的客户端** 一起贴上
- 遇到 429 请附响应头 `X-Dumate-Rate-Limit-Source`：`upstream` 是上游限流，`gateway` 是网关自己挡的
- 签到报错请把带业务码的提示全文贴上（`410105` = 该升级网关版本）
- 群文件放发行包镜像，与 Releases 内容一致
- 群里不要发账号、cookie、token

## 许可证

[MIT](LICENSE)

---

**免责声明**：本项目是独立的第三方开源项目，与百度 / 阿里（千问办公、Qoder）/ 字节（TRAE）/ 腾讯（WorkBuddy）及 Anthropic / OpenAI / Google 等主体无隶属、合作或背书关系。它通过协议适配与本地客户端互操作，**不破解、不绕过任何付费墙或授权机制**，**不分发任何上游二进制资产**，也**不上传任何数据**——凭证与日志只存本机。积分自动化可能违反上游服务条款并导致账号受限，后果自负。本项目按「现状」提供，不附带任何担保。
