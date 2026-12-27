# P6 批：协议面一致性收口（9084 协议补齐 + 错误封套/可观测性）设计稿

> 日期：2026-12-25 · 工作树：`.worktrees/feat-p6-protocol-parity-20261225`（分支 `feat/p6-protocol-parity-20261225`）
> 基线：`develop` @ `a504fa1`（P2–P5 链已本地快进合入；未 push、未发版）
> 约束：只本地提交；不改版本号 / CI / 依赖；不触碰 WorkBuddy #67 凭据、wb2api、claude-remote/glados、magpie 配置、aiControl 仓库。

## 背景

P5 批（Gemini 鉴权 / Google embeddings / 9084 Anthropic 错误封套）落地后，`docs/BACKLOG.md` 里剩下的离线可做项集中在 9084 遗留入口的协议面与两进程的错误封套一致性：

| # | 缺口（代码证据） | 影响 | 离线验证 |
|---|---|---|---|
| A | 9084 `GET /v1/models` 恒回 OpenAI 形状；没有 `GET /v1/models/{id}` | Claude 客户端把 base_url 指到 9084 时，P5 已经把 `/v1/models` 错误封套切到 Anthropic，但成功响应仍是 OpenAI 形状，且单模型检索 404 | 纯函数单测 + spawn 9084 HTTP |
| B | 9084 没有 Anthropic `/v1/messages/count_tokens`（9080 已有，本地估算零计费） | Claude Code / Anthropic SDK 的 count_tokens 直接 404 | 与 9080 同一纯函数公式 + spawn 9084 HTTP |
| C | 9084 没有 Google `GET /v1beta/models`、`GET /v1beta/models/{name}`、`:countTokens`；`:generateContent` 路径 `decodeURIComponent` 未包 try（坏百分号编码会 500） | Gemini SDK / Gemini CLI 在 9084 上列模型 / 估 token 直接 404，坏编码打成 500 | 纯函数 + spawn 9084 HTTP |
| D | 9080 的 413（body too large）与 502（upstream too large）统一回 OpenAI 形状，不按协议区分；9084 的 Google 路径 413 也是 OpenAI 形状、上游失败状态恒 `UNAVAILABLE`；9084 Google 路径 404 也不是 Google 形状 | Anthropic/Google 客户端拿到错误封套形状不一致（413/502/429 分类信息丢失） | spawn 9080 + 9084 HTTP，`DUMATE_MAX_BODY_MB=1` 触发 413；handler 桩测上游失败映射 |
| E | 9084 的请求日志：Google 流式请求 `stream` 恒 false（`googleReq.stream` 未落）；401/403/429/404 失败请求完全不进 `requests.jsonl`；`readBody` 缺 error/aborted 收尾（客户端中断时 handler 悬挂） | 管理端看不到失败请求与 Google 流式标记；客户端中断可挂住请求 | 直接调 handler + 读 `requests.jsonl`；EventEmitter 伪 req 测 `readBody` |

## 设计决策

### A. 抽共享 Anthropic Models 纯函数 `src/anthropic-models.js`
- 从 `src/server.js` 抽出 `toAnthropicModel(m)`、`sliceAnthropicModels(req, rows)`、`isAnthropicModelsRequest(req)`、`anthropicModelErrorBody(status, message)`（逐字段与 9080 P4 现有实现一致：`limit` 默认 20/上限 1000、`after_id`/`before_id` 找不到回 400、`has_more` 正向/反向口径）。
- 9080 改为 require 该模块；9084 复用同一份，行数据来自 `modelmap.load().cloud_upstream`（`{id, name:id, created, owned_by}`）。
- 9084 增加 `GET /v1/models/{id}`：不带 `anthropic-version` 回 OpenAI 单模型（`{id, object:'model', created, owned_by}`；404 用 OpenAI 形状）；带 `anthropic-version` 回 `toAnthropicModel`（404 用 `anthropicModelErrorBody(404, 'model: <id>')`）。坏百分号编码 400（两种形状各自对应）。
- **不改变** 9084 OpenAI 形状的 `/v1/models` 输出（无 anthropic-version 时逐字段不变）。

### B. 抽共享 Anthropic token 估算 `src/anthropic-count.js`
- 把 `server.js` 的 `estimateTokens` 与 `handleAnthropicCountTokens` 里的累加公式抽成 `estimateAnthropicTokens(body)`（公式逐字保留：system 按 `estimateTokens`、每条 message +4、tools 的 description + input_schema JSON）。
- 9080 的 `handleAnthropicCountTokens` 改为调用它；9084 新增路由 `/v1/messages/count_tokens`、`/messages/count_tokens`、`/api/v1/messages/count_tokens`（POST），响应形状与 9080 相同 `{type:'count_tokens_result', input_tokens}`；坏 JSON 400 Anthropic 封套、413 Anthropic 封套；零上游调用。

### C. 9084 Google 协议面补齐
- `src/google.js` 导出 `toGoogleModel(m)`（从 `server.js` 抽出，字段逐字一致：`name`、`displayName`、`supportedGenerationMethods`、`owned_by`、`model_call_name`），9080/9084 同一份。
- 9084 路由：
  - `GET /v1beta/models` → `{ models: rows.map(toGoogleModel) }`
  - `GET /v1beta/models/{name}` → 单模型对象；找不到 404 Google 封套 `{error:{code:404,message,status:'NOT_FOUND'}}`
  - `POST /v1beta/models/{model}:countTokens` → 本地 `estimateGoogleTokens(body)` 回 `{totalTokens}`；允许空 body（与 9080 一致，`parseJsonBody(..., {allowEmpty:true})`）
  - 路径解码统一 `decodeModelPath`（try/catch），坏百分号编码 400 Google 封套 `INVALID_ARGUMENT`，覆盖 generateContent / countTokens / retrieve。
- 模型清单来自 `cloud_upstream` 同一份；不列 `bge-m3`（9084 无 workbuddy 通道）。

### D. 错误封套/状态码一致性（413 / 502 / 上游失败 / Google 404）
- 新增 `src/protocol-error.js`：
  - `googleErrorStatus(status)`：`400 INVALID_ARGUMENT / 401 UNAUTHENTICATED / 403 PERMISSION_DENIED / 404 NOT_FOUND / 413 INVALID_ARGUMENT / 429 RESOURCE_EXHAUSTED / 503 UNAVAILABLE / 5xx→UNAVAILABLE / 其它 UNKNOWN`。
  - `googleErrorBody(status, message)` → `{error:{code,message,status}}`（message 截 500，与 9080 现有 `sendGoogleError` 一致）。
  - `isGooglePath(url)`：`/^\/v1beta(?:\/|$)/`。
- 9080：`sendBodyTooLarge(res, req, path)` 与 `sendUpstreamTooLarge(res, req, path)` 按协议：
  - Anthropic 路径 → `{type:'error',error:{type:anthErrorType(413|502,msg),message}}`；
  - Google 路径 → `googleErrorBody(413|502,msg)`；
  - 其它（OpenAI）→ 原 `{error:{message,type:'invalid_request_error'|'api_error'}}` 逐字段不变。
  - 只给 Anthropic / Google handler 的调用点传 `(req, path)`；媒体/OpenAI/Responses 调用点保持原调用。Google 上游失败的状态用 `googleErrorStatus(status)` 映射（不再恒 `UNAVAILABLE`）；Google 404 用 `googleErrorBody(404, ...)`。
  - **不动** 鉴权失败（401/403/429）在 Google 路径的既有 OpenAI 形状（P5 测试锁住）。
- 9084：`sendBodyTooLarge(res, req, url)` 增加 Google 分支；`handleGoogleGenerate` 失败体用 `googleErrorBody(r.status, r.error)`；未知 Google 路径 404 用 Google 封套；OpenAI/Anthropic 既有形状不变（P5 测试锁住）。

### E. 9084 可观测性与读取健壮性
- `handleGoogleGenerate`：在 `describeRequest` 前设 `googleReq.stream = isStream`（与 9080 一致），日志 `stream` 标记正确。
- `readBody`：`end` / `error` / `aborted` 三路统一 resolve（与 9080 同口径），避免客户端中途断开时 handler 悬挂；导出 `readBody` 供单测。
- 失败请求落日志：server 入口记录 `startedAt`；鉴权失败（401/403/429）、404、兜底 500 在返回前调用 `logRequest`（`req._logPath = url`，`error` 字段记原因/状态），`res._logged` 防重复；查询串不落盘（`url` 已去 `?`）。

## 测试矩阵（全部新增/修改单测，先红后绿）

- `test/unit/anthropic-models.test.js`（既有 9080 回归）+ 新增 `test/unit/web-gateway-models.test.js`（共享纯函数 + spawn 9084：OpenAI/Anthropic 形状、分页、单模型、404、坏编码）。
- `test/unit/anthropic-count.test.js` + `web-gateway-count-tokens.test.js`（spawn 9084 三条路径、400/413、零上游）。
- `test/unit/web-gateway-google-protocol.test.js`（spawn 9084：清单 / 单模型 / :countTokens / 坏编码 400 / 404）。
- `test/unit/error-envelope-transport.test.js`（spawn 9080/9084，`DUMATE_MAX_BODY_MB=1` 触发 413 按协议形状；`googleErrorStatus` 映射；9084 Google 上游失败映射）。
- `test/unit/web-gateway-observability.test.js`（spawn 9084 读 `requests.jsonl` 验证 401/404 落盘；直调 `handleGoogleGenerate` 验 `stream:true`；`readBody` error/aborted 收尾）。
- 全量：`node test/run-all.js`（unit + top + 67 verify）、`node test/verify-release-hygiene.js`。

## 明确不做

- 不 push、不开 PR、不发版、不打 tag、不改版本号/CI/依赖、不改远端 issue。
- 不做 P2-6 交互窗口节流、能力扩展池、Responses `type:'custom'` 工具定义（缺 Codex 真实证据）。
- 不改 9080/9084 的 OpenAI/Anthropic 既有成功响应形状与锁住的 Google 鉴权错误形状（P5 回归断言保持绿）。
- 不改 `web/` 前端，不动 `web-pool.js`、三套 SSE 状态机、SSE 翻译层。
- 不触碰受保护对象（WorkBuddy #67 凭据、wb2api、claude-remote/glados、magpie 配置、aiControl 仓库）。
