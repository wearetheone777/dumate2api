# P9 批鲁棒性修复 Implementation Plan

> **For agentic workers:** 内联执行（executing-plans 口径），每条目 TDD 先红后绿，频繁提交。

**Goal:** 修复 P8/P7 之后网关鲁棒性的 4 个残余缺陷：路由组 503 封套语义、key-quota tmp 残留、SSE 收尾残留行、路由组运行时耗尽诊断。

**Architecture:** 共享辅助收敛到 `src/protocol-error.js`；key-quota 在锁内加 tmp 清理；SSE 行解析抽共享函数供 `end` 复用；dispatchDirect 组耗尽加非破坏性诊断字段。全部离线可测。

**Tech Stack:** Node.js（WSL v26.13.1）、node:test、临时网关 HTTP 桩。

## Global Constraints

- 只提交本地，不 push / 不发版 / 不打 tag / 不改 package.json 版本号、依赖、锁文件。
- 严禁修改 `test/contract-matrix.test.js`、`src/contract-matrix.js`、`docs/LANDING-2026-12-25-P10.md`、`docs/superpowers/**/2026-12-25-contract-matrix-*`。
- 测试必须离线，不打真实上游；会发请求的测试钉 `DUMATE_ADMIN_DATA` 到临时目录。
- WSL 内 node：`export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH`。
- 不触碰受保护对象：WorkBuddy #67、wb2api(7863)、claude-remote(5700)/glados、magpie 配置、aiControl、本地库签到/积分记录。

---

### Task 1: P9-A 路由组全部不可用的错误封套语义

**Files:**
- Modify: `src/protocol-error.js`（新增 `routeGroupErrorBody`）
- Modify: `src/server.js:2419-2426`（OpenAI）、`:2796-2802`（Google）、`:3052-3058`（Anthropic）三处入口
- Test: `test/unit/route-group-unavailable-envelope.test.js`（新建）

**Interfaces:**
- Produces: `routeGroupErrorBody(protocol, message, skipped)` 返回对应协议的服务端错误封套对象。

- [ ] Step 1: 写失败测试 `test/unit/route-group-unavailable-envelope.test.js`，临时网关 + 路由组全成员不可用，断言 OpenAI `type==='server_error'`、Google `status==='UNAVAILABLE'`、Anthropic `error.type==='overloaded_error'`。
- [ ] Step 2: 跑测试确认 RED（当前为 `invalid_request_error`/`INVALID_ARGUMENT`）。
- [ ] Step 3: 在 `src/protocol-error.js` 实现 `routeGroupErrorBody`，三处入口 `route.errorStatus===503` 时改走它。
- [ ] Step 4: 跑测试确认 GREEN；对照坏模型 400 仍客户端类。
- [ ] Step 5: 提交。

### Task 2: P9-B key-quota 崩溃/磁盘满残留 tmp 清理

**Files:**
- Modify: `src/key-quota.js`（`flushPending` 锁内写前清理陈旧 tmp）
- Test: `test/unit/key-quota-tmp-cleanup.test.js`（新建）

**Interfaces:**
- Produces: `flushPending` 写前清理非本进程陈旧 tmp；`flushNow` 行为不变。

- [ ] Step 1: 写失败测试，预置陈旧 tmp（不同 pid、旧 mtime），flush 后断言被清理、主账本正确、本进程 tmp 不被误删。
- [ ] Step 2: 跑测试确认 RED（当前不清理）。
- [ ] Step 3: 在 `flushPending` 锁内实现陈旧 tmp 清理（按 mtime 超 STALE_MS 或 pid 不存活）。
- [ ] Step 4: 跑测试确认 GREEN。
- [ ] Step 5: 提交。

### Task 3: P9-C SSE 收尾残留行处理

**Files:**
- Modify: `src/google.js`、`src/responses.js`、`src/anthropic.js`（行解析抽共享函数，`end` 复用）
- Test: `test/unit/sse-tail-line.test.js`（新建）

**Interfaces:**
- Produces: 各翻译器 `end` 回调对残留 buffer 再跑一次行解析。

- [ ] Step 1: 写失败测试，mock 上游 SSE 以无尾换行结尾，断言最后一个 `data:` 事件被发出、usage 不丢。
- [ ] Step 2: 跑测试确认 RED（当前尾行被丢弃）。
- [ ] Step 3: 抽共享行解析函数，`end` 里对残留 buffer 再解析一次。
- [ ] Step 4: 跑测试确认 GREEN。
- [ ] Step 5: 提交。

### Task 4: P9-D 路由组运行时耗尽的非破坏性诊断

**Files:**
- Modify: `src/server.js`（`dispatchDirect` 组耗尽收尾加诊断字段）
- Test: `test/unit/route-group-exhaustion-diagnostic.test.js`（新建）

**Interfaces:**
- Produces: 组耗尽且未发头时，错误体新增 `route_group:{name, attempted, exhausted:true}`，既有字段不变。

- [ ] Step 1: 写失败测试，临时网关 + 路由组，首个成员上游失败、后续被约束跳过，断言错误体带组耗尽诊断且既有 type/message/status 不变。
- [ ] Step 2: 跑测试确认 RED。
- [ ] Step 3: 在 `dispatchDirect` 组耗尽收尾实现非破坏性诊断字段。
- [ ] Step 4: 跑测试确认 GREEN。
- [ ] Step 5: 提交。

### Task 5: 全量回归与文档回写

**Files:**
- Modify: `docs/LANDING-2026-12-25-P11.md`（新建）、`docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`CHANGELOG.md`

- [ ] Step 1: 跑全量 `node test/run-all.js` 与 `node test/verify-release-hygiene.js`。
- [ ] Step 2: 写 `docs/LANDING-2026-12-25-P11.md` 落地记录。
- [ ] Step 3: 回写 `docs/BACKLOG.md`、`docs/TEST-INDEX.md`、`CHANGELOG.md`。
- [ ] Step 4: 提交。
- [ ] Step 5: fast-forward 合回本地 develop，核对 SHA。

## Self-Review

- Spec 覆盖：P9-A/B/C/D 各对应 Task 1-4，Task 5 覆盖验证与文档。无遗漏。
- 无占位符；类型/字段名前后一致。
