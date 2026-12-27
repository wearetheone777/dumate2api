// test/unit/error-envelope-transport.test.js - 413/502/Google 上游失败错误封套按协议统一（P6-D）
//
// 背景：9080 的 sendBodyTooLarge / sendUpstreamTooLarge 统一回 OpenAI 形状，
// 不按协议区分；9084 的 Google 路径 413 也是 OpenAI 形状、上游失败状态恒
// UNAVAILABLE；9080/9084 的未知 Google 路径 404 也不是 Google 形状。
// 客户端（Anthropic SDK / Gemini SDK）按错误封套的 error.type / error.status
// 决定是否重试——413/429/5xx 的分类信息不能丢。
//
// 口径：新增 src/protocol-error.js 的 googleErrorStatus/googleErrorBody/isGooglePath；
// 413/502：Anthropic 路径 → {type:'error',error:{type,message}}；Google 路径 →
// {error:{code,message,status}}；OpenAI/其它路径逐字段保持原样。
// **不动** Google 路径鉴权失败（401/403/429）的既有 OpenAI 形状（P5 回归锁住）。
//
// 运行：node --test test/unit/error-envelope-transport.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const { googleErrorStatus, googleErrorBody, isGooglePath } = require('../../src/protocol-error');

// ---------- 1. 纯函数 ----------
test('googleErrorStatus：状态码 → Google status 全映射（5xx→UNAVAILABLE）', () => {
  assert.strictEqual(googleErrorStatus(400), 'INVALID_ARGUMENT');
  assert.strictEqual(googleErrorStatus(401), 'UNAUTHENTICATED');
  assert.strictEqual(googleErrorStatus(403), 'PERMISSION_DENIED');
  assert.strictEqual(googleErrorStatus(404), 'NOT_FOUND');
  assert.strictEqual(googleErrorStatus(413), 'INVALID_ARGUMENT');
  assert.strictEqual(googleErrorStatus(429), 'RESOURCE_EXHAUSTED');
  assert.strictEqual(googleErrorStatus(503), 'UNAVAILABLE');
  assert.strictEqual(googleErrorStatus(500), 'UNAVAILABLE');
  assert.strictEqual(googleErrorStatus(502), 'UNAVAILABLE');
  assert.strictEqual(googleErrorStatus(418), 'UNKNOWN');
});

test('googleErrorBody：形状 {error:{code,message,status}}，message 截 500', () => {
  assert.deepStrictEqual(googleErrorBody(413, 'too big'), {
    error: { code: 413, message: 'too big', status: 'INVALID_ARGUMENT' },
  });
  assert.deepStrictEqual(googleErrorBody(429, 'slow down'), {
    error: { code: 429, message: 'slow down', status: 'RESOURCE_EXHAUSTED' },
  });
  assert.strictEqual(googleErrorBody(500, 'x'.repeat(600)).error.message.length, 500);
});

test('isGooglePath：/v1beta 与 /v1beta:xxx 都算，/v1 与 /messages 不算', () => {
  assert.strictEqual(isGooglePath('/v1beta/models/model-text:generateContent'), true);
  assert.strictEqual(isGooglePath('/v1beta:countTokens'), true);
  assert.strictEqual(isGooglePath('/v1beta'), true);
  assert.strictEqual(isGooglePath('/v1/models'), false);
  assert.strictEqual(isGooglePath('/v1/messages'), false);
  assert.strictEqual(isGooglePath('/v1beta2'), false);
  assert.strictEqual(isGooglePath(''), false);
});

// ---------- 2. HTTP：9080 临时进程 ----------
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

async function startMainGateway(data, key, port) {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE2API_KEY: key,
      DUMATE_MAX_BODY_MB: '1',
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
  const up = await waitUp(port);
  return { child, up };
}

async function startWebGateway(data, key, port) {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE2API_KEY: key,
      DUMATE_MAX_BODY_MB: '1',
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
    }),
    stdio: 'ignore',
  });
  const up = await waitUp(port);
  return { child, up };
}

const BIG_MSG = { model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(1.05 * 1024 * 1024) }] };
const BIG_GOOGLE = { contents: [{ parts: [{ text: 'x'.repeat(1.2 * 1024 * 1024) }] }] };

test('9080 HTTP：413 按协议形状（Anthropic / Google / OpenAI 原样）与 Google 404 封套', async () => {
  const data = path.join(tmpDir('dumate-env-9080'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'env-9080-key';
  const port = await freePort();
  const { child, up } = await startMainGateway(data, key, port);
  try {
    assert.ok(up, '9080 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${key}` };

    const anth = await request(port, 'POST', '/v1/messages', auth, BIG_MSG);
    assert.strictEqual(anth.status, 413, String(anth.status) + ' ' + anth.text);
    assert.strictEqual(anth.json.type, 'error');
    assert.strictEqual(anth.json.error.type, 'invalid_request_error');

    const anthCt = await request(port, 'POST', '/v1/messages/count_tokens', auth, BIG_MSG);
    assert.strictEqual(anthCt.status, 413, String(anthCt.status) + ' ' + anthCt.text);
    assert.strictEqual(anthCt.json.type, 'error');
    assert.strictEqual(anthCt.json.error.type, 'invalid_request_error');

    const gg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', auth, BIG_GOOGLE);
    assert.strictEqual(gg.status, 413, String(gg.status));
    assert.strictEqual(gg.json.type, undefined);
    assert.strictEqual(gg.json.error.code, 413);
    assert.strictEqual(gg.json.error.status, 'INVALID_ARGUMENT');

    const ggCt = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth, BIG_GOOGLE);
    assert.strictEqual(ggCt.status, 413, String(ggCt.status));
    assert.strictEqual(ggCt.json.error.code, 413);
    assert.strictEqual(ggCt.json.error.status, 'INVALID_ARGUMENT');

    const oai = await request(port, 'POST', '/v1/chat/completions', auth, BIG_MSG);
    assert.strictEqual(oai.status, 413, String(oai.status));
    assert.strictEqual(oai.json.type, undefined);
    assert.strictEqual(oai.json.error.type, 'invalid_request_error');
    assert.strictEqual(oai.json.error.message, 'Request body too large');

    const gg404 = await request(port, 'GET', '/v1beta/nope', auth);
    assert.strictEqual(gg404.status, 404, gg404.text);
    assert.strictEqual(gg404.json.error.code, 404);
    assert.strictEqual(gg404.json.error.status, 'NOT_FOUND');

    const oai404 = await request(port, 'GET', '/nope', auth);
    assert.strictEqual(oai404.status, 404, oai404.text);
    assert.strictEqual(oai404.json.type, undefined);
    assert.strictEqual(oai404.json.error.type, 'invalid_request_error');
  } finally {
    child.kill();
  }
});

test('9084 HTTP：413 按协议形状（Google 新增 Google 封套，Anthropic/OpenAI 保持）', async () => {
  const data = path.join(tmpDir('dumate-env-9084'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'env-9084-key';
  const port = await freePort();
  const { child, up } = await startWebGateway(data, key, port);
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${key}` };

    const gg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', auth, BIG_GOOGLE);
    assert.strictEqual(gg.status, 413, String(gg.status));
    assert.strictEqual(gg.json.type, undefined);
    assert.strictEqual(gg.json.error.code, 413);
    assert.strictEqual(gg.json.error.status, 'INVALID_ARGUMENT');

    const anth = await request(port, 'POST', '/v1/messages', auth, BIG_MSG);
    assert.strictEqual(anth.status, 413, String(anth.status));
    assert.strictEqual(anth.json.type, 'error');
    assert.strictEqual(anth.json.error.type, 'invalid_request_error');

    const oai = await request(port, 'POST', '/v1/chat/completions', auth, BIG_MSG);
    assert.strictEqual(oai.status, 413, String(oai.status));
    assert.strictEqual(oai.json.type, undefined);
    assert.strictEqual(oai.json.error.type, 'invalid_request_error');
  } finally {
    child.kill();
  }
});

// ---------- 3. 9084 Google 上游失败：状态码 → Google status（进程内桩） ----------
test('9084 handler：handleGoogleGenerate 上游失败按状态码映射 Google status', async () => {
  const tmp = tmpDir('dumate-env-9084-upstream');
  process.env.DUMATE_ADMIN_DATA = tmp;
  process.env.DUMATE_POOL_STATE = path.join(tmp, 'pool-state.json');
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const { handleGoogleGenerate } = require('../../src/web-gateway');
  function fakeRes() {
    const out = { status: null, body: '' };
    return {
      out,
      headersSent: false,
      writeHead(code) { out.status = code; this.headersSent = true; },
      end(s) { if (s) out.body += s; },
      write(s) { out.body += s; },
    };
  }
  const cases = [
    [429, 'RESOURCE_EXHAUSTED'],
    [400, 'INVALID_ARGUMENT'],
    [404, 'NOT_FOUND'],
    [503, 'UNAVAILABLE'],
    [500, 'UNAVAILABLE'],
  ];
  try {
    for (const [status, expected] of cases) {
      pool.callWithFailover = async () => ({ ok: false, status, error: 'rate/boom' });
      const res = fakeRes();
      const req = {
        headers: {}, socket: { remoteAddress: '127.0.0.1' },
        _rawBody: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }),
      };
      await handleGoogleGenerate(req, res, 'model-text', false);
      assert.strictEqual(res.out.status, status, `${status} 应透传`);
      const body = JSON.parse(res.out.body);
      assert.strictEqual(body.type, undefined, 'Google 封套无顶层 type');
      assert.strictEqual(body.error.code, status);
      assert.strictEqual(body.error.status, expected, `${status} → ${expected}`);
      assert.strictEqual(body.error.message, 'rate/boom');
    }
  } finally {
    pool.callWithFailover = orig;
  }
});
