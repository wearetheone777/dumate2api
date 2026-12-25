'use strict';
// test/unit/p17-upstream-shape.test.js - 上游 2xx + 合法 JSON 但缺关键字段（P17 条目③）
//
// 缺陷：池的 ok 只判 HTTP 2xx，json 只要有值就算成功。上游回空对象（被中间层
// 清空 body / 换字段名 / 空信封）时，两端口都把「上游一个字都没给」当成了
// 正常空回答——OpenAI 客户端拿到没有 choices 的对象、Anthropic 拿到空 content、
// Google 拿到空候选。用户看到的是「模型什么都没说」，埋点却记了一条成功。
//
// 判据刻意窄：只判**内容载体字段在不在**（choices / content / candidates /
// output / completion），不判内容是否非空——上游明确回 choices:[] 时仍按成功
// （那是上游的真实回答，不该由网关二次解释）；带 error 的 200 体走既有的
// statusFromBodyError 判据（另一条已闭路径，本批不动）。
//
// 全程离线：上游接缝用进程内桩（与 test/unit/p15-invalid-upstream-json.test.js 同法）。
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('p17-upstream-shape');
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
    setHeader() {},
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

test('P17-3 usable：只认内容载体字段，缺字段/错误信封一律不可用', () => {
  const shape = require('../../src/upstream-shape');
  // 缺关键字段 → 不可用（这正是两端口改前当成功的那批）
  assert.strictEqual(shape.usable({}), false, '空对象必须判不可用');
  assert.strictEqual(shape.usable({ id: 'x', model: 'm', usage: {} }), false, '只有元数据也不可用');
  assert.strictEqual(shape.usable({ error: { message: 'boom' } }), false, '错误信封不可用');
  assert.strictEqual(shape.usable(null), false, 'null 不可用');
  assert.strictEqual(shape.usable([]), false, '数组不可用');
  assert.strictEqual(shape.usable('{}'), false, '字符串不可用');
  // 载体在（哪怕内容为空）→ 可用：上游的真实回答不该被网关二次解释
  assert.strictEqual(shape.usable({ choices: [] }), true);
  assert.strictEqual(shape.usable({ choices: [{ message: { content: 'hi' } }] }), true);
  assert.strictEqual(shape.usable({ choices: [{ message: { tool_calls: [{ id: 'c1' }] } }] }), true, '工具调用也是回答');
  assert.strictEqual(shape.usable({ content: [] }), true);
  assert.strictEqual(shape.usable({ content: [{ type: 'thinking', thinking: 'x' }] }), true, '思考块也是回答');
  assert.strictEqual(shape.usable({ candidates: [] }), true);
  assert.strictEqual(shape.usable({ output: [] }), true);
  assert.strictEqual(shape.usable({ output_text: 'hi' }), true);
  assert.strictEqual(shape.usable({ completion: 'hi' }), true);
});

test('P17-3 9084 三协议：上游 200 + 空对象 → 502 upstream_error（不再 200 空回答）', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const gw = require('../../src/web-gateway');
  try {
    pool.callWithFailover = async () => ({ ok: true, status: 200, json: {}, account: { id: 1, name: 'stub' } });

    let res = fakeRes();
    await gw.handleOpenAIChat(fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }, '/v1/chat/completions'), res);
    assert.strictEqual(res.out.status, 502, 'OpenAI 缺字段必须 502，实际 ' + res.out.status);
    let body = JSON.parse(res.out.body);
    assert.strictEqual(body.error.code, 'upstream_error');
    assert.match(body.error.message, /missing required fields/i);

    pool.callWithFailover = async () => ({ ok: true, status: 200, json: { id: 'x', usage: {} }, account: { id: 1, name: 'stub' } });
    res = fakeRes();
    await gw.handleAnthropicMessages(fakeReq({ model: 'glm-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, '/v1/messages'), res);
    assert.strictEqual(res.out.status, 502, 'Anthropic 缺字段必须 502，实际 ' + res.out.status);
    body = JSON.parse(res.out.body);
    assert.strictEqual(body.type, 'error');
    assert.strictEqual(body.error.code, 'upstream_error');

    res = fakeRes();
    await gw.handleGoogleGenerate(fakeReq({ contents: [{ parts: [{ text: 'hi' }] }] }, '/v1beta/models/model-text:generateContent'), res, 'model-text', false);
    assert.strictEqual(res.out.status, 502, 'Google 缺字段必须 502，实际 ' + res.out.status);
    body = JSON.parse(res.out.body);
    assert.strictEqual(body.error.code, 502);
    assert.strictEqual(body.error.status, 'UNAVAILABLE');
  } finally {
    pool.callWithFailover = orig;
  }
});

test('P17-3 9084 回归：上游 200 + 正常 choices 仍走成功路径（不误伤）', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const gw = require('../../src/web-gateway');
  try {
    pool.callWithFailover = async () => ({
      ok: true, status: 200, account: { id: 1, name: 'stub' },
      json: {
        id: 'x', model: 'model-text',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    });
    const res = fakeRes();
    await gw.handleOpenAIChat(fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }, '/v1/chat/completions'), res);
    assert.strictEqual(res.out.status, 200, res.out.body.slice(0, 120));
    assert.strictEqual(JSON.parse(res.out.body).choices[0].message.content, 'ok');
  } finally {
    pool.callWithFailover = orig;
  }
});

test('P17-3 9080 网页链路：上游 200 + 空对象（非流式）→ 502 upstream_error', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  const webFallback = require('../../src/fallback-web');
  try {
    pool.callWithFailover = async () => ({ ok: true, status: 200, json: {}, account: { id: 1, name: 'stub' } });
    const { emitter, done, ready, flush } = webFallback.callWebPool({ model: 'model-text', messages: [{ role: 'user', content: 'hi' }] });
    let body = '';
    emitter.on('data', (c) => { body += String(c); });
    emitter.on('end', () => {});
    await ready;
    flush();
    const r = await done;
    assert.strictEqual(r.ok, false, '缺字段不得判成功');
    assert.strictEqual(r.status, 502);
    assert.strictEqual(emitter.statusCode, 502, '伪上游响应的状态码必须已是 502（处理器会立刻 writeHead）');
    assert.match(body, /upstream_error/, '推出的错误体必须带稳定 code：' + body.slice(0, 200));
  } finally {
    pool.callWithFailover = orig;
  }
});
