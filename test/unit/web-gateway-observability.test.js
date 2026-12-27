// test/unit/web-gateway-observability.test.js - 9084 请求日志可观测性与 readBody 健壮性（P6-E）
//
// 背景：9084 的 Google 流式请求日志 stream 恒 false（googleReq.stream 未落）；
// 401/403/429/404 失败请求完全不进 requests.jsonl（管理端看不到被拒原因）；
// readBody 只监听 end，客户端中途 error/aborted 时 handler 的 Promise 永不 resolve。
//
// 口径：stream 标记与 9080 一致；失败请求落请求日志（path 去 query、error 记原因、
// key_id/通道/upstream 字段照常）；readBody 三路（end/error/aborted）统一 resolve。
//
// 运行：node --test test/unit/web-gateway-observability.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

// 数据目录隔离（reqlog 在 require 时按 DUMATE_ADMIN_DATA 定目录）
const TMP = tmpDir('dumate-wg-observability');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.DUMATE_ADMIN_DATA = DATA;
process.env.DUMATE_POOL_STATE = path.join(DATA, 'pool-state.json');

const { readBody, handleGoogleGenerate } = require('../../src/web-gateway');

// ---------- 1. readBody 三路收尾 ----------
function fakeReq() {
  const r = new EventEmitter();
  r._bodyTooLarge = false;
  return r;
}

test('readBody：正常 end / _rawBody / _bodyTooLarge 行为不变', async () => {
  const r = fakeReq();
  const p = readBody(r);
  r.emit('data', Buffer.from('hello'));
  r.emit('end');
  assert.strictEqual(await p, 'hello');

  assert.strictEqual(await readBody({ _rawBody: 'cached' }), 'cached');
  assert.strictEqual(await readBody({ _bodyTooLarge: true }), null);
});

test('readBody：error / aborted 也会 resolve（不悬挂）', async () => {
  const r1 = fakeReq();
  const p1 = readBody(r1);
  r1.emit('data', Buffer.from('abc'));
  r1.emit('error', new Error('socket hang up'));
  const got1 = await p1;
  assert.strictEqual(got1, 'abc');

  const r2 = fakeReq();
  const p2 = readBody(r2);
  r2.emit('data', Buffer.from('xy'));
  r2.emit('aborted');
  const got2 = await p2;
  assert.strictEqual(got2, 'xy');
});

// ---------- 2. 直调 handleGoogleGenerate：日志 stream 标记 ----------
test('handleGoogleGenerate：streamGenerateContent 日志 stream:true（与 9080 同口径）', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  pool.callWithFailover = async () => ({
    ok: true,
    json: {
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    account: null,
  });
  try {
    assert.strictEqual(typeof handleGoogleGenerate, 'function');
    const out = { status: null, body: '' };
    const res = {
      headersSent: false,
      writeHead(code) { out.status = code; this.headersSent = true; },
      write(s) { out.body += s; },
      end(s) { if (s) out.body += s; },
    };
    const req = {
      headers: {}, socket: { remoteAddress: '127.0.0.1' },
      _rawBody: JSON.stringify({ contents: [{ parts: [{ text: 'hello' }] }] }),
    };
    await handleGoogleGenerate(req, res, 'model-text', true);
    assert.strictEqual(out.status, 200);
    const lines = fs.readFileSync(path.join(DATA, 'requests.jsonl'), 'utf8').trim().split('\n');
    const entry = JSON.parse(lines[lines.length - 1]);
    assert.strictEqual(entry.stream, true, '流式请求日志必须标记 stream:true');
    assert.strictEqual(entry.path, '/v1beta:generateContent');
    assert.strictEqual(entry.status, 200);
    assert.strictEqual(entry.upstream, 'web');
    assert.strictEqual(entry.channel, 'dumate');
  } finally {
    pool.callWithFailover = orig;
  }
});

// ---------- 3. HTTP：失败请求落 requests.jsonl ----------
const TOKENS = { env: 'wg-obs-env-0001', disabled: 'wg-obs-disabled-0002' };
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mkKey(id, token, over) {
  return {
    id, name: token, prefix: token.slice(0, 12), hash: hash(token), created_at: Date.now(),
    enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
    region: '', daily_limit: null, parent_id: null, note: '', ...over,
  };
}
const DATA2 = path.join(TMP, 'data2');
fs.mkdirSync(DATA2, { recursive: true });
fs.writeFileSync(path.join(DATA2, 'keys.json'), JSON.stringify({
  keys: [mkKey(41, TOKENS.disabled, { enabled: false })],
}, null, 2));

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

async function startWebGateway() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE2API_KEY: TOKENS.env,
      DUMATE_ADMIN_DATA: DATA2,
      DUMATE_POOL_STATE: path.join(DATA2, 'pool-state.json'),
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

function readLog() {
  try {
    return fs.readFileSync(path.join(DATA2, 'requests.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return []; }
}

test('9084 HTTP：401/403/404 失败请求落 requests.jsonl（path 去 query、error 记原因）', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');

    const noKey = await request(port, 'POST', '/v1/chat/completions?key=should-not-leak', {}, { model: 'glm-5', messages: [] });
    assert.strictEqual(noKey.status, 401, noKey.text);

    const disabled = await request(port, 'POST', '/v1/messages',
      { Authorization: `Bearer ${TOKENS.disabled}` }, { model: 'glm-5', messages: [] });
    assert.strictEqual(disabled.status, 403, disabled.text);

    const nf = await request(port, 'GET', '/nope', { Authorization: `Bearer ${TOKENS.env}` });
    assert.strictEqual(nf.status, 404, nf.text);

    const ggNf = await request(port, 'GET', '/v1beta/nope', { Authorization: `Bearer ${TOKENS.env}` });
    assert.strictEqual(ggNf.status, 404, ggNf.text);

    // 请求日志同步落盘；等一小段以防极端调度
    let rows = readLog();
    for (let i = 0; i < 20 && rows.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 50));
      rows = readLog();
    }
    assert.ok(rows.length >= 4, `应有 4 条失败日志，实际 ${rows.length}`);

    const e401 = rows.find((r) => r.status === 401);
    assert.ok(e401, '401 必须落日志');
    assert.strictEqual(e401.path, '/v1/chat/completions', 'query 串不得进入日志 path');
    assert.strictEqual(e401.error, 'unknown_key');
    assert.strictEqual(e401.key_id, 0);
    assert.strictEqual(e401.upstream, 'web');
    assert.strictEqual(e401.channel, 'dumate');
    assert.ok(!JSON.stringify(e401).includes('should-not-leak'), '密钥/query 值不得落盘');

    const e403 = rows.find((r) => r.status === 403);
    assert.ok(e403, '403 必须落日志');
    assert.strictEqual(e403.path, '/v1/messages');
    assert.strictEqual(e403.error, 'disabled');

    const e404 = rows.find((r) => r.status === 404 && r.path === '/nope');
    assert.ok(e404, '普通 404 必须落日志');
    assert.strictEqual(e404.error, 'not_found');

    const eGg404 = rows.find((r) => r.status === 404 && r.path === '/v1beta/nope');
    assert.ok(eGg404, 'Google 404 必须落日志');
    assert.strictEqual(eGg404.error, 'not_found');
  } finally {
    child.kill();
  }
});
