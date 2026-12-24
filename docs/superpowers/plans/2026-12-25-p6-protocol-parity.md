# P6 协议面一致性收口 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 9084 遗留入口补齐 Anthropic Models/count_tokens、Google Models/countTokens 协议面，并统一 413/502/Google 上游失败错误封套与 9084 请求日志/读取健壮性；全部离线可验证，本地提交，不 push 不发版。

**Architecture:** 抽出 `src/anthropic-models.js`（Anthropic 形状/分页纯函数）、`src/anthropic-count.js`（本地 token 估算）、`src/protocol-error.js`（Google 状态映射/封套）；9080 与 9084 共用同一份，9084 用 `cloud_upstream` 行数据补齐路由；测试以纯函数单测 + spawn 临时进程 HTTP 断言为主。

**Tech Stack:** Node ≥18（本机 v26.13.1）、node:test、内置 http/net/child_process；不新增依赖。

## Global Constraints

- 只本地提交：`git commit` 可以，**禁止** `git push` / PR / tag / 发版 / 改版本号 / 改 CI / 改依赖。
- 工作树：`.worktrees/feat-p6-protocol-parity-20261225`，分支 `feat/p6-protocol-parity-20261225`，基线 `develop` @ `a504fa1`。
- 不触碰：WorkBuddy #67 凭据、wb2api(7863)、claude-remote(5700)/glados、magpie 配置、aiControl 仓库。
- 保持 9080/9084 既有成功响应形状与 P5 锁住的 Google 鉴权错误形状；每个条目先写红测试再实现。
- 运行测试：`export PATH=/home/zhou/.nvm/versions/node/v26.13.1/bin:$PATH`。

---

### Task 1: 9084 Anthropic Models API 形状 / 分页 / 单模型检索（P6-A）

**Files:**
- Create: `src/anthropic-models.js`
- Modify: `src/server.js`（删除本地 isAnthropicModelsRequest / toAnthropicModel / sendAnthropicModelError / sliceAnthropicModels，改 require）
- Modify: `src/web-gateway.js`（/v1/models 分流 + /v1/models/{id} 路由）
- Test: `test/unit/web-gateway-models.test.js`（新增），回归 `test/unit/anthropic-models.test.js`

**Interfaces:**
- `isAnthropicModelsRequest(req): boolean`
- `toAnthropicModel(m): {type:'model', id, display_name, created_at}`
- `anthropicModelErrorBody(status, message): {type:'error', error:{type, message}}`
- `sliceAnthropicModels(req, rows): {error?:string, page?:{data, has_more, first_id, last_id}}`

- [ ] **Step 1: 写红测试** `test/unit/web-gateway-models.test.js`：共享纯函数测试 + spawn 9084（DUMATE2API_KEY）：
  - `GET /v1/models` 无 anthropic-version → 既有 OpenAI 形状（object:list、data[].id 含 cloud_upstream 七个）；
  - 带 anthropic-version → `data[]` 为 `{type:'model',id,display_name,created_at}`、`has_more/first_id/last_id`，`limit=2` 分页与 `after_id` 翻页、`limit=0`/不存在 after_id → 400 Anthropic invalid_request_error；
  - `GET /v1/models/glm-53` 两种形状 + `GET /v1/models/nope` 404 两种形状 + 坏百分号编码 400。
- [ ] **Step 2: 跑红** `node --test test/unit/web-gateway-models.test.js`（预期 404 / 形状断言失败）。
- [ ] **Step 3: 实现** 抽 `src/anthropic-models.js`，server.js 改 require（行为不变），web-gateway.js 增加分流与路由。
- [ ] **Step 4: 跑绿** 新测试 + `test/unit/anthropic-models.test.js` + `test/unit/anthropic-error-envelope.test.js`。
- [ ] **Step 5: 提交** `git commit -m "feat(web-gateway): 9084 Anthropic Models API 形状/分页 + 单模型检索（P6-A）"`

### Task 2: 9084 Anthropic count_tokens（P6-B）

**Files:**
- Create: `src/anthropic-count.js`
- Modify: `src/server.js`（handleAnthropicCountTokens 改调用共享函数）
- Modify: `src/web-gateway.js`（三条 count_tokens 路由 + handler）
- Test: `test/unit/web-gateway-count-tokens.test.js`（新增）

**Interfaces:**
- `estimateTokens(value): number`、`estimateAnthropicTokens(body): number`
- 9084 `POST /v1/messages/count_tokens` / `/messages/count_tokens` / `/api/v1/messages/count_tokens` → `{type:'count_tokens_result', input_tokens}`

- [ ] **Step 1: 写红测试**：公式与 9080 一致（system 字符串/数组、每条 message +4、tools）；spawn 9084 三条路径 200 且结果一致；坏 JSON 400 Anthropic；>1MiB 413 Anthropic；不触发上游。
- [ ] **Step 2: 跑红** `node --test test/unit/web-gateway-count-tokens.test.js`。
- [ ] **Step 3: 实现** 抽 `src/anthropic-count.js`，server.js 复用，web-gateway.js 加路由与 handler。
- [ ] **Step 4: 跑绿** 新测试 + `test/unit/anthropic-error-envelope.test.js` + `test/unit/inbound-json-guard.test.js`。
- [ ] **Step 5: 提交** `git commit -m "feat(web-gateway): 9084 Anthropic count_tokens 本地估算（P6-B）"`

### Task 3: 9084 Google 模型清单 / 单模型 / :countTokens / 坏编码 400（P6-C）

**Files:**
- Modify: `src/google.js`（导出 `toGoogleModel`）
- Modify: `src/server.js`（改用 `google.toGoogleModel`）
- Modify: `src/web-gateway.js`（三条 Google 路由 + decode 保护）
- Test: `test/unit/web-gateway-google-protocol.test.js`（新增）

**Interfaces:**
- `toGoogleModel(m): {name:'models/'+m.id, displayName, supportedGenerationMethods, owned_by, model_call_name}`
- 9084 `GET /v1beta/models` → `{models:[...]}`；`GET /v1beta/models/{name}`；`POST /v1beta/models/{model}:countTokens` → `{totalTokens}`；坏编码 400 Google `INVALID_ARGUMENT`

- [ ] **Step 1: 写红测试**：清单 7 条且字段与 9080 同形状；单模型 200 / 未知 404 Google 封套；:countTokens 与 `estimateGoogleTokens` 同值、空 body 0；坏 JSON 400 Google；`/v1beta/models/%E0%A4%A:generateContent` 400 非 500；`GET /v1beta/nope` 404 Google 形状。
- [ ] **Step 2: 跑红** `node --test test/unit/web-gateway-google-protocol.test.js`。
- [ ] **Step 3: 实现** `google.js` 导出 `toGoogleModel`，9080 复用，9084 路由与 decode/404。
- [ ] **Step 4: 跑绿** 新测试 + `test/unit/google-count-tokens.test.js` + `test/verify-google-models-catalog.js`。
- [ ] **Step 5: 提交** `git commit -m "feat(web-gateway): 9084 Google 清单/单模型/:countTokens 与坏编码 400（P6-C）"`

### Task 4: 错误封套与状态码一致性（413/502/Google 上游失败/404）（P6-D）

**Files:**
- Create: `src/protocol-error.js`
- Modify: `src/server.js`（sendGoogleError 用共享映射；sendBodyTooLarge/sendUpstreamTooLarge 按协议；Anthropic/Google 调用点传 req/path；Google 404/上游状态）
- Modify: `src/web-gateway.js`（sendBodyTooLarge Google 分支；Google 上游失败用 googleErrorBody；Google 404）
- Test: `test/unit/error-envelope-transport.test.js`（新增）

**Interfaces:**
- `googleErrorStatus(status): string`
- `googleErrorBody(status, message): {error:{code,message,status}}`
- `isGooglePath(url): boolean`
- 413/502：Anthropic → `{type:'error',error:{type,message}}`；Google → `{error:{code,message,status}}`；OpenAI 原样。

- [ ] **Step 1: 写红测试**：`googleErrorStatus` 全映射（含 5xx→UNAVAILABLE）；spawn 9080（`DUMATE_MAX_BODY_MB=1` + KEY）：/v1/messages、/v1/messages/count_tokens 413 Anthropic；/v1beta/models/model-text:generateContent、:countTokens 413 Google；/v1/chat/completions 413 OpenAI 原样；spawn 9084 同矩阵（Google 413 Google 形状）；9084 `handleGoogleGenerate` 桩上游 429 → `RESOURCE_EXHAUSTED`、400 → `INVALID_ARGUMENT`；9080/9084 Google 未知路径 404 Google 封套。
- [ ] **Step 2: 跑红** `node --test test/unit/error-envelope-transport.test.js`。
- [ ] **Step 3: 实现** `src/protocol-error.js` + 两进程接入（注意 P5 的 Google 鉴权 401 形状不改）。
- [ ] **Step 4: 跑绿** 新测试 + `web-gateway-anthropic-errors.test.js` + `anthropic-error-envelope.test.js` + `google-auth-key.test.js` + `google-embed-content.test.js`。
- [ ] **Step 5: 提交** `git commit -m "fix(gateway): 413/502 与 Google 上游失败错误封套按协议统一（P6-D）"`

### Task 5: 9084 请求日志可观测性与 readBody 健壮性（P6-E）

**Files:**
- Modify: `src/web-gateway.js`（googleReq.stream 标记；readBody error/aborted；鉴权失败/404/500 落日志；导出 handleGoogleGenerate/readBody）
- Test: `test/unit/web-gateway-observability.test.js`（新增）

**Interfaces:**
- `readBody(req): Promise<string|null>`（导出，error/aborted 也 resolve）
- `handleGoogleGenerate(req, res, model, isStream)`（导出供桩测）

- [ ] **Step 1: 写红测试**：直调 `handleGoogleGenerate` 桩 `pool.callWithFailover` 成功，读 `requests.jsonl` 断言 `stream:true`；spawn 9084：无 key POST /v1/chat/completions 后日志有 status 401 / error unknown_key；带 key GET /nope 日志 status 404；`readBody` 伪 EventEmitter req 发 data 后 emit error/aborted 仍 resolve。
- [ ] **Step 2: 跑红** `node --test test/unit/web-gateway-observability.test.js`。
- [ ] **Step 3: 实现** 上述改动（`res._logged` 防重复）。
- [ ] **Step 4: 跑绿** 新测试 + `web-gateway-anthropic-errors.test.js` + `web-gateway-anthropic-tools.test.js`。
- [ ] **Step 5: 提交** `git commit -m "feat(web-gateway): 失败请求落日志 + Google 流式标记 + readBody 收尾（P6-E）"`

### Task 6: 文档收口与全量验证

**Files:**
- Create: `docs/LANDING-2026-12-25-P7.md`
- Modify: `CHANGELOG.md`（[Unreleased] 加 P6 条目）、`docs/BACKLOG.md`（本地领先段 + 已收口）、`docs/TEST-INDEX.md`、`README.md`（9084 协议面一句）、`CLAUDE.md`（路由/测试入口，如需要）
- Docs: `docs/superpowers/specs/2026-12-25-p6-protocol-parity-design.md`、`docs/superpowers/plans/2026-12-25-p6-protocol-parity.md`

- [ ] **Step 1: 回写文档**（CHANGELOG/LANDING/BACKLOG/TEST-INDEX/README/CLAUDE.md）。
- [ ] **Step 2: 全量验证** `node test/run-all.js`、`node test/verify-release-hygiene.js`。
- [ ] **Step 3: 提交并合回本地 develop**（`git merge --ff-only feat/p6-protocol-parity-20261225`；不 push/不发版/不改版本号）。
