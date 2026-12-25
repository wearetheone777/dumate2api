# P17 设计稿：直连真实失败路径 / 两端口五类失败对照 / 一处稳健性缺陷

> 批次：P17（2026-12-25）｜分支 `feat/p17-20251225`｜基线 develop `74313bc`｜全程离线

## 0. 范围与前提

P16 留了一条明确未闭环：**直连通道的真正凭证/签名失败路径一个都没测到**——当时靠
`src/direct-fail-inject.js`（`DUMATE_DIRECT_FAIL_INJECT`）在 `handleDirectChannel` 的 try 内抛一次
模拟失败。注入只能证明「收尾封套对不对」，不能证明「provider 自己的失败分支会不会崩、状态码对不对」。

本批三件事，做完即收工：

1. 把**能在离线条件下确定性构造**的直连失败分支做成**不依赖注入钩子**的真实回归；
   构造不出来的逐条写明为什么 + 人工验证一次的方法。
2. 9080 / 9084 在五类上游失败下的 `code`/`type`/`Retry-After`/HTTP 状态码对照表，
   修掉仍不一致的格（**不动** P13-2 已定的「9080 chat 上游失败体原样透传」）。
3. 一处仍会误判成功/误判失败/返回不稳定结构/丢计数的真实缺陷，修掉 + 回归测试。

已定口径不动：9080 chat 通道的上游失败体**原样透传**；不发版、不 push、不改版本与依赖锁、不改 CI。

## 1. 条目①：直连通道真实失败路径可测化

### 1.1 探针实测（2026-12-25，9080 子进程 + 四通道，无 `DUMATE_DIRECT_FAIL_INJECT`）

A. **没有账号**（四通道 × 三协议）：失败发生在**路由层的通道就绪判定**
（`router` → provider `status()`），不是 provider 内部：

| 通道 | 状态 | 文案 |
|---|---|---|
| `traework/` | 503 | `channel traework unavailable: 没有可用账号（需先登录）` |
| `qoder/` | 503 | `channel qoder unavailable: 尚未添加 Qoder 账号（需先登录一次）` |
| `workbuddy/` | 503 | `channel workbuddy unavailable: 没有可用账号（…导入客户端登录态…）` |
| `qwen/`（前缀是 `qwen` 不是 `qwenwork`；写错回 400 `unknown_channel`） | 503 | `channel qwenwork unavailable: 尚未添加千问账号（需先登录一次）` |

三协议封套都正确（Anthropic `{type:'error'}` / Google 数字 `code`+`status` / OpenAI），无 `Retry-After`（上游没给，不编造）。

B. **账号齐全但全部软冷却**（四份 `*-accounts.json` 各一条 + `pool-state.json` 写 `cooldown:{kind:'soft'}`）：
这一格才真正进 provider 的选号失败分支：

| 通道 | 改前实测 | 判定 |
|---|---|---|
| `qwen/` | 429 + `Retry-After: 45` + `code:rate_limit_exceeded` | 正确（`cooldown.attributeNoAccount` 四态归因） |
| `traework/` | 503 + 无 RA + `code:upstream_error` | 正确（冷却/禁用/在途满同一句 503） |
| `qoder/` | **502 + `opts is not defined`** | **缺陷**：`noAccountError()` 读了不存在的 `opts`（`ReferenceError` 被外层 catch 当 502 回出去），429+RA 的软冷却分支永远走不到 |
| `workbuddy/` | **502 + `WorkBuddy 没有可用账号，请先到账号管理导入`** | **缺陷**：全冷却时落到 `noRegionAccountError()` 的「没账号」文案 + 默认 502——状态码与文案都不对 |

C. **wasm 缺失 / COSY 签名 / OAuth 过期 / 排队超时**：需要真二进制或真凭证，离线不可确定性构造
（详见 §1.3）。

### 1.2 设计

新增 `test/p17-direct-real-failures.test.js`（真实 HTTP，`test/helpers/start-gateway.js`）：

- 用例 1「没有账号 → 路由层 503」：四通道 × 三协议，断言状态码、封套形状、**无** `Retry-After`、不泄漏内部 ReferenceError。
- 用例 2「全部软冷却 → provider 选号失败」：四通道 × 三协议，断言
  - `qwen/`：429 + `code:rate_limit_exceeded` + `Retry-After` ∈ [1,120]；
  - `traework/`：503 + `code:upstream_error`；
  - `qoder/`：429 + `code:rate_limit_exceeded` + `Retry-After`（本批修复后）；
  - `workbuddy/`：429 + `code:rate_limit_exceeded` + `Retry-After`（本批修复后，与千问/Qoder 同口径）。

修复两处（都在「失败分支自己写错」这一层，不改成功路径）：

1. `src/qoder/index.js`：`noAccountError(usable, model)` 内读 `opts.key`，而 `opts` 不在作用域
   → 签名补 `opts = {}` 并由调用点传入，软冷却分支恢复 429 + `retryAfterMs`。
2. `src/workbuddy/index.js`：`pickCandidate` 返回 null 时循环直接 `break`，`lastErr` 仍为 null，
   末尾落到 `noRegionAccountError()`（「没账号」文案 + 默认 502）。新增 `poolNoAccountError`：
   软冷却 → 429 + `retryAfterMs`（与千问/Qoder 同口径），其余 → 503「全部处于冷却/禁用/在途满」。
   `noRegionAccountError` 只留给「真的没账号」。

### 1.3 只能人工验证的（离线构造不出来的）

| 失败面 | 为什么离线不行 | 人工验一次的方法 |
|---|---|---|
| qwenwork wasm 缺失 | 正常安装路径上是真二进制；测试机没有对应宿主运行时，把路径指向不存在的文件只是「配置错」，不是运行时缺失 | 真机上把 `DUMATE_QWENWORK_WASM` 指向不存在的文件起 9080，发一发 `qwen/<model>`，要求 4xx/5xx 带可读原因且不是 502 这类内部错 |
| Qoder COSY 签名失败 | 签名用本地密钥对真请求签名，验签失败要上游真的拒 | 真机把系统时钟拨快 >5 分钟后发 `qoder/` 请求，确认回 401/403 + 稳定 code，且账号进短冷却而不是被打死 |
| TRAE / Qoder OAuth 过期 | 需要真 refresh token 与上游的 401 | 真机把账号文件里的 `accessToken` 改成过期值、`refreshToken` 保留有效，发请求，确认自动刷新重试一次后成功（失败时 401 + 稳定 code） |
| 上游排队/限流真超时 | 要上游真返回排队信封（`10605` / `429`） | 真机并发打同一账号到触发排队，确认 429 + `Retry-After` 与池冷却一致（qoder 是 5s 短冷却） |

这四项**不进**回归（依赖真凭证/真网络），本批只补 A/B 两类真实路径。

## 2. 条目②：五类失败 × 三协议 × 两端口对照表

### 2.1 接缝与实测（改前）

两端口消费的**都是** `src/web-pool.js` 的 `callWithFailover`（9080 经 `fallback-web` 包成伪上游响应），
而 9084 走 https 到固定云端域（`GATEWAY_HOST` 只接受主机名，不接受 host:port），**离线起不了真套接字假上游**。
所以用 `NODE_OPTIONS=--require` 预载桩（`test/helpers/p17-web-pool-stub.js`），把池的两个出口换成
**callWithFailover 真实返回形状**的五类结果；HTTP、两端口的封套处理、埋点、日志全是真的。

五类失败在池的聚合形态：

| 类 | ok | status | json | 说明 |
|---|---|---|---|---|
| 上游超时 | false | 502 | — | `errors[{status:0,error:'timeout'}]`；网络层失败统一 502（0 会被客户端当无错） |
| 连接重置 | false | 502 | — | 同上，`error:'read ECONNRESET'` |
| 上游 5xx | false | 502 | `{error:{…}}` | 末次尝试的上游错误体被原样带回 |
| 上游 429 | false | 429 | `{error:{…}}` + `retryAfterMs` | 限流是账号级，换号有意义 |
| 上游非 JSON | **true** | 200 | **null** | `raw` 是 HTML/空体——池只判 2xx |
| JSON 缺关键字段 | **true** | 200 | **{}** | 空对象也是「2xx + 合法 JSON」 |

改前实测（`status / code / type`）：

| 类 | 9080 OpenAI | 9084 OpenAI | 9080 Anth | 9084 Anth | 9080 Google | 9084 Google |
|---|---|---|---|---|---|---|
| 超时 | 502 / code=`-` / api_error | 502 / upstream_error | 502 / upstream_error | 502 / upstream_error | 502 / 502 / UNAVAILABLE | 客户端超时（0 字节） |
| 重置 | 同上 | 同上 | 同上 | 同上 | 同上 | 客户端超时（0 字节） |
| 5xx | 502 / code=`-` / **server_error**（原样透传） | 502 / upstream_error | 502 / upstream_error | 同左 | 502（消息二次包装） | 502 / UNAVAILABLE |
| 429 | 429 / code=`-` / rate_limit_error + RA | 429 / rate_limit_exceeded + RA | 429 / rate_limit_exceeded + RA | 同左 | 429（消息二次包装）+ RA | 429 / RESOURCE_EXHAUSTED + RA |
| 非 JSON | **200 + HTML** | 502 / upstream_error | 502 | 502 | 502 | 502 |
| 缺字段 | **200 空对象** | **200 空对象** | 200 空消息 | 200 空消息 | 200 空候选 | 200 空候选 |

**9084 Google 两格「客户端超时」的成因**：桩给的 `status` 是 0，`web-gateway` 直接
`sendJSON(res, 0, …)` → `writeHead(0)` 抛 `ERR_HTTP_INVALID_STATUS_CODE`，响应永远发不出去，
客户端 8s 超时拿到 0 字节。真实池不会回 `status:0`（非流式统一 502、流式 504/502），
但这是 `web-gateway` 的输入校验缺口——本批按「非法状态一律 502」修掉，并加回归守卫。

### 2.2 修的格（只修不一致，不动透传口径）

1. **9080 OpenAI 非 JSON = 200 + HTML**（9084 是 502 `upstream_error`）：
   `fallback-web` 成功分支把 `r.raw` 原样推出，OpenAI 直通路径不再解析 → 客户端把 HTML 当回答。
   修：`r.ok && !r.json` 的非流式请求按 502 `upstream_error` 处理（与 9084 的 P15-3 同一判据）。
2. **9080 OpenAI 超时/重置的自拼失败体缺 `code`**（9084 是 `upstream_error`）：
   无上游错误体时 `fallback-web` 自拼 `{error:{message,type}}`。修：带上
   `protocol-error.upstreamFailureCode` 的稳定 `code`（429 → `rate_limit_exceeded`，其余 → `upstream_error`），
   429 的 `type` 同步为 `rate_limit_error`。**有上游错误体时仍逐字节透传**。
3. **9084 Google 的 status 校验**：`r.status` 非法（0/<400/>599）一律按 502，不再 `writeHead(0)`。
4. **不改**：
   - 9080 OpenAI 5xx/429 的**上游错误体原样透传**（`code` 缺失、`type` 是上游自己的）——P13-2 口径；
   - 9080 Google 的 `message` 被包成 `Upstream error: {…}`——只影响文案，不影响 `code`/`status`/`Retry-After`/`HTTP`；
   - 9084 多一个 `details` 数组（尝试链诊断，9080 的透传体里本来就没有）。

### 2.3 回归

`test/unit/p17-upstream-failure-matrix.test.js`：表驱动 30 格（5 类 × 3 协议 × 2 端口），
逐格断言 `status` / `code` / `type` / `Retry-After`；外加两格守卫：
「池回 status:0 不得挂死」与「9080 chat 的上游错误体仍原样透传」（防顺手把透传也套上封套）。

## 3. 条目③：一处稳健性缺陷

### 3.1 选定：上游 200 + JSON 缺关键字段 → 两端口都当成功

探针实测（§2.1「缺字段」行）：上游回空对象（真实形态：中间层清空 body、上游换字段名、
空信封），9080 与 9084 的六格全部 **200**——OpenAI 200 空对象、Anthropic 200 空 content、
Google 200 空候选。即「上游没给出任何可用内容」这个事实两端都判成功，客户端拿到**空回答**，
计费/日志却记一条成功。属于「误判成功」，且离线可确定性构造。

### 3.2 设计

新增 `src/upstream-shape.js`，**一条判据**：2xx 的 JSON 是普通对象且**至少有一个内容载体字段**
（`choices` / `output` / `output_text` / `content` / `completion` / `candidates`）存在。

- 判据刻意窄：只看载体**在不在**，不看内容是否非空——`choices: []` / `content: []` 仍算可用
  （工具调用、思考块、安全拒答都是「content 为空但语义完整」的合法回答，网关不该替上游解释）。
- 带 `error` 的 200 体不在此判（走既有的 `statusFromBodyError`，另一条已闭路径）。
- **不分入站协议**：两个入口的上游都只会吐 OpenAI chat 形状（9084 三个 handler 都先翻成
  OpenAI 请求、回来再翻回各自协议；9080 的 fallback-web 直接把 OpenAI JSON/SSE 交给四个协议
  处理器复用）。首版曾按入站协议分别判，结果 9084 的 Anthropic handler 拿到的其实是
  `choices` 形状 → 误杀（被既有单测 `web-gateway-anthropic-tools` / `web-gateway-observability` 抓到）。

调用点：
- `src/web-gateway.js`：三个 handler 在 `hasUsableUpstreamJson` 之后补形状判定，不通过 →
  502 + `upstream_error` + 三协议封套 + `Retry-After`（文案 `Upstream response missing required fields`，
  与「不是 JSON」区分开，排障时是两件事）。
- `src/fallback-web.js`：非流式成功分支推出前判形状，不通过 → 走失败分支（502 + `upstream_error`）。

### 3.3 为什么是这一处（而不是别的候选）

- 候选「`web-gateway` 收 status:0」：真实池不产生 status:0（§2.1），属输入校验缺口 →
  已在条目②按守卫修掉，不重复认领。
- 候选「`key-quota` 跨零点丢当日末尾计数」：读码确认未落盘增量在跨零点时按设计丢弃
  （注释写明「重启丢当日末尾几秒，对软限制可接受，账本仍在可对账」）→ **查证但不成立**。
- 候选「`keys.js` 用量计数」：`reqlog.record` 是单一写入口，没有第二条计数路径 → **查证但不成立**。

## 4. 测试与验收

- 新增：`test/p17-direct-real-failures.test.js`（2 用例 / 24 格）、
  `test/unit/p17-upstream-failure-matrix.test.js`（3 用例 / 30 格表 + 2 格守卫）、
  `test/unit/p17-upstream-shape.test.js`（4 用例：纯判据 + 9084 三协议 + 不误伤 + 9080 链路），
  以及共用桩 `test/helpers/p17-web-pool-stub.js`。
- 全量：`node test/run-all.js` **连续三次**全绿；`node test/verify-release-hygiene.js` 全绿；
  契约矩阵默认与 `CONTRACT_MATRIX_STRICT=1` 都全绿。
- 压测：三个新测试各连跑 ≥10 次 100% 通过（都是「同一请求多次」的稳定性面）。
