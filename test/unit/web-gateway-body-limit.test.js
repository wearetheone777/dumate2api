// test/unit/web-gateway-body-limit.test.js - 9084 请求体上限与 9080 同源（P7-C）
//
// 背景：9084 自写 MAX_BODY_BYTES = Math.max(1, parseInt(env || '32')) * MB：
// 非法值得 NaN → size > NaN 恒 false → 上限静默失效；且无排空时限、413 无
// Connection: close。
//
// 口径：复用 src/body-limit.js（maxBodyBytes 校验非法 env、readBody 限时排空）；
// 413 响应与 9080 一样带 Connection: close；DUMATE_MAX_BODY_MB=0 是非法值，
// 回落 32MB（旧实现会按 1MB 截断）。
//
// 运行：node --test test/unit/web-gateway-body-limit.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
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
        resolve({ status: res.statusCode, headers: res.headers, text: t, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, headers: {}, text: e.message, json: null }));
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

function startWebGateway(data, port, key, extraEnv) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE2API_KEY: key,
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
    }, extraEnv || {}),
    stdio: 'ignore',
  });
}

test('源码：9084 复用 body-limit，不再自写 parseInt 上限与 readBody 实现', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../src/web-gateway.js'), 'utf8');
  assert.ok(/require\('\.\/body-limit'\)/.test(src), 'web-gateway 未 require body-limit');
  assert.ok(!/parseInt\(process\.env\.DUMATE_MAX_BODY_MB/.test(src), '仍自写 MAX_BODY_MB 解析');
  assert.ok(!/new Promise\(\(resolve\) => \{\s*const chunks = \[\]/.test(src), '仍自写 readBody 实现');
});

test('9084 HTTP：413 带 Connection: close（与 9080 同口径）', async () => {
  const data = path.join(tmpDir('dumate-p7c-9084-413'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'p7c-env-key-0001';
  const port = await freePort();
  const child = startWebGateway(data, port, key, { DUMATE_MAX_BODY_MB: '1' });
  try {
    assert.ok(await waitUp(port), '9084 临时网关应在 12s 内就绪');
    const big = { model: 'model-text', messages: [{ role: 'user', content: 'x'.repeat(1.2 * 1024 * 1024) }] };
    const r = await request(port, 'POST', '/v1/chat/completions', { Authorization: `Bearer ${key}` }, big);
    assert.strictEqual(r.status, 413, `${r.status} ${r.text.slice(0, 200)}`);
    assert.strictEqual(r.headers.connection, 'close', '413 应显式关连接');
    assert.strictEqual(r.json.error.type, 'invalid_request_error');
  } finally {
    child.kill();
  }
});

test('9084 HTTP：DUMATE_MAX_BODY_MB=0 非法值回落 32MB（旧实现按 1MB 截断）', async () => {
  const data = path.join(tmpDir('dumate-p7c-9084-zero'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'p7c-env-key-0002';
  const port = await freePort();
  const child = startWebGateway(data, port, key, { DUMATE_MAX_BODY_MB: '0' });
  try {
    assert.ok(await waitUp(port), '9084 临时网关应在 12s 内就绪');
    const big = { model: 'model-text', messages: [{ role: 'user', content: 'x'.repeat(1.2 * 1024 * 1024) }] };
    const r = await request(port, 'POST', '/v1/chat/completions', { Authorization: `Bearer ${key}` }, big);
    assert.notStrictEqual(r.status, 413, '0 是非法值应回落 32MB，不应按 1MB 回 413');
    assert.ok(r.status > 0, `请求不应连接失败: ${r.text}`);
    assert.ok(r.json && r.json.error, `应进入 handler 后按上游/选号报错: ${r.text.slice(0, 200)}`);
  } finally {
    child.kill();
  }
});
