// test/unit/p33-ratelimit-log.test.js - x-ratelimit-* 必须落进请求日志（P33，2026-12-27）
//
// 端到端锁一件事：网关转发上游流式响应后，`requests.jsonl` 那一条里要能看到
// 上游给的四个限流余量读数；头不存在时**一个字段都不多**（不造 0 / -1）。
//
// 走的是**桌面链路**（`DUMATE_DUMATE_SOURCE=auto` + `DUMATE_UPSTREAM_PORT` 指向假后端），
// 覆盖 server.js 在转发点抓上游响应头 → logRequest 写埋点这条链。网页链路
// （fallback-web）的同款口径在 `p33-ratelimit-headers.test.js` 里用桩锁住。
//
// 三个场景：
//   1. 流式 + 带头（头名故意混写大小写）→ 四个字段、原值字符串；
//   2. 流式 + 不带头 → 四个字段一个都没有（不是 0、不是 -1）；
//   3. 非流式 + 带头 → 一个都不记（口径＝流式响应头；P31 实测上游非流式也不带）。
//
// 全离线：假后端 + 子进程网关 + 临时数据目录，不碰真上游与真日志。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-p33-log-'));
const LOG_FILE = path.join(DATA, 'requests.jsonl');
const TEST_KEY = 'dumate2api-session-key-test';

const FIELDS = [
  'up_ratelimit_limit_requests',
  'up_ratelimit_remaining_requests',
  'up_ratelimit_limit_tokens',
  'up_ratelimit_remaining_tokens',
];

const RATE_HEADERS = {
  'X-RateLimit-Limit-Requests': '200060',
  'X-RateLimit-Remaining-Requests': '198735',
  'X-RateLimit-Limit-Tokens': '1001000000',
  'X-RateLimit-Remaining-Tokens': '847690192',
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}
async function freePort() {
  const srv = http.createServer();
  const p = await listen(srv);
  await close(srv);
  return p;
}

/** 假上游后端：按请求体 stream 决定回 SSE / JSON；headers 由调用方经 `plan` 注入 */
function makeBackend(plan) {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch (e) { /* 原样当非流式 */ }
      const extra = plan(j) || {};
      if (j.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...extra });
        res.write('data: {"id":"x","object":"chat.completion.chunk","model":"model-text","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
        res.write('data: {"id":"x","object":"chat.completion.chunk","model":"model-text","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1,"total_tokens":6}}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', ...extra });
      res.end(JSON.stringify({
        id: 'x', object: 'chat.completion', model: 'model-text',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      }));
    });
  });
}

function spawnGateway({ port, backendPort }) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
      DUMATE_REQUIRE_KEY: '1',
      DUMATE2API_KEY: TEST_KEY,
      DUMATE_DUMATE_SOURCE: 'auto',
      DUMATE_UPSTREAM_PORT: String(backendPort),
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
  return child;
}

function request(port, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const rq = http.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: `Bearer ${TEST_KEY}`,
      },
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
      res.on('error', reject);
    });
    rq.on('error', reject);
    rq.setTimeout(10000, () => rq.destroy(new Error('request timeout')));
    rq.write(data);
    rq.end();
  });
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
      res.on('error', reject);
    });
    rq.on('error', reject);
    rq.end();
  });
}

async function waitUp(port) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { if ((await get(port, '/ping')).status < 500) return true; } catch (e) { /* 还没起来 */ }
  }
  return false;
}

async function readRows(minCount) {
  for (let i = 0; i < 50; i++) {
    try {
      const rows = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      if (rows.length >= minCount) return rows;
    } catch (e) { /* 还没落盘 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return [];
}

const MSG = [{ role: 'user', content: 'hi' }];

test('P33 端到端：流式带头 → 埋点有四个字段；不带头/非流式 → 一个都不多', async (t) => {
  // 后端按「第几次请求」决定是否带限流头：第 1 次带、第 2 次不带、第 3 次（非流式）带。
  let n = 0;
  const backend = makeBackend(() => {
    n++;
    if (n === 1) return RATE_HEADERS;
    if (n === 3) return RATE_HEADERS;
    return {};
  });
  const backendPort = await listen(backend);
  const port = await freePort();
  const gw = spawnGateway({ port, backendPort });
  t.after(async () => {
    gw.kill();
    await close(backend);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响结论 */ }
  });

  assert.ok(await waitUp(port), '临时网关应在 12s 内就绪');

  // 1) 流式 + 带头
  const r1 = await request(port, { model: 'model-text', stream: true, messages: MSG });
  assert.strictEqual(r1.status, 200, `第一条应 200，实际 ${r1.status} ${r1.text.slice(0, 200)}`);
  let rows = await readRows(1);
  assert.strictEqual(rows.length, 1, '第一条应落一行埋点');
  assert.deepStrictEqual(
    {
      up_ratelimit_limit_requests: rows[0].up_ratelimit_limit_requests,
      up_ratelimit_remaining_requests: rows[0].up_ratelimit_remaining_requests,
      up_ratelimit_limit_tokens: rows[0].up_ratelimit_limit_tokens,
      up_ratelimit_remaining_tokens: rows[0].up_ratelimit_remaining_tokens,
    },
    {
      up_ratelimit_limit_requests: '200060',
      up_ratelimit_remaining_requests: '198735',
      up_ratelimit_limit_tokens: '1001000000',
      up_ratelimit_remaining_tokens: '847690192',
    },
    '流式响应头必须原值落进埋点',
  );

  // 2) 流式 + 不带头 → 四个字段一个都不存在（不是 0，也不是 -1）
  const r2 = await request(port, { model: 'model-text', stream: true, messages: MSG });
  assert.strictEqual(r2.status, 200, `第二条应 200，实际 ${r2.status}`);
  rows = await readRows(2);
  assert.strictEqual(rows.length, 2);
  for (const f of FIELDS) {
    assert.ok(!Object.prototype.hasOwnProperty.call(rows[1], f),
      `头不存在时不能有这个字段：${f}=${rows[1][f]}`);
  }

  // 3) 非流式 + 上游头里带值 → 也不记（口径＝流式响应头）
  const r3 = await request(port, { model: 'model-text', stream: false, messages: MSG });
  assert.strictEqual(r3.status, 200, `第三条应 200，实际 ${r3.status}`);
  rows = await readRows(3);
  assert.strictEqual(rows.length, 3);
  for (const f of FIELDS) {
    assert.ok(!Object.prototype.hasOwnProperty.call(rows[2], f),
      `非流式不产生这四个字段：${f}=${rows[2][f]}`);
  }
});
