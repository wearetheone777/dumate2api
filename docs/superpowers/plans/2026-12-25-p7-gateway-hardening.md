# P7 网关边界加固与 9084 行为同口径 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 补齐 9080 失败请求日志、入站 JSON/协议字段类型校验、尺寸与数值配置校验、网关 5xx/503 错误封套与 9084 暂停闸门、流式安全写入、9084 Key 约束；全部离线可验证，本地提交，不 push 不发版。

**Architecture:** 新增 `src/inbound-shape.js`（请求字段类型校验）、`src/env-num.js`（数值 env 校验单一实现）、`src/sse-write.js`（安全写响应）；`src/protocol-error.js` 增加 `gatewayErrorBody` 统一两进程网关错误封套；9084 复用 `src/body-limit.js` 并把 `keys.validate` 的模型/通道/区域约束接进鉴权与清单过滤。测试以纯函数单测 + spawn 临时 9080/9084 HTTP 断言为主。

**Tech Stack:** Node ≥18（本机 v26.13.1）、node:test、内置 http/net/child_process；不新增依赖。

## Global Constraints

- 只本地提交：`git commit` 可以，**禁止** `git push` / PR / tag / 发版 / 改版本号 / 改 CI / 改依赖。
- 工作树：`.worktrees/feat-p7-gateway-hardening-20261225`，分支 `feat/p7-gateway-hardening-20261225`，基线 `develop` @ `24aa2d8`。
- 不触碰：WorkBuddy #67 凭据、wb2api(7863)、claude-remote(5700)/glados、magpie 配置、aiControl 仓库。
- 保持 9080/9084 合法请求既有成功响应形状与 P5 锁住的 Google 鉴权错误形状；每个条目先写红测试再实现。
- 运行测试：`export PATH=/home/zhou/.nvm/versions/node/v26.13.1/bin:$PATH`。

---

### Task 1: 9080 失败请求落日志（P7-A）

**Files:**
- Modify: `src/server.js`（HTTP 入口局部 logReject；暂停 503、配额 429、鉴权 401/403、重复 /v1 404、404、fail() 500 调用）
- Test: `test/unit/server-failure-logging.test.js`（新增）

**Interfaces:**
- `logReject(status, error): void`（入口局部函数；写 `requests.jsonl`：`path` 去 query、`error` 原因串、`status` 状态码）
- 落点 error 值：`service_paused` / `quota_exceeded` / `unknown_key` / `disabled` / `duplicated_v1_prefix` / `not_found` / `internal_error`

- [ ] **Step 1: 写红测试** `test/unit/server-failure-logging.test.js`：spawn 临时 9080（`DUMATE2API_KEY` + 临时 `DUMATE_ADMIN_DATA`，`DUMATE_AUTOSTART=off`、四通道 autostart off），发：
  - 无 key POST `/v1/chat/completions?key=should-not-leak` → 401，日志有 `status:401`、`path:'/v1/chat/completions'`、`error:'unknown_key'`，且日志行不含 `should-not-leak`；
  - 404 `GET /nope`（带 key）→ 日志 `error:'not_found'`；
  - 写临时 `traework-runtime.json` `{"gatewayPaused":true}` 后（需要重启子进程或先用 false 再另起第二个子进程）请求 `/v1/chat/completions` → 503 日志 `error:'service_paused'`；
  - 断言每类请求只多一行（`res._logged` 不重复）。
- [ ] **Step 2: 跑红** `node --test test/unit/server-failure-logging.test.js`（预期日志 0 条 / 断言失败）。
- [ ] **Step 3: 实现** 在 `server.js` HTTP 入口 `const url = req.url.split('?')[0];` 后加入 `startedAt` 与 `logReject`（内部 try/catch，调用 `logRequest(req, res, startedAt, { model:'', stream:false, messages:0 }, status, null, { error })`）；在鉴权配额/拒绝、暂停 503、duplicated-v1 404、普通/Google 404、`fail` 兜底 500 分支调用；`fail` 仅在 `!res.headersSent` 时调用 `logReject(500,'internal_error')`。
- [ ] **Step 4: 跑绿** 新测试 + `node --test test/unit/error-envelope-transport.test.js` + `node --test test/unit/inbound-json-guard.test.js`。
- [ ] **Step 5: 提交** `git commit -m "feat(gateway): 9080 失败请求落日志（P7-A）"`

### Task 2: 入站 JSON 顶层与协议字段类型校验（P7-B）

**Files:**
- Modify: `src/inbound-json.js`（顶层必须为非数组对象）
- Create: `src/inbound-shape.js`
- Modify: `src/server.js`（chat / responses / messages / count_tokens / Google generate+countTokens 校验接线）
- Modify: `src/web-gateway.js`（chat / messages / count_tokens / Google generate+countTokens 校验接线）
- Test: `test/unit/inbound-json-guard.test.js`（追加模块级非对象用例）、`test/unit/inbound-shape.test.js`（新增）

**Interfaces:**
- `parseJsonBody(bodyStr,{allowEmpty})`：非对象 JSON → `{err:'top-level JSON value must be an object', sample}`
- `validateAnthropicBody(body): string|null`
- `validateOpenAIBody(body): string|null`
- `validateResponsesBody(body): string|null`
- `validateGoogleBody(body): string|null`

- [ ] **Step 1: 写红测试**：
  - `inbound-json-guard.test.js` 增加：`parseJsonBody('null')` / `'[]'` / `'"x"'` / `'123'` / `'true'` 都带 `err` 且 `value === undefined`；合法对象与 allowEmpty 不变。
  - `inbound-shape.test.js` 纯函数覆盖每个校验器的合法/非法形状；spawn 9080 与 9084 发 `null` 顶层 body 到 `/v1/chat/completions`、`/v1/messages`、`/v1/responses`、`/v1beta/models/x:generateContent`、`/v1beta/models/x:countTokens`，以及 `{"messages":5}`（Anthropic/count_tokens）、`{"contents":5}` / `{"tools":5}`（Google）→ 全部 400 且各协议形状（Anthropic `type:'error'` / Google `error.status:'INVALID_ARGUMENT'` / OpenAI `error.type:'invalid_request_error'`）；合法空对象 Google countTokens 仍 200。
- [ ] **Step 2: 跑红** `node --test test/unit/inbound-shape.test.js`（`Cannot find module ../../src/inbound-shape` + 实际 500）。
- [ ] **Step 3: 实现** `inbound-json.js` 对象判据；`inbound-shape.js` 四个校验器（含 messages/contents 元素对象、parts/functionDeclarations 数组、system/systemInstruction/generationConfig 类型）；server.js 各 handler parse 后校验并按协议回 400；web-gateway.js 同接线（OpenAI 400 OpenAI 形状、Anthropic 400 Anthropic 形状、Google 用 `sendGoogleError`）。
- [ ] **Step 4: 跑绿** `inbound-shape.test.js` + `inbound-json-guard.test.js` + `error-envelope-transport.test.js` + `web-gateway-count-tokens.test.js`。
- [ ] **Step 5: 提交** `git commit -m "fix(gateway): 入站 JSON 顶层与协议字段类型校验回 400（P7-B）"`

### Task 3: 尺寸上限与数值配置校验 + 9084 body-limit 同源（P7-C）

**Files:**
- Create: `src/env-num.js`
- Modify: `src/body-limit.js`（maxBodyBytes 用 intEnv；新增 maxUpstreamBytes）
- Modify: `src/budget.js`（FLOOR / CEIL 用 intEnv）
- Modify: `src/server.js`（MAX_UPSTREAM_BYTES = bodyLimit.maxUpstreamBytes()；UPSTREAM_TIMEOUT_MS / LAG_WARN_MS 用 intEnv）
- Modify: `src/web-gateway.js`（require body-limit；删本地 MAX_BODY_BYTES/readBody；sendBodyTooLarge 加 Connection: close）
- Test: `test/unit/env-num.test.js`（新增）、`test/unit/body-limit.test.js`（追加）、`test/unit/error-envelope-transport.test.js`（追加 9084 Connection: close / DUMATE_MAX_BODY_MB=0 断言）

**Interfaces:**
- `intEnv(name, def, {min,max}={}): number`
- `bodyLimit.maxUpstreamBytes(): number`
- 9084 `readBody(req): Promise<string|null>` 委托 `bodyLimit.readBody`；导出保持不变

- [ ] **Step 1: 写红测试**：
  - `env-num.test.js`：未设/空串/abc/1.5/越界→默认；有效整数原样；min/max 生效；`budget` 在 env `DUMATE_MIN_MAX_TOKENS=abc`、`DUMATE_MAX_MAX_TOKENS=abc` 下重载后仍按 65536/131072 钳制。
  - `body-limit.test.js` 追加 `maxUpstreamBytes()` 默认 64MB、`abc` 回落 64MB、`8`→8MB。
  - `error-envelope-transport.test.js` 9084 413 断言响应头 `connection: close`；另起一个 `DUMATE_MAX_BODY_MB=0` 的 9084 子进程发 1.5MB body → 不是 413（新口径 0 非法回落 32MB；旧代码 Math.max(1,0)=1MB 会 413）。
  - 源码锁定：`web-gateway.js` require `./body-limit` 且不含 `parseInt(process.env.DUMATE_MAX_BODY_MB`。
- [ ] **Step 2: 跑红** 新测试（缺 env-num / maxUpstreamBytes / Connection 头 / 旧行为 413 失败）。
- [ ] **Step 3: 实现** 按设计稿 C 节落地各文件；注意 `sendJSON(res, status, data, extraHeaders)` 兼容现有调用。
- [ ] **Step 4: 跑绿** 新测试 + `body-limit.test.js` + `error-envelope-transport.test.js` + `web-gateway-observability.test.js` + `dumate-caps.test.js`。
- [ ] **Step 5: 提交** `git commit -m "fix(gateway): 数值上限配置校验与 9084 body-limit 同源（P7-C）"`

### Task 4: 网关自身 5xx/503 错误封套 + 9084 全站暂停闸门（P7-D）

**Files:**
- Modify: `src/protocol-error.js`（新增 `gatewayErrorBody`）
- Modify: `src/server.js`（sendGatewayError 改调 gatewayErrorBody）
- Modify: `src/web-gateway.js`（sendProtocolError 改调 gatewayErrorBody；接 traeRuntime gatewayPaused 503）
- Test: `test/unit/gateway-error-envelope.test.js`（新增）

**Interfaces:**
- `gatewayErrorBody(req, url, status, opts={})` → `{status, body}`；opts 支持 `message/code/extra/oaiType`
- 9084 暂停 503：`error:'service_paused'` 日志 + 协议封套

- [ ] **Step 1: 写红测试**：`gatewayErrorBody` 矩阵：OpenAI/Anthropic/Google × 401/403/429（Google 保持 OpenAI 形状）/500/503（Google → `{error:{code,message,status:'UNAVAILABLE'}}`）；spawn 9080 与 9084（临时 data 写 `traework-runtime.json` `{"gatewayPaused":true}`）：POST `/v1/chat/completions` 503 OpenAI、`/v1/messages` 503 Anthropic、`/v1beta/models/model-text:generateContent` 503 Google；`GET /health` 200；`requests.jsonl` 有 `status:503,error:'service_paused'`；Google 无 key 401 仍是 OpenAI 形状。
- [ ] **Step 2: 跑红** `node --test test/unit/gateway-error-envelope.test.js`。
- [ ] **Step 3: 实现** `protocol-error.js` 导出 `gatewayErrorBody`（require `./anthropic-error` 需避免环？`anthropic-error.js` 不 require protocol-error，安全）；两进程改调用；9084 在 health 早返回后接 `require('./trae-runtime').Load().gatewayPaused` 检查并先 `logReject(503,'service_paused')`。
- [ ] **Step 4: 跑绿** 新测试 + `error-envelope-transport.test.js` + `google-auth-key.test.js` + `anthropic-error-envelope.test.js` + `web-gateway-anthropic-errors.test.js`。
- [ ] **Step 5: 提交** `git commit -m "fix(gateway): 网关 5xx/503 Google 错误封套与 9084 暂停闸门（P7-D）"`

### Task 5: 流式写入安全守卫（P7-E）

**Files:**
- Create: `src/sse-write.js`
- Modify: `src/web-gateway.js`（streamOpenAI / translateStreamToAnthropic / handleGoogleGenerate 流式 / sendJSON 走安全写）
- Modify: `src/google.js`（translateStreamToGoogle 走安全写）
- Test: `test/unit/stream-write-safe.test.js`（新增）

**Interfaces:**
- `safeWriteHead(res,status,headers): boolean`、`safeWrite(res,chunk): boolean`、`safeEnd(res): boolean`
- 假 res 缺 `writableEnded/destroyed` 时按可写处理（undefined 为假）

- [ ] **Step 1: 写红测试**：`sse-write` 对 `writableEnded:true` / `destroyed:true` 返回 false 且不调用 writeHead/write/end；抛错的 res 被吞返回 false；正常调用返回 true。直调 9084 `handleGoogleGenerate`（桩 pool 成功 + stream=true）与 `handleAnthropicMessages`（桩 pool 成功 + stream=true）传入 `writableEnded:true` 伪 res（writeHead/write 抛错）→ 不抛、resolve；`google.translateStreamToGoogle` 传已销毁 res + 伪上游 EventEmitter 发数据/end → 不抛且 `onDone` 收到 200。
- [ ] **Step 2: 跑红** `node --test test/unit/stream-write-safe.test.js`（缺模块 / 抛错）。
- [ ] **Step 3: 实现** 新建 `sse-write.js`；9084 流式与 sendJSON 接入；google.js 接入（注意结尾仍按原逻辑 end 一次，`finished` 保持）。
- [ ] **Step 4: 跑绿** 新测试 + `web-gateway-observability.test.js` + `web-gateway-anthropic-tools.test.js` + `verify-stream-error-termination.js`（如耗时）+ `unit/fallback-retry.test.js`。
- [ ] **Step 5: 提交** `git commit -m "fix(gateway): 流式响应写入安全守卫（P7-E）"`

### Task 6: 9084 Key 约束同口径（P7-F）

**Files:**
- Modify: `src/web-gateway.js`（鉴权预读模型/通道、validate 带 model+channel、cloudModelRows(apiKey) 过滤、handler 传 req._apiKey）
- Test: `test/unit/web-gateway-key-constraints.test.js`（新增）

**Interfaces:**
- `cloudModelRows(apiKey?): Array<model>`（无 key 全量 7 条；受限 key 过滤）
- 鉴权：`keysvc.validate(key, ip, model, reqChannel)`；model 允许原始名或 `toCloudModel(model)` 命中 allowlist；POST 模型端点 `reqChannel='dumate'`；GET 清单 `reqChannel=''`

- [ ] **Step 1: 写红测试**：临时 keys.json 四把 key：channel='qoder'、model_allowlist=['kimi-k31','glm-53']、region='intl'、无约束。spawn 9084：
  - qoder key POST `/v1/chat/completions` → 403 `channel_not_allowed`（OpenAI 形状）、POST `/v1/messages` → 403 Anthropic 形状、Google POST → 401/403 仍 OpenAI 形状；
  - allowlist key：POST chat model `kimi-k31` 非 403；model `model-text` → 403 `model_not_allowed`；Google `/v1beta/models/kimi-k31:generateContent` 非 403、`model-text` → 403；`GET /v1/models` 只含 kimi-k31/glm-53；`GET /v1/models/model-text` → 404；`GET /v1beta/models` 同过滤；`GET /v1/models/glm-53` → 200；
  - region intl key：POST chat → 403 `region_not_available`；`GET /v1/models` → data 为空；
  - 无约束/env key：`GET /v1/models` 7 条不变，POST 进 handler（非 403）。
- [ ] **Step 2: 跑红** `node --test test/unit/web-gateway-key-constraints.test.js`（现状全部放行/全量清单）。
- [ ] **Step 3: 实现** 9084 鉴权段抽取 `authModelFor(key, url, req)`（只有需要 model 规则才读 body 并缓存 `_rawBody`；Google 路径 URL 解码）；validate 单次调用（模型别名匹配另算）；`cloudModelRows(apiKey)` 过滤并全部调用点传入 `req._apiKey || null`；保持无 key/无约束 key 行为逐字段不变。
- [ ] **Step 4: 跑绿** 新测试 + 全部 `web-gateway-*.test.js` + `error-envelope-transport.test.js` + `google-auth-key.test.js` + `inbound-json-guard.test.js`。
- [ ] **Step 5: 提交** `git commit -m "feat(web-gateway): 9084 Key 约束与模型发现同口径（P7-F）"`

### Task 7: 文档收口与全量验证

**Files:**
- Create: `docs/LANDING-2026-12-25-P8.md`
- Modify: `CHANGELOG.md`（[Unreleased] 加 P7 条目）、`docs/BACKLOG.md`（已收口 + 本地领先更新）、`docs/TEST-INDEX.md`（新增 6 组测试行）、`docs/ENV-VARS.md`（如数值非法回落说明）、`CLAUDE.md` / `README.md`（必要的口径一句）
- Docs: 本设计稿 `docs/superpowers/specs/2026-12-25-p7-gateway-hardening-design.md`、本计划 `docs/superpowers/plans/2026-12-25-p7-gateway-hardening.md`

- [ ] **Step 1: 回写文档**（先提交设计稿/计划，再提交文档收口）。
- [ ] **Step 2: 全量验证** `export PATH=/home/zhou/.nvm/versions/node/v26.13.1/bin:$PATH` 后跑 6 组新增测试、`node test/run-all.js`、`node test/verify-release-hygiene.js`。
- [ ] **Step 3: 合回本地 develop**（fast-forward 优先：`git -C <主目录> merge --ff-only feat/p7-gateway-hardening-20261225`；不 push / 不发版 / 不改版本号）。
