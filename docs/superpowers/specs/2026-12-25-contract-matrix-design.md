# P10 批：9080 × 9084 跨协议契约矩阵设计 — 2026-12-25

> 工作树：`.worktrees/feat-p9-contract-matrix-20261225`（分支 `feat/p9-contract-matrix-20261225`）
> 基线：`develop` @ `0f2d261`（P8 批已快进合入；本批只新增文件，不改任何既有文件）
> 约束：只提交本地；不 push / 不开 PR / 不发版 / 不打 tag / 不改版本号 / 不改 CI / 不改依赖与锁文件；不触碰 WorkBuddy #67、wb2api(7863)、claude-remote(5700)/glados、magpie 配置、aiControl、本地库已有签到/积分记录。

## 目标

把 9080（主网关）与 9084（网页凭证入口）在 OpenAI / Anthropic / Google 三种协议下的**同语义行为**固化成表驱动的跨协议契约矩阵测试：

- 同一模型清单在三种协议下的字段映射（含单模型检索、分页、`anthropic-version` 判据）；
- 同一错误类别在各协议下的封套形状与状态码（400/401/403/404/413/429/503）；
- 同一凭据载体（`Authorization: Bearer` / `x-api-key` / `x-goog-api-key` / `api-key` / `?key=`）在各协议下的等价性、坏头不回落 query 的优先级；
- 同一 count_tokens 请求在 9080/9084 两侧的返回形状与本地估算值；
- 同一 Key 约束（channel / model_allowlist / region）在两侧的拒绝码与发现过滤。

**只测不修**：矩阵暴露的实现不一致不在本批改 `src/**` 既有文件，逐条写成「期望 vs 实际 + 最小复现 + 涉及文件行号」进落地记录与汇报；`src/contract-matrix.js` 只放纯数据/断言辅助，不含业务逻辑。

## 只读探针证据（动手前，基于 0f2d261）

探针起 9080/9084 临时进程（临时 `DUMATE_ADMIN_DATA`、随机端口、`DUMATE_AUTOSTART=off` 等），不触真实上游。结论：

| 观察 | 期望（同语义） | 实测 | 判定 |
|---|---|---|---|
| **P10-1 仅 region 约束 Key**（`region:'intl'`，无 channel/allowlist）打 POST 模型端点 | 两侧、三协议均 403 `region_not_available` | 9080：OpenAI/Anthropic 503（`channel dumate unavailable: …`）、Google 503 `UNAVAILABLE`；9084：三协议 403 `region_not_available` | **不一致（发现未修）** |
| **P10-2 重复 /v1 前缀** `GET /v1/v1/models` | 两侧同一 404 提示（code + hint） | 9080：404 `code:'duplicated_v1_prefix'` + `hint:{received,expected}`；9084：404 通用 `{error:{message:'Not found: /v1/v1/models',type:'invalid_request_error'}}` | **不一致（发现未修）** |
| 9080 Google 清单 | Google ids = OpenAI ids − 协议入口接不住的伪模型 | 9080 OpenAI/Anthropic 4 条（含 `dumate-points`），Google 3 条（`handleGoogleModels` `dropIds` 显式剔除 `dumate-points`，`server.js:2660-2667`） | 有意设计差异（文档化，不算缺陷） |
| 9080 vs 9084 模型目录 | 各自目录内的三协议映射一致 | 9080 暴露 4 条（3 本地 + `dumate-points`）；9084 云端 7 条（`cloud_upstream`）；`display_name`/`owned_by` 随目录不同 | 有意设计差异（两入口模型空间不同） |
| allowlist 发现（`model_allowlist:['kimi-k31']`） | 各入口返回「本入口目录 ∩ 白名单」 | 9080：`[]`（其目录不含 kimi-k31）；9084：`['kimi-k31']` | 有意目录差异（非约束漏判） |
| `model_allowlist:['model-text']` 发现/单取 | 两侧三协议只出 model-text，被禁单取 404 | 实测两侧一致 | 一致 |
| 凭据载体（5 种）× 三协议 × 两入口 | 全部等价；坏头 + 好 query 回 401 不回落 | 一致（200 同载荷 / 401 同封套） | 一致 |
| `anthropic-version` 判据（清单形状/错误形状/坏百分号） | 两侧仅按头切换，不按 `x-api-key` | 一致 | 一致 |
| Anthropic `count_tokens` / Google `:countTokens` | 两侧同值同形（零上游），空 body=0、未知模型不查存在性 | 一致（simple=10、rich=28、Google=7） | 一致 |
| 错误封套：缺失/错误 Key 401、disabled/channel/model 403、`region`+channel 403、坏 JSON/顶层非对象/字段类型 400、未知路径 404、413、配额 429、暂停 503 | 两侧 × 三协议同一封套与状态码（Google 401/403/429 保持 P5 锁定 OpenAI 形状） | 一致；413 均带 `Connection: close`；429 均带 `Retry-After` 且体含 `reset_at` | 一致 |

### P10-1 根因与最小复现

- 根因：9080 鉴权段只在 `hasModelRule || hasChannelRule` 时才预读 body/URL 取模型（`src/server.js:3645-3663`）。仅配 `region` 的 Key 两条件均 false → `model` 保持 `null` → `reqChannel` 保持 `''`（`src/server.js:3676`、`3726`）→ `keys.validate(key, ip, null, '', …)` 的区域规则要求 `channel` 非空才判（`src/keys.js:313-317`）→ 跳过 → 放行进 handler，随后因网页账号池空回 503。9084 对 POST 模型端点恒把 `reqChannel` 置为 `'dumate'`（`src/web-gateway.js:686-693`），故 region 规则生效回 403 `region_not_available`。
- 最小复现：`keys.json` 放 `{region:'intl'}` 的登记 key，分别向 9080/9084 发 `POST /v1/chat/completions`（`{"model":"model-text","messages":[{"role":"user","content":"hi"}]}`）；9080 返回 503 `channel dumate unavailable: …`，9084 返回 403 `{error:{code:'region_not_available',type:'authentication_error',…}}`。Anthropic `/v1/messages`、Google `/v1beta/models/model-text:generateContent` 同型。仅当 Key 同时配了 `channel` 或 `model_allowlist` 时 9080 才进入预读分支并在两侧一致回 403（探针 `region+channel` 已确认）。

### P10-2 根因与最小复现

- 根因：9080 在 404 兜底前有重复 `/v1` 前缀检测（`src/server.js:3898-3915`，写日志 + `code:'duplicated_v1_prefix'` + `hint`）；9084 没有该分支，仅走通用 404（`src/web-gateway.js:747-749`）。
- 最小复现：带有效 key `GET /v1/v1/models`：9080 → 404 带 `code:'duplicated_v1_prefix'` 与 `hint`；9084 → 404 仅 `Not found: /v1/v1/models`。

## 设计决策

### 1. 只新增文件

- `test/contract-matrix.test.js`：矩阵测试主体（顶层 `test/*.test.js`，被 `run-all.js` 自动纳入）。
- `src/contract-matrix.js`：纯数据与断言辅助（常量目录/协议表、cell 命名与错误包装、协议封套断言、清单签名归一化、已知不一致 todo 映射）。**不 import 任何运行时业务模块、不读盘、不发请求**；仅测试使用。
- `docs/superpowers/specs/2026-12-25-contract-matrix-design.md`、`docs/superpowers/plans/2026-12-25-contract-matrix.md`、`docs/LANDING-2026-12-25-P10.md`。
- 严禁修改任何已存在文件（P8 批已合入后基线干净，本批所有改动都在新文件里）。

### 2. 矩阵组织（表驱动 + 每格独立子测试）

维度：入口 `9080 | 9084` × 协议 `openai | anthropic | google` = **6 个协议×入口组合**；协议特定契约（Anthropic 分页、Anthropic/Google count_tokens、重复 /v1）按协议显式建模。

每个矩阵格用 `t.test(cellId, opts, fn)` 独立子测试，格名形如 `[9080 × openai × missing-key-401]`；`src/contract-matrix.js` 的 `withCell(cell, fn)` 在异常消息前再缀一次格名，确保单测输出能定位到具体一格。所有断言校验实际内容（id 集、字段键集合、值类型/取值、错误 body 精确形状、跨载体/跨协议归一化后的深比较），不写只断言 200 的空壳。

**契约家族与格数（共 136 格 + 2 个顶层测试壳）**：

| 家族 | 协议×入口覆盖 | 格数 | 断言内容 |
|---|---|---|---|
| `models-list` | 6 组合全覆盖 | 6 | 各协议清单字段/键集合、期望目录 id 集、时间戳可解析、`owned_by`/`supportedGenerationMethods` |
| `models-mapping` | 每入口跨三协议 | 2 | 同入口三协议 id 对齐（Google 扣文档化 dropIds）、`display_name/displayName`/`owned_by`/`model_call_name` 映射一致 |
| `models-retrieve` | 6 组合全覆盖 | 6 | 单模型检索的协议形状与清单行一致 |
| `models-retrieve-404` | 6 组合全覆盖 | 6 | 未知模型 404 的协议封套/字段/消息 |
| `models-pagination` | Anthropic × 2 入口 | 2 | limit/after_id/before_id/反向翻页/夹取/非法参数 400 |
| `anthropic-version` | Anthropic 判据 × 2 入口 × 3 场景 | 6 | 清单形状切换、错误形状切换、坏百分号 400 双形状 |
| `auth-carriers` | 6 组合全覆盖 | 6 | 5 种载体等价（归一化去时间戳比较）+ 3 组头/query 优先级 |
| `auth-alias-paths` | Anthropic × 2 入口 | 2 | `/messages`、`/api/v1/messages` 及 count_tokens 别名 401 封套一致 |
| `count-tokens` | Anthropic/Google × 2 入口 × 成功/错误 | 8 | 两侧同值同形（10 / 28 / 7 / 0）、三别名、错误封套、413、坏编码、未知模型 |
| `error-envelopes` | 6 组合 × 13 场景 | 78 | 见下表 |
| `key-discovery` | 6 组合全覆盖 | 6 | 异通道/region 空清单、白名单清单、被禁单取 404、被禁 POST 403 |
| `paused-503` | 6 组合全覆盖 | 6 | 暂停闸门三协议封套 + `/health` 仍 200 |
| `duplicated-v1` | OpenAI 形状 × 2 入口 | 2 | 重复 `/v1` 404 code/hint 提示 |

**error-envelopes 的 13 个场景**（每场景 × 2 入口 × 3 协议 = 6 格，共 78 格）：

1. `missing-key-401`；2. `bad-key-401`；3. `disabled-key-403`；4. `channel-not-allowed-403`；5. `model-not-allowed-403`；6. `region-only-403`（P10-1：9080 三格为 known-todo）；7. `region-plus-channel-403`（确认缺陷边界，两侧通过）；8. `invalid-json-400`；9. `top-level-nonobject-400`；10. `field-type-400`；11. `not-found-404`；12. `body-too-large-413`（含 `Connection: close`）；13. `quota-exceeded-429`（独立配额 key，先 400 消耗额度再 429，含 `Retry-After` 与 `reset_at`）。

### 3. 已知不一致的「只测不修」处理

- 矩阵仍按**期望的同语义契约**写严格断言，不把错误行为当正确来锁。
- `src/contract-matrix.js` 导出 `KNOWN_DIVERGENCE_TODO`，仅登记 4 个格：P10-1 的 `9080 × {openai,anthropic,google} × region-only-403`（3 格）、P10-2 的 `9084 × openai × duplicated-v1-404`（1 格）。
- 默认运行（`node test/run-all.js`）下这 4 格以 node:test 的 `{ todo: 'KNOWN-DIVERGENCE P10-x …' }` 标记：断言仍执行并在失败时输出期望/实际，但套件退出码保持 0（不阻断全量回归）。
- 设 `CONTRACT_MATRIX_STRICT=1` 时去掉 todo 标记，严格复现 4 格失败（用于验收/审计）；修复后 strict 运行自然全绿，再把对应登记从 `KNOWN_DIVERGENCE_TODO` 删除即可。
- 落地记录逐条列期望 vs 实际、最小复现请求、涉及文件与行号，交由主控决定另派修复批次。

### 4. 离线与隔离

- 测试全程离线：只打随机回环端口，不打真实上游；所有请求场景都在鉴权/校验/本地估算/路由早拒路径内，不进入上游转发。
- 两入口各自使用 `test/helpers/tmpdir.js` 的 `tmpDir` 临时 `DUMATE_ADMIN_DATA`（自动清理），`DUMATE_POOL_STATE` 指向同临时目录；`DUMATE_AUTOSTART=off`、`DUMATE_EXPOSE_CATALOG=0`、千问/TRAE/Qoder autostart 全 off；`DUMATE_MAX_BODY_MB=1` 用于确定性触发 413。
- 暂停矩阵单独起一对带 `traework-runtime.json:{gatewayPaused:true}` 的临时进程，用完即杀。

## 明确不做

- 不修改任何既有 `src/**`、`test/**`、`docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`CHANGELOG.md`、`README.md`、`CLAUDE.md`、`.github/`、`package.json` 与锁文件。
- 不修 P10-1 / P10-2（发现但未修，交主控另派）。
- 不测真实上游成功响应/流式内容/额度账本（已有既有单测与 live 门槛覆盖）；不触网、不写库里签到/积分。
- 不新增依赖、不改发布流程、不 push、不发版、不打 tag。
