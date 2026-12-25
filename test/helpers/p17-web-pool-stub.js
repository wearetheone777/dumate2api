// test/helpers/p17-web-pool-stub.js - 上游失败矩阵测试的上游接缝桩（P17 条目②）
//
// 为什么需要桩：9080 与 9084 消费的**都是** src/web-pool.js 的 callWithFailover
// （9080 经 fallback-web 包成伪上游响应），而 9084 走 https 到固定云端域
// （GATEWAY_HOST 只接受主机名，不接受 host:port，见 web-pool.httpsJSON），
// **离线起不了真套接字假上游**。所以这里用 NODE_OPTIONS=--require 预载，
// 把池的两个出口换成**callWithFailover 真实返回形状**的五类结果——HTTP、
// 两端口的封套处理、埋点、日志都还是真的。
//
// 形状对照（真实 callWithFailover 就是这么回，见 src/web-pool.js:732）：
//   上游超时/连接重置 → 非流式统一 { ok:false, status:502, errors:[{status:0,...}] }
//                        （status 0 = 网络层失败，池映射成 502，绝不把 0 回给客户端）
//   上游 5xx          → { ok:false, status:502, json:{error}, raw, errors:[...] }
//   上游 429          → { ok:false, status:429, json, raw, retryAfterMs, errors:[...] }
//   上游非 JSON       → { ok:true, status:200, json:null, raw:'<html>…' }（池只判 2xx）
//   JSON 缺关键字段   → { ok:true, status:200, json:{} }（同上）
//   status0（边界探针）→ { ok:false, status:0, ... }（真实池不产生，用于守输入校验）
//
// 场景选择：优先读 `P17_SCENARIO_FILE` 指向的文件（每次调用重读，一次起网关就能
// 跑完 5 类 —— 子进程 env 不能中途改），否则读 `P17_SCENARIO`，再否则 timeout。
'use strict';
const fs = require('fs');
const path = require('path');
const pool = require(path.join(__dirname, '..', '..', 'src', 'web-pool'));

const ACCOUNT = { id: 1, name: 'p17-stub', uid: 'p17-stub', cookie: 'BDUSS=stub' };

const SCENARIOS = {
  timeout: {
    ok: false, status: 502, error: '所有账号均调用失败',
    errors: [{ account: 'p17-stub', status: 0, error: 'timeout' }], attempts: 1,
  },
  reset: {
    ok: false, status: 502, error: '所有账号均调用失败',
    errors: [{ account: 'p17-stub', status: 0, error: 'read ECONNRESET' }], attempts: 1,
  },
  upstream500: {
    ok: false, status: 502, error: '所有账号均调用失败',
    json: { error: { message: 'upstream boom', type: 'server_error' } },
    raw: '{"error":{"message":"upstream boom","type":"server_error"}}',
    errors: [{ account: 'p17-stub', status: 502, error: 'HTTP 502' }], attempts: 1,
  },
  upstream429: {
    ok: false, status: 429, error: 'rate limited', retryAfterMs: 7000,
    json: { error: { message: 'rate limited', type: 'rate_limit_error' } },
    raw: '{"error":{"message":"rate limited","type":"rate_limit_error"}}',
    errors: [{ account: 'p17-stub', status: 429, error: 'HTTP 429' }], attempts: 1,
  },
  nonjson: { ok: true, status: 200, json: null, raw: '<html>gateway challenge</html>', account: ACCOUNT },
  missingfields: { ok: true, status: 200, json: {}, account: ACCOUNT },
  status0: {
    ok: false, status: 0, error: 'boom',
    errors: [{ account: 'p17-stub', status: 0, error: 'boom' }], attempts: 1,
  },
};

function scenarioName() {
  const file = process.env.P17_SCENARIO_FILE;
  if (file) {
    try {
      const name = String(fs.readFileSync(file, 'utf8') || '').trim();
      if (name) return name;
    } catch (e) { /* 文件还没写，用 env 兜底 */ }
  }
  return String(process.env.P17_SCENARIO || 'timeout');
}

function current() {
  const base = SCENARIOS[scenarioName()] || SCENARIOS.timeout;
  return Object.assign({}, base);
}

pool.getToken = async () => ({ ok: true, token: 'p17-stub-token' });
pool.callWithFailover = async () => current();
pool.callStreamWithFailover = async () => current();

module.exports = { SCENARIOS };
