# P26 设计稿：管理端输入面的抛错入口、请求错/服务错分类、用量统计的 499 口径

日期：2026-12-25　批次：P26（迭代批次十九）　基线：`develop` @ `a32f261`

## 0. 本批的起点

P25 只修了 `admin/routes/reqlogs.js` 一处参数解码，并在落地记录与 BACKLOG 里明写了两件事：

1. `admin/router.js` 的**路径参数解码**是同类问题且刻意未修（`find()` 的 `m.slice(1).map(decodeURIComponent)`）；
2. admin 的 catch 把任何异常都收成 `500 {error:"internal_error"}`，调用方分不清「我传错了」与「服务炸了」。

本批把这两件收了，并另挑一处稳健性缺陷。

| 条目 | 一句话 | 现状判定 | 严重度 |
| --- | --- | --- | --- |
| ① | admin 侧「把用户输入直接交给会抛错的内置函数」的入口逐处盘点 | 51 处 `decodeURIComponent` 中 50 处会把坏编码变成 500；其余五类内置函数无用户输入注入面 | 返回不稳定结构（中危） |
| ② | 请求错 / 服务错在响应上不可区分 | 请求体超限是 413 的语义却回 500；坏编码同 | 口径错（中低危） |
| ③ | `/api/admin/stats/*` 仍把 499（客户端中断）算失败 | 与请求日志页、Key 自查（P22-3/P24-3）矛盾 | 展示错/计数错（低危、必错） |

## 1. 条目①：盘点方法与结论

### 1.1 判据

只找**同时满足**两条的位置：输入来自 `req.url` / `req.headers` / 请求体，且被交给一个「坏输入会抛异常」的内置函数。逐类判：

| 内置函数 | 坏输入的行为 | 本批判定 |
| --- | --- | --- |
| `decodeURIComponent` | 抛 `URIError: URI malformed` | **唯一**真正会因用户输入抛错的入口（50 处需修 + 1 处已有 try/catch） |
| `JSON.parse` | 抛 `SyntaxError` | 请求体入口已回 400 `invalid_json`；其余全是读磁盘/解析上游帧，都有 catch 或按「坏文件按空账本」处理 |
| `new Date(x).toISOString()` | 抛 `RangeError: Invalid time value` | 会抛，但输入是账号库/保活状态文件，**不是** URL/query/body → 本项范围外，登记不改 |
| `path.join` / `path.resolve` | 不抛，但会路径穿越 | 唯一接用户输入的是 `storage.js` 的 `validateName`，白名单已齐；其余文件名来自常量表 |
| `new RegExp(动态串)` | 抛 `SyntaxError` | 全部 `$\{k\}` / `CLIENT_IDS` 都是**代码内常量**键名，无注入面 |
| `parseInt` / `Number` / `Date.parse` | 不抛（NaN） | 不改 |

### 1.2 为什么 decodeURIComponent 这一类的面这么大

管理端每个列表端点都自己写了一份 `const q = (k) => decodeURIComponent((req.url.match(...) || [])[1] || '')`——19 个文件、40 处重复实现。重复就是漂移的来源：P25 只在 reqlogs 里换了写法，其余 18 个文件仍是原样。

### 1.3 修法

新增 `src/admin/qs.js`，**两个**函数，语义不同（故意不合并）：

| 函数 | 语义 | 给谁用 |
| --- | --- | --- |
| `safeDecode(raw)` | 永不抛；`null/undefined → ''`；解码失败 → **原样返回** | 结果直接参与字符串运算的调用点（`region=` 后接 `.toLowerCase()`、`model=` 后接 `.replace()`）——返回类型不变成 `null`，语义只从「抛错」变「不抛」 |
| `decodeParam(raw)` | 缺失或失败 → `null`（= 该参数没给） | 分页/枚举参数；P25 在 reqlogs 里定的语义，本批收口成唯一实现 |

为什么 `safeDecode` 失败时回原样而不是空串：坏值会落进各 handler 已有的「未知值 → 缺省」分支（`channels.normalize('%zz')` → `''` → 全部通道；`region` 不匹配 → 全量视图），效果与 P25 的「坏值视同未给」相同，但不需要每个调用点再写一次 `|| ''`。若返回空串，则「用户明明传了 `region=XX` 但拼错」和「没传」在日志里无法区分。

### 1.4 路径参数

`router.find()` 改成 `m.slice(1).map((s) => safeDecode(s))`：坏路径段原样交给 handler，由 handler 判非法——`GET /api/admin/reqlogs/%zz` 里 `Number('%zz')` 是 `NaN`，路由自己的 `if (!Number.isFinite(ts)) return sendJSON(res, 400, { error: 'ts 非法' })` 就把它拦成 400。**不改成 404**：路径段存在、只是内容非法，404 会把「参数错」说成「资源不存在」。

## 2. 条目②：请求错 / 服务错的分类

### 2.1 分类表

| 异常 | 归因 | 响应 |
| --- | --- | --- |
| `RequestError(status, code)` | 调用方明确抛出的请求错 | 原状态码 + `{ error: code }` |
| `URIError` | 解码失败（URI malformed） | 400 + `{ error: 'invalid_encoding' }` |
| 其余 | 未知（服务端错） | 500 + `{ error: 'internal_error' }`（**逐字不变**） |

### 2.2 三个决定的理由

1. **用 `instanceof` 而不是读 `err.status`**：admin 的异常全部同进程抛出，不跨序列化边界；读字段会让任何第三方库里带 `status` 的错误（fetch/undici 的错误对象、上游 SDK）被误判成 4xx。
2. **不改字段形状**：全部 4xx/5xx 仍是 `{ error: <string> }`——前端按 `error` 取值/展示，加 `message`/`detail` 会改已有解析路径。已有 4xx（`invalid_json` / `admin_only` / `unauthorized` / `not_found` + `path`）一字未动。
3. **请求体超限 → 413 `body_too_large`**：这是 HTTP 语义上最准确的码（RFC 9110 §15.5.14），且与网关侧 `body-limit.js` 的 413 同码，客户端不需要为两个入口写两套判据。

### 2.3 出口唯一

分类只在 `router.sendError(res, err)` 一处实现；`admin/server.js` 的两个 catch（同步入口 + 路由 promise 链）都改成调它。这样「新加一条路由就忘了分类」不可能发生——catch 是入口级的，路由不需要知道分类存在。

## 3. 条目③：用量统计的 499

### 事实

`src/admin/routes/stats.js` 的 `summarize()` 用 `failed: rows.length - ok.length`（`ok` = 2xx/3xx），`/daily` `/by-model` `/by-path` 用 `status >= 400 || status === 0` —— 两处都把 **499（客户端主动中断）**算成失败。而：

- `reqlogs.js`（P21-2）：`type=err` 排除 499、`type=cancel` 单列、会话聚合计 `cancelled`；
- `key-usage.js`（P22-3 / P24-3）：`failed` 排除 499、单列 `cancelled`。

于是同一条「用户按了 Esc」的请求，在「用量统计」里是失败、在「请求日志」里是取消。P22-3 的落地记录把这条写成了不变量：**同一条账本行在两个页面必须同判**。

### 决定

- `summarize()`：`failed = rows.length - ok.length - cancelled`，新增 `cancelled`；无 499 时数值与旧口径**逐字相同**。
- `/daily` `/by-model` `/by-path`：判据换成 `isFailed(r)`（`>=400 || ===0` 且非 499），每个桶新增 `cancelled`（无 499 恒 0）。
- `/recent` 的 `status=` 过滤不动（按码筛是它的语义）。

## 4. 明确不做

- 不改 `DUMATE_INFO_KEEPALIVE_NONSTREAM` 默认值（P23 待拍板项）。
- 不动 `protocol-error.js`（网关协议封套）——本批只碰 admin 侧的**通用错误体**。
- 不动 `keepalive.js` / `qwenwork.js` 的 `new Date(x).toISOString()`：会抛 RangeError，但输入不是请求面，且「只修一处稳健性」的纪律不允许顺手扩面（登记 BACKLOG）。
- 不把坏路径段改成 404（见 1.4）。
- 不引入 URLSearchParams 重写（`logs.js` 的 `+` → 空格 语义是既有行为，改它会动正常搜索结果）。
