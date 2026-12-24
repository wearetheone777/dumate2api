// test/unit/web-gateway-google-protocol.test.js - 9084 Google 协议面补齐（P6-C）
//
// 背景：9084 只接了 POST :generateContent/:streamGenerateContent；Gemini SDK /
// Gemini CLI 还会打 GET /v1beta/models、GET /v1beta/models/{name}、
// POST /v1beta/models/{model}:countTokens。这些在 9084 上直接 404，且
// :generateContent 路径的 decodeURIComponent 未包 try——坏百分号编码回 500。
//
// 口径：模型名空间同 9084 OpenAI 清单（cloud_upstream 七个云端路由名）；
// 形状同 9080 的 toGoogleModel（src/google.js 单一来源）；countTokens 走
// estimateGoogleTokens 本地估算（零上游零计费，与 9080 同值）；错误封套用
// Google 形状 { error: { code, message, status } }。
//
// 运行：node --test test/unit/web-gateway-google-protocol.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const { estimateGoogleTokens, toGoogleModel } = require('../../src/google');

test('toGoogleModel：共享形状字段与 9080 一致', () => {
  const m = toGoogleModel({ id: 'model-text', name: 'Model Text', owned_by: 'dumate-web' });
  assert.deepStrictEqual(m, {
    name: 'models/model-text',
    displayName: 'Model Text',
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
    owned_by: 'dumate-web',
    model_call_name: 'model-text',
  });
  assert.strictEqual(toGoogleModel({ id: 'glm-53' }).displayName, 'glm-53');
});

const TMP = tmpDir('dumate-wg-google-protocol');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const KEY = 'wg-google-key-0001';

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

async function startWebGateway() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE2API_KEY: KEY,
      DUMATE_MAX_BODY_MB: '1',
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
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

test('9084 HTTP：GET /v1beta/models 清单与单模型检索（同 cloud_upstream / toGoogleModel）', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };

    const oai = await request(port, 'GET', '/v1/models', auth);
    assert.strictEqual(oai.status, 200, oai.text);
    const expectedIds = oai.json.data.map((m) => m.id);

    const list = await request(port, 'GET', '/v1beta/models', auth);
    assert.strictEqual(list.status, 200, list.text);
    assert.ok(Array.isArray(list.json.models), list.text);
    assert.strictEqual(list.json.models.length, expectedIds.length);
    assert.deepStrictEqual(list.json.models.map((m) => m.model_call_name), expectedIds);
    for (const m of list.json.models) {
      assert.strictEqual(m.name, `models/${m.model_call_name}`);
      assert.strictEqual(m.displayName, m.model_call_name);
      assert.deepStrictEqual(m.supportedGenerationMethods, ['generateContent', 'streamGenerateContent']);
    }

    const one = await request(port, 'GET', '/v1beta/models/glm-53', auth);
    assert.strictEqual(one.status, 200, one.text);
    assert.deepStrictEqual(one.json, list.json.models.find((m) => m.model_call_name === 'glm-53'));

    const miss = await request(port, 'GET', '/v1beta/models/no-such-xyz', auth);
    assert.strictEqual(miss.status, 404, miss.text);
    assert.strictEqual(miss.json.error.code, 404);
    assert.strictEqual(miss.json.error.status, 'NOT_FOUND');
  } finally {
    child.kill();
  }
});

test('9084 HTTP：POST :countTokens 本地估算（与 9080 同值、零上游）+ 坏 JSON 400', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };
    const body = { contents: [{ parts: [{ text: 'hello world' }] }] };
    const expected = estimateGoogleTokens(body);
    assert.strictEqual(expected, 7);

    const r = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth, body);
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json, { totalTokens: expected });

    const empty = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth, {});
    assert.strictEqual(empty.status, 200, empty.text);
    assert.deepStrictEqual(empty.json, { totalTokens: 0 });

    const bad = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth, '{not json');
    assert.strictEqual(bad.status, 400, bad.text);
    assert.strictEqual(bad.json.error.code, 400);
    assert.strictEqual(bad.json.error.status, 'INVALID_ARGUMENT');
  } finally {
    child.kill();
  }
});

test('9084 HTTP：坏百分号编码 400（非 500）与未知 Google 路径 404 Google 封套', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };

    for (const [method, p, body] of [
      ['POST', '/v1beta/models/%E0%A4%A:generateContent', { contents: [{ parts: [{ text: 'hi' }] }] }],
      ['POST', '/v1beta/models/%E0%A4%A:countTokens', { contents: [] }],
      ['GET', '/v1beta/models/%E0%A4%A', undefined],
    ]) {
      const r = await request(port, method, p, auth, body);
      assert.strictEqual(r.status, 400, `${method} ${p} → 400，实际 ${r.status} ${r.text}`);
      assert.strictEqual(r.json.error.code, 400);
      assert.strictEqual(r.json.error.status, 'INVALID_ARGUMENT');
    }

    const nf = await request(port, 'GET', '/v1beta/nope', auth);
    assert.strictEqual(nf.status, 404, nf.text);
    assert.strictEqual(nf.json.error.code, 404);
    assert.strictEqual(nf.json.error.status, 'NOT_FOUND');
  } finally {
    child.kill();
  }
});
