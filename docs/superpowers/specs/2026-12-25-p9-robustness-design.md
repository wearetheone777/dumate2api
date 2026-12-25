# P9 批：网关鲁棒性残余缺陷修复设计（2026-12-25）

> 本批为 Bunny 预授权的自主迭代，条目经只读探针复现确认，无需用户逐条拍板、不涉及发版推送。
> 工作树 `.worktrees/feat-p9-robustness-20261225`（分支 `feat/p9-robustness-20261225`，基于 `develop` @ `fb98474`，含 P10 契约矩阵批）。
> 受保护对象不触碰：`test/contract-matrix.test.js`、`src/contract-matrix.js`、`docs/LANDING-2026-12-25-P10.md`、`docs/superpowers/**/2026-12-25-contract-matrix-*`。

## 探针复现与条目挑选

只读盘点 `docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`docs/LANDING-2026-12-25-P9.md`（P8 批）、P10 落地记录与 `src/**` 后，对候选方向逐一探针复现：

- **额度与配额链路**：`key-quota.js` 的 P8-B 落盘用唯一 tmp + 原子 rename，主账本在崩溃/磁盘满时不损坏（已验证）；但残留 tmp 永不清理，长期累积。→ 成立，做 P9-B。
- **路由组与 failover 确定性**：鉴权段对组名用 `groupTargets`+`validate(targets)`，与分发同 key 同步，故「分发时全 key 拦截」不可达（已排除该假设）；但 `resolveWithGroup` 全成员不可用回 503，三协议入口却用客户端错误类型封套（语义错配）；运行时换成员耗尽只回首个成员错误，可诊断性不足。→ 成立，做 P9-A、P9-D。
- **上游响应解析边界**：SSE 跨 chunk 行切分与畸形 JSON 已妥善处理；但 `buffer.split('\n')` 留尾行、`end` 时不处理残留，无尾换行的最后一个 `data:` 事件被丢弃。→ 成立，做 P9-C。
- **管理端输入校验与鉴权**：`daily_limit`/`expires_at`/`ip_allowlist`/`account_allowlist`/`channel` 均有清洗，`/v1/usage` 只回本 key 且不含 hash/plain，admin 鉴权 scrypt+签名，未见越权或泄露。→ 不成立，不选。
- **会话与并发**：`check()` 同步串行，无内存竞态；跨天 pending 丢弃属设计内软限制。→ 不成立，不选。

## 条目设计

### P9-A 路由组全部不可用的错误封套语义

**根因**：`src/upstream-router.js` 的 `resolveWithGroup` 在成员全不可用时返回 `{error, errorStatus:503}`（暂时性故障），但 `src/server.js` 三处协议入口把它当普通 400 类错误封套：
- OpenAI（`:2426`）：`{error:{message, type:'invalid_request_error', code:503}}`
- Google（`:2802`）：`{error:{message, code:503, status:'INVALID_ARGUMENT'}}`
- Anthropic（`:3058`）：`{type:'error', error:{type:'invalid_request_error', message}}`

暂时性不可用被标成客户端错误类型，按 `error.type`/`status` 分流的客户端会误判为请求本身有问题。

**设计**：在 `src/protocol-error.js` 增加共享辅助 `routeGroupErrorBody(protocol, message, skipped)`，按 `errorStatus===503` 选服务端错误类型：OpenAI `server_error`、Google `UNAVAILABLE`、Anthropic `overloaded_error`；保留 400 类给真正坏请求。三处入口在 `route.errorStatus===503` 时改走该辅助，其余路径逐字节不变。

**测试**：临时网关 + 路由组全成员不可用，断言三协议错误类型为服务端类；对照坏模型 400 仍为客户端类。

### P9-B key-quota 崩溃/磁盘满残留 tmp 清理

**根因**：`src/key-quota.js` 的 `flushPending` 写 `${FILE}.${pid}.tmp` 后原子 rename；崩溃或磁盘满时 writeFileSync 失败/进程中断，tmp 残留且无任何清理逻辑，长期累积陈旧文件。

**设计**：`flushPending` 在锁内写前，清理非本进程的陈旧 tmp（mtime 超过 `filelock` 的 STALE_MS 或对应 pid 已不存活），保留本进程正在写的 tmp。清理失败不阻断主流程。

**测试**：预置陈旧 tmp（不同 pid、旧 mtime），flush 后被清理、主账本正确；本进程 tmp 不被误删。

### P9-C SSE 收尾残留行处理

**根因**：`src/google.js` / `src/responses.js` / `src/anthropic.js` 的 SSE 解析用 `buffer.split('\n')` 并 `buffer = lines.pop()` 留尾行，但 `upstreamRes.on('end')` 收尾时不处理残留 buffer，上游若以无尾换行结尾，最后一个 `data:` 事件（常是 usage 或末帧）被静默丢弃。

**设计**：把行解析抽成模块内共享函数，`end` 回调里对残留 buffer 再跑一次行解析（复用同一函数），再发收尾帧。不改变跨 chunk 与畸形 JSON 的既有处理。

**测试**：mock 上游 SSE 以无尾换行结尾，断言最后一个事件被发出、usage 不丢。

### P9-D 路由组运行时耗尽的非破坏性诊断

**根因**：`src/server.js` 的 `dispatchDirect` 组内成员运行时全部失败/跳过时，`respondDirectError` 只回首个成员的上游错误，客户端看不出是「组耗尽」，跳过原因仅落在埋点 `req._attempts`。

**设计**：组耗尽且未发头时，错误体在保留既有 `type`/`message`/`status` 基础上，新增非破坏性诊断字段 `route_group:{name, attempted, exhausted:true}`（不删不改既有字段）；已发头路径保持原样。

**测试**：临时网关 + 路由组，首个成员上游失败、后续成员被约束跳过，断言错误体带组耗尽诊断且既有字段不变。

## 验证

每条目 TDD 先红后绿；全量 `node test/run-all.js` + `node test/verify-release-hygiene.js`；合回本地 develop（ff 优先，未 push/未发版）。