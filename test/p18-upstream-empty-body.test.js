'use strict';
// test/p18-upstream-empty-body.test.js - 搭子链路 Google 非流式：上游 200 但缺载体字段 = 误判成功（P18 条目③）
//
// 背景（P17 条目③ 的漏网链路）：P17 把「上游 2xx + 合法 JSON 但没有内容载体字段」判成
// 502 upstream_error，但只接了 web-pool 那条链（9084 三个 handler + fallback-web 非流式
// 成功分支）。搭子/桌面链路（forwardWithFallback 直连真上游）漏了：
// 上游回 {} 时，网关把它翻成一个 200、finishReason:'STOP'、正文为空的候选，埋点记成功。
//
// 判据复用 src/upstream-shape.js（P17 已建，只看载体字段在不在）：
//   - {} / 只有元数据 / 错误信封 → 不可用 → 502 + Google 封套
//   - choices 在（哪怕内容为空 / 工具调用 / 思考块）→ 仍按成功，网关不替上游解释语义
//
// 全程离线：上游是本进程内的桩（只监听 127.0.0.1），不发任何出站连接。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p18-emptybody-0001';

/** 桩上游：body 可切换，形状与搭子后端一致（/api/qianfanproxy/v1/chat/completions） */
function startUpstream() {
  const state = { body: '{}' };
  const server = http.createServer((rq, rs) => {
    rq.resume();
    if (!rq.url.startsWith('/api/qianfanproxy/v1')) {
      rs.writeHead(404, { 'Content-Type': 'application/json' });
      return rs.end('{}');
    }
    rs.writeHead(200, { 'Content-Type': 'application/json' });
    rs.end(state.body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

function request(port, pathname, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + TOKEN },
    }, (res) => {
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

async function start9080(upstreamPort) {
  const data = path.join(tmpDir('p18-emptybody'), 'data');
  fs.mkdirSync(data, { recursive: true });
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 12000,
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
    }),
  });
}

const GOOGLE_BODY = { contents: [{ parts: [{ text: 'hi' }] }] };
const GOOGLE_PATH = '/v1beta/models/model-text:generateContent';

test('P18-3a 搭子上游 200 + {} → 502 + upstream_error（Google 封套），不再合成空候选', async (t) => {
  const up = await startUpstream();
  up.state.body = '{}';
  const gw = await start9080(up.port);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await request(gw.port, GOOGLE_PATH, GOOGLE_BODY);
    assert.strictEqual(r.status, 502,
      '上游缺载体字段必须 502，实际 ' + r.status + '：' + r.text.slice(0, 200));
    assert.ok(r.json && r.json.error, '必须是 Google 封套：' + r.text.slice(0, 200));
    assert.strictEqual(r.json.error.code, 502, 'error.code 必须是数字 502');
    assert.strictEqual(r.json.error.status, 'UNAVAILABLE');
    assert.match(String(r.json.error.message), /missing required fields/i,
      '文案要能区分「缺字段」与「不是 JSON」：' + r.text.slice(0, 200));
  } finally {
    gw.child.kill();
    up.server.close();
  }
});

test('P18-3b 搭子上游正常 choices → 200 + 正文（不误伤成功路径）', async (t) => {
  const up = await startUpstream();
  up.state.body = JSON.stringify({
    id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'model-text',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hello world' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  });
  const gw = await start9080(up.port);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await request(gw.port, GOOGLE_PATH, GOOGLE_BODY);
    assert.strictEqual(r.status, 200, '正常上游必须 200，实际 ' + r.status + '：' + r.text.slice(0, 200));
    const parts = r.json && r.json.candidates && r.json.candidates[0] && r.json.candidates[0].content && r.json.candidates[0].content.parts;
    assert.ok(Array.isArray(parts), 'candidates[0].content.parts 必须在：' + r.text.slice(0, 200));
    assert.ok(parts.some((p) => p.text === 'Hello world'), '正文要完整透出：' + r.text.slice(0, 200));
  } finally {
    gw.child.kill();
    up.server.close();
  }
});
