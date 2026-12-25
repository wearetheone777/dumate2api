'use strict';
// test/unit/p15-invalid-upstream-json.test.js - 9084 上游 HTTP 200 但体不是 JSON 对象时不得当成功（P15-3）
//
// 根因：web-gateway.js 三个协议 handler 在 callWithFailover 返回 ok:true 后直接
// r.json || {} / sendJSON(200, r.json) / openAIToGoogle(r.json||{})。web-pool 的 ok 只判
// status 2xx（json 解析失败时 json=null, raw=原文）——上游回 HTML 拦截页 / 空体 / 截断 JSON
// 都会被译成「HTTP 200 + 空回答」或 JSON 字面量 null，客户端误以为成功。
// 9080 非流式路径对 JSON.parse 失败回 502，这边口径不一致。
//
// 修后：三个协议 handler 在调上游成功后先校验 r.json 是非 null 的普通对象，否则回 502
// 上游错误封套（protocol-error.upstreamErrorBody：稳定 code=upstream_error，Anthropic/Google
// 按各自协议形状 + Retry-After 透传）。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('p15-invalid-upstream');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
process.env.DUMATE_KEY_QUOTA = '1';

function fakeRes() {
  const out = { status: null, body: '', headers: {} };
  return {
    out,
    headersSent: false,
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; this.headersSent = true; },
    end(s) { if (s) out.body += s; },
    write(s) { out.body += s; },
  };
}
function fakeReq(body, url) {
  return {
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    url: url || '/v1/chat/completions',
    _rawBody: JSON.stringify(body),
  };
}

test('P15-3 9084 三协议：上游 200 但体非 JSON 对象 → 502 统一封套，不许 200 空回答', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const { handleOpenAIChat, handleAnthropicMessages, handleGoogleGenerate } = require('../../src/web-gateway');
  try {
    // 1) OpenAI：上游 200 + HTML 体（json=null）
    pool.callWithFailover = async () => ({ ok: true, status: 200, json: null, raw: '<html>gateway challenge</html>' });
    let res = fakeRes();
    await handleOpenAIChat(fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }, '/v1/chat/completions'), res);
    let body = JSON.parse(res.out.body);
    assert.strictEqual(res.out.status, 502, 'OpenAI 上游非 JSON 应 502，实际 ' + res.out.status + ' ' + res.out.body.slice(0, 120));
    assert.strictEqual(body.error.code, 'upstream_error');
    assert.strictEqual(body.error.type, 'api_error');
    assert.match(body.error.message, /invalid JSON/i);

    // 2) Anthropic：上游 200 + 空体（json=null）
    pool.callWithFailover = async () => ({ ok: true, status: 200, json: null, raw: '' });
    res = fakeRes();
    await handleAnthropicMessages(fakeReq({ model: 'glm-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, '/v1/messages'), res);
    body = JSON.parse(res.out.body);
    assert.strictEqual(res.out.status, 502, 'Anthropic 上游非 JSON 应 502，实际 ' + res.out.status + ' ' + res.out.body.slice(0, 120));
    assert.strictEqual(body.type, 'error');
    assert.strictEqual(body.error.code, 'upstream_error');
    assert.match(body.error.message, /invalid JSON/i);

    // 3) Google：上游 200 + 非对象 JSON（数组）
    pool.callWithFailover = async () => ({ ok: true, status: 200, json: [], raw: '[]' });
    res = fakeRes();
    await handleGoogleGenerate(fakeReq({ contents: [{ parts: [{ text: 'hi' }] }] }, '/v1beta/models/model-text:generateContent'), res, 'model-text', false);
    body = JSON.parse(res.out.body);
    assert.strictEqual(res.out.status, 502, 'Google 上游非对象 JSON 应 502，实际 ' + res.out.status + ' ' + res.out.body.slice(0, 120));
    assert.strictEqual(body.error.code, 502);
    assert.strictEqual(body.error.status, 'UNAVAILABLE');
    assert.match(body.error.message, /invalid JSON/i);
  } finally {
    pool.callWithFailover = orig;
  }
});

test('P15-3 回归：上游 200 + 合法 JSON 仍走成功路径（不误伤）', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const { handleOpenAIChat } = require('../../src/web-gateway');
  try {
    pool.callWithFailover = async () => ({
      ok: true, status: 200, account: 'acct-1',
      json: { id: 'x', model: 'model-text', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    });
    const res = fakeRes();
    await handleOpenAIChat(fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }, '/v1/chat/completions'), res);
    assert.strictEqual(res.out.status, 200, res.out.body.slice(0, 120));
    assert.strictEqual(JSON.parse(res.out.body).choices[0].message.content, 'ok');
  } finally {
    pool.callWithFailover = orig;
  }
});
