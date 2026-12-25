'use strict';
// test/p19-anthropic-error-shapes.test.js - 9080 /v1/messages 全部失败面的封套对照（P19 条目①）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p19-anth-shapes-' + 'token';
const MODEL = 'model-text';
const AUTH = { Authorization: 'Bearer ' + TOKEN };

function startUpstream() {
  const state = { mode: 'ok', status: 200, body: '{}', headers: {} };
  const server = http.createServer((rq, rs) => {
    rq.resume();
    rq.on('end', () => {
      if (state.mode === 'reset') { try { rq.socket.destroy(); } catch (e) { /* 已断 */ } return; }
      rs.writeHead(state.status, Object.assign({ 'Content-Type': 'application/json' }, state.headers));
      rs.end(state.body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

function request(port, pathname, body, headers, timeoutMs) {
  return new Promise((resolve) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {});
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: h, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: t });
      });
    });
    r.setTimeout(timeoutMs || 15000, () => { r.destroy(); resolve({ status: -1, headers: {}, json: null, text: 'client_timeout' }); });
    r.on('error', (e) => resolve({ status: -2, headers: {}, json: null, text: e.message }));
    r.write(data);
    r.end();
  });
}

const ANTH = (extra) => Object.assign({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, extra || {});

function makeData(tag) {
  const data = path.join(tmpDir('p19-anth-' + tag), 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'route-groups.json'), JSON.stringify({
    groups: [{ name: 'p19grp', members: ['traework/glm-5.2', 'qoder/gfmodel'] }],
  }));
  return data;
}

function start9080(data, upstreamPort) {
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 15000,
    makeEnv: (port) => Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
      DUMATE_WORKBUDDY_AUTOSTART: 'off',
      DUMATE_DUMATE_SOURCE: 'auto',
      DUMATE_UPSTREAM_PORT: String(upstreamPort),
      DUMATE_DIRECT_FAIL_INJECT: '',
      DUMATE_IMAGE_MAX_MB: '0.000001',
    }),
  });
}

function assertAnth(r, want) {
  const label = want.label;
  assert.strictEqual(r.status, want.status, label + ' 状态码应为 ' + want.status + '，实际 ' + r.status + '：' + String(r.text).slice(0, 240));
  const j = r.json;
  assert.ok(j && typeof j === 'object', label + ' 必须是 JSON：' + String(r.text).slice(0, 240));
  assert.strictEqual(j.type, 'error', label + ' 顶层必须是 type:"error"：' + JSON.stringify(j).slice(0, 240));
  assert.ok(j.error && typeof j.error === 'object', label + ' 必须带 error 对象');
  assert.strictEqual(typeof j.error.type, 'string', label + ' error.type 必须是字符串');
  if (want.etype) assert.strictEqual(j.error.type, want.etype, label + ' error.type：' + j.error.type);
  assert.strictEqual(typeof j.error.message, 'string', label + ' error.message 必须在');
  assert.ok(j.error.message.length > 0, label + ' error.message 不能为空');
  if (want.code) assert.strictEqual(j.error.code, want.code, label + ' 稳定 code 应为 ' + want.code + '，实际 ' + j.error.code);
  if (want.retryAfter) assert.strictEqual(r.headers['retry-after'], '3', label + ' 429 必须带上游给的 Retry-After');
  return j;
}

test('P19-1 /v1/messages 失败面 × 封套对照', async (t) => {
  const up = await startUpstream();
  const gw = await start9080(makeData('matrix'), up.port);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  const P = gw.port;
  try {
    await t.test('请求侧：非法 JSON / 形状非法 / 鉴权失败 / 未知通道', async () => {
      assertAnth(await request(P, '/v1/messages', '{"model":', AUTH),
        { label: 'invalid_json', status: 400, etype: 'invalid_request_error' });
      assertAnth(await request(P, '/v1/messages', { model: MODEL, messages: 'no' }, AUTH),
        { label: 'shape_invalid', status: 400, etype: 'invalid_request_error' });
      assertAnth(await request(P, '/v1/messages', ANTH(), { Authorization: 'Bearer nope' }),
        { label: 'bad_key', status: 401, etype: 'authentication_error', code: 'unknown_key' });
      assertAnth(await request(P, '/v1/messages', ANTH({ model: 'nosuchchan/xyz' }), AUTH),
        { label: 'unknown_channel', status: 400, etype: 'invalid_request_error' });
    });

    await t.test('网关侧：通道不可用 / 路由组全不可用带稳定 code', async () => {
      assertAnth(await request(P, '/v1/messages', ANTH({ model: 'traework/glm-5.2' }), AUTH),
        { label: 'channel_unavailable', status: 503, etype: 'api_error', code: 'channel_unavailable' });
      assertAnth(await request(P, '/v1/messages', ANTH({ model: 'p19grp' }), AUTH),
        { label: 'route_group_all_down', status: 503, etype: 'api_error', code: 'route_group_unavailable' });
    });

    await t.test('413 图片超限：Anthropic 封套 + 保留 images 明细', async () => {
      const tiny = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
      const j = assertAnth(await request(P, '/v1/messages', ANTH({ messages: [{ role: 'user', content: [
        { type: 'text', text: 'x' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: tiny } },
      ] }] }), AUTH), { label: 'image_budget_413', status: 413, etype: 'invalid_request_error', code: 'image_too_large' });
      assert.ok(j.error.images && typeof j.error.images === 'object', '必须保留 images 明细：' + JSON.stringify(j));
    });

    const upFaces = [
      ['upstream_401', { status: 401, body: JSON.stringify({ error: { message: 'invalid token' } }) },
        { status: 401, etype: 'authentication_error', code: 'auth_error' }],
      ['upstream_403', { status: 403, body: JSON.stringify({ error: { message: 'forbidden' } }) },
        { status: 403, etype: 'permission_error', code: 'auth_error' }],
      ['upstream_429', { status: 429, body: JSON.stringify({ error: { message: 'rate limited' } }), headers: { 'Retry-After': '3' } },
        { status: 429, etype: 'rate_limit_error', code: 'rate_limit_exceeded', retryAfter: true }],
      ['upstream_500', { status: 500, body: JSON.stringify({ error: { message: 'boom' } }) },
        { status: 500, etype: 'api_error', code: 'upstream_error' }],
      ['upstream_nonjson', { status: 200, body: 'this is not json' },
        { status: 502, etype: 'api_error', code: 'upstream_error' }],
      ['upstream_empty_obj', { status: 200, body: '{}' },
        { status: 502, etype: 'api_error', code: 'upstream_error', message: /missing required fields/i }],
      ['upstream_only_meta', { status: 200, body: JSON.stringify({ id: 'x', model: MODEL, usage: {} }) },
        { status: 502, etype: 'api_error', code: 'upstream_error', message: /missing required fields/i }],
      ['upstream_reset', { mode: 'reset' },
        { status: 502, etype: 'api_error', code: 'upstream_unavailable' }],
    ];
    for (const [label, cfg, want] of upFaces) {
      await t.test(label, async () => {
        Object.assign(up.state, { mode: 'ok', status: 200, body: '{}', headers: {} }, cfg);
        const j = assertAnth(await request(P, '/v1/messages', ANTH(), AUTH), Object.assign({ label }, want));
        if (want.message) assert.match(String(j.error.message), want.message, label + ' 文案：' + j.error.message);
      });
    }

    await t.test('不误伤：上游正常 choices 仍 200 + Anthropic message', async () => {
      Object.assign(up.state, {
        mode: 'ok', status: 200, headers: {},
        body: JSON.stringify({
          id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Hello world' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      });
      const r = await request(P, '/v1/messages', ANTH(), AUTH);
      assert.strictEqual(r.status, 200, '正常上游必须 200：' + String(r.text).slice(0, 200));
      assert.strictEqual(r.json.type, 'message');
      const text = (r.json.content || []).map((b) => b.text || '').join('');
      assert.match(text, /Hello world/, '正文要完整透出：' + JSON.stringify(r.json).slice(0, 240));
    });

    await t.test('不误伤：上游 200 + choices 为空数组仍是可用回答', async () => {
      Object.assign(up.state, {
        mode: 'ok', status: 200, headers: {},
        body: JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: MODEL, choices: [] }),
      });
      const r = await request(P, '/v1/messages', ANTH(), AUTH);
      assert.strictEqual(r.status, 200, 'choices:[] 不该判失败：' + String(r.text).slice(0, 200));
    });
  } finally {
    gw.child.kill();
    up.server.close();
  }
});
