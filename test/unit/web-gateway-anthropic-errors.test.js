// test/unit/web-gateway-anthropic-errors.test.js - 9084 遗留入口的 Anthropic 错误封套（P5 批 C 项）
//
// 背景：P4 批 C 项把 9080 的 Anthropic 错误封套统一了，明确只覆盖主网关；
// 9084（src/web-gateway.js）仍全是 OpenAI 形状：鉴权 401/403、配额 429、
// 未命中 404、兜底 500 回 `{ error: {...} }`，上游失败恒 `api_error`（429 也不
// 给 `rate_limit_error`）。Anthropic SDK / Claude Code 按 `error.type` 决定是否
// 退避重试，`api_error` 对 429 不会触发退避。
//
// 口径：与 9080 同一份映射（抽到 src/anthropic-error.js，两进程共 require）。
// 判据与 9080 完全一致：`/messages*`（含 `/api/v1/messages`）→ Anthropic 封套；
// `/v1/models*` 仅在带 `anthropic-version` 时 Anthropic 封套；其它（OpenAI / Google）
// **逐字段保持现状**。
//
// 运行：node --test test/unit/web-gateway-anthropic-errors.test.js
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

// ---------- 1. 共享映射（src/anthropic-error.js） ----------
const { anthErrorType, wantsAnthropicErrorShape } = require('../../src/anthropic-error');

test('共享模块：anthErrorType 与 P4 映射逐项一致', () => {
  assert.strictEqual(anthErrorType(401), 'authentication_error');
  assert.strictEqual(anthErrorType(403), 'permission_error');
  assert.strictEqual(anthErrorType(404), 'not_found_error');
  assert.strictEqual(anthErrorType(429), 'rate_limit_error');
  assert.strictEqual(anthErrorType(400), 'invalid_request_error');
  assert.strictEqual(anthErrorType(413), 'invalid_request_error');
  assert.strictEqual(anthErrorType(422), 'invalid_request_error');
  assert.strictEqual(anthErrorType(529), 'overloaded_error');
  assert.strictEqual(anthErrorType(500), 'api_error');
  // 上游排队挂起（自造的串）也按过载处理，让客户端重试
  assert.strictEqual(anthErrorType(502, 'upstream queued, retry later'), 'overloaded_error');
  assert.strictEqual(anthErrorType(502, 'read idle timeout'), 'overloaded_error');
  assert.strictEqual(anthErrorType(502, 'boom'), 'api_error');
});

test('共享模块：wantsAnthropicErrorShape 判据与 9080 P4 口径一致', () => {
  assert.strictEqual(wantsAnthropicErrorShape({ headers: {} }, '/v1/messages'), true);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: {} }, '/messages'), true);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: {} }, '/api/v1/messages'), true);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: {} }, '/v1/messages/count_tokens'), true);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: {} }, '/v1/models'), false);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: { 'anthropic-version': '2023-06-01' } }, '/v1/models'), true);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: { 'anthropic-version': '2023-06-01' } }, '/v1/models/glm-5'), true);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: {} }, '/v1/chat/completions'), false);
  assert.strictEqual(wantsAnthropicErrorShape({ headers: {} }, '/v1beta/models/glm-5:generateContent'), false);
});

// ---------- 2. 9084 HTTP：鉴权 / 404 / 429 形状（起子进程 9084） ----------
const TMP = tmpDir('dumate-wg-anth-errors');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

const TOKENS = {
  env: 'wg-anth-env-key-0001',
  disabled: 'wg-anth-disabled-0002',
  quota: 'wg-anth-quota-0003',
};
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mkKey(id, token, over) {
  return {
    id, name: token, prefix: token.slice(0, 12), hash: hash(token), created_at: Date.now(),
    enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
    region: '', daily_limit: null, parent_id: null, note: '',
    ...over,
  };
}
fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({
  keys: [
    mkKey(21, TOKENS.disabled, { enabled: false }),
    mkKey(22, TOKENS.quota, { daily_limit: { requests: 1 } }),
  ],
}, null, 2));
const DAY = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();
fs.writeFileSync(path.join(DATA, 'key-quota.json'), JSON.stringify({
  day: DAY,
  buckets: { '22': { requests: 5, tokens: 0 } },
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
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data != null) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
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
      DUMATE_MAX_BODY_MB: '1',
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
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

test('9084 HTTP：/v1/messages 鉴权失败为 Anthropic 封套（401/403/429），OpenAI/Google 不变', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');

    // 无 key → 401 Anthropic 封套
    const noKey = await request(port, 'POST', '/v1/messages', {}, { model: 'glm-5', messages: [] });
    assert.strictEqual(noKey.status, 401, noKey.text);
    assert.strictEqual(noKey.json.type, 'error', noKey.text);
    assert.strictEqual(noKey.json.error.type, 'authentication_error', noKey.text);
    assert.strictEqual(noKey.json.error.code, 'unknown_key');

    // 普通路径（OpenAI）仍是原 OpenAI 形状：无顶层 type
    const oai = await request(port, 'POST', '/v1/chat/completions', {}, { model: 'glm-5', messages: [] });
    assert.strictEqual(oai.status, 401, oai.text);
    assert.strictEqual(oai.json.type, undefined, 'OpenAI 路径不得出现顶层 type');
    assert.strictEqual(oai.json.error.type, 'authentication_error', oai.text);
    assert.strictEqual(oai.json.error.code, 'unknown_key');

    // Google 路径也保持原样
    const gg = await request(port, 'POST', '/v1beta/models/glm-5:generateContent', {}, { contents: [] });
    assert.strictEqual(gg.status, 401, gg.text);
    assert.strictEqual(gg.json.type, undefined, 'Google 路径不得出现顶层 type');
    assert.strictEqual(gg.json.error.type, 'authentication_error', gg.text);

    // 禁用 key → 403 为 Anthropic 封套 permission_error（与 9080 P4 映射一致）
    const disabled = await request(port, 'POST', '/v1/messages',
      { Authorization: `Bearer ${TOKENS.disabled}` }, { model: 'glm-5', messages: [] });
    assert.strictEqual(disabled.status, 403, disabled.text);
    assert.strictEqual(disabled.json.type, 'error');
    assert.strictEqual(disabled.json.error.type, 'permission_error', disabled.text);

    // 配额超限 key → 429 为 Anthropic 封套 rate_limit_error + code + reset_at 保留
    const quota = await request(port, 'POST', '/v1/messages',
      { Authorization: `Bearer ${TOKENS.quota}` }, { model: 'glm-5', messages: [] });
    assert.strictEqual(quota.status, 429, quota.text);
    assert.strictEqual(quota.json.type, 'error');
    assert.strictEqual(quota.json.error.type, 'rate_limit_error', quota.text);
    assert.strictEqual(quota.json.error.code, 'quota_exceeded');
    assert.ok(quota.json.error.reset_at, 'reset_at 保留');

    // 同一条配额超限在 OpenAI 路径仍是原形状（顶层无 type）
    const quotaOai = await request(port, 'POST', '/v1/chat/completions',
      { Authorization: `Bearer ${TOKENS.quota}` }, { model: 'glm-5', messages: [] });
    assert.strictEqual(quotaOai.status, 429, quotaOai.text);
    assert.strictEqual(quotaOai.json.type, undefined);
    assert.strictEqual(quotaOai.json.error.type, 'rate_limit_error');
    assert.strictEqual(quotaOai.json.error.code, 'quota_exceeded');
  } finally {
    child.kill();
  }
});

test('9084 HTTP：未命中 404 与 /v1/models 的 anthropic-version 判据', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${TOKENS.env}` };

    // 未命中路径（/v1/messages 子路径）→ 404 Anthropic 封套
    const nf = await request(port, 'POST', '/v1/messages/foo', auth, { messages: [] });
    assert.strictEqual(nf.status, 404, nf.text);
    assert.strictEqual(nf.json.type, 'error', nf.text);
    assert.strictEqual(nf.json.error.type, 'not_found_error', nf.text);

    // 未命中普通路径 → OpenAI 形状
    const nfOai = await request(port, 'GET', '/nope', auth);
    assert.strictEqual(nfOai.status, 404, nfOai.text);
    assert.strictEqual(nfOai.json.type, undefined);
    assert.strictEqual(nfOai.json.error.type, 'invalid_request_error');

    // /v1/models 带 anthropic-version 的未鉴权 401 → Anthropic 封套；不带的 → OpenAI 形状
    const anthModels = await request(port, 'GET', '/v1/models',
      { 'anthropic-version': '2023-06-01' });
    assert.strictEqual(anthModels.status, 401, anthModels.text);
    assert.strictEqual(anthModels.json.type, 'error', anthModels.text);
    assert.strictEqual(anthModels.json.error.type, 'authentication_error');

    const oaiModels = await request(port, 'GET', '/v1/models', {});
    assert.strictEqual(oaiModels.status, 401, oaiModels.text);
    assert.strictEqual(oaiModels.json.type, undefined);

    // 请求体过大（>1MiB）：/v1/messages 为 Anthropic 封套 invalid_request_error；
    // OpenAI 路径仍是原 OpenAI 形状
    const big = JSON.stringify({ model: 'glm-5', messages: [{ role: 'user', content: 'x'.repeat(1.2 * 1024 * 1024) }] });
    const bigAnth = await request(port, 'POST', '/v1/messages', auth, big);
    assert.strictEqual(bigAnth.status, 413, bigAnth.status + ' ' + String(bigAnth.text).slice(0, 120));
    assert.strictEqual(bigAnth.json.type, 'error');
    assert.strictEqual(bigAnth.json.error.type, 'invalid_request_error');

    const bigOai = await request(port, 'POST', '/v1/chat/completions', auth, big);
    assert.strictEqual(bigOai.status, 413, String(bigOai.status));
    assert.strictEqual(bigOai.json.type, undefined);
    assert.strictEqual(bigOai.json.error.type, 'invalid_request_error');
  } finally {
    child.kill();
  }
});

// ---------- 3. 上游失败的状态码 → Anthropic error.type（进程内直调 handler） ----------
// 不 spawn：把 web-pool.callWithFailover 替换成固定失败的桩，只测翻译。
const tmpData2 = tmpDir('dumate-wg-anth-upstream');
process.env.DUMATE_ADMIN_DATA = tmpData2;
process.env.DUMATE_POOL_STATE = path.join(tmpData2, 'pool-state.json');

function fakeRes() {
  const out = { status: null, body: '' };
  return {
    out,
    headersSent: false,
    writeHead(code) { out.status = code; this.headersSent = true; },
    end(s) { if (s) out.body += s; },
  };
}

test('9084 handler：上游失败按状态码映射 error.type（429→rate_limit_error 等）', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const { handleAnthropicMessages } = require('../../src/web-gateway');
  const cases = [
    [429, 'rate limited', 'rate_limit_error'],
    [503, 'upstream unavailable', 'api_error'],
    [529, 'overloaded', 'overloaded_error'],
    [400, 'bad request', 'invalid_request_error'],
    [502, 'upstream queued', 'overloaded_error'],
  ];
  try {
    for (const [status, msg, expected] of cases) {
      pool.callWithFailover = async () => ({ ok: false, status, error: msg });
      const res = fakeRes();
      const req = {
        headers: {}, socket: { remoteAddress: '127.0.0.1' },
        _rawBody: JSON.stringify({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }),
      };
      await handleAnthropicMessages(req, res);
      assert.strictEqual(res.out.status, status, `${status} 状态码应透传`);
      const body = JSON.parse(res.out.body);
      assert.strictEqual(body.type, 'error', `${status} 顶层 type=error`);
      assert.strictEqual(body.error.type, expected, `${status} 应映射 ${expected}，实际 ${body.error.type}`);
      assert.strictEqual(body.error.message, msg);
    }
  } finally {
    pool.callWithFailover = orig;
  }
});
