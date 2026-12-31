# 千问办公通道：预算、纪律与端点

> 本文件从 `CLAUDE.md` 的「项目定位」章节按主题拆出，内容为原文照搬（未改写）。
> 改通道细节请改这里；`CLAUDE.md` 只保留核心架构与索引。

**千问的计费自检探针（2026-10-30 同日，与 TRAE 同形不同判据）**。
`GET /api/admin/qwenwork/billing-check?model=flash`（admin/routes/qwenwork.js）——
发一个小请求（数 1~400），**force 读**三池余额前后差值（30s 缓存会吞掉本次
差值），归属口径与 `credits.capture` **逐字一致**（`free = max(0, Δdaily)`、
`paid = max(0, Δmonthly+Δlongterm)`，longterm 负值坏读时不会算出负消耗）。
**2026-10-31 修正：上游模型表确实带 `price_factor`**（真机复核：`flash=0.1`、
`pro=1`、`qwen3.8-max-preview=1.8`，另有 `context_config` 的 200K/400K/1M 三档
与 `is_vl`）。此前「千问无标称倍率」的结论是**解析没做**，不是上游没给。倍率
与上下文现在在模型页展示（`src/qwenwork/index.js` 的 `normalizeModelRow` /
`listModelEntries` → `model-info.qwenworkRows(entries)`）。
但**探针仍不算 ratio**：`price_factor` 是相对倍率，与三池 credits 不是同一单位
（实测 flash 每千 token 成本约 0.002~0.01 credits，而标称倍率是 0.1），直接相除
会得到没有意义的数。所以响应里 `expected`/`ratio` 恒 null，只有 `cost`（本次
三池差值）、逐池 `pools`、`billed`（每千 token 成本）。判读靠历史量级：实测 flash 约 **0.002~0.01
credits / 千 token**，余额 4 位小数，短请求偏差主要来自精度。结算轮询 3 轮
（约 4 秒，依据是 `credits.capture` 的 1.5s 实测余量）；没测到如实 `cost: null`
+ warning，不编 0。纯函数在 `src/qwenwork/billing.js`；前端在千问模型卡有
「计费自检」按钮（默认挑 `flash`），成本为 null 标黄、其余用 info（无标称值
可做 ±5% 着色）。离线验证：`node --test test/unit/qwen-billing.test.js`
（10 项，差值口径/负值坏读/归属）+ `test/unit/qwen-billing-probe.test.js`
（3 项，路由编排打桩：归属、失败如实、没测到不编）。**真机验证受阻于额度**：
落地时两个千问账号都是 402 硬冷却（到本地 0 点），恢复后跑一次
`/billing-check` 即可完成首个真机样本。

**千问通道的 usage 缓存归一（2026-10-30，qoder2api-hub #112 的另一半）**。
Qoder 通道 P2 修过 usage 缓存字段归一，**千问的流式透传一直没修**——DeepSeek 系
模型的 `prompt_cache_hit_tokens` 原样透传，按标准读的客户端恒见 0。归一化实现
提升到共享模块 `src/usage-norm.js`（两个 COSY 通道 require 同一份，与
upstream-errors.js 的收敛同一理由），千问在流式帧转发前改写（有改写才重新
序列化，无缓存字段时帧原样——真机冒烟：上游自带标准位时不覆盖）。非流式
aggregate 出口同修（chat.aggregate 的 usage 在返回前归一）。

**千问的 `is_reasoning` 字段同样不可控（2026-10-30 实测定案，别再试）**。
buildBody 的 modelConfig/model_config 两处 `is_reasoning` 硬编码 false——曾想
按 Qoder P1 的思路做成档位开关，对照实测（qwen/pro 同一水壶谜题 × 2+2）：
false 组 reasoning 2788/16336，true 组 **1482/1**（方向相反、噪声级）——上游
忽略该字段或它不是推理开关语义。与搭子「调参数无效」同款结论。
**2026-11-06 修订「只有 Qoder 档位可控」的旧口径**：TRAE 的 **Remote/manual 与
SOLO raw 链路的思考档位也可控**（`custom_model.reasoning_effort`，原生
light/high/extra_high，Trae2api-cn 实测 + 我们的协议实现对齐）——旧的「TRAE
档位字段被忽略」是在 utils_chat 链路上实测的，不是链路无关的结论。可控 = Qoder
（parameters.reasoning_effort）+ TRAE remote/solo（custom_model.reasoning_effort，
仅 manual 策略；utils_chat 仍不可控）。

**千问办公是进程内直连，不需要任何外部服务、也不再需要客户端。** 早期版本经 Buddy2api（8787）中转，后来发现它的 `wasm_helper.mjs` 本身就是纯 Node ESM 脚本、Python 只是一层没必要的壳，改为直连后少一个进程、少一层鉴权、少一个故障点。`src/qwenwork/` 现在**默认用本地算法签名**（`cosy-sign.js`，见下文「硬约束」第 1 条），请求直接发到云端网关。

**千问通道的硬约束**：
1. **签名默认走本地算法，不依赖 wasm、也不依赖客户端**（2026-10-14 改）。原实现只有 wasm 一条路，理由是「本地自实现的编码会被服务端拒（`400 Invalid agent chat JSON body`）」——那是 2026-09-23 的结论，当时还没有 `cosy.js`（Qoder 通道 10-02 才接入，其签名算法与参考实现逐字节比对过 22 项测试向量）。而千问与 Qoder **是同一套协议栈**：同一个 client_id、同一个聊天路径、同一套 `Encode=1` 自定义 base64、连服务端公钥都是同一把。所以那份算法直接适用于千问——差异只有 cosyVersion（1.1.52 vs 1.0.10）与几个客户端身份头。实测用同一套算法签名 → `gateway.qwenwork.cn` 返回 200 并正常出流（19 帧、正文 "OK"、usage 完整）。实现见 `src/qwenwork/cosy-sign.js`，算法本体在 `src/cosy.js`（与 Qoder 共用一份，**不要再复制第二份**）。官方 wasm 保留为退路：`DUMATE_QWENWORK_USE_WASM=1` 切回；wasm 是客户端二进制资产，**不能复制进仓库**，只能运行时从安装目录读（`src/qwenwork/wasm-path.js` 自动探测并取版本号最大的目录）。**顺带解决两件事**：客户端卸载后通道不再直接死（wasm 随卸载消失，用户 2026-10-14 卸载后即遇到），且不再每请求 spawn 一个 Node 子进程跑 wasm。
2. **不套 `mapModel`**。千问的模型名（`pro`/`flash`）不在搭子别名表里，过 `mapModel` 会被兜底成 `model-text`，前缀随之失效。
3. **外层永远 HTTP 200**，真实错误在信封的 `statusCodeValue` 里。**且它不发 `data: [DONE]`**，而是用 `event:finish` 收尾——转发时必须按 OpenAI 规范补发 `[DONE]`，否则 Codex 等客户端认为响应未完成。
4. **请求体必须带 `business` 对象**，否则无论签名是否正确都 `503 Model catalog unavailable`。
5. **`tools` 必须过滤成只留 `function` 形状**。上游只认标准 OpenAI 形状；Codex 每次请求都会带 `namespace`（`multi_agent_v1` / `mcp__cua_repl`）与 `web_search`，**带上任何一个都整轮 400**（不是丢弃那个工具，而是整个请求失败）。过滤在 `src/qwenwork/chat.js` 的 `buildBody`。
6. **`system` 必须留在 `messages` 里**。上游**不读顶层 `system` 字段**——原实现把 system 摘出来单独传，导致系统提示词（含 skills 定义、行为约束）全部丢失，表现为模型「随口答两句就停、不按要求做事」。顶层字段可以照旧带上做兼容，但权威来源是 messages。

**千问的 `listModels` 签名必须覆盖模型表自己的路径（2026-10-31 修，此前从未拉通）**：
签名串带 `pathSig`，旧实现复用聊天路径的签名去打 `/api/v2/model/list`，上游判
`Signature invalid`（403）且**静默回落静态表**——管理端模型表从来没真正来自上游。
现按 `cosy-sign.buildHeaders(sess, constants.MODELS_PATH, '', 'application/json')`
重签（GET 空体签名，与 Qoder 的 queue/status 同一约定）。

**千问的 `imageUrls` 槽：2026-10-31 的「不消费」定案已被 2026-12-30 推翻（P60 P0-1，同日真机验证）**。
旧实验只做了半件事——把 dataURL 数组塞进 `chat_context.imageUrls`，正文仍被
`contentText()` 塌成纯文本占位。社区实现（`FTZ-OPUS/qwenwork2api-vision` 的
VISION.md、`VVVVVVVILK/QwenWork2API`）给出的一致结论是：上游要**同时**满足
两个条件才看得到图——

1. `chat_context.imageUrls` 非空（标注本轮有图）；
2. `messages[].content` 保持**含 `image_url` 的数组**，不能塌成字符串。

缺任何一条，模型都回复「我没有看到您上传的图片」。旧结论只满足了条件 1，
条件 2 恰好被占位文本方案破坏，所以「看不到图」不是上游不支持，是**我们只
发了一半**。

**现在的实现（`src/qwenwork/vision.js`）**：

- 四种来源统一归一成 OpenAI `image_url` part：OpenAI `{type:'image_url', image_url:{url}|'<url>'}`、
  Anthropic `{type:'image', source:{type:'base64', media_type, data}|{type:'url', url}}`、
  Google `inlineData` / `inline_data` / `fileData` / `file_data`、Responses `input_image`，
  外加 DSH 的 `{type:'image', data, mimeType}` 形态。
- **只取最后一条 user 消息的图**进 `imageUrls`（VISION.md 踩坑点①：历史图一并塞进去
  会让模型反复分析旧图）。历史消息里的图像块仍留在 `messages` 里原样透传。
- `chat_context.text` **只放文本段**，图片的 base64 一律不进 text。
- 上游上限：单次 ≤32 张、单张 ≤1MiB、合计 ≤6MiB。超限在 `index.send()` **选号前**
  回 400（`code: image_limit_exceeded`），不请求上游、不把客户端错误记成账号故障。
  data URL 按 base64 长度换算字节（`dataUrlBytes`）；**外链 URL 只计数不校验字节**，
  像素预算 2048×2048 **同样不校验**（要解 PNG/JPEG 头才有宽高，做不了就不假装做）。
- **不按 `is_vl` 拦截**：目录里的能力位未必准（动态目录也失败过），原样透传由
  上游决定——标错最多是上游回一句「看不到图」，拦截则会挡掉本来能用的模型。
- **真机验证（2026-12-30，`qwen3.8-flash`，1 次请求）**：给一张纯手工绘制的
  「7351」PNG，模型准确回 `7351`；`usage.prompt_tokens_details.image_tokens=72`
  证明上游确实收了图（不是靠文本猜的）。

**附件（非图片文件）仍走 barn + ACP，`file_uuid` 依旧拿不到**：`barn` 预上传
（`POST /api/barn/v1/upload` → 分片 → 完成，拿到 `session_id`）→ **ACP 会话**
（`wss://qwenwork.cn/api/chat-ws`）里用 `file_uuid` 引用。官方客户端构造
`chat_context` 时 `imageUrls` 恒为 `null`（`ydl()` 里写死，2026-10-31 解包结论），
**这不代表服务端忽略该字段**——那只是官方客户端自己的走法。图片输入现在不再
依赖 barn/ACP（P60 P0-1 解除）；**普通附件**的 `file_uuid` 仍由 ACP 会话下发，
HTTP 链路拿不到（见下文 `POST /v1/files/upload` 与 `docs/BACKLOG.md`）。

同一份解包还确认了三个未接入端点（`/algo/api/v1/webSearch/oneSearch`、
`/algo/api/v2/service/pro/imageSearch`、`/algo/api/v5/service/region/endpoints`）
与版本漂移（`COSY_VERSION` 我们写 1.1.52，客户端 worker runtime 已是 1.1.71，
且官方请求带 `X-QwenWork-Version` / `-Release-Version` / `-Build` / `-Platform` /
`-Arch` / `-Channel` / `-App-Mode` 一整套身份头）。

**ACP 链路的计费实证（2026-11-05，第六批）**：ACP 会话**真实扣费**且**全落
monthly 池**（daily/longterm 零动），结算 <1.5s。同 prompt 四轮实测
0.1919 / 0.2294 / 0.075 / 0.1376 credits——**方差 3 倍**：ACP 按会话内实际
推理轮数扣费，单次探针读不准，判读必须多跑几轮。ACP 帧不带 token 计量
（40 帧真机样本 0 处计量字段），三池差值法是唯一计量途径。计费自检探针
因此多了一条 ACP 活路：`?model=qwen-acp/auto` 走 `acp.send`——**必须不传
onChunk**（「onChunk 存在 = 流式」分叉，传函数返回 `{streamed:true}` 拿不到
usage），tokens 如实全 0、billed 恒 null。这条路线的价值：chat 桥被账号级
模型权限拦住时（403 `Model is not available for this user`，账号 3 现状，
网关侧无解）ACP 仍可用——同一 accessToken 两条链路可以一封一通。

**版本漂移已于 2026-10-31 同日对齐**（真机 1.1.71 + 新头正常出流）：
`COSY_VERSION=1.1.71`、`IDE_VERSION=1.4.0`、`RELEASE_VERSION=1.4.0-26102705`
（取自解包 `package.json` 的 `qoderworkUpgradeVersion`，`BUILD=26102705` 由
release 派生、两者必须成对）。六个有字面量依据的 `X-QwenWork-*` 头已随签名
发出；`X-QwenWork-App-Mode` **刻意不发**——它的取值是解包里的运行时配置
（`constants$4.a.appModeId`），没有字面量依据，不编假值。四个常量与头都有
环境变量开关（`DUMATE_QWENWORK_COSY_VERSION` 等，见环境变量表）。

**联网搜索与图搜已接入**（`src/qwenwork/search.js` + `POST /v1/search/web`
与 `/v1/search/images`）。与对话链路的形状**完全不同**：请求体是
`{payload: JSON.stringify(业务参数), encodeVersion:"1"}`（业务参数二次序列化），
不是 `chat_context`；`imageSearch` 还多 `requestId`（UUID）与 `timestamp`
（秒字符串）两个字段，count 硬校验 [1,10]；响应没有信封，直接是业务体
（`pageItems` / 结果数组在 `results`/`data.items` 等多个候选位置——按客户端
`tkd()`/`rkd()` 的候选表解析）。国际版 webSearch 是 `/unifiedSearch`
（按 LINGMA_ENV 切换），**只接了 CN，不预编没验证的路径**。

**barn 附件上传已接 HTTP 半边**（`src/qwenwork/files.js` +
`POST /v1/files/upload`）：分片公式 `clamp(1MB,100MB,ceil(size/10))`、
基址 `https://gateway.qwenwork.cn/api`（少写 `/api` 404）、**纯 Bearer
不走 COSY 签名**。真机 32B 与 3MB（3 片）都成功。但**这不等于附件能用**：
barn 完成体只回 `storage_path`，`file_uuid` 由上游在 **ACP 会话侧**下发；
ACP WebSocket（Go 后端的 `/api/chat-ws`）的帧协议没有证据（二进制里只有路径
字符串，方法名搜不到；worker runtime 里是 ACP agent 侧、stdio 传输）——
按「无证据不预编」纪律 WS 通道不做。`/v1/files/upload` 在上游没给
`file_uuid` 时如实回 null + `reference_note`，**不要拿 session_id 当引用键**。

**千问的预算与上下文（实测值，别照抄搭子的）**：
- 预算走 `resolveQwenMaxTokens`，下限 **16384**（`DUMATE_QWENWORK_MIN_MAX_TOKENS`），**默认值 131072**（`DUMATE_QWENWORK_DEFAULT_MAX_TOKENS`，与搭子的 `DEFAULT_BUDGET=32768` 分开）。搭子的 32768 对千问偏大，但 4096 又太小——实测 4096 时 reasoning 会把预算吃光，模型陷入反复推演后只吐一句话。
- **上游接受的 `max_tokens` 范围是 `[1, 131072]`**（实测 2026-09-27）：131072 通过，**131073 起一律 400**（`pro` / `flash` 边界一致）。**省略该字段不报错**，实测一次输出到 66807 token 才自然收尾（`finish=stop`）——说明上游自己的默认值远大于 66807。
- 因此默认值直接取上游上限 131072：原来网关发 32768，**是网关自己把上限压低了**。代价实测过——Codex 不发 `max_output_tokens`，网关按默认值下发，实测「一次写 3 章」的单轮输出（≈8400 字正文 + 工具参数里又写一遍正文 + 两万多 token 推理）正好撞满 32768，上游报 `length`，断在工具参数中间那一章就丢了（实测断在 `@('第三章　第七户','',`）。取上限后网关不再是那个约束，与官方客户端行为一致（客户端自己也不带这个字段）。
- 上下文上限 **~1,024,000 token**（1250K 汉字 = 1,022,745 token 通过；1262K 起 502，1300K 起 400）。`pro` 与 `flash` 边界一致。
- **超限不是截断而是整轮失败**（400/502），所以客户端声明的 `model_context_window` 宁可小一点。
- 输出侧 `max_tokens` 约束比搭子松：传 4000 实测能输出 7808，且自然收尾（`stop`）而非被截断。
- 上游模型表（**2026-10-31 真机复核**——修复 `listModels` 签名 bug 后首次真正从上游拉通）：`pro`（高级）/ `flash`（标准）/ `qwen3.8-max-preview`（千问最强，已实测可用并补进 `FALLBACK_MODELS`）。社区项目（Buddy2api）提到的 `qwork-auto/advanced/ultimate` 在当前上游**不存在**。

**`buildBody` 的显式上限（2026-12-30，P60 P0-2）**：`src/qwenwork/chat.js` 的
`buildBody` 默认值从 `32000` 改为 **65536**，并按 `constants.MODEL_MAX_TOKENS`
夹模型上限（当前 `glm-5.3 → 131072`；未登记模型按上游通用上限 131072）。
客户端显式 `max_tokens`（或 OpenAI 新名 `max_completion_tokens`，两者同时给时
前者优先）不超过上限照用、超过夹到上限；被夹时写 `out.maxTokens` 并打一行
`[qwenwork] max_tokens … 已夹到 …`。**两条路径不要混**：经网关的请求先过
`budget.resolveQwenMaxTokens`（下限 16384 / 默认 131072 / 上限 `CEIL`），
`buildBody` 这一层兜的是 CLI / MCP / chatlab 这类绕过网关的进程内调用。
客户端把 65536 当成「能写多长」的承诺，所以被夹的事实必须可见（`out.maxTokens`
+ 告警日志），不能静默改写。

**`model@effort` 每请求选档（2026-12-30，P60 P0-3）**：`qwen/pro@high`
按**最后一个 `@`** 拆，后缀大小写不敏感命中 `low|medium|high|xhigh` 才生效；
其余 `@xxx` 整串当原模型名（**不报错**——含 `@` 的模型名不能被一个不认识的后缀
打坏）。后缀覆盖 body 的 `reasoning_effort`；没有后缀时维持 body 原值。
解析点在 `chat.resolveModelSpec` + `index.runOnce`——四个协议入口最终都经
provider 走到这里，所以 OpenAI / Anthropic / Google / Responses 一致生效；
`/v1/models` 列表不带后缀；请求日志的 `mapped_model` 记剥掉后缀的档位键，
池的模型级负缓存也按它记（`pro@high` 与 `pro@low` 是同一个上游模型）。
**Key 的 `model_allowlist` 是在解析后缀之前匹配的**：白名单里写 `qwen/pro`
会拒绝 `qwen/pro@high`，要放行请写通配 `qwen/pro*`（与其它带修饰的模型名同口径）。

**静态档位表刷新（2026-12-30，P60 P0-4）**：对照 magpie-qwenwork 0.4.0 的
2026-12-25 上游目录快照，`FALLBACK_MODELS` 只**追加**、旧档一个不删。同日
**CN 真机目录**（`GET /api/v2/model/list`，16 档）给出两处实锤：

- 新增 `kimi-k3.2-flash`；
- 上游键是 `step-5`（`step-5-preview` 已不在目录，预览名映射到 `step-5`）。

另补 `minimax-m4`；`qwen3.8-max` **仍只有 preview 键**（别名保持原样）。快照里的 `gpt-6.1-sol`（Frontier）不在 CN 目录，按「不盲加」
纪律**未收**。目录里 16 档 `is_vl` 全为 true、`price_factor` 0.1~2.4。

**动态模型目录 `GET /api/desktop/chat-modes`（2026-12-30，P60 P1-⑤）**：
`src/qwenwork/chat-modes.js` 用账号 OAuth token + `X-QwenWork-*` 桌面头拉目录，
响应字段 `key` / `is_vl` / `is_reasoning` / `max_input_tokens` / `price_factor` /
`format`（`openai/chat-completions` → `chat`，`anthropic/messages` → `messages`），
**路径/请求头/响应字段已由 magpie-qwenwork 0.4.0 源码核实**（`constants.mjs`
的 `CATALOG_PATH`、`http.mjs` 的 `desktopHeaders`、`catalog.mjs` 的
`normalizeCatalog`）。纪律：

- TTL 10 分钟、超时 5 秒、失败 60 秒内不重试；**只在 `/api/v2/model/list` 拉表后
  后台刷新**（stale-while-revalidate），**不进对话请求路径**——`buildBody` 只
  同步读缓存，目录慢/挂都不影响对话。
- 成功时合并 `is_vl` / 上下文 / 倍率 / 协议 / `max_output_tokens`（若上游给）；
  静态表永远兜底，**不往 /v1/models 新增目录独有的模型**（计划权限未知）。
- 开关 `DUMATE_QWENWORK_DYNAMIC_CATALOG`，默认开、现读 env（改开关不用重启）。
- **CN 网关真机验证通过（2026-12-30）**：同一账号拉成功，16 个条目，零积分。
  目录里 `glm-5.3` 的 `is_vl` 为 `false`、`/api/v2/model/list` 却报 `true`——
  两份目录能力位本就会不一致——所以 `isVlOf` **只采信 chat-modes 的 true**，
  false 只用于展示层，绝不在元数据上把能传图的模型说成不能。响应里没有
  `max_output_tokens`（`maxOutputOf` 如实返回 null，不编数字）。

**MaaS 跨平台换票（2026-12-30，P60 P1-⑥）**：`src/qwenwork/maas.js` 不再只靠
Windows DPAPI。凭证获取顺序：

1. 账号 OAuth token → `POST {gateway}/api/desktop-sessions`（`Authorization: Bearer <accessToken>`
   + `X-QwenWork-*` 桌面头，body `{}`）→ 响应 `access_token` / `base_url` /
   `ttl_ms` / `expires_at_ms`，MaaS 基址是 `${base_url}/v1`。按账号内存缓存，
   过期前 5 分钟重换，同账号单飞。
2. 换票失败 → 回落旧的 DPAPI 文件读取（Windows/WSL 仍可用）。
3. 两条都没有 → **回落应用链路**（`index.send`），不再整条通道 503。

MaaS 返回 401/403 时**重换一次并重试一次**（只在下游还没收到帧时）；仍失败才
抛出。MaaS 整体仍受 `DUMATE_QWENWORK_MAAS` 默认关保护——关闭时
`resolveCredential()` 直接返回 null，不碰任何凭证。换票 origin 可用
`DUMATE_QWENWORK_MAAS_MINT_ORIGIN` 覆盖（默认 `constants.GATEWAY`）。
**CN 网关真机验证通过（2026-12-30，零积分）**：`POST /api/desktop-sessions`
回 **HTTP 201**（不是 200——magpie 的 `fetchJson` 用 `res.ok` 收 2xx，本项目
最初只认 200，真机上表现为「换票永远失败、白回落 DPAPI」，已改成 2xx）；
响应 `access_token` 是 658 字符 JWT（不是任务底稿说的 `sk-mm` 前缀）、
`base_url` = `https://api9.qwenwork.cn`（再拼 `/v1`）、`expires_at_ms` 有值。

**千问通道必须给带工具的请求注入「执行纪律」**（`src/qwenwork/chat.js` 的 `withAgentDiscipline`）。
千问上游是**对话型**产品，其脚手架鼓励「每完成一步汇报一句」；Codex 的 `AGENTS.md` 里也有同样的进度播报要求。两者叠加后模型会把播报当成一次完整回合：只输出 `进度：N/8｜下一步：写第 N 章` 就结束，**不调用任何工具**——Codex 收到「无工具调用」的回合即判定任务完成并退出，用户看到的就是「没按要求做完就退出」。**TRAE 通道同样会犯这个毛病**（2026-10-03 实测：139-141 续写任务在 15% 处播报即收工），所以 `src/traework/chat.js` 移植了同一份注入（`DUMATE_TRAEWORK_AGENT_DISCIPLINE=0` 关闭），与千问共用文本与判定口径。实测（2026-09-27，真实 Codex 会话 `01a0e205`，一次写 3 章小说）：

- 不加纪律：连续多轮都只播报进度就收尾（把第 4 章之后的任务全丢下）；重放同一上下文 10 次有 2 次触发
- 加了纪律：**同一会话同一指令**，模型连续调用工具写完第 5、6、7 章才收尾（对比：该会话此前每轮只调 1 次工具）

只对「最终确实带工具」的请求注入（工具全被过滤掉的纯对话注入会干扰正常回答），且幂等。`DUMATE_QWENWORK_AGENT_DISCIPLINE=0` 关闭。离线验证：`node test/verify-qwen-discipline.js`。

**第二类诱因是「项目自带的技能」**（2026-09-27 补，会话 `01a0e346` 实测）。
sanguo 项目的 `novel-creator` 技能把写作拆成分阶段门控（「起草前先声明本章目标/POV/节拍」→「写完更新连续性台账」→「每章过连续性检查」，还写着「让用户审定基调后才继续」）。模型会在第一个门控处就停下播报，于是 `继续创作下3章内容` 变成「盘点项目 → 读 3 章 → 播报 20% → 结束」，0 章落盘。

**根因不是纪律、也不是 agent 侧——是 `flash` 档位**（2026-09-28 对照实测，同一会话 `01a0e346`、同一指令「继续一次3章写完ai审查」、同一份 AGENTS.md 与技能）：

| 上游 | 上游请求数 | 工具调用 | 写文件 | 产出 | 耗时 | reasoning 合计 |
|---|---|---|---|---|---|---|
| **搭子 `glm-5`**（8980） | 24 | 23 | 7 | **090-092 三章 + AI 审查 + 报告 + 台账** | **317s** | **172** |
| **workBuddy `global:hy4-preview-f`**（7864） | 20 | 19 | 5 | **084-086 三章 + AI 审查 + 报告 + 台账** | 997s | — |
| 千问 `qwen/pro`（9082） | 28 | 27 | 5 | **087-089 三章 + AI 审查 + 报告 + 台账** | 361s | 743 |
| 千问 `qwen/flash` 原始纪律 | 3 | 2 | 0 | **0 章**，停在核对 | 78s | 2000-6400/轮 |
| 千问 `qwen/flash` 加强纪律（技能流程+交付纪律） | 2 | 1 | 0 | 0 章 | 55s | 2000+/轮 |
| 千问 `qwen/flash` 无条件纪律（任何无工具回复都算失败） | 3 | 2 | 0 | 0 章 | 66s | 2000+/轮 |

**三个上游（搭子 glm-5 / workBuddy 前沿档 / 千问 pro）都完整跑通，只有 `flash` 三种纪律写法全失败**——所以这不是提示词能修的，是档位能力差异。`flash` 的失败形态很一致：推理很长（单轮 reasoning 2000~6400 token），只做「核对/确认」这类准备动作，然后把结论（「086 有一处道具冲突要先修」「核对 085/086 与貂蝉化名」）当作回合终点输出，**推理里写了「让我读 086 原文再精准改」却不发那个工具调用**。对照：搭子 glm-5 整轮 reasoning 只有 172 token、`pro` 743 token，预算全用在工具调用上。

**结论：千问通道做重创作/长任务用 `pro`，不要用 `flash`**（`flash` 只适合轻量问答）。搭子是这批里最快也最省的（317s / 172 reasoning），适合作为长任务首选。这条与「纪律注入」无关，纪律本身仍然保留（它解决的是另一类「播报即收尾」，在 `01a0e205` 会话实测有效）。

判定这类问题时要**分清「网关行为」与「模型行为」**：把出问题的那次请求（从会话日志重建 input + instructions）经网关重放，如果稳定调工具（本次 5/5、多轮循环 6 轮 × 3 次全正常），说明是概率性的模型行为而不是网关丢帧——**不要为了一个复现不出来的现象去改翻译层**。本次排查还顺带确认：sanguo 会话上下文其实只有 1.3~2.5 万 token（网关日志里 25 万那条属于另一个会话），所以与长上下文无关。

**千问通道失败不阻断启动**：搭子是主链路。没有可用账号时网关照常监听，`/health` 的 `channels.qwenwork.ready` 报 false（本地签名不依赖任何外部文件，所以 2026-10-14 起唯一会缺的就是账号）。

**每请求 spawn 一次 Node 子进程**（调 wasm_helper.mjs）——**这已是历史**：2026-10-14 起千问默认走本地签名（`src/qwenwork/cosy-sign.js`），不再 spawn 子进程。只有 `DUMATE_QWENWORK_USE_WASM=1` 时才回到 wasm 那条路；那时若成为延迟瓶颈，改成长驻子进程只需改 `src/qwenwork/bridge.js`——`wasm_helper.mjs` 已预留 `serve` 模式，上层 `chat.js` 不受影响。

用前缀而不是猜模型名的理由：两侧模型名会撞车（搭子有 `glm-5`，千问上游也是 GLM 系），猜错了两侧都返回 200，从响应里根本看不出来；且隐式路由会让同一名字今天走 A 明天走 B。未知前缀若静默跑到搭子，会拿到「看起来成功但完全不是想要的结果」，比直接 400 难查得多。

**千问上游的 403 是间歇性的**（2026-10-02 实测）：同一账号、同一模型、同一分钟，
直接请求可能成功、`send()` 可能失败，几分钟后自愈。表现为 `Model is not available
for this user`（账号维度，网关会据此换号）。**这不是配置错误、不是额度、不是 token
问题**——遇到就重试。真正需要处理的是 **402**（额度真耗尽）和 **`换票失败`**
（refresh token 失效，要重新登录），这两种才会持续失败。

## 凭证退场标记（2026-11-28，四通道统一口径）

`chat.ensureAccount` 换票失败时原本只抛 401（调用方换号），但没有「这份凭证
已经废了」的记忆：死号每次被选中都白撞一次换票端点。

现在与 TRAE / WorkBuddy / Qoder 共用一套口径：

| 环节 | 千问的实现 |
|---|---|
| 判据 | `auth.isRefreshRejected(r)`：401 / 403 或 `INVALID_REFRESH_TOKEN` / `invalid_grant`。**与 `exchange()` 里收编官方客户端那条路径同源**（同一个函数，两处写两套正则必然漂移） |
| 写标记 | `chat.ensureAccount` 失败分支写 `refreshRetiredAt` + `lastError='凭证失效（需重新登录）…'` |
| 生效 | `auth.needsRefresh` 见标记返回 false |
| 判废 | `channel-pool` 的 `credentialDead()`（四通道共用）：标记 + access 已过期 → 不进候选 |
| 清除 | 刷新成功分支 + `auth.upsert` 带新 refreshToken 时 |

**语义边界**：`refreshRetiredAt` 只表示「换不了票」，不是「号不能用」——access
未过期时照样能跑，所以只在**双条件**下判废。

离线验证：`test/unit/credential-retired.test.js`（8 项）。

## 官方登录态收编与写回守卫（2026-12-24 立案裁决，P1-3）

**裁决理由与历史归属：本节是唯一陈述处。** `CLAUDE.md` 千问凭证段、
`docs/CREDENTIALS-ACCOUNTS.md`、`src/qwenwork/credentials.js` 头注释都指向这里，
别处抄一句「为什么不删」必然漂移。**判据的操作语义**（代码要执行的那几条）写在
`src/qwenwork/auth.js` 的 `adoptOfficialAndRefresh` 函数头——判定跟着代码走，
但「为什么是这个判据、当初谁写的、为什么不删」只在这里。若裁决本身要翻（比如
下面那条宽限期实测完了想删写回），先在本节记账，再动代码。

### 裁决前：三处口径互斥

| 说法 | 出处 | 写入时间 |
|---|---|---|
| 「千问登录态**只读**，管理端**绝不写入**……官方客户端和我们各写一次会互相把对方的登录态刷掉」 | `CLAUDE.md`（千问凭证段） | `5f6b3a5` 2026-09-24 |
| 千问改为自持多账号池，凭证存 `data/qwenwork-accounts.json` | 代码 + `src/upstream-account.js` 注释 | `0ebffbc` 2026-09-27 |
| `adoptOfficialAndRefresh()` 收编成功后调 `cred.encryptAuth()` **写回** `auth-v2.dat` | `src/qwenwork/auth.js` | `7b672f7` 2026-11-06 |

也就是说：**「绝不写入」写于自持化之前三天，而写回代码晚于这两者六周**，落地时
既没改文档也没进 CHANGELOG（`CHANGELOG.md`、`docs/LANDING-2026-11-16.md`、
`docs/LANDING-ARCHIVE-2026-11.md` 零记载）。`7b672f7` 的 commit message 通篇未提
千问（主题是 TRAE Remote / 工具回显 / WorkBuddy），函数注释自陈「融合自
Buddy2api v2.2.17 的 `_adopt_official`」——**一条移植进来的自愈机制，没走本仓的
文档手续**。同族遗留：`credentials.js` 文件头到裁决前仍写着自持化之前的模型
「直接读原文件、刷新后写回原文件」（blame → `4262fee` 2026-09-23，自持化后无人改），
这是最根本的矛盾源。

### 裁决：保留写回，但收窄边界 + 加写前守卫 + 去静默吞异常

不是「删掉写回」，理由分两头：

- **删了对我们自己无影响**：自持存档确实独立落盘（`src/qwenwork/chat.js` 的
  `authStore.patch(account.id, {...r.patch, refreshRetiredAt:null})`、
  `src/keepalive.js` 的保活轮 `patch(a.id, r.patch)`），adopt 返回的 patch 与正常
  换票同形、走同一条落盘路径。返回形状 `{ok, patch}` 因此**必须保持不变**。
- **但删了会把一个未测的风险留给官方客户端**：原注释说「不写回等于把用户从官方
  客户端里登出」。**这个断言当时就是绝对化的、站不住**——同文件两处实测与它冲突：
  `needsRefresh` 注释「上游**允许**同一 RT 重复使用（实测并发 3 次全部 200，各自
  轮换出新 RT）」、`exchangeOnce` 注释「实测旧 token 不会被立即作废……但那不能
  当成设计保证」。真实情况是**旧 RT 的失效宽限期从未实测**，所以「不写回一定登出」
  和「不写回一定没事」都是猜。保留写回是**纯保守选择**，不是功能依赖。

### 真正的洞不是文件损坏，是跨 await 的读-改-写

`credentials.encryptAuth` 一直是原子写（写 `.tmp` → `filelock.renameAtomic`，
后者对 EPERM/EBUSY/EACCES 重试 4 次），所以不存在「半截文件把客户端搞登不上」。
问题是**原子写只保证不出现半个文件，不保证窗口里没人动过**：

```
读官方 doc ──await refresh（30s 超时量级）── 用过期 doc 快照 encryptAuth(doc)
```

这 30 秒里官方客户端若自己刷新过一次，我们那次 rename 会把它的**更新整份打回旧值**
——比文件损坏更难查（文件是好的、能解、值却是旧的）。裁决前的代码正是这个形状，
且写回包在 `catch (e) {}` 里静默吞异常，出事零线索。此前**零测试覆盖**这条窗口。

### 落地后的守卫：判据在代码，理由在这里

**可执行的判定清单不在本节**——它在 `src/qwenwork/auth.js` 的
`adoptOfficialAndRefresh` 函数头注释与函数体（收编三道防线不变；换票成功后重读
官方文件、RT 未变才写、变了或读不到就放弃写回、写回失败不改变返回值、两种放弃
都走 `deps.log`（默认 `console.warn`）。**要改判定就改那里**，本节只记每条为什么这样定：

| 判定 | 为什么是这个选择 |
|---|---|
| 重读后 RT 仍是收编时那份 → 写回 | 官方没动过，把新 token 交还回去正是写回的全部目的 |
| RT 变了 → 放弃写回 | 官方已经拿到更新值，我们手里那份必然是旧的；写回 = 把它的更新整份打回旧值 |
| 重读抛错 → 也放弃写回 | **代价不对称**：「不写」最多让官方继续依赖那个未测的宽限期；「写」是在不知道对方状态的前提下确定性地覆盖。宁可少写一次 |
| 写回基底用**重读到的 doc** 而非首读快照 | 若官方在窗口里只改了别的字段（昵称/套餐之类），用旧快照当基底会连那个字段一并打回去 |
| 任何放弃/失败都**不改变返回值** | `chat.js` 的 `ensureAccount` 与 `keepalive.js` 的保活轮依赖 `{ok, patch}` 落自持存档；写回只是「交还给官方」这一步，它失败不该让收编判成失败 |
| 日志出口做成 `deps.log`（默认 `console.warn`） | 全仓告警口径是 `console.warn`（`channel-pool.js`、`modelmap.js`、`repair.js` 同），本包既有 `acp.js` 用 `console.log` 但那是 debug 帧。不引新框架；注入是为了能断言「不再静默」 |

**没有选** `filelock.withLock` 包住读-改-写：跨 await 持锁要管锁的续期与崩溃残留，
而重读守卫零平台依赖、可离线测、覆盖同一个洞。锁留给将来真出现并发写方时再上。

### 遗留：需真机验证项

1. **旧 refresh token 的失效宽限期未实测**（本条决定「能不能干脆删掉写回」）。
   需要一次真机实验：用同一个 RT 连续刷新拿到新 RT 后，立刻再拿旧 RT 刷一次，
   记录它在多久内仍返回 200、从何时起返回 invalid_grant。**在测出来之前，写回
   保留**——它规避的正是这个未知。属于消耗真实凭证的操作，需用户授权后做。
2. `auth.js` 函数头原先那句「我们刷一次，官方客户端手里那份旧的就作废了」已按
   实测证据改写为「未测宽限期」，不要再抄回绝对化措辞。

### 顺手修掉的测试非封闭缺陷

`test/unit/qwen-fusion.test.js` 的「access 仍在有效期 → 文案带仍可用到」那条只注入了
`exchangeOnce`，没注 `credentials`，于是走真模块：`decryptAuth()` 真读
`%APPDATA%\QwenWorkCN\auth-v2.dat`，而 `credentials.aesKey()` 会**起 PowerShell 子进程**
（DPAPI 解包无原生绑定）。在装有千问客户端的 Windows 机上这让 `npm test` 变慢且
结果机器相关，违反本仓「测试必须钉住环境」的纪律。现已补 `credentials` stub 并在那
一条里写明为什么必须注。

### 同族缺陷：已修（2026-12-24，P2 第一批）

`src/qwenwork/voice.js` 的 401 换票重试分支曾调 `authStore.exchange(account)` 成功后
只 `authStore.get(account.id)`，**从不 `patch()`**——那一次轮换出的新 refreshToken
不落盘。上游容忍旧 RT（见上文实测）所以现在不炸，但按 `auth.js` 的「不能当成设计
保证」，这是**静默凭证泄漏**：官方/自持两边都握着一个正在失效的 RT。

现已按 `chat.js` 的 `ensureAccount` 同一口径修掉：`ex.ok` 时
`patch(account.id, { ...ex.patch, refreshRetiredAt: null })`——换票成功本身就证明
上游刚承认这份凭证能换票，所以退场标记要一并清掉（与 TRAE/WorkBuddy/Qoder 的
「凭证退场」双条件判据同源）。落盘失败软容忍：凭证已在内存里，不该让存档故障
打掉用户这一次润色请求。`polishVoiceText` 新增 `opts.deps`（注入 `postPolish` /
`authStore`，与 `auth.exchange` 的 deps 同约定），生产路径零感知。

单测在 `test/unit/qwen-voice-polish.test.js`（6 项，含「重试换票后新 RT 已落盘」
「换票失败绝不写存档」「无可用账号零外呼」「落盘故障不影响本次重试」）。
去掉 `patch()` 该断言即红——本条按「先红后绿」验过。

同类：`credentials.js` 导出的 `isExpired()` 仍全仓无调用方（自持化后 `auth.needsRefresh`
接管了判定）。留着无害，删属清理，本批仍未动。

### 不改的历史文档（口径源归属）

`docs/QWENWORK-GATEWAY-FEATURE-MERGE.md`（检索日期 2026-11-07）里仍有「千问单账号只读」
「千问凭证来自客户端 `auth-v2.dat`」这类旧说法。**刻意不改**：那是带日期的外部生态
调研快照（同文件还按已退役的「9080 稳定 / 9082 开发」双轨描述本项目），改动它等于篡改
当时的调研现场。判断当前口径以本文件 + `CLAUDE.md` 为准，调研存档不作口径源。
`docs/ENV-VARS.md` 的 `DUMATE_QWENWORK_MAAS` 一行写「只读取不修改」仍然成立——那条
链路（`src/qwenwork/maas.js`）读的是 `engine-maas-key.dat` 与 `Local State`，本节的写回
只写 `auth-v2.dat`，三者不同文件，互不影响。

离线验证：`test/unit/qwen-fusion.test.js`（写回 / RT 被改写不写 / 重读失败不写 /
写回抛错仍返回 ok 且有日志 / invalid_grant 措辞走通全链路，共 5 项 exchange 兜底断言）
+ `test/unit/credential-retired.test.js`（`isRefreshRejected` 判据层）。

## MaaS 链路的原生能力（2026-12-30，P61 ⑦）

MaaS 直连（`DUMATE_QWENWORK_MAAS=1` → `src/qwenwork/maas.js`）本来就是标准 OpenAI
兼容端点，但 P60 之前的出站体是「只放行 model/messages/stream/max_tokens/
temperature/top_p/tools/tool_choice/response_format/stream_options」的白名单，
于是**能力在网关上被削掉**，不是上游不支持：

| 能力 | 之前 | 现在 | 依据 |
|---|---|---|---|
| 原生 `tools` → `tool_calls` | 透传（可用） | 同左 + 修聚合缺陷 | 2026-10-31 起四入口全部原生；P61 真机复验 |
| `reasoning_content` | 透传（可用） | 同左 | 真机响应帧带该字段；三个翻译器已各自映射（Anthropic thinking / Responses reasoning / Google thought），本批**未改**翻译层 |
| `usage` | 非流式有；**流式缺**（未要 include_usage） | 流式自动补 `stream_options:{include_usage:true}` | aiboujiang `bridge.js` 同款；真机流尾拿到完整 usage |
| `reasoning_effort` / `模型@档位` | **被吞**（MaaS 上永远上游默认档） | 放行；`qwen/pro@high` 在 MaaS 同样生效 | P0-3 的「四协议一致」此前在 MaaS 断链 |
| `stop` / `seed` / `presence_penalty` / `frequency_penalty` / `parallel_tool_calls` | 被吞 | 放行（`aiboujiang` 的 `DIRECT_FORWARD_FIELDS` 同集合） | 源码核实 |
| `developer` 角色 | 原样发（上游不认） | 改写成 `system` | aiboujiang `buildDirectRequestBody` |
| 图像输入 | 消息原样透传，**不校验上限** | 走 `vision.normalize` + `assertWithinLimits`（超限 400、不发上游） | P60 的 `vision.js`；MaaS 只是换条链路，没有理由绕过 |
| 桌面会话头 | 只有 Authorization | `x-session-id` / `x-mm-client-request-id` / `x-mm-client-trace-id` / `x-mm-client-request-source` / `x-mm-device-type` | aiboujiang `buildMaasHeaders`、dd-luka `maasHeaders` |

聚合缺陷（`aggregate()`）修了两处：

1. 上游 `id` 被丢（恒 `''`）→ 保留；
2. **没有 `index` 的整包 `tool_calls`**（上游偶尔在 SSE 里直接回完整 message）
   旧实现按 `Number(tc.index) || 0` 全部落进 index 0，两个工具会被拼成一个。
   现在：有 `index` 按 index 归并；无 index 但有 `id` 按 id 归并、新 id 开新槽。

Gemini 协议不需要新翻译器：`src/google.js` 的 `googleToOpenAI` 已把 `contents`
（含 `inlineData` 图片、`functionDeclarations`）翻成 OpenAI 形状，MaaS 回来后再由
`openAIToGoogle` 翻成 `functionCall` / `thought`。离线用一条 Google 请求 →
`maas.send` → `openAIToGoogle` 的回路锁住（`test/unit/qwen-maas-native.test.js`），
Anthropic 回路同文件覆盖。**真机只做了一次 OpenAI 形状的图片请求**，Gemini 与
Anthropic 形状没有真机跑（见 LANDING 的「未核实」）。

## 额度三桶与每日积分保护（2026-12-30，P61 ⑧-a）

**三桶是推导，不是上游字段。** `/user/wallets` 只给三个总额与
`active_wallets.wallets[]`（`balance` + `valid_to`）。桶与到期时刻的对应关系按
`valid_to - now` 归类（口径与 thelazylancer/cpa-qwenwork 的 `quota.go` 一致）：
**≤36 小时 → daily、≤35 天 → 30d、其余 → longterm**，各取最早。实现
`src/qwenwork/wallet-buckets.js`（纯函数，时区固定 UTC+8）。

- 没有真实每日批次时 `dailyResetAt` 给「次日 00:00（Asia/Shanghai）」兜底；
  **`dailyWindowActive` 才是「有每日额度」的判据**（每天 0 点是约定，不是到账）。
- `credits.fetchWallets` 增加 `buckets` / `dailyResetAt` / `monthlyResetAt` /
  `longtermExpiresAt` / `dailyWindowActive`；坏读（余额未知）仍是 `null`，绝不补 0。
- 管理端 `/api/admin/qwenwork/credits` 的账号行原样透出这些字段，并加
  `dailyProtect: {enabled, switched, threshold}`。**不加顶层 `daily` 列**：
  2026-11-02「上游停发每日额度、界面别放一张恒 0 的卡」的定案仍然成立
  （`verify-qwen-daily-aggregate.js` 锁着它）。

**每日积分保护**（`src/qwenwork/protect.js`，默认关）：

| 项 | 本仓 | 社区（cpa-qwenwork） |
|---|---|---|
| 开关 | `DUMATE_QWENWORK_DAILY_PROTECT=1` | `daily_credit_protection`（默认 false） |
| 阈值 | `DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD`，**必须 > 0** | `daily_credit_reserve`（默认 1.0） |
| 判据 | daily ≤ 阈值 **且（longterm>0 或 `dailyWindowActive`）** | daily ≤ reserve 即拦 |
| 范围 | 该账号的**所有模型**（不豁免免费档） | 同左（她的实现没有模型维度） |
| 处置 | 剔出候选；全被剔时 429 + `Retry-After`（`rateLimitSource='gateway'`）；MaaS 链路回落应用链路 | 429 + Retry-After（最少 60s），到 `nextCSTDayStart` |
| 失败 | fail-open（余额读不到就放行） | 快照错误不拦 |

两处刻意偏离的理由（都写在 `protect.js` 文件头）：

1. **阈值必须显式设 > 0**。社区默认 1.0 意味着「只开开关」就按一个用户看不见的
   数字判定；本仓宁可多一步配置。
2. **必须有可保护的对象**。真机账号现状是 `daily=0 / monthly=777.87 / longterm=0`
   （2026-12-30），照抄社区口径会把整条通道永久封到次日**却什么也没保护**。
   `daily<=阈值` 只是在「有钱会被烧」时才有意义。

保护在 `index.send` 的选号前生效（`opts.probe` 跳过），MaaS 链路在 `maas.send`
发请求前检查、命中即回落应用链路（那边可能还有没被保护的号）。

## 逐轮账单归因（2026-12-30，P61 ⑧-b）

`data/qwenwork-credits.jsonl` 原本只有「相邻两次余额差值」一种口径，在并发/同账号
混流量时只能标 `concurrent`。MaaS 链路现在能拿到**精确到单轮**的账单：

```
GET https://qwenwork.cn/user/billings/sessions/{session_id}/turns/{turn_id}/details
Authorization: Bearer <账号 OAuth token>
User-Agent: QwenWork/<版本> (Windows; x64)   x-client-source: desktop   x-mule-language: zh-CN
→ { data: { transaction_amount: -0.0056, details: [{ amount: -0.0056, ... }] } }
```

- `session_id`：`POST /api/desktop-sessions` 里我们传的（响应回显）；换票时生成、
  与 T2 票一起缓存（默认 2 小时，过期前 5 分钟重换 → 新会话 id）。
- `turn_id`：本轮 chat 请求的 `x-mm-client-request-id`（我们自己生成）。dd-luka
  的实现里同一用户轮次内多次模型请求复用一个 id；本仓一个 HTTP 请求一个 id
  （与 aiboujiang 的 `fetchTurnCredit` 一致），账单粒度因此是「一次网关请求」。
- 判据：`404` / `details: []` / 正数 = 还没算完；**负数 = 实扣**（dd-luka 的
  `billing.ts` 与 aiboujiang 的 `fetchTurnCredit` 一致）。`0 + details 非空`
  记 0（确实没扣）。
- 轮询：2s / 5s / 10s 三次（≈10 秒）。一开始那几秒上游常常 404，不是错误。
- 落账：`source:'turn'`、`total=|transaction_amount|`、`transaction_amount` 原值
  （带符号、0.0001 精度）、`turn_id` / `session_id` / 账号；请求日志接口新增
  `qw_source` / `qw_turn_amount`，按 `req_id` 与埋点配对。
- 边界：免费档不查（上游不出账单行）；失败/超时静默（旁路观测）。
- **应用链路也能查**（2026-12-30，P62 ③ 真机核实，推翻 P61 的「未核实」）：
  `chat.buildBody` 自造的 `session_id` 与 `request_id` 同样被账单接口命中
  （一次应用链路 `qwen3.8-flash` 请求后查到 `transaction_amount=-0.0011`；
  随机 id 对照回 404）。接线见下一节。

## MaaS 池选号（2026-12-30，P62 ①，默认关）

`DUMATE_QWENWORK_MAAS_POOL=1` 时，MaaS 不再只用一个 `preferred` 账号，而是
与 `index.send` **共用同一套选号**（`filterCandidatesByKey` → 每日保护 →
`pickCandidate` → 成功 `noteSuccess` / 失败 `noteError` / `release`）：

- 补上 P61 登记缺口：Key 的 `account_allowlist`、池的冷却/熔断/会话粘性/FEFO
  在 MaaS 上都生效；
- 换票缓存按账号（本来如此），A/B 的票与 `session_id` 互不覆盖；
- **流式已吐帧不换号**（`e.sent` 语义，与 `index.runOnce` 一致）；
- 全部账号都只是「拿不到票」→ 回落应用链路（与单账号口径一致）；
- 最终失败封套抽成 `index.summarizeAccountErrors`，两个入口共用（429 的
  `Retry-After`/`rateLimitSource` 只有一处实现）。

**关闭（默认）时仍只读 `preferred()`、不碰 `findUsable`**；P68 起补两道只读闸门
（白名单与池可用性，不通过回落应用链路）与结果喂池，见下一节。显式给了账号
（单测/计费探针）时也不进池。

### 默认路径的白名单与池闸门（P68，2026-12-31）

P61 §7 登记的缺口：`DUMATE_QWENWORK_MAAS_POOL` 关闭时，MaaS 默认路径绕过 Key 的
`account_allowlist` 与池的冷却/熔断。P68 在换票前补两道**只读**闸门，通过后仍只打
`preferred` 一个号（不换号、不扩面）：

1. **白名单**：`hasAccountAllowlist(opts.key)` 时，`filterCandidatesByKey('qwenwork',
   [account], opts.key)` 为空 → 不换票、不发 MaaS，原样回落应用链路（同一 payload/opts）。
   显式 `opts.account` / `deps.account` 也受约束（不能拿被 Key 排除的号去换票）。
2. **池可用性**（仅非显式账号）：`channelPool.availability('qwenwork', [account],
   { model, key: opts.key }).usable` 为 false → 回落应用链路。只读判定（不 acquire、
   不 markPicked、不写粘性），判据与 `pickCandidate` 同源。

结果反馈池（与 `sendPooled` 同口径）：成功 → `noteSuccess` + 清 `lastError` 标记；
真实上游 HTTP 错误（`statusCode > 0`，非探针）→ `noteError` + 写 `lastError`；
换票失败 `NO_CRED` / 网络层（`statusCode` 为 0）/ `opts.probe` / 显式账号不喂池。

顺带对齐 `channel-pool.availability`：候选过滤补 `!credentialDead(a)`，与
`pickCandidate` / `pickRetryCandidate` 同一份（此前只剩「退场标记 + access 已过期」
的号时，`pickCandidate` 回 `null` 而 `availability` 仍说 `usable:true`）。

测试：`test/unit/p68-maas-default-allowlist-pool.test.js` 11 项（离线）；
`test/unit/qwen-maas-pool.test.js` 的「默认关」用例改为断言白名单生效并回落。
详见 `docs/LANDING-2026-12-31-P68.md`。

**真实上游多账号故障转移已真机验证**（2026-12-30 P63，1 次 `qwen3.8-flash`）：
临时数据目录放「故意失效凭证（账号 1）+ 真实账号（账号 2）」，经
`maas.send`（`MAAS=1` + `MAAS_POOL=1`）——账号 1 的 `POST /api/desktop-sessions`
真实回 **401**，池换到账号 2 换票 **201** 并拿到正文「收到」；`onAccount`
上报 **id=2**，逐轮账单行 `account_id=2`（-0.0017）。零积分复核：单独打
`mintOnce` 两个账号，bad=false / good=true（证明 401 属于账号 1，不是真实账号抖动）。

顺带修了两处：`post`/`postJson` 按 URL 协议选 http/https（本地桩可用，
生产默认仍是 https）；非流式额外保留整段原文，避免上游对 `stream:false`
回 SSE 时聚合失败（`qwenwork maas 200`）。

## 应用链路逐轮账单（2026-12-30，P62 ③，默认关）

`DUMATE_QWENWORK_TURN_BILLING_APP=1`（主开关仍须开）时，`index.runOnce`
每轮把 `buildBody` 生成的 `request_id` 当 `turn_id`、`pinnedSession` 当
`session_id`，结算时用 `turn-billing` 查明细并落账（`source:'turn'`）。

**它替代余额差值，不叠加**：同一 `req_id` 写两条账会让
`dailyUsage`/`todayUsage`（逐行求和）重复计数。未结算就如实不记、不估算。
默认关的理由：这是归因口径变更，且每请求多出最多 3 次只读 GET（异步、
不在响应路径上）。修复重试轮各自有不同 `turn_id`、同一 `session_id`，
逐轮明细能分开归属。

**真机补验（2026-12-30 P63，4 次 `qwen3.8-flash`）**：

| 场景 | 结果 |
|---|---|
| 应用链路**流式** | 22 帧 + `[DONE]`；`turn details` **-0.0017**、`source:'turn'`、`session_id`/`turn_id`/`account_id` 齐全 |
| 两轮同一 `session_id` | 两行账**同 session、不同 turn_id**，各 **-0.0024**，`account_id=2` |
| 多账号（账号 1 换票 401 → 账号 2） | 第一轮 `onAccount` 依次 [1, 2]，第二轮粘到 2；两行账都 `account_id=2` |
| 修复重试轮（离线，桩上游） | 真实 `runOnce` 跑 2 轮，同一 session、两个不同 turn_id 各落一行（每行 -0.0009），`sameSession=true` / `distinctTurns=true` |

**同批发现的边界（P64 已收口）**：应用链路 `runOnce` 原先只认
`envelopeStatus` 判错，**不判 `chat.post` 的 HTTP 状态码**——上游回
4xx/5xx 但响应体是空体/HTML/非信封 JSON 时会被聚合成「空回答成功」。
P63 真机用故意失效凭证复现（两次请求均 `ok:true`、空正文、无账单行），
离线桩四种形态复现（只有 `{"code":401}` 被正确判错）。

### 上游错误判据：先判 HTTP 状态码（P64，2026-12-31）

**两层判据，顺序固定**：先 `envelopeStatus(raw)`（认得 `{"code":...}` /
信封 `statusCodeValue` 时给出更具体的原因），再 `upstreamStatusError(res)`
（`src/qwenwork/index.js`）——**非 2xx 一律按上游错误抛**，带 `statusCode`
交给 `respondDirectError` 的既有协议封套（401 → auth_error、429 → rate_limit、
5xx → upstream_error）。

- **非流式**：`chat.post` 返回的 `res.status` 直接判，空体 / HTML / `{"success":false}`
  都抛错，不再聚合成空回答。
- **流式**：`chat.postStream` 对非 2xx **不回调任何帧、不补 `[DONE]`**，只回
  `{status, headers, raw}`；`runOnce` 在补发 `[DONE]` 之前判错。所以 OpenAI
  路径还来得及回 4xx（头尚未发出），翻译器路径至少能收到真实错误而不是空流。
- **信封体判错行为不变**：`{"code":401}` 这类仍是 `envelopeStatus` 先命中，
  状态码与原因逐字不变（`test/unit/qwen-upstream-status.test.js` 锁住）。
- 2xx 正常路径（账单接线、修复重试、MaaS 池选号、`[DONE]` 收尾）零改动。

## PAT 登录：免浏览器的第二条登录路径（P66 ①，2026-12-31）

device flow 要求本机能开浏览器完成授权；PAT（个人访问令牌）只要一段字符串，
适合无人值守部署、CI、以及「浏览器登录环境被风控」的场景。

**端点与字段（核实来源：社区源码，本仓未真机）**
`VVVVVVVILK/QwenWork2API` 的 `internal/protocol/auth.go` →
`ExchangePersonalAccessToken`：

```
POST {gateway}/api/v1/jobToken/exchange
Content-Type: application/json
{"personal_token": "<PAT>"}
→ 200 { token | access_token, refresh_token, user_id, expires_in[, expires_at,
        refresh_token_expires_at] }        （可能包一层 data 信封）
```

实现（`src/qwenwork/login.js` 的 `exchangePat`）：

- 请求头复用本仓**已被真机验证过**的登录头组合（`cosy-sign.clientHeaders()`
  的 `X-QwenWork-*` 六件套 + `User-Agent` + `Login-Version` + `X-Request-Id`）。
  参考实现用的是同一套身份头；真机若回 400/403，第一嫌疑就是这套头对不上。
- 响应：`token` / `access_token` / `device_token` 三选一；到期时间按
  **JWT `exp` → `expires_at` → `expires_in`（秒）** 的顺序取。
- **`refresh_token` 是必需的**：`authStore.findUsable` 要求 access+refresh 双全，
  缺了它落盘就是一个永远选不中的废号——所以缺字段直接报错、**不落盘**。
- 落盘复用 `login.finish`（拉 `account-context` 补昵称/套餐、问 `identities`
  补手机号、`authStore.upsert`），与 device flow 是**同一份**登录后处理；
  账号记录多一个 `loginMethod: 'pat'` 字段（排障/界面能回答「怎么进来的」）。
- **PAT 等同密码**：只在请求体里出现，不进 URL、不进日志；所有错误文案都过
  `redact()` 把 PAT 替换成 `***`（错误会被 `logbuffer` 收走）。

管理端：`POST /api/admin/qwenwork/accounts/pat`（body `{personal_token}`），
成功写审计 `qwenwork_login_pat`；账号页「添加账号」弹窗第一步里有一个
「用 PAT 登录」入口。

**未核实清单（需 owner 提供一枚真实 PAT 才能收口）**：端点是否仍在此路径、
是否需要另一套 `X-QwenWork-*` 值、响应字段名、PAT 自身的有效期与权限范围。
离线覆盖：`test/unit/qwen-pat-login.test.js` 10 项（请求形状、字段别名/信封、
缺 refresh、401/网络/坏 JSON、PAT 不泄漏、2xx 判定）。

## 确定性会话 UUID：多轮共享上游 Prompt Cache（P66 ②，2026-12-31，默认关）

**问题**：客户端不给 `session_id` 时，`index.runOnce` 每轮
`crypto.randomUUID()`。无状态客户端（Codex / Claude Code 每轮重发全历史）
在协议眼里永远是「新会话」——Prompt Cache 一次也吃不到，每轮全量重算 prefill。

**做法**（`src/qwenwork/session-uuid.js`，核实来源：QwenWork2API 的
`NormalizeDesktopSessionUUID`、cpa-qwenwork 的 `normalizeAccountSessionUUID`）：

- 种子 = **轮次间不变的部分**：复用选号粘性键的同一份推导
  （`channel-pool.sessionKeyPartsOf` 的 `prevKey || key`，即 system 全文 +
  首条 user 截 2048）。**不取 assistant/最新消息**——否则第 2 轮 id 必变，
  最该复用缓存的那一轮反而复用了 0。
- `sha256("dumate2api-qwenwork:" + 账号 id + ":" + 种子)` 取前 16 字节，
  按 RFC-4122 置版本位/变体位 → 标准 v4 形状 UUID。
- **账号折进种子**：切号后不复用另一个账号的会话（上游会话与缓存都按账号）。
- 优先级：`payload.session_id`（客户端显式）→ 开关打开时的确定性 id →
  空串（调用方回落随机 `crypto.randomUUID()`）。
- `request_id` **仍每轮新生成**（单次请求标识，复用可能被上游当幂等重试合并）。

开关 `DUMATE_QWENWORK_STABLE_SESSION`，**默认关**；现读 env。关闭时
`sessionIdFor` 返回空串，`index.runOnce` 一行代码走原路，行为逐字不变。

**未核实**：应用链路的 `session_id` 是否真的驱动上游 Prompt Cache（社区实现
是在 **MaaS 桌面会话**（`/api/desktop-sessions`）上验证的，与本仓的应用链路
SSE 端点不是一回事）。已知应用链路的 `session_id` 会被账单接口命中（P63），
所以「稳定 id ⇒ 账单可归属」是确定的；「稳定 id ⇒ 缓存命中率提升」只有
社区证据，**未有本仓真机量化**（要量化得跑成对的同前缀请求对比
`prompt_tokens` 缓存字段，属计费请求，留给 owner 决定）。

## 账号 × 模型矩阵、403 熔断与模型降级链（P66 ③，2026-12-31）

### 已经有的（本轮未改判据，只补视图与自愈）

| 能力 | 位置 | 状态 |
|---|---|---|
| 403「模型不可用」→ **（账号,模型）级负缓存**（6h 起、命中翻倍、24h 封顶） | `upstream-errors.classify`（403 + `MODEL_TEXT` → `kind:'model'`）→ `pool.applyModelBlock` | 已有，已验（本轮把内联正则抽成 `isModelUnavailable(status,message)`，三处判据同一份） |
| 选号按模型过滤 | `channel-pool.pickCandidate` 的 `opts.model` → `pool.pick` | 已有 |
| 未命中时的归因 | `channel-pool.availability` 的 `model_cooling:<model>` → `qwenwork/cooldown.attributeNoAccount`（429 可重试） | 已有 |
| 裸 403 的熔断（连续 3 次才开）、401 防误杀、限流 10605 → 模型级排队 | `pool.applyBreakerFailure` / `applySessionDead` / `classify` 的 isThrottle 分支 | 已有，本轮补测试锁定 |

### 本轮补的三件缺口

1. **成功自愈该格**（`channelPool.noteModelSuccess`）：`pool.noteSuccess`
   刻意不碰 `model_cooldowns`（别的模型的成功不该抹掉本模型的冷却），于是
   403 负缓存只能等 TTL——中间即使权限已放开，这个号在这个模型上也永远轮不到。
   社区实现（finaldemo `lib/affinity.mjs`）的规则是「任何一次成功清除该格」，
   本轮在 `index.sendWithModel` 的成功分支显式调 `noteModelSuccess(通道, 账号, 模型)`，
   **只清本账号本模型一格**，无记录时是 no-op（不产生写盘）。
2. **矩阵可读**（`channelPool.modelMatrix` + `/api/admin/qwenwork/status`
   的 `modelMatrix` + 账号页「模型可用矩阵」只读卡片）：读的是池里**当前生效**
   的 `model_cooldowns`（不新建表、不新增状态）。每行带
   `kind`：`permission`（403 模型文案，「换号/换模型才有救」）/
   `throttle`（429 的 scope=model，「稍后重试同一模型」）/ `blocked`（其余
   模型级占用）。为此 `model_cooldowns` 每格新增 `kind: 'block'|'soft'` 并落盘
   （旧文件没有该字段 → 空串，矩阵按文案回判，不把「不知道」写成某种原因）。
3. **模型降级链**（`src/qwenwork/degrade.js` + `index.send` 外包一层）：
   开关 `DUMATE_QWENWORK_MODEL_DEGRADE`（**默认关**）+ 链
   `DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN`（`"pro:flash,flash:lite"` 或 JSON 对象）。
   **触发条件三条缺一不可**：① 开关开且链非空；② 该请求的**全部**候选账号都
   栽在「这个模型不可用」（`index.summarizeAccountErrors` 逐条打
   `modelUnavailable`；`cooldown.attributeNoAccount` 在「全部只因模型级冷却
   被挡」时也打标，于是矩阵已经全挡的场景不必再撞上游）；③ **一帧都没写进
   下游**（`degrade.eligible` 的 `!sent`——否则客户端会看到两个模型的两段话）。
   - 402 额度类**不算**模型不可用：换模型不该绕过额度语义。
   - 链最多 5 环、深度优先展开、去重防环、跳过管理端已禁用的模型；
     别名经 `chat.resolveModelKey` 归一（配置可按上游键写）。
   - **最坏请求数** = 链长 × min(候选账号数, `MAX_ATTEMPTS`=3)。只有显式打开
     开关时才会发生，且触发前提是「确定性拒绝」（权限类），不是网络抖动。
   - 降级事实：`console.warn` 一行 + `opts.onModelDegraded` 回调 →
     `server.js` 写 `X-QwenWork-Degraded`（头已发出时退化为 SSE 注释帧）。
     `mapped_model` 埋点自然是最终模型。
   - **探针（`opts.probe`，计费自检）永不降级**：它回答的是「这个模型多少钱」。
   - **MaaS 链路不参与判据**：`maas.js` 的失败明细不带 `modelUnavailable`，
     所以 MaaS 上游的 403 不会触发降级（两条上游的模型语义不同，不混判）。
   - 关闭时 `send` 直通 `sendWithModel`，行为与改动前逐字一致。

离线覆盖：`test/unit/qwen-model-matrix.test.js` 8 项（格只罚账号不动；
成功自愈且不误伤其它模型；矩阵分类/剩余时长/空态/坏候选；裸 403 连续才熔断；
归因打标；`kind` 落盘往返 + 坏文件不抛）与
`test/unit/qwen-model-degrade.test.js` 18 项（配置归一/链展开/防环/上限/
别名/禁用跳过/资格判据/env；端到端非流式与流式「403 → 换成 flash」、
失败轮一帧不下发、链全失败只各试一次、关闭时只打一次上游）。
