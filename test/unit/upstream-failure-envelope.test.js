// test/unit/upstream-failure-envelope.test.js - 错误与限流语义统一（P13-2）
//
// 三类同一失败在不同入口不一致：
//   1. 9084 上游 429/5xx：callWithFailover 已返回 retryAfterMs，但三个协议
//      handler 都没转成 Retry-After；OpenAI 路径 429 仍写死 type='api_error'
//      （同端口 Anthropic 已是 rate_limit_error、Google 是 RESOURCE_EXHAUSTED）；
//      OpenAI/Anthropic 上游失败无稳定 code。
//   2. 9080 /v1/responses 路由组全不可用 503 仍标客户端 invalid_request_error
//      （P9-A 漏了 Responses 入口；chat/Google/Anthropic 已是服务端封套）。
//   3. 9080 Anthropic / Responses 上游失败无稳定 code（Responses 还直接拼截断原文）。
//
// 本测试离线：protocol-error helper 直测 + 9084 进程内桩 pool.callWithFailover
// + 临时 9080 子进程（组全不可用 → 503）。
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

const TMP = tmpDir('p13-upstream-envelope');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
process.env.DUMATE_KEY_QUOTA = '1';

const pe = require('../../src/protocol-error');

function fakeRes() {
  const out = { status: null, body: '', headers: {} };
  return {
    out,
    headersSent: false,
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; this.headersSent = true; },
    end(s) { if (s) out.body += s; },
    write(s) { out.body += s; },
  };
}
function fakeReq(body, url) {
  return {
    headers: {}, socket: { remoteAddress: '127.0.0.1' }, url: url || '/v1/chat/completions',
    _rawBody: JSON.stringify(body),
  };
}

test('protocol-error：upstreamErrorBody 三协议稳定 code 与类型', () => {
  assert.strictEqual(typeof pe.upstreamErrorBody, 'function', '需要共享 upstreamErrorBody');
  const oai429 = pe.upstreamErrorBody({ headers: {} }, '/v1/chat/completions', 429, 'slow down');
  assert.strictEqual(oai429.status, 429);
  assert.strictEqual(oai429.body.error.type, 'rate_limit_error');
  assert.strictEqual(oai429.body.error.code, 'rate_limit_exceeded');
  assert.strictEqual(oai429.body.error.message, 'slow down');
  const oai502 = pe.upstreamErrorBody({ headers: {} }, '/v1/chat/completions', 502, 'boom');
  assert.strictEqual(oai502.body.error.type, 'api_error');
  assert.strictEqual(oai502.body.error.code, 'upstream_error');
  const anth429 = pe.upstreamErrorBody({ headers: {} }, '/v1/messages', 429, 'slow down');
  assert.strictEqual(anth429.body.type, 'error');
  assert.strictEqual(anth429.body.error.type, 'rate_limit_error');
  assert.strictEqual(anth429.body.error.code, 'rate_limit_exceeded');
  const anth503 = pe.upstreamErrorBody({ headers: {} }, '/v1/messages', 503, 'down');
  assert.strictEqual(anth503.body.error.type, 'api_error');
  assert.strictEqual(anth503.body.error.code, 'upstream_error');
  const gg = pe.upstreamErrorBody({ headers: {} }, '/v1beta/models/m:generateContent', 429, 'slow');
  assert.strictEqual(gg.body.error.code, 429);
  assert.strictEqual(gg.body.error.status, 'RESOURCE_EXHAUSTED');
  assert.strictEqual(pe.retryAfterHeaders(2500)['Retry-After'], '3');
  assert.strictEqual(pe.retryAfterHeaders(1)['Retry-After'], '1');
  assert.strictEqual(pe.retryAfterHeaders(0), null);
});

test('9084：OpenAI / Anthropic / Google 上游 429/5xx 带稳定 code 与 Retry-After', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const { handleOpenAIChat, handleAnthropicMessages, handleGoogleGenerate } = require('../../src/web-gateway');
  try {
    // OpenAI 429
    pool.callWithFailover = async () => ({ ok: false, status: 429, error: 'slow down', retryAfterMs: 2500, errors: ['acct-a'] });
    let res = fakeRes();
    await handleOpenAIChat(fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }), res);
    let body = JSON.parse(res.out.body);
    assert.strictEqual(res.out.status, 429);
    assert.strictEqual(body.error.type, 'rate_limit_error', 'OpenAI 429 应让客户端退避：' + res.out.body);
    assert.strictEqual(body.error.code, 'rate_limit_exceeded');
    assert.strictEqual(body.error.message, 'slow down');
    assert.deepStrictEqual(body.error.details, ['acct-a']);
    assert.strictEqual(res.out.headers['Retry-After'], '3');
    // OpenAI 503
    pool.callWithFailover = async () => ({ ok: false, status: 503, error: 'no accounts' });
    res = fakeRes();
    await handleOpenAIChat(fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }), res);
    body = JSON.parse(res.out.body);
    assert.strictEqual(res.out.status, 503);
    assert.strictEqual(body.error.type, 'api_error');
    assert.strictEqual(body.error.code, 'upstream_error');
    assert.strictEqual(res.out.headers['Retry-After'], undefined);

    // Anthropic 429 / 503
    pool.callWithFailover = async () => ({ ok: false, status: 429, error: 'slow down', retryAfterMs: 1200 });
    res = fakeRes();
    await handleAnthropicMessages(fakeReq({ model: 'glm-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, '/v1/messages'), res);
    body = JSON.parse(res.out.body);
    assert.strictEqual(res.out.status, 429);
    assert.strictEqual(body.type, 'error');
    assert.strictEqual(body.error.type, 'rate_limit_error');
    assert.strictEqual(body.error.code, 'rate_limit_exceeded');
    assert.strictEqual(res.out.headers['Retry-After'], '2');
    pool.callWithFailover = async () => ({ ok: false, status: 503, error: 'down' });
    res = fakeRes();
    await handleAnthropicMessages(fakeReq({ model: 'glm-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, '/v1/messages'), res);
    body = JSON.parse(res.out.body);
    assert.strictEqual(body.error.type, 'api_error');
    assert.strictEqual(body.error.code, 'upstream_error');

    // Google 429：形状维持 Google（code 是数字），补 Retry-After
    pool.callWithFailover = async () => ({ ok: false, status: 429, error: 'slow', retryAfterMs: 3000 });
    res = fakeRes();
    await handleGoogleGenerate(fakeReq({ contents: [{ parts: [{ text: 'hi' }] }] }), res, 'model-text', false);
    body = JSON.parse(res.out.body);
    assert.strictEqual(res.out.status, 429);
    assert.strictEqual(body.error.code, 429);
    assert.strictEqual(body.error.status, 'RESOURCE_EXHAUSTED');
    assert.strictEqual(res.out.headers['Retry-After'], '3');
  } finally {
    pool.callWithFailover = orig;
  }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function request(port, method, p, headers, body) {
  return new Promise((resolve) => {
    const r = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: Object.assign({}, headers || {}, body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(t); } catch (e) { /* */ } resolve({ status: res.statusCode, text: t, json }); });
    });
    r.on('error', (e) => resolve({ status: 0, text: e.message, json: null }));
    if (body) r.write(body);
    r.end();
  });
}

test('9080 /v1/responses：路由组全不可用 503 用服务端封套（P9-A 补齐）', async () => {
  const DATA = path.join(TMP, 'resp-503');
  fs.mkdirSync(DATA, { recursive: true });
  const token = 'dmk_p13_resp_group_0001';
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({ keys: [{
    id: 1, name: token, prefix: token.slice(0, 12), hash: hash(token), created_at: Date.now(),
    enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
    region: '', daily_limit: null, parent_id: null, note: '',
  }] }, null, 2));
  fs.writeFileSync(path.join(DATA, 'route-groups.json'), JSON.stringify({ groups: [{ name: 'badgrp', members: ['nonexist/model'] }] }));
  fs.writeFileSync(path.join(DATA, 'model-map.json'), JSON.stringify({ exposed: [] }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port), DUMATE2API_HOST: '127.0.0.1',
      DUMATE_ADMIN_DATA: DATA, DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off', DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off', DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off', DUMATE_WORKBUDDY_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await new Promise((r) => setTimeout(r, 200));
      up = (await request(port, 'GET', '/health')).status === 200;
    }
    assert.ok(up, '9080 临时网关应启动');
    const r = await request(port, 'POST', '/v1/responses', { Authorization: 'Bearer ' + token },
      JSON.stringify({ model: 'badgrp', input: 'hi', stream: false }));
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(r.json.error.type, 'api_error', 'Responses 503 应是服务端封套：' + r.text);
    assert.strictEqual(r.json.error.code, 503);
    assert.ok(/route_group_unavailable|badgrp/.test(r.json.error.message));
  } finally {
    child.kill();
  }
});
