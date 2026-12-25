// test/unit/web-gateway-usage.test.js - 9084 补 GET /v1/usage（P13-1）
//
// README「端点一览」把 GET /v1/usage 列在 LLM 协议入口，并声明 9084 同名
// OpenAI/Anthropic/Google 端点同口径（仅排除 Responses / 媒体 / 语音）。
// 9084 同样强制 Key 鉴权与每日额度，却对该端点回 404——且鉴权段没有
// quotaExempt，超限 key 连自查入口都打不开（与 9080 P2-1 语义不一致）。
//
// 本测试起 9084 子进程 + 临时 data：
//   A. env key 查 /v1/usage → 200，窗口聚合与预置 requests.jsonl 一致、无 key 泄漏
//   B. 无 key / 错 key → 401
//   C. 超限登记 key 仍查得动，返回 quota.blocked=true，连查 3 次不烧配额
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function request(port, method, p, headers) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: headers || {} }, (res) => {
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
    r.end();
  });
}
async function waitUp(port) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if ((await request(port, 'GET', '/health')).status === 200) return true;
  }
  return false;
}
function startWeb(data, port) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port), DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE_ADMIN_DATA: data, DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE2API_KEY: 'p13-env-master-key-0001',
      DUMATE_KEY_QUOTA: '1',
    }),
    stdio: 'ignore',
  });
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p13-usage-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const now = Date.now();
const DAY = 86400000;
const envLines = [
  { ts: now - 1000, req_id: 'u1', path: '/v1/chat/completions', status: 200, key_id: 0, total_tokens: 30, input_tokens: 10, output_tokens: 20 },
  { ts: now - 2000, req_id: 'u2', path: '/v1/chat/completions', status: 500, key_id: 0, total_tokens: 0 },
  { ts: now - 2 * DAY, req_id: 'u3', path: '/v1/chat/completions', status: 200, key_id: 0, total_tokens: 300 },
  { ts: now - 1000, req_id: 'u4', path: '/v1/chat/completions', status: 200, key_id: 99, total_tokens: 999 },
];
fs.writeFileSync(path.join(DATA, 'requests.jsonl'), envLines.map((r) => JSON.stringify(r)).join('\n') + '\n');

const TOKEN = 'dmk_p13-usage-exhausted-0002';
const KEY_ID = 31;
const today = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();
fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({
  keys: [{
    id: KEY_ID, name: 'p13-exhausted', prefix: TOKEN.slice(0, 12),
    hash: crypto.createHash('sha256').update(TOKEN).digest('hex'),
    created_at: Date.now(), enabled: true, daily_limit: { requests: 2 },
  }],
}, null, 2));
fs.writeFileSync(path.join(DATA, 'key-quota.json'), JSON.stringify({
  day: today,
  buckets: { [String(KEY_ID)]: { requests: 5, tokens: 12345 } },
}));

test('9084 GET /v1/usage：env key 与 9080 同口径，无泄漏', async () => {
  const port = await freePort();
  const child = startWeb(DATA, port);
  try {
    assert.ok(await waitUp(port), '9084 临时网关应启动');
    const auth = { Authorization: 'Bearer p13-env-master-key-0001' };
    const res = await request(port, 'GET', '/v1/usage', auth);
    assert.strictEqual(res.status, 200, '9084 应提供 /v1/usage：' + res.text.slice(0, 200));
    assert.strictEqual(res.json.key.id, 0);
    assert.strictEqual(res.json.key.name, 'env:DUMATE2API_KEY');
    assert.strictEqual(res.json.usage.today.requests, 2, '只聚合 key_id=0 今天 2 行：' + JSON.stringify(res.json.usage));
    assert.strictEqual(res.json.usage.today.failed, 1);
    assert.strictEqual(res.json.usage.today.total_tokens, 30);
    assert.strictEqual(res.json.usage['7d'].requests, 3, '2 行今天 + 1 行 2 天前');
    assert.strictEqual(res.json.usage['30d'].total_tokens, 330);
    assert.strictEqual(res.json.quota.unlimited, true, 'env key 未设日限额');
    assert.ok(res.json.quota_note && /未设|不限|null/.test(res.json.quota_note));
    assert.ok(!res.text.includes('p13-env-master-key-0001'), '响应不得含 key 明文');
    assert.ok(!res.text.includes('"hash"') && !res.text.includes('"plain"'), '不得含 hash/plain');

    const noKey = await request(port, 'GET', '/v1/usage', {});
    assert.strictEqual(noKey.status, 401);
    const bad = await request(port, 'GET', '/v1/usage', { Authorization: 'Bearer nope' });
    assert.strictEqual(bad.status, 401);
  } finally {
    child.kill();
  }
});

test('9084 超限 key：/v1/usage 仍可查且连查不烧配额（与 9080 quotaExempt 同口径）', async () => {
  const port = await freePort();
  const child = startWeb(DATA, port);
  try {
    assert.ok(await waitUp(port), '9084 临时网关应启动');
    const auth = { Authorization: 'Bearer ' + TOKEN };
    const u1 = await request(port, 'GET', '/v1/usage', auth);
    assert.strictEqual(u1.status, 200, '超限 key 必须查得动：' + u1.text.slice(0, 200));
    const q = u1.json.quota;
    assert.strictEqual(q.requests.limit, 2);
    assert.strictEqual(q.requests.blocked, true);
    assert.strictEqual(q.requests.blocked_by, 'self');
    assert.strictEqual(u1.json.key.daily_limit.requests, 2);
    const before = q.requests.used;
    for (let i = 0; i < 3; i++) {
      const again = await request(port, 'GET', '/v1/usage', auth);
      assert.strictEqual(again.status, 200);
      assert.strictEqual(again.json.quota.requests.used, before, '查询不应计入每日配额');
    }
    // 数据面闸门不能被拆：同一 key 打模型端点仍 429 quota_exceeded
    const chat = await new Promise((resolve) => {
      const body = JSON.stringify({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
      const r = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions',
        headers: Object.assign({}, auth, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
      }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch (e) { /* */ } resolve({ status: res.statusCode, json: j, text: t }); }); });
      r.on('error', (e) => resolve({ status: 0, text: e.message }));
      r.write(body); r.end();
    });
    assert.strictEqual(chat.status, 429, '数据面仍应 429：' + chat.text.slice(0, 200));
    assert.strictEqual(chat.json.error.code, 'quota_exceeded');
  } finally {
    child.kill();
  }
});
