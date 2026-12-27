'use strict';
// test/p16-direct-inject.test.js - 直连通道失败注入下的三协议错误封套（P16 条目①）
//
// 背景：P15 留下了「直连通道失败注入无法离线确定性复现」这条尾巴，`respondDirectError`
// 对 Anthropic / Google 路径一直回 OpenAI 形状。本测试用**仅测试可用**的 env 钩子
// `DUMATE_DIRECT_FAIL_INJECT` 在 `handleDirectChannel` 的 try 内抛出一次可度量的失败，
// 走真实网关 + 真实 HTTP，断言三种协议各自的封套与 Retry-After。
//
// 离线：不打任何真实上游（钩子在 provider 选号之前就抛）；端口用 start-gateway
// （随机试绑 + 子进程 exitCode 检测 + /health role 校验），不用裸 freePort。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p16-inject-0001';
const MODEL_429 = 'qianfan/inject-429';
const MODEL_500 = 'qianfan/inject-500';

function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data != null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: t });
      });
    });
    r.on('error', (e) => resolve({ status: 0, headers: {}, json: null, text: e.message }));
    if (data != null) r.write(data);
    r.end();
  });
}

const auth = () => ({ Authorization: 'Bearer ' + TOKEN });

function makeData(tag) {
  const base = tmpDir('dumate-p16-' + tag);
  const dir = path.join(base, 'data');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function startMain(data) {
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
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
      // 关键：跳过「网页账号池无可用账号」的可用性判——本条测的是分发后的失败收尾
      DUMATE_DUMATE_SOURCE: 'auto',
      // 仅测试可用的失败注入：在 handleDirectChannel 的 try 内抛一次
      DUMATE_DIRECT_FAIL_INJECT: JSON.stringify({
        rules: [
          { match: 'inject-429', status: 429, message: 'upstream rate limited', retryAfterMs: 2500 },
          { match: 'inject-500', status: 500, message: 'upstream exploded' },
        ],
      }),
    }),
  });
}

test('直连通道失败：Anthropic / Google / OpenAI 各自协议封套 + Retry-After', async (t) => {
  const gw = await startMain(makeData('a1'));
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const port = gw.port;

    // ---- 429 ----
    const anth = await request(port, 'POST', '/v1/messages', { ...auth(), 'anthropic-version': '2023-06-01' },
      { model: MODEL_429, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(anth.status, 429, 'Anthropic 状态码：' + anth.text.slice(0, 200));
    assert.strictEqual(anth.json.type, 'error', 'Anthropic 顶层必须是 {type:error}');
    assert.strictEqual(anth.json.error.type, 'rate_limit_error');
    assert.strictEqual(anth.json.error.code, 'rate_limit_exceeded', 'Anthropic 必须带稳定 code');
    assert.strictEqual(anth.json.error.message, 'upstream rate limited');
    assert.strictEqual(anth.headers['retry-after'], '3', 'Anthropic 429 必须带 Retry-After');

    const google = await request(port, 'POST', '/v1beta/models/qianfan%2Finject-429:generateContent', auth(),
      { contents: [{ parts: [{ text: 'hi' }] }] });
    assert.strictEqual(google.status, 429, 'Google 状态码：' + google.text.slice(0, 200));
    assert.deepStrictEqual(Object.keys(google.json), ['error'], 'Google 顶层只有 error');
    assert.strictEqual(google.json.error.code, 429, 'Google code 必须是数字');
    assert.strictEqual(google.json.error.status, 'RESOURCE_EXHAUSTED');
    assert.strictEqual(google.json.error.message, 'upstream rate limited');
    assert.strictEqual(google.headers['retry-after'], '3');

    const oai = await request(port, 'POST', '/v1/chat/completions', auth(),
      { model: MODEL_429, messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(oai.status, 429, 'OpenAI 状态码：' + oai.text.slice(0, 200));
    assert.strictEqual(oai.json.error.type, 'rate_limit_error');
    assert.strictEqual(oai.json.error.code, 'rate_limit_exceeded');
    assert.strictEqual(oai.headers['retry-after'], '3');

    // ---- 500（非 429：形状必须仍然是各自协议，且不编造 Retry-After）----
    const anth500 = await request(port, 'POST', '/v1/messages', { ...auth(), 'anthropic-version': '2023-06-01' },
      { model: MODEL_500, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(anth500.status, 500, anth500.text.slice(0, 200));
    assert.strictEqual(anth500.json.type, 'error');
    assert.strictEqual(anth500.json.error.type, 'api_error');
    assert.strictEqual(anth500.json.error.code, 'upstream_error');
    assert.strictEqual(anth500.headers['retry-after'], undefined, '上游没给时长就不许编 Retry-After');

    const google500 = await request(port, 'POST', '/v1beta/models/qianfan%2Finject-500:generateContent', auth(),
      { contents: [{ parts: [{ text: 'hi' }] }] });
    assert.strictEqual(google500.status, 500, google500.text.slice(0, 200));
    assert.strictEqual(google500.json.error.code, 500);
    assert.strictEqual(google500.json.error.status, 'UNAVAILABLE');

    const oai500 = await request(port, 'POST', '/v1/chat/completions', auth(),
      { model: MODEL_500, messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(oai500.status, 500, oai500.text.slice(0, 200));
    assert.strictEqual(oai500.json.error.code, 'upstream_error');
    assert.strictEqual(oai500.json.error.type, 'api_error');
  } finally {
    gw.child.kill();
  }
});

test('注入钩子未设时生产路径不变（同模型正常走到与上游相关的失败/成功即可）', async (t) => {
  // 反向对照：不设 DUMATE_DIRECT_FAIL_INJECT 时，同一个 qianfan/ 请求不得被注入改变——
  // 它仍然会因为「没有 qianfan provider 可用凭证」而失败，但错误**不由注入产生**。
  const data = makeData('a2');
  const gw = await startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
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
    }),
  });
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await request(gw.port, 'POST', '/v1/chat/completions', auth(),
      { model: MODEL_429, messages: [{ role: 'user', content: 'hi' }] });
    assert.notStrictEqual(r.status, 429, '没有注入时不得凭空出现 429：' + r.text.slice(0, 200));
    assert.ok(!/upstream rate limited/.test(r.text || ''), '没有注入时不得出现注入文案');
  } finally {
    gw.child.kill();
  }
});
