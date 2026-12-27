'use strict';
// test/unit/p17-upstream-failure-matrix.test.js - 五类上游失败 × 三协议 × 两端口（P17 条目②）
//
// 目的：把 9080 / 9084 在「上游超时 / 连接重置 / 上游 5xx / 上游返回非 JSON /
// 上游返回 JSON 但缺关键字段」下的 HTTP 状态码、`code`、`type`、`Retry-After`
// 逐格钉住，并**明确区分**两种「不一致」：
//   1) 必须修的：同一类失败在两端口封套不同（P17 修 9080 OpenAI 非 JSON 200+HTML、
//      9080 自拼失败体缺稳定 code）；
//   2) 刻意保留的：9080 chat 的**上游错误体原样透传**（P13-2 口径）——上游 5xx/429
//      带 body 时，9080 原样回上游的 `error.type`、没有网关 `code`，9084 则套
//      upstream_error 封套。本文件的 TRANSPARENT 断言就是这个口径的防回流锁。
//
// 上游接缝用 `test/helpers/p17-web-pool-stub.js`（NODE_OPTIONS=--require 预载），
// 因为 9084 只能打固定 https 云端域，离线起不了真套接字假上游（理由见该文件头）。
// 全程离线：没有任何出站连接。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { tmpDir } = require('../helpers/tmpdir');
const { startGateway } = require('../helpers/start-gateway');

const ROOT = path.resolve(__dirname, '../..');
const STUB = path.join(ROOT, 'test', 'helpers', 'p17-web-pool-stub.js');
const TOKEN = 'p17-matrix-0001';

function request(port, pathname, headers, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const h = Object.assign({}, headers || {}, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
    });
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
    r.setTimeout(15000, () => { r.destroy(); resolve({ status: -1, headers: {}, json: null, text: 'client_timeout' }); });
    r.on('error', (e) => resolve({ status: -2, headers: {}, json: null, text: e.message }));
    r.write(data);
    r.end();
  });
}

function readEnvelope(r) {
  const j = r.json || {};
  const err = j.error || {};
  const anth = j.type === 'error' ? (j.error || {}) : null;
  return {
    status: r.status,
    code: anth ? (anth.code == null ? null : anth.code) : (err.code == null ? null : err.code),
    type: anth ? (anth.type == null ? null : anth.type) : (err.type == null ? (err.status == null ? null : err.status) : err.type),
    ra: r.headers['retry-after'] === undefined ? null : r.headers['retry-after'],
    text: r.text,
  };
}

function makeData(tag) {
  const dir = path.join(tmpDir('p17-matrix-' + tag), 'data');
  fs.mkdirSync(dir, { recursive: true });
  const hash = crypto.createHash('sha256').update(TOKEN).digest('hex');
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ keys: [{
    id: 901, name: 'p17-matrix', prefix: TOKEN.slice(0, 12), hash, created_at: Date.now(), enabled: true,
    ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [], region: '',
    daily_limit: null, parent_id: null, note: '',
  }] }));
  // 网页账号只是让 fallback-web.available() 为真；上游一律被桩接住，不出网
  fs.writeFileSync(path.join(dir, 'web-accounts.json'), JSON.stringify({ accounts: [{
    id: 1, name: 'p17-stub', cookie: 'BDUSS=stub; bce-login-accountid=p17-stub',
    created_at: Date.now(), updated_at: Date.now(), enabled: true, proxy: '', uid: 'p17-stub',
    nickname: '', last_login_ok_at: null, last_error: '', checkin: {}, lottery: {},
    points: null, points_at: null,
  }] }));
  return dir;
}

function startEntry(entry, data, scenarioFile) {
  const isMain = entry === '9080';
  return startGateway({
    script: path.resolve(ROOT, isMain ? 'src/server.js' : 'src/web-gateway.js'),
    role: isMain ? 'gateway' : 'web-gateway',
    attempts: 3,
    timeoutMs: 12000,
    makeEnv: (port) => {
      const env = Object.assign({}, process.env, {
        DUMATE2API_KEY: TOKEN,
        DUMATE_ADMIN_DATA: data,
        DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
        P17_SCENARIO_FILE: scenarioFile,
        NODE_OPTIONS: '--require ' + STUB,
      });
      if (isMain) {
        Object.assign(env, {
          DUMATE2API_PORT: String(port),
          DUMATE2API_HOST: '127.0.0.1',
          DUMATE_AUTOSTART: 'off',
          DUMATE_EXPOSE_CATALOG: '0',
          DUMATE_QWENWORK_AUTOSTART: 'off',
          DUMATE_TRAEWORK_AUTOSTART: 'off',
          DUMATE_QODER_AUTOSTART: 'off',
          DUMATE_WORKBUDDY_AUTOSTART: 'off',
          // 默认来源就是 web；显式写出来，避免桌面链路探测参与
          DUMATE_DUMATE_SOURCE: 'web',
        });
      } else {
        Object.assign(env, {
          DUMATE_WEB_GATEWAY_PORT: String(port),
          DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
        });
      }
      return env;
    },
  });
}

const PROTOCOLS = {
  openai: { path: '/v1/chat/completions', body: { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] } },
  anthropic: { path: '/v1/messages', body: { model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } },
  google: { path: '/v1beta/models/model-text:generateContent', body: { contents: [{ parts: [{ text: 'hi' }] }] } },
};

// 期望表（P17 修复后）。字段：status / code / type / ra
// code=null 表示「该格刻意不带网关 code」（9080 原样透传上游体）
const E = (status, code, type, ra) => ({ status, code, type, ra: ra === undefined ? null : ra });
const EXPECT = {
  timeout: {
    '9080': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
    '9084': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
  },
  reset: {
    '9080': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
    '9084': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
  },
  upstream500: {
    // 9080 OpenAI：上游体原样透传（P13-2）——code 为空、type 是上游自己的 server_error
    '9080': { openai: E(502, null, 'server_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
    '9084': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
  },
  upstream429: {
    '9080': { openai: E(429, null, 'rate_limit_error', '7'), anthropic: E(429, 'rate_limit_exceeded', 'rate_limit_error', '7'), google: E(429, 429, 'RESOURCE_EXHAUSTED', '7') },
    '9084': { openai: E(429, 'rate_limit_exceeded', 'rate_limit_error', '7'), anthropic: E(429, 'rate_limit_exceeded', 'rate_limit_error', '7'), google: E(429, 429, 'RESOURCE_EXHAUSTED', '7') },
  },
  nonjson: {
    '9080': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
    '9084': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
  },
  // 上游 2xx + 合法 JSON 但缺关键字段：改前**两端都是 200 空回答**（一致地误判成功）。
  // 条目③（src/upstream-shape.js）修成 502 upstream_error 后，本行就是那条修复的
  // 跨入口回归：六格必须同时是 502，少修一个入口就会在这里红。
  missingfields: {
    '9080': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
    '9084': { openai: E(502, 'upstream_error', 'api_error'), anthropic: E(502, 'upstream_error', 'api_error'), google: E(502, 502, 'UNAVAILABLE') },
  },
};

test('P17-2 五类上游失败 × 三协议 × 两端口：状态码 / code / type / Retry-After 逐格一致可解释', async (t) => {
  const scenarioFile = path.join(tmpDir('p17-matrix-scenario'), 'scenario.txt');
  fs.writeFileSync(scenarioFile, 'timeout');
  const entries = {
    '9080': await startEntry('9080', makeData('9080'), scenarioFile),
    '9084': await startEntry('9084', makeData('9084'), scenarioFile),
  };
  try {
    for (const [id, gw] of Object.entries(entries)) assert.ok(gw.up, id + ' 应就绪：' + (gw.reason || ''));
    for (const scenario of Object.keys(EXPECT)) {
      fs.writeFileSync(scenarioFile, scenario);
      for (const [id, gw] of Object.entries(entries)) {
        for (const proto of Object.keys(PROTOCOLS)) {
          const p = PROTOCOLS[proto];
          const headers = proto === 'anthropic'
            ? { Authorization: 'Bearer ' + TOKEN, 'anthropic-version': '2023-06-01' }
            : { Authorization: 'Bearer ' + TOKEN };
          const got = readEnvelope(await request(gw.port, p.path, headers, p.body));
          const want = EXPECT[scenario][id][proto];
          const label = scenario + ' × ' + id + ' × ' + proto;
          assert.strictEqual(got.status, want.status, label + ' 状态码（' + got.text.slice(0, 160) + '）');
          assert.strictEqual(got.code, want.code, label + ' code');
          assert.strictEqual(got.type, want.type, label + ' type');
          assert.strictEqual(got.ra, want.ra, label + ' Retry-After');
          if (want.code === 'upstream_error') {
            assert.match(got.text, /upstream_error|Upstream|上游/, label + ' 应说明是上游失败');
          }
        }
      }
    }
  } finally {
    for (const gw of Object.values(entries)) { try { gw.child.kill(); } catch (e) { /* 已退出 */ } }
  }
});

test('P17-2 守卫：池回 status:0 时两端口都必须给出合法状态码，不得挂死客户端', async (t) => {
  // 真实池不产生 status:0（非流式统一 502），但「上游层给了 0」这种输入在两端口
  // 都不该变成空连接：旧 web-gateway 直接 sendJSON(res, 0) → writeHead(0) 抛错，
  // 响应永远发不出去（探针实测客户端 8s 超时、0 字节）。这条锁的是「不许再挂」。
  const scenarioFile = path.join(tmpDir('p17-matrix-status0'), 'scenario.txt');
  fs.writeFileSync(scenarioFile, 'status0');
  const gw = await startEntry('9084', makeData('status0'), scenarioFile);
  assert.ok(gw.up, '9084 应就绪：' + (gw.reason || ''));
  try {
    const r = await request(gw.port, PROTOCOLS.google.path, { Authorization: 'Bearer ' + TOKEN }, PROTOCOLS.google.body);
    assert.notStrictEqual(r.status, -1, '客户端不得超时（响应必须发出来）：' + r.text);
    assert.ok(r.status >= 400, 'status 0 必须被提升为合法错误码，实际 ' + r.status);
    assert.ok(r.json && r.json.error && typeof r.json.error.code === 'number', '应是 Google 错误封套：' + r.text.slice(0, 200));
  } finally {
    try { gw.child.kill(); } catch (e) { /* 已退出 */ }
  }
});

test('P17-2 守卫：9080 chat 的上游错误体仍原样透传（P13-2 口径未被顺手改掉）', async (t) => {
  const scenarioFile = path.join(tmpDir('p17-matrix-transparent'), 'scenario.txt');
  fs.writeFileSync(scenarioFile, 'upstream500');
  const gw = await startEntry('9080', makeData('transparent'), scenarioFile);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await request(gw.port, PROTOCOLS.openai.path, { Authorization: 'Bearer ' + TOKEN }, PROTOCOLS.openai.body);
    assert.strictEqual(r.status, 502);
    // 上游体逐字节透传：message/type 都是上游的，且**没有**网关 code
    assert.strictEqual(r.json.error.message, 'upstream boom');
    assert.strictEqual(r.json.error.type, 'server_error');
    assert.strictEqual(r.json.error.code, undefined, '透传体不得被套上网关 code');
  } finally {
    try { gw.child.kill(); } catch (e) { /* 已退出 */ }
  }
});
