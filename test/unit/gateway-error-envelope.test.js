// test/unit/gateway-error-envelope.test.js - 网关自身 5xx/503 的 Google 封套 + 9084 暂停闸门（P7-D）
//
// 背景：9080 sendGatewayError / 9084 sendProtocolError 只有 Anthropic/OpenAI 分支，
// Google 路径的 500 兜底与全站暂停 503 仍回 OpenAI 形状（而 404/413/502/上游失败
// 已是 Google 形状）；9084 未接 traeRuntime.gatewayPaused 全站暂停闸门。
//
// 口径：gatewayErrorBody(req, url, status, opts) 统一判据——
//   Anthropic 路径 → Anthropic 封套；Google 路径且状态非 401/403/429 → Google 封套
//   （P5 锁定的 Google 鉴权形状保持 OpenAI 不动）；其余 → OpenAI 形状。
// 9084 暂停 503 与 9080 同源（traework-runtime.json gatewayPaused），health 豁免并落日志。
//
// 运行：node --test test/unit/gateway-error-envelope.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const { gatewayErrorBody } = require('../../src/protocol-error');

// ---------- 1. 纯函数 ----------
test('gatewayErrorBody：OpenAI / Anthropic / Google × 状态码矩阵', () => {
  const req = { headers: {} };
  // OpenAI
  const oai401 = gatewayErrorBody(req, '/v1/chat/completions', 401, { message: 'bad key', code: 'unknown_key' });
  assert.strictEqual(oai401.status, 401);
  assert.deepStrictEqual(oai401.body, { error: { message: 'bad key', type: 'authentication_error', code: 'unknown_key' } });
  const oai429 = gatewayErrorBody(req, '/v1/chat/completions', 429, { message: 'slow', extra: { reset_at: 123 } });
  assert.deepStrictEqual(oai429.body, { error: { message: 'slow', type: 'rate_limit_error', reset_at: 123 } });
  const oai500 = gatewayErrorBody(req, '/v1/chat/completions', 500, { message: 'boom' });
  assert.deepStrictEqual(oai500.body, { error: { message: 'boom', type: 'api_error' } });

  // Anthropic
  const anthreq = { headers: {} };
  const anth401 = gatewayErrorBody(anthreq, '/v1/messages', 401, { message: 'bad key', code: 'unknown_key' });
  assert.deepStrictEqual(anth401.body, { type: 'error', error: { type: 'authentication_error', message: 'bad key', code: 'unknown_key' } });
  const anth403 = gatewayErrorBody(anthreq, '/v1/messages', 403, { message: 'no' });
  assert.strictEqual(anth403.body.error.type, 'permission_error');
  const anth429 = gatewayErrorBody(anthreq, '/v1/messages', 429, { message: 'slow', extra: { reset_at: 123 } });
  assert.strictEqual(anth429.body.error.type, 'rate_limit_error');
  assert.strictEqual(anth429.body.error.reset_at, 123);
  const anth500 = gatewayErrorBody(anthreq, '/v1/messages', 500, { message: 'boom' });
  assert.strictEqual(anth500.body.error.type, 'api_error');

  // Google：401/403/429 保持 P5 锁定的 OpenAI 形状
  const g401 = gatewayErrorBody(req, '/v1beta/models/x:generateContent', 401, { message: 'bad key', code: 'unknown_key' });
  assert.strictEqual(g401.body.type, undefined);
  assert.strictEqual(g401.body.error.type, 'authentication_error');
  assert.strictEqual(g401.body.error.code, 'unknown_key');
  const g403 = gatewayErrorBody(req, '/v1beta/models/x:generateContent', 403, { message: 'no', code: 'disabled' });
  assert.strictEqual(g403.body.error.type, 'authentication_error');
  const g429 = gatewayErrorBody(req, '/v1beta/models/x:generateContent', 429, { message: 'slow', code: 'quota_exceeded' });
  assert.strictEqual(g429.body.error.type, 'rate_limit_error');
  assert.strictEqual(g429.body.error.code, 'quota_exceeded');

  // Google：5xx / 503 → Google 封套
  const g500 = gatewayErrorBody(req, '/v1beta/models/x:generateContent', 500, { message: 'boom' });
  assert.deepStrictEqual(g500.body, { error: { code: 500, message: 'boom', status: 'UNAVAILABLE' } });
  const g503 = gatewayErrorBody(req, '/v1beta/models/x:generateContent', 503, { message: 'paused', code: 'service_paused' });
  assert.strictEqual(g503.status, 503);
  assert.deepStrictEqual(g503.body, { error: { code: 503, message: 'paused', status: 'UNAVAILABLE' } });
  const g502 = gatewayErrorBody(req, '/v1beta/models/x:generateContent', 502, { message: 'up' });
  assert.deepStrictEqual(g502.body, { error: { code: 502, message: 'up', status: 'UNAVAILABLE' } });
});

// ---------- 2. HTTP：两进程暂停闸门与日志 ----------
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

function startMain(data, port, key) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port), DUMATE2API_HOST: '127.0.0.1', DUMATE2API_KEY: key,
      DUMATE_ADMIN_DATA: data, DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off', DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off', DUMATE_TRAEWORK_AUTOSTART: 'off', DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
}

function startWeb(data, port, key) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port), DUMATE_WEB_GATEWAY_HOST: '127.0.0.1', DUMATE2API_KEY: key,
      DUMATE_ADMIN_DATA: data, DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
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

test('9080 HTTP：全站暂停 503 按协议封套（Google 用 Google 封套）并落日志', async () => {
  const data = path.join(tmpDir('dumate-p7d-9080'), 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'traework-runtime.json'), JSON.stringify({ gatewayPaused: true }));
  const key = 'p7d-main-key-0001';
  const port = await freePort();
  const child = startMain(data, port, key);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${key}` };

    const oai = await request(port, 'POST', '/v1/chat/completions', auth, { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(oai.status, 503, oai.text);
    assert.strictEqual(oai.json.type, undefined);
    assert.strictEqual(oai.json.error.type, 'api_error');
    assert.strictEqual(oai.json.error.code, 'service_paused');

    const anth = await request(port, 'POST', '/v1/messages', auth, { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(anth.status, 503, anth.text);
    assert.strictEqual(anth.json.type, 'error');
    assert.strictEqual(anth.json.error.code, 'service_paused');

    const gg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', auth, { contents: [{ parts: [{ text: 'hi' }] }] });
    assert.strictEqual(gg.status, 503, gg.text);
    assert.strictEqual(gg.json.type, undefined);
    assert.strictEqual(gg.json.error.code, 503);
    assert.strictEqual(gg.json.error.status, 'UNAVAILABLE');

    const rows = await waitLog(data, 3);
    const e503 = rows.filter((r) => r.status === 503);
    assert.strictEqual(e503.length, 3, `应落 3 条 503 日志，实际 ${JSON.stringify(rows)}`);
    assert.ok(e503.every((r) => r.error === 'service_paused'));
    assert.ok(e503.some((r) => r.path === '/v1beta/models/model-text:generateContent'));
  } finally {
    child.kill();
  }
});

test('9084 HTTP：全站暂停 503 按协议封套 + /health 豁免 + 落日志', async () => {
  const data = path.join(tmpDir('dumate-p7d-9084'), 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'traework-runtime.json'), JSON.stringify({ gatewayPaused: true }));
  const key = 'p7d-web-key-0001';
  const port = await freePort();
  const child = startWeb(data, port, key);
  try {
    assert.ok(await waitUp(port), '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${key}` };
    // waitUp 已经调用过 /health 200 —— health 豁免确认

    const oai = await request(port, 'POST', '/v1/chat/completions', auth, { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(oai.status, 503, oai.text);
    assert.strictEqual(oai.json.type, undefined);
    assert.strictEqual(oai.json.error.type, 'api_error');
    assert.strictEqual(oai.json.error.code, 'service_paused');

    const anth = await request(port, 'POST', '/v1/messages', auth, { model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(anth.status, 503, anth.text);
    assert.strictEqual(anth.json.type, 'error');
    assert.strictEqual(anth.json.error.code, 'service_paused');

    const gg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', auth, { contents: [{ parts: [{ text: 'hi' }] }] });
    assert.strictEqual(gg.status, 503, gg.text);
    assert.strictEqual(gg.json.type, undefined);
    assert.strictEqual(gg.json.error.code, 503);
    assert.strictEqual(gg.json.error.status, 'UNAVAILABLE');

    const rows = await waitLog(data, 3);
    const e503 = rows.filter((r) => r.status === 503);
    assert.strictEqual(e503.length, 3, `应落 3 条 503 日志，实际 ${JSON.stringify(rows)}`);
    assert.ok(e503.every((r) => r.error === 'service_paused'));
    assert.ok(e503.some((r) => r.path === '/v1beta/models/model-text:generateContent'));
  } finally {
    child.kill();
  }
});
