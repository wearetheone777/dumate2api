// test/unit/server-failure-logging.test.js - 9080 失败请求落日志（P7-A）
//
// 背景：P6-E 只给 9084 的 401/403/429/404/500 补了 requests.jsonl 日志，
// 9080 的鉴权失败、全站暂停、重复 /v1 404、未知 404 与兜底 500 只设置了
// req._logPath 却没有调用 logRequest —— 管理端看不到这条路径被拒的原因。
//
// 口径（与 9084 同形）：path 只记去 query 的 url（?key= 不落盘）、error 记原因、
// res._logged 防重复；/health 不落日志。
//
// 运行：node --test test/unit/server-failure-logging.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data != null) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, text: e.message, json: null }));
    if (data != null) r.write(data);
    r.end();
  });
}

async function waitUp(port) {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await request(port, 'GET', '/health')).status === 200;
  }
  return up;
}

function startMainGateway(data, port) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
}

function readLog(data) {
  try {
    return fs.readFileSync(path.join(data, 'requests.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return []; }
}

async function waitLog(data, minRows) {
  let rows = readLog(data);
  for (let i = 0; i < 30 && rows.length < minRows; i++) {
    await new Promise((r) => setTimeout(r, 50));
    rows = readLog(data);
  }
  return rows;
}

const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mkKey(id, token, over) {
  return {
    id, name: token, prefix: token.slice(0, 12), hash: hash(token), created_at: Date.now(),
    enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
    region: '', daily_limit: null, parent_id: null, note: '', ...over,
  };
}
const DAY = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

test('9080 HTTP：401/403/429/404/重复-v1 落 requests.jsonl（path 去 query、error 记原因、不重复）', async () => {
  const data = path.join(tmpDir('dumate-p7a-main'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const TOKENS = {
    ok: 'p7a-ok-key-0001',
    disabled: 'p7a-disabled-key-0002',
    quota: 'p7a-quota-key-0003',
  };
  fs.writeFileSync(path.join(data, 'keys.json'), JSON.stringify({
    keys: [
      mkKey(31, TOKENS.ok),
      mkKey(32, TOKENS.disabled, { enabled: false }),
      mkKey(33, TOKENS.quota, { daily_limit: { requests: 2 } }),
    ],
  }, null, 2));
  fs.writeFileSync(path.join(data, 'key-quota.json'), JSON.stringify({
    day: DAY,
    buckets: { '33': { requests: 5, tokens: 12345 } },
  }));
  const port = await freePort();
  const child = startMainGateway(data, port);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 12s 内就绪');

    // 1. 无 key 401（query 带密钥探针：不得落盘、path 不带 query）
    const noKey = await request(port, 'POST', '/v1/chat/completions?key=should-not-leak-0001', {},
      { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(noKey.status, 401, noKey.text);

    // 2. 停用 key 403
    const disabled = await request(port, 'POST', '/v1/messages', { Authorization: `Bearer ${TOKENS.disabled}` },
      { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(disabled.status, 403, disabled.text);
    assert.strictEqual(disabled.json.type, 'error');

    // 3. 配额超限 429
    const quota = await request(port, 'POST', '/v1/chat/completions?key=should-not-leak-0002',
      { Authorization: `Bearer ${TOKENS.quota}` },
      { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(quota.status, 429, quota.text);
    assert.strictEqual(quota.json.error.code, 'quota_exceeded');

    // 4. 未知路径 404（普通 + Google）
    const nf = await request(port, 'GET', '/nope?key=should-not-leak-0003', { Authorization: `Bearer ${TOKENS.ok}` });
    assert.strictEqual(nf.status, 404, nf.text);
    const ggNf = await request(port, 'GET', '/v1beta/nope', { Authorization: `Bearer ${TOKENS.ok}` });
    assert.strictEqual(ggNf.status, 404, ggNf.text);

    // 5. 重复 /v1 前缀 404
    const dup = await request(port, 'GET', '/v1/v1/models', { Authorization: `Bearer ${TOKENS.ok}` });
    assert.strictEqual(dup.status, 404, dup.text);
    assert.strictEqual(dup.json.error.code, 'duplicated_v1_prefix');

    const rows = await waitLog(data, 6);
    assert.ok(rows.length >= 6, `应有 6 条失败日志，实际 ${rows.length}`);

    const e401 = rows.filter((r) => r.status === 401);
    assert.strictEqual(e401.length, 1, '401 只落一行');
    assert.strictEqual(e401[0].path, '/v1/chat/completions', 'query 串不得进入日志 path');
    assert.strictEqual(e401[0].error, 'unknown_key');
    assert.ok(!JSON.stringify(e401[0]).includes('should-not-leak'), 'query 密钥不得落盘');

    const e403 = rows.filter((r) => r.status === 403);
    assert.strictEqual(e403.length, 1, '403 只落一行');
    assert.strictEqual(e403[0].path, '/v1/messages');
    assert.strictEqual(e403[0].error, 'disabled');

    const e429 = rows.filter((r) => r.status === 429);
    assert.strictEqual(e429.length, 1, '429 只落一行');
    assert.strictEqual(e429[0].path, '/v1/chat/completions');
    assert.strictEqual(e429[0].error, 'quota_exceeded');
    assert.ok(!JSON.stringify(e429[0]).includes('should-not-leak'), 'query 密钥不得落盘');

    const e404 = rows.filter((r) => r.status === 404 && r.path === '/nope');
    assert.strictEqual(e404.length, 1);
    assert.strictEqual(e404[0].error, 'not_found');
    assert.ok(!JSON.stringify(e404[0]).includes('should-not-leak'), 'query 密钥不得落盘');

    const eGg404 = rows.filter((r) => r.status === 404 && r.path === '/v1beta/nope');
    assert.strictEqual(eGg404.length, 1);
    assert.strictEqual(eGg404[0].error, 'not_found');

    const eDup = rows.filter((r) => r.status === 404 && r.path === '/v1/v1/models');
    assert.strictEqual(eDup.length, 1);
    assert.strictEqual(eDup[0].error, 'duplicated_v1_prefix');

    const raw = fs.readFileSync(path.join(data, 'requests.jsonl'), 'utf8');
    assert.ok(!raw.includes('should-not-leak'), '日志文件整体不得出现 query 密钥');
  } finally {
    child.kill();
  }
});

test('9080 HTTP：全站暂停 503 落日志（service_paused），/health 仍 200', async () => {
  const data = path.join(tmpDir('dumate-p7a-pause'), 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'traework-runtime.json'), JSON.stringify({ gatewayPaused: true }));
  const key = 'p7a-pause-key-0001';
  const port = await freePort();
  const child = startMainGateway(data, port);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${key}` };
    const chat = await request(port, 'POST', '/v1/chat/completions', auth,
      { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(chat.status, 503, chat.text);
    assert.strictEqual(chat.json.error.code, 'service_paused');

    const rows = await waitLog(data, 1);
    const e503 = rows.filter((r) => r.status === 503);
    assert.strictEqual(e503.length, 1, `503 应落一行，实际 ${JSON.stringify(rows)}`);
    assert.strictEqual(e503[0].path, '/v1/chat/completions');
    assert.strictEqual(e503[0].error, 'service_paused');
  } finally {
    child.kill();
  }
});

test('接线：9080 fail() 兜底 500 也调用 logReject（static）', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../src/server.js'), 'utf8');
  assert.ok(/logReject\(500,\s*'internal_error'\)/.test(src), 'fail() 未接 logReject(500)');
  const failBlock = src.slice(src.indexOf('const fail = (err) => {'), src.indexOf('const fail = (err) => {') + 420);
  assert.ok(/if \(!res\.headersSent\)/.test(failBlock), '500 日志应只在未发头时记，避免流式已写后重复');
});
