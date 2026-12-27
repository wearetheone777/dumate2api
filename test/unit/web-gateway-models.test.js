// test/unit/web-gateway-models.test.js - 9084 Anthropic Models API 形状/分页 + 单模型检索（P6-A）
//
// 背景：P5 已把 9084 的 /v1/models* 错误封套按 anthropic-version 判据切到
// Anthropic 形状，但成功响应仍是 OpenAI 形状（object:list），且没有单模型
// 检索（GET /v1/models/{id} 直接 404）。Claude 客户端把 base_url 指到 9084 时
// models.list() 形状不对、models.retrieve() 不可用。
//
// 口径：与 9080 P4 批同一份纯函数（src/anthropic-models.js）——limit 默认 20 /
// 上限 1000，after_id / before_id 游标不存在回 400，has_more 反向翻页口径一致；
// 不带 anthropic-version 的 OpenAI 形状逐字段保持现状。
//
// 运行：node --test test/unit/web-gateway-models.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const { isAnthropicModelsRequest, toAnthropicModel, anthropicModelErrorBody, sliceAnthropicModels } = require('../../src/anthropic-models');

// ---------- 1. 共享纯函数 ----------
test('toAnthropicModel：保留协议四字段，created 秒转 ISO', () => {
  const m = toAnthropicModel({ id: 'glm-53', name: 'GLM 5.3', created: 1766582400, owned_by: 'x' });
  assert.deepStrictEqual(Object.keys(m).sort(), ['created_at', 'display_name', 'id', 'type']);
  assert.strictEqual(m.type, 'model');
  assert.strictEqual(m.id, 'glm-53');
  assert.strictEqual(m.display_name, 'GLM 5.3');
  assert.strictEqual(m.created_at, new Date(1766582400 * 1000).toISOString());
  // 没有 created 时回落到当前时间（合法 ISO），不返回 null
  const m2 = toAnthropicModel({ id: 'x' });
  assert.ok(!Number.isNaN(Date.parse(m2.created_at)));
  assert.strictEqual(m2.display_name, 'x');
});

test('isAnthropicModelsRequest：只认 anthropic-version 头', () => {
  assert.strictEqual(isAnthropicModelsRequest({ headers: { 'anthropic-version': '2023-06-01' } }), true);
  assert.strictEqual(isAnthropicModelsRequest({ headers: { 'x-api-key': 'abc' } }), false);
  assert.strictEqual(isAnthropicModelsRequest({ headers: {} }), false);
  assert.strictEqual(isAnthropicModelsRequest(null), false);
});

test('anthropicModelErrorBody：400/404/其它 映射与 9080 一致', () => {
  assert.deepStrictEqual(anthropicModelErrorBody(400, 'bad'), {
    type: 'error', error: { type: 'invalid_request_error', message: 'bad' },
  });
  assert.deepStrictEqual(anthropicModelErrorBody(404, 'model: x'), {
    type: 'error', error: { type: 'not_found_error', message: 'model: x' },
  });
  assert.strictEqual(anthropicModelErrorBody(500, 'x').error.type, 'api_error');
});

test('sliceAnthropicModels：分页/游标/反向翻页/非法参数', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
  const req = (url) => ({ url, headers: { 'anthropic-version': '2023-06-01' } });
  const first = sliceAnthropicModels(req('/v1/models?limit=2'), rows);
  assert.deepStrictEqual(first.page.data.map((m) => m.id), ['a', 'b']);
  assert.strictEqual(first.page.has_more, true);
  assert.strictEqual(first.page.first_id, 'a');
  assert.strictEqual(first.page.last_id, 'b');

  const next = sliceAnthropicModels(req('/v1/models?limit=2&after_id=b'), rows);
  assert.deepStrictEqual(next.page.data.map((m) => m.id), ['c', 'd']);
  assert.strictEqual(next.page.has_more, true);

  const tail = sliceAnthropicModels(req('/v1/models?limit=2&after_id=d'), rows);
  assert.deepStrictEqual(tail.page.data.map((m) => m.id), ['e']);
  assert.strictEqual(tail.page.has_more, false);
  assert.strictEqual(tail.page.last_id, 'e');

  const rev = sliceAnthropicModels(req('/v1/models?limit=10&before_id=d'), rows);
  assert.deepStrictEqual(rev.page.data.map((m) => m.id), ['a', 'b', 'c']);
  assert.strictEqual(rev.page.has_more, false);

  assert.match(sliceAnthropicModels(req('/v1/models?limit=0'), rows).error, /limit/);
  assert.match(sliceAnthropicModels(req('/v1/models?limit=abc'), rows).error, /limit/);
  assert.match(sliceAnthropicModels(req('/v1/models?after_id=nope'), rows).error, /after_id/);
  assert.match(sliceAnthropicModels(req('/v1/models?before_id=nope'), rows).error, /before_id/);
  // 默认 limit 20：25 条只回 20 条
  const many = Array.from({ length: 25 }, (_, i) => ({ id: 'm' + i }));
  assert.strictEqual(sliceAnthropicModels(req('/v1/models'), many).page.data.length, 20);
  assert.strictEqual(sliceAnthropicModels(req('/v1/models?limit=5000'), many).page.data.length, 25);
});

// ---------- 2. HTTP：9084 临时进程 ----------
const TMP = tmpDir('dumate-wg-models');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const KEY = 'wg-models-key-0001';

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

test('9084 HTTP：/v1/models 无 anthropic-version 保持 OpenAI 形状；带版本头切 Anthropic 形状', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };

    const oai = await request(port, 'GET', '/v1/models', auth);
    assert.strictEqual(oai.status, 200, oai.text);
    assert.strictEqual(oai.json.object, 'list');
    assert.strictEqual(oai.json.data.length, 7);
    assert.ok(oai.json.data.some((m) => m.id === 'model-text'));
    assert.ok(oai.json.data.every((m) => m.object === 'model' && m.type === undefined));

    const anth = await request(port, 'GET', '/v1/models', { ...auth, 'anthropic-version': '2023-06-01' });
    assert.strictEqual(anth.status, 200, anth.text);
    assert.ok(Array.isArray(anth.json.data) && anth.json.data.length === 7, anth.text);
    for (const m of anth.json.data) {
      assert.strictEqual(m.type, 'model');
      assert.ok(m.id && m.display_name && m.created_at);
      assert.ok(!Number.isNaN(Date.parse(m.created_at)), m.created_at);
    }
    assert.strictEqual(anth.json.has_more, false);
    assert.strictEqual(anth.json.first_id, 'model-text');
    assert.strictEqual(anth.json.last_id, 'qwen38-flash');
  } finally {
    child.kill();
  }
});

test('9084 HTTP：Anthropic 分页 limit/after_id/before_id 与非法参数 400', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const h = { Authorization: `Bearer ${KEY}`, 'anthropic-version': '2023-06-01' };

    const p1 = await request(port, 'GET', '/v1/models?limit=2', h);
    assert.strictEqual(p1.status, 200, p1.text);
    assert.strictEqual(p1.json.data.length, 2);
    assert.strictEqual(p1.json.has_more, true);
    assert.strictEqual(p1.json.first_id, 'model-text');

    const p2 = await request(port, 'GET', `/v1/models?limit=2&after_id=${p1.json.last_id}`, h);
    assert.strictEqual(p2.status, 200, p2.text);
    assert.strictEqual(p2.json.data.length, 2);
    assert.notStrictEqual(p2.json.first_id, p1.json.first_id);

    const rev = await request(port, 'GET', '/v1/models?limit=10&before_id=glm-53', h);
    assert.strictEqual(rev.status, 200, rev.text);
    assert.deepStrictEqual(rev.json.data.map((m) => m.id), ['model-text', 'kimi-k31']);
    assert.strictEqual(rev.json.last_id, 'kimi-k31');
    assert.strictEqual(rev.json.has_more, false);

    for (const q of ['limit=0', 'limit=abc', 'after_id=nope', 'before_id=nope']) {
      const bad = await request(port, 'GET', `/v1/models?${q}`, h);
      assert.strictEqual(bad.status, 400, `${q} → 400，实际 ${bad.status} ${bad.text}`);
      assert.strictEqual(bad.json.type, 'error');
      assert.strictEqual(bad.json.error.type, 'invalid_request_error');
    }
  } finally {
    child.kill();
  }
});

test('9084 HTTP：单模型检索（OpenAI/Anthropic 双形状）+ 404 + 坏百分号编码 400', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };

    const oai = await request(port, 'GET', '/v1/models/glm-53', auth);
    assert.strictEqual(oai.status, 200, oai.text);
    assert.strictEqual(oai.json.id, 'glm-53');
    assert.strictEqual(oai.json.object, 'model');
    assert.strictEqual(oai.json.owned_by, 'dumate-web');

    const anth = await request(port, 'GET', '/v1/models/glm-53', { ...auth, 'anthropic-version': '2023-06-01' });
    assert.strictEqual(anth.status, 200, anth.text);
    assert.strictEqual(anth.json.type, 'model');
    assert.strictEqual(anth.json.id, 'glm-53');
    assert.ok(anth.json.display_name);

    const oai404 = await request(port, 'GET', '/v1/models/nope', auth);
    assert.strictEqual(oai404.status, 404, oai404.text);
    assert.strictEqual(oai404.json.type, undefined);
    assert.strictEqual(oai404.json.error.code, 'model_not_found');
    assert.strictEqual(oai404.json.error.type, 'invalid_request_error');

    const anth404 = await request(port, 'GET', '/v1/models/nope', { ...auth, 'anthropic-version': '2023-06-01' });
    assert.strictEqual(anth404.status, 404, anth404.text);
    assert.strictEqual(anth404.json.type, 'error');
    assert.strictEqual(anth404.json.error.type, 'not_found_error');
    assert.match(anth404.json.error.message, /nope/);

    const badOai = await request(port, 'GET', '/v1/models/%E0%A4%A', auth);
    assert.strictEqual(badOai.status, 400, badOai.text);
    assert.strictEqual(badOai.json.error.code, 'invalid_model_id');

    const badAnth = await request(port, 'GET', '/v1/models/%E0%A4%A', { ...auth, 'anthropic-version': '2023-06-01' });
    assert.strictEqual(badAnth.status, 400, badAnth.text);
    assert.strictEqual(badAnth.json.type, 'error');
    assert.strictEqual(badAnth.json.error.type, 'invalid_request_error');
  } finally {
    child.kill();
  }
});
