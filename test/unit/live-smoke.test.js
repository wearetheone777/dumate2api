// test/unit/live-smoke.test.js - P2-5 离线自测：live 冒烟脚本与端口闸门
//
// 锁四件事（全部离线，不碰真网关、不消耗额度）：
//   1. 端口未监听时 verify-live-smoke.js 打印 SKIP 并 exit 0（「有网关才跑」不是 fail）；
//   2. 假网关健康时全绿：/health 身份、未带 Key 401、/v1/models 与 /v1beta/models
//      同源（去 dumate-points）、count_tokens、重复 /v1 前缀 404 提示；
//   3. 假网关把 /v1beta/models 写歪（多一个清单外模型）时脚本必须红；
//   4. helpers/live-gate.js：端口探测与 LIVE 目标解析（run-all --live 的 skip 判据）。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { LIVE_TARGETS, liveTarget, isPortOpen } = require('../helpers/live-gate');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'test', 'verify-live-smoke.js');
const KEY = 'live-smoke-test-key';

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}
function close(srv) {
  return new Promise((resolve) => srv.close(resolve));
}

/** 假网关：只实现 live-smoke 用到的只读端点；mode=bad-google 时清单多一个名字 */
async function startFakeGateway(mode = 'ok') {
  const srv = http.createServer((req, res) => {
    const send = (code, body) => {
      const t = JSON.stringify(body);
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(t) });
      res.end(t);
    };
    const url = String(req.url || '').split('?')[0];
    if (url === '/health') {
      return send(200, { status: 'ok', service: 'dumate2api', role: 'gateway', require_key: true });
    }
    const authed = req.headers.authorization === `Bearer ${KEY}`;
    if (!authed) {
      // 封套按路径分流（与 src/protocol-error.js 的 gatewayErrorBody 同判据）；
      // 假网关逐字段对齐真实现，否则「断言形状」的用例测不出东西。
      const anthPath = /^(?:\/api\/v1|\/v1)?\/messages(?:\/|$)/.test(url)
        || (/^\/v1\/models(?:\/|$)/.test(url) && !!req.headers['anthropic-version']);
      if (anthPath) {
        return send(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid or missing API key', code: 'unknown_key' } });
      }
      return send(401, { error: { message: 'Invalid or missing API key', type: 'authentication_error', code: 'unknown_key' } });
    }
    if (url === '/v1/models') {
      return send(200, {
        object: 'list',
        data: [{ id: 'model-text' }, { id: 'qwen/pro' }, { id: 'dumate-points' }],
      });
    }
    if (url === '/v1beta/models') {
      const models = [{ name: 'models/model-text' }, { name: 'models/qwen/pro' }];
      if (mode === 'bad-google') models.push({ name: 'models/ghost-model' });
      return send(200, { models });
    }
    if (url === '/v1/models/model-text') {
      return send(200, { id: 'model-text', object: 'model', owned_by: 'dumate' });
    }
    if (url === '/v1beta/models/model-text:countTokens' && req.method === 'POST') {
      req.resume();
      return req.on('end', () => send(200, { totalTokens: 7 }));
    }
    if (url === '/v1/messages/count_tokens' && req.method === 'POST') {
      req.resume();
      return req.on('end', () => send(200, { type: 'count_tokens_result', input_tokens: 4 }));
    }
    if (url === '/v1/v1/models') {
      return send(404, { error: { message: '路径里 /v1 重复了', type: 'invalid_request_error', code: 'duplicated_v1_prefix' } });
    }
    return send(404, { error: { message: 'not found' } });
  });
  const port = await listen(srv);
  return { srv, port };
}

/** 起一个当前没人监听的端口：先 listen 再 close */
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

test('端口未监听 → 打印 SKIP 并 exit 0（不是失败）', async () => {
  const port = await closedPort();
  const r = await runScript({
    DUMATE2API_PORT: String(port),
    DUMATE2API_HOST: '127.0.0.1',
    DUMATE_LIVE_KEY: '',
    DUMATE_WEB_GATEWAY_PORT: String(port),
  });
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /SKIP verify-live-smoke/);
});

test('假网关健康 + 有 Key → 全绿（零计费只读检查）', async () => {
  const { srv, port } = await startFakeGateway('ok');
  try {
    const dead = await closedPort();
    const r = await runScript({
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_LIVE_KEY: KEY,
      DUMATE_WEB_GATEWAY_PORT: String(dead),
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✘/);
    assert.match(r.out, /两个清单同源/);
    assert.match(r.out, /count_tokens/);
    assert.match(r.out, /duplicated_v1_prefix/);
    assert.match(r.out, /未带 Key → 401/);
    // P2-5 收尾（P3 批 C 项）：四协议入口 + 单模型/Google countTokens 未鉴权必须 401
    assert.match(r.out, /POST \/v1\/chat\/completions 未带 Key → 401/);
    assert.match(r.out, /POST \/v1\/responses 未带 Key → 401/);
    assert.match(r.out, /POST \/v1\/messages 未带 Key → 401/);
    assert.match(r.out, /:generateContent 未带 Key → 401/);
    assert.match(r.out, /:countTokens 未带 Key → 401/);
    assert.match(r.out, /GET \/v1\/models\/\{id\} 未带 Key → 401/);
    assert.match(r.out, /GET \/v1\/models\/\{id\} 200 且 id 一致/);
    assert.match(r.out, /:countTokens 200 \+ totalTokens > 0/);
  } finally {
    await close(srv);
  }
});

test('有网关但没给 Key → 只验 /health 与鉴权闸门，其余明确 skip 且 exit 0', async () => {
  const { srv, port } = await startFakeGateway('ok');
  try {
    const dead = await closedPort();
    const r = await runScript({
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_LIVE_KEY: '',
      DUMATE2API_KEY: '',
      DUMATE_WEB_GATEWAY_PORT: String(dead),
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✘/);
    assert.match(r.out, /skip .*DUMATE_LIVE_KEY/);
    // 无 Key 也照样验四协议入口的鉴权闸门（不依赖 Key，全部零计费）
    assert.match(r.out, /POST \/v1\/messages 未带 Key → 401/);
  } finally {
    await close(srv);
  }
});

test('/v1beta/models 与 /v1/models 不同源 → 脚本必须红', async () => {
  const { srv, port } = await startFakeGateway('bad-google');
  try {
    const dead = await closedPort();
    const r = await runScript({
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_LIVE_KEY: KEY,
      DUMATE_WEB_GATEWAY_PORT: String(dead),
    });
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /✘ 两个清单同源/);
    assert.match(r.out, /ghost-model|extra=/);
  } finally {
    await close(srv);
  }
});

test('live-gate：端口探测与目标解析（run-all --live 的 skip 判据）', async () => {
  const srv = http.createServer();
  const open = await listen(srv);
  try {
    assert.strictEqual(await isPortOpen(open), true);
    assert.strictEqual(await isPortOpen(await closedPort()), false);
    assert.deepStrictEqual(
      Object.keys(LIVE_TARGETS).sort(),
      ['verify-ccswitch.js', 'verify-live-smoke.js', 'verify-web-gateway-live.js', 'verify-web-gateway-tools-live.js'],
    );
    // verify-ccswitch.js 自 P39 起跟随 DUMATE2API_PORT（默认仍是 9080）
    assert.deepStrictEqual(liveTarget('verify-ccswitch.js', {}), {
      port: 9080, host: '127.0.0.1', label: '网关 127.0.0.1:9080',
    });
    assert.deepStrictEqual(liveTarget('verify-ccswitch.js', { DUMATE2API_PORT: '19080' }), {
      port: 19080, host: '127.0.0.1', label: '网关 127.0.0.1:19080',
    });
    // 读 env 的脚本跟随 DUMATE2API_PORT / DUMATE2API_HOST
    assert.deepStrictEqual(liveTarget('verify-live-smoke.js', { DUMATE2API_PORT: '19999', DUMATE2API_HOST: '0.0.0.0' }), {
      port: 19999, host: '0.0.0.0', label: '网关 0.0.0.0:19999',
    });
    // 9084 走自己的端口 env，与 9080 的 DUMATE2API_PORT 互不影响
    assert.deepStrictEqual(liveTarget('verify-web-gateway-live.js', {
      DUMATE_WEB_GATEWAY_PORT: '19084', DUMATE_WEB_GATEWAY_HOST: '0.0.0.0', DUMATE2API_PORT: '19999',
    }), { port: 19084, host: '0.0.0.0', label: '遗留多网关 0.0.0.0:19084' });
    assert.deepStrictEqual(liveTarget('verify-web-gateway-live.js', {}), {
      port: 9084, host: '127.0.0.1', label: '遗留多网关 127.0.0.1:9084',
    });
    assert.strictEqual(liveTarget('verify-web-invariants.js', {}), null);
  } finally {
    await close(srv);
  }
});
