# P7 批：网关边界加固与 9084 行为同口径设计稿

> 日期：2026-12-25 · 工作树：`.worktrees/feat-p7-gateway-hardening-20261225`（分支 `feat/p7-gateway-hardening-20261225`）
> 基线：`develop` @ `24aa2d8`（P6 批落地后；未 push、未发版）
> 约束：只本地提交；不改版本号 / CI / 依赖；不触碰 WorkBuddy #67 凭据、wb2api(7863)、claude-remote(5700)/glados、magpie 配置、aiControl 仓库。

## 背景

P6 批把 9084 的 Anthropic/Google 协议面补齐并把 413/502/Google 上游失败切到协议封套。只读盘点后，下一批离线可闭环、不需要用户拍板/真机授权的缺口集中在**网关自身错误面、入站边界、上限配置、流式写入与 9084 的 Key 约束**：

| # | 缺口（代码证据） | 影响 | 离线验证 |
|---|---|---|---|
| A | 9080 鉴权失败（401/403/429）、全站暂停 503、未知 404、重复 `/v1` 404 与兜底 500 只 `req._logPath = url` 不调用 `logRequest`（P6-E 只补了 9084） | 管理端看不到 9080 的失败请求与原因；与 9084 行为不一致 | spawn 9080 读 `requests.jsonl` |
| B | `src/inbound-json.js` 的 `parseJsonBody` 接受 `null` / 数组 / 字符串 / 数字；handler 直接解引用 `.model` 等抛 TypeError → 外层 `fail` 回 500。协议核心字段类型错误同样 500（如 Anthropic `messages:5` / `system:5`、Google `contents:5` / `tools:5`、count_tokens） | 客户端错误输入变 500，Anthropic/Google 拿到 OpenAI 兜底形状或误导为网关故障 | 纯函数 + spawn 9080/9084 HTTP |
| C | 9084 自写 `MAX_BODY_BYTES = Math.max(1, parseInt(env || '32')) * MB`：非法值（如 `abc`）得 NaN → `size > NaN` 恒 false → 上限失效；无 5s 排空、413 无 `Connection: close`。9080 `MAX_UPSTREAM_BYTES` 同款 NaN；`budget.js` 的 FLOOR/CEIL、`UPSTREAM_TIMEOUT_MS`、`DUMATE_LAG_WARN_MS` 也未校验非法 env | 一次手滑的环境变量让安全上限/超时静默失效或行为异常 | 纯函数 + 重载模块 + spawn 9084 HTTP |
| D | 9080 `sendGatewayError` 与 9084 `sendProtocolError` 只有 Anthropic/OpenAI 分支：Google 路径的 500 兜底 / 全站暂停 503 回 OpenAI 形状，而 404/413/502/上游失败已是 Google 形状；9084 未接 `traeRuntime.Load().gatewayPaused` 全站暂停闸门 | Gemini SDK 在 5xx/503 上拿不到 `{error:{code,message,status}}`；管理端暂停在 9084 不生效 | 纯函数 + spawn 9080/9084（写临时 `traework-runtime.json`） |
| E | 9084 `streamOpenAI` / `translateStreamToAnthropic` / `handleGoogleGenerate` 流式分支直接 `res.writeHead/write/end` 无 `writableEnded/destroyed` 守卫；9080 的 `google.js` `translateStreamToGoogle` 同样直接写 | 客户端中途断开后上游才返回时可能写已结束/已销毁的 res（`ERR_STREAM_WRITE_AFTER_END` 一类未捕获异常，与 CLAUDE.md 踩过的崩溃同级） | 直调 handler + 伪已销毁 res；翻译器纯测 |
| F | 9084 鉴权段调用 `keysvc.validate(key, ip, null)`：`channel` 绑定、`model_allowlist`、`region` 三条规则全跳过；`cloudModelRows()` 不按 key 过滤 | 绑到别的通道/别的模型的登记 key 可绕过 9084 白名单消耗搭子额度；清单会列出被禁模型 | spawn 9084 + `keys.json` 多类受限 key |

## 设计决策

### A. 9080 失败请求落日志（`src/server.js`）

- 在 HTTP 入口（计算 `url` 之后）加局部 `logReject(status, error)`，与 9084 P6-E 同形：`req._logPath = url`（已去 query，`?key=` 不落盘）→ `logRequest(req, res, startedAt, { model:'', stream:false, messages:0 }, status, null, { error })`，整段 try/catch 自吞。
- 落点：全站暂停 503（`error: 'service_paused'`）、配额 429（`quota_exceeded`）、鉴权 401/403（`verdict.reason`）、重复 `/v1` 404（`duplicated_v1_prefix`）、普通/Google 404（`not_found`）、`fail()` 兜底 500（`internal_error`，仅在 `!res.headersSent` 时记，避免流式已写后重复/误导）。
- `res._logged` 已由 `logRequest` 守卫，正常处理路径不会重复；handler 内已有日志的失败不重复记。
- 不记请求体、不记 query 值；不加新字段。

### B. 入站 JSON 顶层与协议字段类型校验

- `src/inbound-json.js`：`JSON.parse` 成功后要求顶层是**非 null、非数组的对象**（`value && typeof value === 'object' && !Array.isArray(value)`）；否则返回 `{ err: 'top-level JSON value must be an object', sample: s.slice(0, 48) }`。`invalidJsonMessage` 自动带出原因；空 body / allowEmpty 语义、BOM、截断回显逐字不变。
- 新增纯模块 `src/inbound-shape.js`（9080/9084 共用）：
  - `validateAnthropicBody(body)` → 错误串或 `null`：`messages` 若给出必须为数组且元素为对象；`tools` 若给出必须为数组；`system` 若给出必须是字符串或数组（元素为字符串/对象），否则 400 而不是在翻译层 `.map` / `for..of` 抛 500。
  - `validateOpenAIBody(body)`：`messages` 若给出必须为数组；`tools` 若给出必须为数组。
  - `validateResponsesBody(body)`：`input` 若给出必须是字符串或数组；`tools` 若给出必须为数组。
  - `validateGoogleBody(body, { countTokens = false })`：`contents` 若给出必须是数组，元素为对象，元素 `parts` 若给出必须是数组；`systemInstruction` 若给出必须是对象或数组；`tools` 若给出必须是数组且元素为对象，`functionDeclarations` 若给出必须是数组；`generationConfig` 若给出必须是对象。countTokens 复用同一判据（不校验模型路径）。
- 接线：9080/9084 的 chat / responses / messages / count_tokens / Google generate+countTokens 在 `parseJsonBody` 之后、任何翻译/估算之前调用对应校验；错误按协议封套回 400：OpenAI `{error:{message,type:'invalid_request_error'}}`；Anthropic `{type:'error',error:{type:'invalid_request_error',message}}`；Google `googleErrorBody(400, message)`（9084 用 `sendGoogleError`）。
- 不改翻译层成功路径与合法请求形状；不新增依赖。

### C. 尺寸上限与数值配置校验（`src/env-num.js` + `src/body-limit.js` + budget/server/web-gateway）

- 新增 `src/env-num.js`：
  - `intEnv(name, def, { min = -Infinity, max = Infinity } = {})`：未设/空串/非十进制整数/非有限/越界 → 返回 `def`；否则返回整数。**非法值绝不退化成 0 / NaN / 无限**。
- `src/body-limit.js`：
  - `maxBodyBytes()` 改用 `intEnv('DUMATE_MAX_BODY_MB', 32, { min: 1 })`（保持既有测试：`abc` → 32MB、`8` → 8MB）。
  - 新增 `maxUpstreamBytes()`：`intEnv('DUMATE_MAX_UPSTREAM_MB', 64, { min: 1 }) * MB`；`server.js` 的 `MAX_UPSTREAM_BYTES` 改为调用它（非法值回落 64MB 而不是 NaN 取消上限）。
- `src/budget.js`：搭子 `FLOOR` / `CEIL` 改用 `intEnv('DUMATE_MIN_MAX_TOKENS', 65536, { min: 0 })` / `intEnv('DUMATE_MAX_MAX_TOKENS', 131072, { min: 0 })`（`0` 语义保留：0 = 关闭下限/上限）；非法值回落默认，不再出现 NaN 让钳制整段失效。
- `src/server.js`：`UPSTREAM_TIMEOUT_MS` 用 `intEnv('DUMATE_UPSTREAM_TIMEOUT_MS', 600000, { min: 1 })`；`DUMATE_LAG_WARN_MS` 用 `intEnv('DUMATE_LAG_WARN_MS', 2000, { min: 1 })`。
- 9084 复用 `src/body-limit.js`：删除本地 `MAX_BODY_BYTES` 与 `readBody` 实现，改为 `const bodyLimit = require('./body-limit'); const MAX_BODY_BYTES = bodyLimit.maxBodyBytes(); function readBody(req){ return bodyLimit.readBody(req,{ maxBytes: MAX_BODY_BYTES }); }`（保持 `_rawBody` / `_bodyTooLarge` / end/error/aborted 语义；新增超限 5s 排空与 `DUMATE_BODY_DRAIN_MS` 支持）；`sendBodyTooLarge` 的 413 增加 `Connection: close`（`sendJSON` 增加第 4 个 extraHeaders 参数，与 9080 同形）。

### D. 网关自身 5xx/503 的 Google 封套 + 9084 全站暂停闸门

- `src/protocol-error.js` 新增 `gatewayErrorBody(req, url, status, opts = {})`：
  - Anthropic 路径（`wantsAnthropicErrorShape`）→ `{type:'error', error:{type: anthErrorType(status, message), message, ...code/extra}}`；
  - Google 路径（`isGooglePath(url)`）且状态**不是** 401/403/429（P5 锁定的鉴权形状保持 OpenAI 不动）→ `googleErrorBody(status, message)`；
  - 其余 → 现 OpenAI 形状 `{error:{message, type: oaiType, ...code/extra}}`（oaiType 缺省规则不变）。
  - 9080 `sendGatewayError` 与 9084 `sendProtocolError` 改为调用该函数，返回体逐字段与现逻辑一致；鉴权 401/403/429 在 Google 路径的形状不变。
- 9084 接入全站暂停：在 `/health` / `/ping` 早返回之后、鉴权之前加 `if (traeRuntime.Load().gatewayPaused) { logReject(503,'service_paused'); return sendProtocolError(...,503,{message:'服务已暂停（管理端 → 运行时开关解除）', code:'service_paused'}); }`；判据与 9080 同源（`src/trae-runtime.js` 读 `DUMATE_ADMIN_DATA/traework-runtime.json`）。

### E. 流式写入健壮性

- 新增纯模块 `src/sse-write.js`（零依赖）：
  - `safeWriteHead(res, status, headers)`：`res.headersSent || res.writableEnded || res.destroyed` 时跳过并返回 false；`try/catch` 包住 `writeHead`。
  - `safeWrite(res, chunk)`：`res.writableEnded || res.destroyed` 时返回 false；`try/catch` 包住 `res.write`。
  - `safeEnd(res)`：已结束/已销毁不写；`try/catch`。
- 9084 三处流式输出（`streamOpenAI`、`translateStreamToAnthropic`、`handleGoogleGenerate` 的 `isStream` 分支）改用上述守卫；`sendJSON` 的 `writeHead/end` 也走守卫（真响应行为不变，假 res 缺字段视为可写）。
- 9080 `src/google.js` 的 `translateStreamToGoogle`：`res.writeHead` / `send()` / 结尾 `res.end()` 同样走 `sse-write` 守卫；`onDone` 仍只调一次（`finished` 语义不变）。
- 不加背压队列（现有上游均为拉模式/伪流，改背压要动三套 SSE 状态机，超出本批边界）；本批只保证「客户端断开/已结束时不抛、不崩、埋点照常收尾」。

### F. 9084 Key 约束同口径（鉴权 + 模型发现）

- 9084 鉴权段与 9080 同口径接入 `keysvc.validate(key, ip, model, reqChannel)`：
  - 仅当 key 配了 `model_allowlist` 且请求模型可提取时预读 body（缓存到 `req._rawBody`，handler 的 `readBody` 直接复用，不二次消费流）；Google 路径模型取自 URL（`/^\/v1beta\/models\/([^:?]+):/`，解码失败置 null 交给路由回 400）。
  - 9084 只服务搭子通道：POST 模型端点（chat / messages / count_tokens / Google generate|streamGenerate|countTokens）的 `reqChannel = 'dumate'`；GET 只读清单/检索 `reqChannel = ''`（与 9080 GET /v1/models 同口径，由清单过滤表达约束）。
  - 模型白名单按原始模型名匹配；若未命中但 `modelmap.toCloudModel(model)` 命中，按云端名通过（9084 的模型名空间是云端名）。`keys.validate` 仍只调用一次（不重复计数）。
  - `cloudModelRows(apiKey)` 输出侧与 9080 `buildModelRows` 的 key 过滤同口径：`channel` 绑定存在且 `!== 'dumate'` → 空；`model_allowlist` → `keysvc.modelMatches`（另允许精确别名经 `toCloudModel` 映射到该 id）；`region === 'intl'` → 空（搭子纯国内）。清单 / 单模型检索 / Google 清单 / Google 单条检索共用这一份过滤，被禁单取回 404（不泄露存在性）。
- 不改 env 合成 key 行为；不改 9080 的模型发现；不新增 key 字段。

## 测试矩阵（全部新增/修改单测，先红后绿）

- `test/unit/server-failure-logging.test.js`（A）：纯模块/spawn 9080；401/403/404/duplicated-v1/暂停 503 落 `requests.jsonl`（path 去 query、error 原因、query 密钥不落盘、不重复行）。
- `test/unit/inbound-json-guard.test.js`（B 模块级追加）+ `test/unit/inbound-shape.test.js`（B 纯函数 + spawn 9080/9084：`null`/数组/字符串、Anthropic `messages:5`、Google `contents:5` / `tools:5` → 400 各协议形状；合法 BOM/空对象不 400）。
- `test/unit/body-limit.test.js`（C 追加 maxUpstreamBytes/非法 env）+ `test/unit/env-num.test.js`（C 纯函数 + budget 重载）+ 9084 HTTP（C：`DUMATE_MAX_BODY_MB=0` 不再按 1MB 截断、413 `Connection: close`、源码不再自写 parseInt/readBody）。
- `test/unit/gateway-error-envelope.test.js`（D）：`gatewayErrorBody` 四协议 × 401/403/429/500/503 矩阵；spawn 9080/9084 写 `traework-runtime.json` `gatewayPaused:true` → 503 各协议形状、/health 仍 200、日志有 503 service_paused；9084/9080 Google 鉴权 401 仍 OpenAI 形状。
- `test/unit/stream-write-safe.test.js`（E）：`sse-write` 纯函数（已结束/已销毁/抛错不抛返回 false）；直调 9084 `handleGoogleGenerate`/`handleAnthropicMessages` 与 `translateStreamToGoogle` 对已销毁 res 不抛且收尾回调/埋点仍发生。
- `test/unit/web-gateway-key-constraints.test.js`（F）：spawn 9084 多把受限 key；channel / allowlist / region 拒绝 403 各协议形状、白名单内放行（非 403）、清单/单取过滤同口径（被禁 404）、env 无约束 key 仍见全量 7 条。
- 全量：`node test/run-all.js`、`node test/verify-release-hygiene.js`。

## 明确不做

- 不 push / 不开 PR / 不发版 / 不打 tag / 不改版本号 / 不改 CI / 不改依赖 / 不改远端 issue。
- 不做 P2-6 交互窗口节流、能力扩展池、Responses `type:'custom'`、9084 SSE 增量流式、流式背压队列。
- 不改 `web/` 前端、`web-pool.js`、三套 SSE 状态机、SSE 翻译层的增量逻辑；不动 9080/9084 合法请求的成功响应形状与 P5 锁定的 Google 鉴权错误形状。
- 不触碰受保护对象（WorkBuddy #67 凭据、wb2api、claude-remote/glados、magpie 配置、aiControl 仓库）。
