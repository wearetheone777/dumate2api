// test/unit/route-group-unavailable-envelope.test.js - 路由组全不可用 503 错误封套语义（P9-A）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p9a-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
process.env.DUMATE_KEY_QUOTA = '1';

const pe = require('../../src/protocol-error');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: Object.assign({}, headers || {}, body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
    }, (res) => {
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
    if (body) r.write(body);
    r.end();
  });
}

test('routeGroupErrorBody：503 用服务端错误类型，非客户端类型', () => {
  assert.strictEqual(typeof pe.routeGroupErrorBody, 'function', '需要共享辅助');
  const fakeReq = { headers: {} };
  const oai = pe.routeGroupErrorBody(fakeReq, '/v1/chat/completions', 'route_group_unavailable: badgrp');
  assert.strictEqual(oai.error.type, 'api_error', 'OpenAI 503 应是服务端 api_error：' + JSON.stringify(oai));
  assert.strictEqual(oai.error.code, 503);
  const g = pe.routeGroupErrorBody(fakeReq, '/v1beta/models/badgrp:generateContent', 'route_group_unavailable: badgrp');
  assert.strictEqual(g.error.status, 'UNAVAILABLE', 'Google 503 应是 UNAVAILABLE：' + JSON.stringify(g));
  assert.strictEqual(g.error.code, 503);
  const an = pe.routeGroupErrorBody(fakeReq, '/v1/messages', 'route_group_unavailable: badgrp');
  assert.strictEqual(an.type, 'error');
  assert.notStrictEqual(an.error.type, 'invalid_request_error', 'Anthropic 503 不应是客户端 invalid_request_error：' + JSON.stringify(an));
  assert.strictEqual(an.error.type, 'api_error');
});

test('HTTP：路由组全不可用三协议均回 503 服务端封套（非 invalid_request_error/INVALID_ARGUMENT）', async () => {
  const DATA = path.join(TMP, 'http-data');
  fs.mkdirSync(DATA, { recursive: true });
  const token = 'dmk_p9a_routegroup_unavail_01';
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const key = {
    id: 1, name: token, prefix: token.slice(0, 12), hash: hash(token),
    created_at: Date.now(), enabled: true, ip_allowlist: [], model_allowlist: [],
    channel: '', account_allowlist: [], region: '', daily_limit: null, parent_id: null, note: '',
  };
  fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({ keys: [key] }, null, 2));
  // 组成员解析全失败（未知通道前缀）→ resolveWithGroup 全跳过 → 503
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
    assert.ok(up, '网关应启动');
    const auth = { Authorization: 'Bearer ' + token };
    const chat = await request(port, 'POST', '/v1/chat/completions', auth,
      JSON.stringify({ model: 'badgrp', messages: [{ role: 'user', content: 'hi' }] }));
    assert.strictEqual(chat.status, 503, chat.text);
    assert.strictEqual(chat.json.error.type, 'api_error', 'OpenAI 503 服务端封套：' + chat.text);

    const ant = await request(port, 'POST', '/v1/messages', auth,
      JSON.stringify({ model: 'badgrp', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }));
    assert.strictEqual(ant.status, 503, ant.text);
    assert.strictEqual(ant.json.type, 'error');
    assert.notStrictEqual(ant.json.error.type, 'invalid_request_error', 'Anthropic 503 不应客户端类型：' + ant.text);
    assert.strictEqual(ant.json.error.type, 'api_error');

    const g = await request(port, 'POST', '/v1beta/models/badgrp:generateContent', auth,
      JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }));
    assert.strictEqual(g.status, 503, g.text);
    assert.strictEqual(g.json.error.status, 'UNAVAILABLE', 'Google 503 应 UNAVAILABLE：' + g.text);
  } finally {
    try { child.kill(); } catch (e) { /* 已退出 */ }
  }
});

test('HTTP 对照：未知通道（非组）仍回 400 invalid_request_error（客户端类型不变）', async () => {
  const DATA = path.join(TMP, 'http-data2');
  fs.mkdirSync(DATA, { recursive: true });
  const token = 'dmk_p9a_unknownchannel_0001';
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({ keys: [{
    id: 1, name: token, prefix: token.slice(0, 12), hash: hash(token),
    created_at: Date.now(), enabled: true, ip_allowlist: [], model_allowlist: [],
    channel: '', account_allowlist: [], region: '', daily_limit: null, parent_id: null, note: '',
  }] }, null, 2));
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
    assert.ok(up, '网关应启动');
    const chat = await request(port, 'POST', '/v1/chat/completions',
      { Authorization: 'Bearer ' + token },
      JSON.stringify({ model: 'nonexist/model', messages: [{ role: 'user', content: 'hi' }] }));
    assert.strictEqual(chat.status, 400, chat.text);
    assert.strictEqual(chat.json.error.type, 'invalid_request_error', '未知通道仍是客户端 400：' + chat.text);
  } finally {
    try { child.kill(); } catch (e) { /* 已退出 */ }
  }
});
