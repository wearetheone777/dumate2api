// test/unit/google-auth-key.test.js - Gemini 客户端鉴权兼容（P5 批 A 项）
//
// 背景：`keys.tokenFromHeaders` 只认 `Authorization: Bearer` / `x-api-key` /
// `api-key` / `apikey`。Gemini SDK（@google/genai / google-genai）与 Gemini CLI
// 默认发 `x-goog-api-key`，官方 REST 文档与 curl 示例用 `?key=`——两者此前都
// 401，P1-4/P3 补的 Google 协议面（清单 / generateContent / countTokens）
// 在真实 Gemini 客户端上等于不可达。
//
// 口径：头与 query 都认；头优先于 query（同时给时以头为准，坏头不回落 query）。
// `?key=` 不会漏进请求日志：`req._logPath` 取的是 `req.url.split('?')[0]`。
//
// 运行：node --test test/unit/google-auth-key.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const keysvc = require('../../src/keys');

// ---------- 1. 纯函数 ----------
test('tokenFromHeaders：认 x-goog-api-key（大小写按 Node 归一后的键名）', () => {
  assert.strictEqual(keysvc.tokenFromHeaders({ 'x-goog-api-key': 'AIza-abc' }), 'AIza-abc');
  assert.strictEqual(keysvc.tokenFromHeaders({ 'x-goog-api-key': '  AIza-pad  ' }), 'AIza-pad');
});

test('tokenFromHeaders：原有四种传法逐字段不变', () => {
  assert.strictEqual(keysvc.tokenFromHeaders({ authorization: 'Bearer b-tok' }), 'b-tok');
  assert.strictEqual(keysvc.tokenFromHeaders({ 'x-api-key': 'x-tok' }), 'x-tok');
  assert.strictEqual(keysvc.tokenFromHeaders({ 'api-key': 'a-tok' }), 'a-tok');
  assert.strictEqual(keysvc.tokenFromHeaders({ apikey: 'k-tok' }), 'k-tok');
  assert.strictEqual(keysvc.tokenFromHeaders({}), '');
});

test('tokenFromQuery：解析 ?key= 与 &key=，支持百分号编码', () => {
  assert.strictEqual(keysvc.tokenFromQuery('/v1beta/models?key=AIza-1'), 'AIza-1');
  assert.strictEqual(keysvc.tokenFromQuery('/v1beta/models?alt=sse&key=AIza-2'), 'AIza-2');
  assert.strictEqual(keysvc.tokenFromQuery('/v1beta/models?key=abc%2Fdef%3D'), 'abc/def=');
  assert.strictEqual(keysvc.tokenFromQuery('/v1beta/models?xkey=no&keyyes=no'), '');
  assert.strictEqual(keysvc.tokenFromQuery('/v1beta/models'), '');
  assert.strictEqual(keysvc.tokenFromQuery(''), '');
  assert.strictEqual(keysvc.tokenFromQuery(null), '');
});

test('tokenFromQuery：坏编码不抛异常（按原串返回）', () => {
  assert.strictEqual(keysvc.tokenFromQuery('/v1beta/models?key=%E0%A4%A'), '%E0%A4%A');
});

// ---------- 2. HTTP（临时网关，零上游） ----------
const TMP = tmpDir('dumate-google-auth');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const KEY = 'google-auth-test-key';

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
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h }, (res) => {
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

async function startGateway() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE2API_KEY: KEY,
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await request(port, 'GET', '/health')).status === 200;
  }
  return { child, port, up };
}

test('HTTP：x-goog-api-key 能过鉴权（清单 + countTokens）', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const auth = { 'x-goog-api-key': KEY };
    const list = await request(port, 'GET', '/v1beta/models', auth);
    assert.strictEqual(list.status, 200, list.text);
    assert.ok(Array.isArray(list.json.models), '清单形状不变');

    const ct = await request(port, 'POST', '/v1beta/models/model-text:countTokens',
      auth, { contents: [{ parts: [{ text: 'hello world' }] }] });
    assert.strictEqual(ct.status, 200, ct.text);
    assert.deepStrictEqual(ct.json, { totalTokens: 7 });
  } finally {
    child.kill();
  }
});

test('HTTP：?key= 能过鉴权（官方 REST 传法），坏 / 缺失仍 401', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const body = { contents: [{ parts: [{ text: 'hello world' }] }] };
    const ok = await request(port, 'POST', `/v1beta/models/model-text:countTokens?key=${KEY}`, {}, body);
    assert.strictEqual(ok.status, 200, ok.text);
    assert.deepStrictEqual(ok.json, { totalTokens: 7 });

    const withQuery = await request(port, 'GET', `/v1beta/models?alt=json&key=${KEY}`);
    assert.strictEqual(withQuery.status, 200, withQuery.text);

    const bad = await request(port, 'GET', `/v1beta/models?key=wrong-key`, {});
    assert.strictEqual(bad.status, 401, bad.text);
    assert.strictEqual(bad.json.error.code, 'unknown_key');

    const none = await request(port, 'GET', '/v1beta/models', {});
    assert.strictEqual(none.status, 401, none.text);
  } finally {
    child.kill();
  }
});

test('HTTP：头优先于 query——好头+坏 query 200，坏头+好 query 仍 401（坏头不回落）', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const headerWins = await request(port, 'GET', '/v1beta/models?key=wrong-key',
      { 'x-goog-api-key': KEY });
    assert.strictEqual(headerWins.status, 200, headerWins.text);

    const badHeaderNoFallback = await request(port, 'GET', `/v1beta/models?key=${KEY}`,
      { 'x-goog-api-key': 'wrong-header' });
    assert.strictEqual(badHeaderNoFallback.status, 401, badHeaderNoFallback.text);
  } finally {
    child.kill();
  }
});

test('HTTP：CORS 预检放行 x-goog-api-key 头', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const r = await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/v1beta/models', method: 'OPTIONS',
        headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Headers': 'x-goog-api-key' },
      }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, allow: res.headers['access-control-allow-headers'] || '' })); });
      req.on('error', (e) => resolve({ status: 0, allow: e.message }));
      req.end();
    });
    assert.strictEqual(r.status, 204);
    assert.ok(/x-goog-api-key/i.test(r.allow), `Allow-Headers 应含 x-goog-api-key，实际：${r.allow}`);
  } finally {
    child.kill();
  }
});
