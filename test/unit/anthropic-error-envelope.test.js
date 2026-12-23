// test/unit/anthropic-error-envelope.test.js - Anthropic 协议错误封套统一（P4 批 C 项）
//
// 背景：统一鉴权段（401/401/403/429）、全站暂停 503、路径未命中 404 此前对
// 所有协议都回 OpenAI 形状 `{error:{message,type,code}}`。Anthropic SDK /
// Claude Code 走 `/v1/messages*` 时期望 `{type:'error', error:{type,message}}`，
// 并按 `error.type`（rate_limit_error / overloaded_error / permission_error…）
// 决定是否退避重试。`anthErrorType` 已有映射，只是入口没接。
//
// 判据：路径是 `/messages` / `/v1/messages` / `/api/v1/messages`（含子路径）→
// Anthropic 封套；`/v1/models*` 仅在带 `anthropic-version` 时 Anthropic 封套；
// 其它路径（OpenAI / Google）**保持现有 OpenAI 形状不变**（回归断言锁住）。
//
// 运行：node --test test/unit/anthropic-error-envelope.test.js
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

const TMP = tmpDir('dumate-anthropic-errors');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'model-map.json'), JSON.stringify({ exposed: ['model-text', 'glm-5'] }), 'utf8');

const TOKENS = {
  ok: 'dmk_envelope-ok-0001',
  disabled: 'dmk_envelope-disabled-0002',
  quota: 'dmk_envelope-quota-0003',
};
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mk(id, token, over) {
  return {
    id, name: token, prefix: token.slice(0, 12), hash: hash(token),
    created_at: Date.now(), enabled: true, ip_allowlist: [],
    model_allowlist: [], channel: '', account_allowlist: [], region: '',
    daily_limit: null, parent_id: null, note: '',
    ...over,
  };
}
fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({
  keys: [
    mk(1, TOKENS.ok, { model_allowlist: ['model-text'] }),
    mk(2, TOKENS.disabled, { enabled: false }),
    mk(3, TOKENS.quota, { daily_limit: { requests: 1 } }),
  ],
}, null, 2));
const DAY = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();
fs.writeFileSync(path.join(DATA, 'key-quota.json'), JSON.stringify({
  day: DAY,
  buckets: { '3': { requests: 5, tokens: 0 } },
}));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({}, headers || {});
    if (data) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h }, (res) => {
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
    if (data) r.write(data);
    r.end();
  });
}

async function startGateway() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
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

const anthHeaders = (token) => ({
  ...(token ? { 'x-api-key': token } : {}),
  'anthropic-version': '2023-06-01',
});
const MSG = { model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };

test('Anthropic 路径的鉴权/配额/404 错误使用 {type:error,error:{type,message}} 封套', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');

    // 1) 未带 Key：四条 Anthropic 路径（裸 /v1 / /api/v1 / count_tokens / 模型清单带版本头）都是 Anthropic 封套
    for (const [method, p, body, hdr] of [
      ['POST', '/v1/messages', MSG, anthHeaders()],
      ['POST', '/messages', MSG, { 'anthropic-version': '2023-06-01' }],
      ['POST', '/api/v1/messages', MSG, anthHeaders()],
      ['POST', '/v1/messages/count_tokens', { model: 'model-text', messages: MSG.messages }, anthHeaders()],
      ['GET', '/v1/models', undefined, { 'anthropic-version': '2023-06-01' }],
      ['GET', '/v1/models/model-text', undefined, { 'anthropic-version': '2023-06-01' }],
    ]) {
      const r = await request(port, method, p, hdr, body);
      assert.strictEqual(r.status, 401, `${method} ${p} → 401，实际 ${r.status} ${r.text}`);
      assert.strictEqual(r.json && r.json.type, 'error', `${method} ${p} 顶层 type=error`);
      assert.strictEqual(r.json.error.type, 'authentication_error', `${method} ${p} error.type`);
      assert.strictEqual(r.json.error.code, 'unknown_key', `${method} ${p} code 保留`);
      assert.ok(typeof r.json.error.message === 'string' && r.json.error.message.length > 0);
    }

    // 2) 坏 Key
    const bad = await request(port, 'POST', '/v1/messages', anthHeaders('dmk_not-a-real-key'), MSG);
    assert.strictEqual(bad.status, 401, bad.text);
    assert.strictEqual(bad.json.type, 'error');
    assert.strictEqual(bad.json.error.type, 'authentication_error');
    assert.strictEqual(bad.json.error.code, 'unknown_key');

    // 3) 停用的 Key → 403 permission_error
    const dis = await request(port, 'POST', '/v1/messages', anthHeaders(TOKENS.disabled), MSG);
    assert.strictEqual(dis.status, 403, dis.text);
    assert.strictEqual(dis.json.type, 'error');
    assert.strictEqual(dis.json.error.type, 'permission_error');
    assert.strictEqual(dis.json.error.code, 'disabled');

    // 4) 模型白名单拒绝 → 403 permission_error（validate 的 model_not_allowed）
    const denied = await request(port, 'POST', '/v1/messages', anthHeaders(TOKENS.ok), { ...MSG, model: 'glm-5' });
    assert.strictEqual(denied.status, 403, denied.text);
    assert.strictEqual(denied.json.type, 'error');
    assert.strictEqual(denied.json.error.type, 'permission_error');
    assert.strictEqual(denied.json.error.code, 'model_not_allowed');

    // 5) 每日配额超限 → 429 rate_limit_error（保留 reset_at）
    const quota = await request(port, 'POST', '/v1/messages', anthHeaders(TOKENS.quota), MSG);
    assert.strictEqual(quota.status, 429, quota.text);
    assert.strictEqual(quota.json.type, 'error');
    assert.strictEqual(quota.json.error.type, 'rate_limit_error');
    assert.strictEqual(quota.json.error.code, 'quota_exceeded');
    assert.ok(quota.json.error.reset_at > Date.now(), '429 带重置时刻');
    assert.match(quota.json.error.message, /Daily quota exceeded/);

    // 6) Anthropic 路径未命中（/v1/messages/ 子路径）→ 404 not_found_error
    const nf = await request(port, 'GET', '/v1/messages/does-not-exist', anthHeaders(TOKENS.ok));
    assert.strictEqual(nf.status, 404, nf.text);
    assert.strictEqual(nf.json.type, 'error');
    assert.strictEqual(nf.json.error.type, 'not_found_error');

    // 7) 非 Anthropic 路径回归：形状逐字段保持 OpenAI 原样
    const oaiNoKey = await request(port, 'POST', '/v1/chat/completions', {}, MSG);
    assert.strictEqual(oaiNoKey.status, 401, oaiNoKey.text);
    assert.strictEqual(oaiNoKey.json.type, undefined, 'OpenAI 401 不能带顶层 type:error');
    assert.strictEqual(oaiNoKey.json.error.type, 'authentication_error');
    assert.strictEqual(oaiNoKey.json.error.code, 'unknown_key');

    const oaiModelsNoKey = await request(port, 'GET', '/v1/models', {});
    assert.strictEqual(oaiModelsNoKey.status, 401, oaiModelsNoKey.text);
    assert.strictEqual(oaiModelsNoKey.json.type, undefined, '不带 anthropic-version 的 /v1/models 仍是 OpenAI 形状');
    assert.strictEqual(oaiModelsNoKey.json.error.type, 'authentication_error');

    const googleNoKey = await request(port, 'POST', '/v1beta/models/model-text:generateContent', {},
      { contents: [{ parts: [{ text: 'hi' }] }] });
    assert.strictEqual(googleNoKey.status, 401, googleNoKey.text);
    assert.strictEqual(googleNoKey.json.type, undefined, 'Google 入口 401 仍是 OpenAI 形状（本批不改）');
    assert.strictEqual(googleNoKey.json.error.type, 'authentication_error');

    // 鉴权在路由之前：未知路径要带有效 key 才能走到 404 分支
    const plain404 = await request(port, 'GET', '/v1/nope', { Authorization: `Bearer ${TOKENS.ok}` }, undefined);
    assert.strictEqual(plain404.status, 404, plain404.text);
    assert.strictEqual(plain404.json.type, undefined, '普通 404 仍是 OpenAI 形状');
    assert.strictEqual(plain404.json.error.type, 'invalid_request_error');

    // 8) 网关进程仍存活
    const alive = await request(port, 'GET', '/ping', {}, undefined);
    assert.strictEqual(alive.status, 200, alive.text);
  } finally {
    child.kill();
  }
});
