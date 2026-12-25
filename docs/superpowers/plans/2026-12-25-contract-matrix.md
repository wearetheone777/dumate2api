# P10 跨协议契约矩阵 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用只新增文件的方式，把 9080/9084 在 OpenAI/Anthropic/Google 三协议下的同语义行为固化成 136 格表驱动契约矩阵测试，并记录发现但未修的 2 类不一致（4 个 todo 格）。

**Architecture:** `src/contract-matrix.js` 只放纯数据/断言辅助（入口/协议表、期望目录、cell 命名、协议封套断言、清单签名、已知不一致 todo 映射）；`test/contract-matrix.test.js` 用表驱动循环逐格 `t.test`，共享两对临时子进程（正常/暂停），全部离线只打回环随机端口；`CONTRACT_MATRIX_STRICT=1` 可去掉 todo 严格复现不一致。

**Tech Stack:** Node v26.13.1 内置 `node:test` / `node:assert` / `http` / `child_process`，零新增依赖。

## Global Constraints

- 只允许新增文件：`test/contract-matrix.test.js`、`src/contract-matrix.js`、`docs/LANDING-2026-12-25-P10.md`、`docs/superpowers/specs/2026-12-25-contract-matrix-design.md`、`docs/superpowers/plans/2026-12-25-contract-matrix.md`；严禁改任何既有文件（`src/**`、`test/**`、BACKLOG/TEST-INDEX/CHANGELOG/README/CLAUDE/.github/package*.json）。
- 只提交本地；不 push / 不开 PR / 不发版 / 不打 tag / 不改版本号、CI、依赖与锁文件；不触碰 WorkBuddy #67、wb2api(7863)、claude-remote(5700)/glados、magpie 配置、aiControl、已有签到/积分记录。
- 工作树：`.worktrees/feat-p9-contract-matrix-20261225`（分支 `feat/p9-contract-matrix-20261225`，基线 `develop` @ `0f2d261`）；WSL 内 node 用 `export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"`。
- 测试离线：只用 `test/helpers/tmpdir.js` 的 `tmpDir` + 随机端口 + `DUMATE_AUTOSTART=off` 等开关；不触真实上游。

---

### Task 1: 写矩阵测试主体（先 RED）

**Files:**
- Create: `test/contract-matrix.test.js`
- Consumes（来自 Task 2 的接口，先写调用后实现）：`ENTRIES`、`PROTOCOL_IDS`、`EXPECTED_CATALOG`、`GOOGLE_DROP_IDS`、`KNOWN_DIVERGENCE_TODO`、`cellId(entryId, protocolId, scenario)`、`withCell(cell, fn)`、`assertEnvelope(protocol, response, spec)`、`assertModelList(protocol, body, entryId)`、`assertRetrieveModel(protocol, body, entryId, modelId)`、`stableListSignature(protocol, body)`、`assertRecentIso(iso, label)`。
- Produces: 136 个矩阵子测试 + 2 个顶层测试（正常/暂停）。

- [ ] **Step 1: 顶部常量与服务器 harness**

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const path = require('path'); const http = require('http'); const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');
const { tmpDir } = require('./helpers/tmpdir');
const cm = require('../src/contract-matrix');

const STRICT = process.env.CONTRACT_MATRIX_STRICT === '1';
const TOKENS = { env: 'p10-env-0001', disabled: 'p10-disabled-0002', channel: 'p10-channel-0003', allowDeny: 'p10-allowdeny-0004', allowText: 'p10-allowtext-0005', intl: 'p10-intl-0006', intlChan: 'p10-intlchan-0007', qOai: 'p10-qoai-0008', qAnth: 'p10-qanth-0009', qGg: 'p10-qgg-0010' };
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mkKey(id, token, over) { return { id, name: token, prefix: token.slice(0,12), hash: hash(token), created_at: Date.now(), enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [], region: '', daily_limit: null, parent_id: null, note: '', ...over }; }
function makeData(tag, paused) { const dir = path.join(tmpDir('dumate-p10-' + tag), 'data'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ keys: [
  mkKey(101, TOKENS.disabled, { enabled: false }), mkKey(102, TOKENS.channel, { channel: 'qoder' }),
  mkKey(103, TOKENS.allowDeny, { model_allowlist: ['kimi-k31'] }), mkKey(104, TOKENS.allowText, { model_allowlist: ['model-text'] }),
  mkKey(105, TOKENS.intl, { region: 'intl' }), mkKey(106, TOKENS.intlChan, { region: 'intl', channel: 'dumate' }),
  mkKey(107, TOKENS.qOai, { daily_limit: { requests: 1 } }), mkKey(108, TOKENS.qAnth, { daily_limit: { requests: 1 } }), mkKey(109, TOKENS.qGg, { daily_limit: { requests: 1 } }),
] }, null, 2)); if (paused) fs.writeFileSync(path.join(dir, 'traework-runtime.json'), JSON.stringify({ gatewayPaused: true })); return dir; }
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }
function request(port, method, pathname, headers, body) { /* http.request 封装，返回 {status, json, text, headers}；body 可为 string/object；body 默认 undefined 不写 */ }
async function waitUp(port) { for (let i = 0; i < 80; i++) { await new Promise((r) => setTimeout(r, 150)); if ((await request(port, 'GET', '/health')).status === 200) return true; } return false; }
async function startEntry(entryId, data) { /* 9080: DUMATE2API_PORT + DUMATE_AUTOSTART=off + DUMATE_EXPOSE_CATALOG=0 + QWEN/TRAE/QODER_AUTOSTART=off; 9084: DUMATE_WEB_GATEWAY_PORT；两者 DUMATE2API_KEY=TOKENS.env、DUMATE_MAX_BODY_MB=1、DUMATE_ADMIN_DATA=data、DUMATE_POOL_STATE=path.join(data,'pool-state.json')；spawn src/server.js 或 src/web-gateway.js，等 /health 200；返回 {child, port} */ }
const auth = (t) => ({ Authorization: 'Bearer ' + (t || TOKENS.env) });
const anthAuth = (t) => ({ ...auth(t), 'anthropic-version': '2023-06-01' });
const PATHS = { openai: '/v1/chat/completions', anthropic: '/v1/messages', google: '/v1beta/models/model-text:generateContent' };
const BODIES = { openai: { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] }, anthropic: { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] }, google: { contents: [{ parts: [{ text: 'hi' }] }] } };
```

- [ ] **Step 2: 写入模型矩阵家族（models-list / models-mapping / models-retrieve / models-retrieve-404 / models-pagination）**

```js
for (const entry of cm.ENTRIES) for (const proto of cm.PROTOCOL_IDS) {
  const cell = cm.cellId(entry.id, proto, 'models-list');
  await t.test(cell, todoOpt(cell), () => cm.withCell(cell, async () => {
    const r = await request(portOf(entry.id), 'GET', proto === 'anthropic' ? '/v1/models' : proto === 'google' ? '/v1beta/models' : '/v1/models', proto === 'anthropic' ? anthAuth() : auth());
    assert.strictEqual(r.status, 200, r.text);
    cm.assertModelList(proto, r.json, entry.id);
  }));
}
// models-mapping: 每入口拉三种清单，断言 ids 对齐、Google 扣 GOOGLE_DROP_IDS[entry]、display_name/displayName/owned_by/model_call_name 映射；
// models-retrieve: GET /v1/models/model-text 或 /v1beta/models/model-text（Anthropic 带 anthropic-version），cm.assertRetrieveModel；
// models-retrieve-404: 未知 'nope' 精确封套（OpenAI {error:{message:"The model 'nope' does not exist",type:'invalid_request_error',param:'model',code:'model_not_found'}}；Anthropic {type:'error',error:{type:'not_found_error',message:'model: nope'}}；Google googleErrorBody(404,'models/nope is not found for API version v1beta, or is not supported for generateContent.')）；
// models-pagination: Anthropic/全 ids，limit=2 -> 前 2 + has_more；after_id -> 3..4 + has_more 按 7 条真；before_id -> 前 2 + has_more false；limit=0/abc/after_id=nope/before_id=nope 400 精确消息；limit=5000 回全量。
```

- [ ] **Step 3: 写入 anthropic-version 头语义、凭据载体、别名路径家族**

```js
// anthropic-version-models-toggle: 无头 OpenAI 形状（object list + object model，无 type/created_at）；带头 Anthropic 形状（data/has_more/first_id/last_id，行恰好 4 键）；x-api-key 无头仍 OpenAI 形状。
// anthropic-version-error-shape: /v1/models 无 key 无头 401 OpenAI 形状 / 带头 401 Anthropic 形状；/v1/models/nope 无头 404 model_not_found / 带头 404 not_found_error；?limit=0 无头 200 / 带头 400 'limit 必须是正整数'；/v1/nope 带头仍 OpenAI 404。
// anthropic-version-bad-percent: /v1/models/%E0%A4%A 无头 400 {error:{message:'模型 id 的百分号编码不合法',type:'invalid_request_error',code:'invalid_model_id'}} / 带头 400 Anthropic invalid_request_error 同 message。
// auth-carriers（6 组合）：openai GET /v1/models、anthropic POST /v1/messages/count_tokens（期望 input_tokens=10）、google GET /v1beta/models；5 种载体（bearer/x-api-key/x-goog-api-key/api-key/?key=）均 200 且 cm.stableListSignature 或整 body 与 bearer 深等；坏头+好 query 401、好头+坏 query 200、坏 Bearer+好 x-api-key 401。
// auth-alias-paths（Anthropic × 2 入口）：POST /messages、/api/v1/messages、/messages/count_tokens、/api/v1/messages/count_tokens 无 key 全 401 Anthropic authentication_error。
```

- [ ] **Step 4: 写入 count_tokens、错误封套（13 场景）、key-discovery、duplicated-v1、暂停矩阵**

```js
// count-tokens 8 格：
//   anthropic success: simple body 10（三别名一致）；rich body 28；{} -> 0；未知模型同值；无 anthropic-version 也可用。
//   anthropic errors: 401 / 坏 JSON 400 / messages:5 400 'messages 必须是数组' / [] 400 top-level / 1.1MB 413 + Connection close。
//   google success: hello world -> 7；{} -> 0；未知模型 nope:countTokens -> 7。
//   google errors: 401 OpenAI 形状 / 坏 JSON 400 INVALID_ARGUMENT / contents:5 400 'contents 必须是数组' / [] 400 / 1.1MB 413 + Connection close / 坏编码 retrieve+generate+countTokens 400 '模型名百分号编码不合法'。
// error-envelopes 13 场景 × 6：missing-key-401, bad-key-401, disabled-key-403, channel-not-allowed-403, model-not-allowed-403, region-only-403, region-plus-channel-403, invalid-json-400, top-level-nonobject-400, field-type-400, not-found-404, body-too-large-413, quota-exceeded-429。
//   cm.assertEnvelope 校验状态 + 协议形状 + 精确 message/code/type/status + resetAt + 413 Connection close；
//   quota: 先用配额 key POST '{bad' 得 400，再用同 key POST 得 429，Retry-After 为正整数、reset_at === 次日本地零点。
// key-discovery 6 格：channel qoder key 与 intl key 三协议清单 []；allowText key 清单恰 ['model-text']；被禁模型 glm-53 单取 404 / POST 403 model_not_allowed。
// duplicated-v1 2 格：GET /v1/v1/models —— 9080 期望 404 code duplicated_v1_prefix + hint；9084 同期望（todo P10-2）。
// 顶层 test 2（暂停）：makeData(..., true) 起一对暂停进程，/health 仍 200，三协议 503 封套（OpenAI/Anthropic api_error+code service_paused；Google {error:{code:503,message:'服务已暂停（管理端 → 运行时开关解除）',status:'UNAVAILABLE'}}）。
```

- [ ] **Step 5: 运行测试确认 RED（模块尚未实现）**

Run: `export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH" && cd /home/zhou/code/claude/demo/dumate2api/.worktrees/feat-p9-contract-matrix-20261225 && node --test test/contract-matrix.test.js`
Expected: FAIL `Cannot find module '../src/contract-matrix'`（RED，证明测试先于实现落地）。

- [ ] **Step 6: 提交测试（RED 基线）**

```bash
git add test/contract-matrix.test.js && git commit -m "test(contract): 跨协议契约矩阵主体（P10，先红）"
```

### Task 2: 实现 `src/contract-matrix.js` 纯辅助模块（转 GREEN）

**Files:**
- Create: `src/contract-matrix.js`
- 接口：
  - `ENTRIES=[{id:'9080'},{id:'9084'}]`、`PROTOCOL_IDS=['openai','anthropic','google']`
  - `EXPECTED_CATALOG = { '9080': { ids:['model-text','model-artifact-validate','glm-5','dumate-points'], ownedBy:(id)=>id==='dumate-points'?'dumate-proxy':'dumate' }, '9084': { ids:['model-text','kimi-k31','glm-53','glm-53-flash','deepseek-v4-pro','deepseek-v41-flash','qwen38-flash'], ownedBy:()=>'dumate-web' } }`
  - `GOOGLE_DROP_IDS = { '9080': ['dumate-points'], '9084': [] }`
  - `KNOWN_DIVERGENCE_TODO = { '9084 × openai × duplicated-v1-404': 'KNOWN-DIVERGENCE P10-2 ...', '9080 × openai × region-only-403': 'KNOWN-DIVERGENCE P10-1 ...', '9080 × anthropic × region-only-403': ..., '9080 × google × region-only-403': ... }`（键用 `cellId('9080','openai','region-only-403')` 生成时保持一致）
  - `cellId(entryId, protocolId, scenario) => '[9080 × openai × missing-key-401]'`
  - `withCell(cell, fn) => async (...args) => { try { return await fn(...args); } catch (e) { e.message = cell + ' ' + e.message; throw e; } }`
  - `assertEnvelope(protocol, res, spec)`：按 `shapeFor`（anthropic→anthropic；google 且 401/403/429→openai；google 其它→google；openai→openai）精确校验键集合、`error.type`/`error.status`/`error.code`/`error.message`（RegExp 或全等）、`reset_at`（若 spec.resetAt）；google 形状键恰 `code,message,status`；anthropic 顶层恰 `type,error`；openai 顶层恰 `error` 且无顶层 `type`。
  - `assertModelList(protocol, body, entryId)`：校验 200 清单协议形状、期望 id 顺序、每行键集合与字段类型/值（created 近 60s 整数；created_at ISO 可解析且近 60s；owned_by 期望；Google name/displayName/methods/model_call_name）。
  - `assertRetrieveModel(protocol, body, entryId, modelId)`：校验单模型协议形状与 list 行映射一致。
  - `stableListSignature(protocol, body)`：OpenAI 行去 `created`；Anthropic 行去 `created_at`；Google 原样返回（无时间戳）用于载体等价深比较。
  - `assertRecentIso(iso, label)`：ISO 可解析且与当前时间差 < 60s。
  - 不 require 任何业务模块、不读盘、不发请求；仅 `const assert = require('node:assert')`。

- [ ] **Step 1: 写 `src/contract-matrix.js`（按上列导出实现，零业务依赖）**
- [ ] **Step 2: 运行严格模式，记录真实矩阵结果**

Run: `CONTRACT_MATRIX_STRICT=1 node --test test/contract-matrix.test.js`
Expected: 134 pass / 4 fail —— 失败恰为 `[9080 × {openai,anthropic,google} × region-only-403]`（实际 503）与 `[9084 × openai × duplicated-v1-404]`（实际无 code/hint）。若有其它失败，先判断是测试期望写错还是新发现的不一致；后者写入落地记录并加 todo 登记（不改 src）。

- [ ] **Step 3: 默认模式运行（known divergence 记 todo 保持绿）**

Run: `node --test test/contract-matrix.test.js`
Expected: `pass 134, fail 0, todo 4`（2 个顶层测试 + 132 个普通格 pass；4 个 known-todo 格显示 `# KNOWN-DIVERGENCE P10-x`）。

- [ ] **Step 4: 提交实现**

```bash
git add test/contract-matrix.test.js src/contract-matrix.js && git commit -m "feat(contract): 跨协议契约矩阵辅助与 136 格断言（P10）"
```

### Task 3: 写落地记录、全量回归、hygiene、合回本地 develop

**Files:**
- Create: `docs/LANDING-2026-12-25-P10.md`（本批做了什么 / 矩阵覆盖与格数 / TDD 先红后绿输出 / 发现但未修清单：P10-1、P10-2 含期望 vs 实际、最小复现、文件行号 / 文档化非缺陷差异 / 验证命令与数字 / 待主控登记清单 / 明确没做）。
- 不改任何既有文件。

- [ ] **Step 1: 相关回归**

Run: `node --test test/contract-matrix.test.js test/unit/web-gateway-models.test.js test/unit/web-gateway-count-tokens.test.js test/unit/web-gateway-google-protocol.test.js test/unit/gateway-error-envelope.test.js test/unit/error-envelope-transport.test.js test/unit/web-gateway-key-constraints.test.js test/unit/google-auth-key.test.js`
Expected: 0 fail（contract 文件 todo 4）。

- [ ] **Step 2: 全量回归与卫生**

Run: `node test/run-all.js` → 253 单测文件 + 19 顶层单测文件 + 67 verify 全部通过、0 失败。
Run: `node test/verify-release-hygiene.js` → 6 项通过。

- [ ] **Step 3: 写 `docs/LANDING-2026-12-25-P10.md` 并提交**

```bash
git add docs/LANDING-2026-12-25-P10.md && git commit -m "docs(landing): P10 批落地记录（跨协议契约矩阵 / 2 类不一致只测不修）"
```

- [ ] **Step 4: 核对只新增文件 + 合回本地 develop（ff）**

```bash
git diff --name-status develop..feat/p9-contract-matrix-20261225   # 只应出现 A 的 5 个新文件
cd /home/zhou/code/claude/demo/dumate2api && git merge --ff-only feat/p9-contract-matrix-20261225
git status --short && git log --oneline -6
```
Expected: fast-forward 合回 develop；不 push、不发版、不打 tag。

## Self-Review

- Spec 覆盖：设计稿 136 格 + 4 todo + strict 模式 + 只新增文件 + 发现未修记录均有对应 Task/Step。
- 占位扫描：无 TBD/TODO 占位；错误场景表、期望值、协议形状、文件接口均写明。
- 类型/命名一致性：`cellId` 输出格式 `[entry × protocol × scenario]` 与 `KNOWN_DIVERGENCE_TODO` 键、子测试名一致；`assertEnvelope` spec 字段（status/message/code/anthType/oaiType/googleStatus/resetAt）在测试断言统一使用。
