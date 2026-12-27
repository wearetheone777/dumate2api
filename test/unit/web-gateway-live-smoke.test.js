// test/unit/web-gateway-live-smoke.test.js - P36 离线自测：9084 真机冒烟脚本
//
// 锁五件事（全部离线，不碰真网关、不消耗额度）：
//   1. 9084 端口未监听 → 打印 SKIP 并 exit 0（不是失败）；
//   2. 鉴权已启用（无 Key 401）：绿色通过，逐协议封套断言 + 带 Key 的只读清单全验；
//   3. 鉴权未启用（GET /v1/models 无 Key 200）：只验清单形状，鉴权闸门明确 skip，
//      且**一个 POST 都不发**——这是「零计费」的硬约束（开着鉴权才会发探针）；
//   4. 封套写错（/v1/messages 回 OpenAI 形状）→ 脚本必须红；
//   5. Key 的约束把清单过滤空 → skip 而不是 fail（约束生效 ≠ 故障）。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'test', 'verify-web-gateway-live.js');
const KEY = 'web-gateway-live-test-key';
const SERVICE = require('../../src/service-identity').identity('web-gateway').service;

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}
function close(srv) {
  return new Promise((resolve) => srv.close(resolve));
}

/**
 * 假 9084：
 *   mode 'auth'        → 无 Key 一律 401（按路径分 Anthropic / OpenAI 封套）
 *   mode 'noauth'      → 不校验 Key，清单恒 200；POST 计数暴露给用例
 *   mode 'bad-envelope'→ /v1/messages 的 401 错回 OpenAI 形状
 *   mode 'empty-list'  → 带 Key 的清单为空（模拟 Key 约束过滤）
 */
async function startFake9084(mode = 'auth') {
  const stats = { posts: 0 };
  const srv = http.createServer((req, res) => {
    const send = (code, body) => {
      const t = JSON.stringify(body);
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(t) });
      res.end(t);
    };
    const url = String(req.url || '').split('?')[0];
    if (req.method === 'POST') stats.posts++;
    if (url === '/health') {
      return send(200, { status: 'ok', service: SERVICE, role: 'web-gateway' });
    }
    const authed = req.headers.authorization === `Bearer ${KEY}`;
    const needAuth = mode !== 'noauth';
    if (needAuth && !authed) {
      const anthPath = /^(?:\/api\/v1|\/v1)?\/messages(?:\/|$)/.test(url);
      if (anthPath && mode !== 'bad-envelope') {
        return send(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid or missing API key', code: 'unknown_key' } });
      }
      return send(401, { error: { message: 'Invalid or missing API key', type: 'authentication_error', code: 'unknown_key' } });
    }
    const empty = mode === 'empty-list';
    const rows = empty ? [] : [{ id: 'model-text', object: 'model', owned_by: 'dumate-web' }];
    if (url === '/v1/models') {
      if (req.headers['anthropic-version']) {
        return send(200, { data: rows, has_more: false, first_id: rows[0] ? rows[0].id : null, last_id: rows[0] ? rows[0].id : null });
      }
      return send(200, { object: 'list', data: rows });
    }
    if (url === '/v1beta/models') {
      return send(200, { models: rows.map((m) => ({ name: 'models/' + m.id })) });
    }
    return send(404, { error: { message: 'not found' } });
  });
  const port = await listen(srv);
  return { srv, port, stats };
}

async function closedPort() {
  const srv = http.createServer();
  const port = await listen(srv);
  await close(srv);
  return port;
}

function runScript(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      cwd: ROOT,
      env: Object.assign({}, process.env, env),
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('9084 端口未监听 → 打印 SKIP 并 exit 0（不是失败）', async () => {
  const port = await closedPort();
  const r = await runScript({
    DUMATE_WEB_GATEWAY_PORT: String(port),
    DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
    DUMATE_LIVE_KEY: '',
  });
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /SKIP verify-web-gateway-live/);
});

test('鉴权已启用 + 有 Key → 全绿（逐协议封套 + 只读清单）', async () => {
  const { srv, port } = await startFake9084('auth');
  try {
    const r = await runScript({
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE_LIVE_KEY: KEY,
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✘/);
    assert.match(r.out, /本服务\/web-gateway/);
    assert.match(r.out, /GET \/v1\/models 未带 Key → 401（openai 封套 \+ unknown_key）/);
    assert.match(r.out, /POST \/v1\/chat\/completions 未带 Key → 401（openai 封套 \+ unknown_key）/);
    assert.match(r.out, /POST \/v1\/messages 未带 Key → 401（anthropic 封套 \+ unknown_key）/);
    assert.match(r.out, /:generateContent 未带 Key → 401（openai 封套 \+ unknown_key）/);
    assert.match(r.out, /GET \/v1beta\/models 未带 Key → 401（openai 封套 \+ unknown_key）/);
    assert.match(r.out, /GET \/v1\/models 200 且非空/);
    assert.match(r.out, /GET \/v1beta\/models 200 且全部 models/);
    assert.match(r.out, /两个清单同源/);
    assert.match(r.out, /Anthropic Models 分页形状/);
  } finally {
    await close(srv);
  }
});

test('鉴权未启用 → 只验清单，鉴权闸门 skip，且一个 POST 都不发（零计费）', async () => {
  const { srv, port, stats } = await startFake9084('noauth');
  try {
    const r = await runScript({
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE_LIVE_KEY: '',
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✘/);
    assert.match(r.out, /GET \/v1\/models 200（该实例未启用 Key 鉴权）/);
    assert.match(r.out, /skip 未鉴权 401 闸门/);
    assert.match(r.out, /skip .*DUMATE_LIVE_KEY/);
    assert.strictEqual(stats.posts, 0, '鉴权未开启时脚本不得发任何 POST（会真打上游）');
  } finally {
    await close(srv);
  }
});

test('Anthropic 401 错回 OpenAI 封套 → 脚本必须红', async () => {
  const { srv, port } = await startFake9084('bad-envelope');
  try {
    const r = await runScript({
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE_LIVE_KEY: KEY,
    });
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /✘ POST \/v1\/messages 未带 Key → 401/);
  } finally {
    await close(srv);
  }
});

test('Key 约束把清单过滤空 → skip 而不是 fail', async () => {
  const { srv, port } = await startFake9084('empty-list');
  try {
    const r = await runScript({
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE_LIVE_KEY: KEY,
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✘/);
    assert.match(r.out, /skip GET \/v1\/models 200 且非空/);
  } finally {
    await close(srv);
  }
});
