// test/unit/inbound-shape.test.js - 入站 JSON 顶层与协议字段类型校验（P7-B）
//
// 背景：parseJsonBody 接受 null / 数组 / 字符串 / 数字，handler 直接解引用 .model
// 等抛 TypeError → 外层 fail 回 500；协议核心字段类型错（Anthropic messages:5、
// Google contents:5 / tools:5）同样在翻译/估算层抛 500。
//
// 口径：顶层必须是非数组对象；协议字段类型错在 handler 入口回 400（各协议形状），
// 不调用上游、不 500；合法 body 与 allowEmpty 语义不变。
//
// 运行：node --test test/unit/inbound-shape.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const shape = require('../../src/inbound-shape');

// ---------- 1. 纯函数 ----------
test('validateAnthropicBody：messages / tools / system 类型边界', () => {
  assert.strictEqual(shape.validateAnthropicBody({ messages: [{ role: 'user', content: 'hi' }] }), null);
  assert.strictEqual(shape.validateAnthropicBody({ messages: [], tools: [{ name: 't' }], system: 's' }), null);
  assert.strictEqual(shape.validateAnthropicBody({ system: [{ type: 'text', text: 'x' }] }), null);
  assert.ok(shape.validateAnthropicBody({ messages: 5 }));
  assert.ok(shape.validateAnthropicBody({ messages: [null] }));
  assert.ok(shape.validateAnthropicBody({ messages: ['x'] }));
  assert.ok(shape.validateAnthropicBody({ tools: 'x' }));
  assert.ok(shape.validateAnthropicBody({ tools: [null] }));
  assert.ok(shape.validateAnthropicBody({ system: 5 }));
  assert.ok(shape.validateAnthropicBody({ system: [5] }));
});

test('validateOpenAIBody / validateResponsesBody：messages / input / tools 类型边界', () => {
  assert.strictEqual(shape.validateOpenAIBody({ messages: [{ role: 'user', content: 'hi' }] }), null);
  assert.strictEqual(shape.validateOpenAIBody({ messages: [], tools: [] }), null);
  assert.ok(shape.validateOpenAIBody({ messages: 5 }));
  assert.ok(shape.validateOpenAIBody({ messages: [null] }));
  assert.ok(shape.validateOpenAIBody({ tools: 'x' }));

  assert.strictEqual(shape.validateResponsesBody({ input: 'hi' }), null);
  assert.strictEqual(shape.validateResponsesBody({ input: [{ role: 'user', content: 'hi' }], tools: [] }), null);
  assert.strictEqual(shape.validateResponsesBody({}), null);
  assert.ok(shape.validateResponsesBody({ input: 5 }));
  assert.ok(shape.validateResponsesBody({ tools: 'x' }));
});

test('validateGoogleBody：contents / parts / tools / systemInstruction / generationConfig 类型边界', () => {
  assert.strictEqual(shape.validateGoogleBody({ contents: [{ parts: [{ text: 'hi' }] }] }), null);
  assert.strictEqual(shape.validateGoogleBody({ contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 10 } }), null);
  assert.strictEqual(shape.validateGoogleBody({ systemInstruction: { parts: [{ text: 's' }] } }), null);
  assert.strictEqual(shape.validateGoogleBody({}), null);
  assert.ok(shape.validateGoogleBody({ contents: 5 }));
  assert.ok(shape.validateGoogleBody({ contents: [null] }));
  assert.ok(shape.validateGoogleBody({ contents: [{ parts: 5 }] }));
  assert.ok(shape.validateGoogleBody({ contents: [{ parts: [null] }] }) === null, 'parts 里的字符串/对象元素由翻译层容错，不误杀');
  assert.ok(shape.validateGoogleBody({ tools: 5 }));
  assert.ok(shape.validateGoogleBody({ tools: [null] }));
  assert.ok(shape.validateGoogleBody({ tools: [{ functionDeclarations: 5 }] }));
  assert.ok(shape.validateGoogleBody({ systemInstruction: 5 }));
  assert.ok(shape.validateGoogleBody({ generationConfig: 5 }));
});

// ---------- 2. HTTP 级 ----------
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

async function waitUp(port) {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await request(port, 'GET', '/health')).status === 200;
  }
  return up;
}

function startMainGateway(data, port, key) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE2API_KEY: key,
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
}

function startWebGateway(data, port, key) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE2API_KEY: key,
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
    }),
    stdio: 'ignore',
  });
}

test('9080 HTTP：非对象 body 与协议字段类型错全部 400（各协议形状），不 500、不调上游', async () => {
  const data = path.join(tmpDir('dumate-p7b-9080'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'p7b-env-key-0001';
  const port = await freePort();
  const child = startMainGateway(data, port, key);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${key}` };

    const oai = await request(port, 'POST', '/v1/chat/completions', auth, 'null');
    assert.strictEqual(oai.status, 400, oai.text);
    assert.strictEqual(oai.json.error.type, 'invalid_request_error');
    assert.ok(/object/.test(oai.json.error.message), oai.json.error.message);

    const anth = await request(port, 'POST', '/v1/messages', auth, '[]');
    assert.strictEqual(anth.status, 400, anth.text);
    assert.strictEqual(anth.json.type, 'error');
    assert.strictEqual(anth.json.error.type, 'invalid_request_error');

    const resp = await request(port, 'POST', '/v1/responses', auth, '"text"');
    assert.strictEqual(resp.status, 400, resp.text);
    assert.strictEqual(resp.json.error.type, 'invalid_request_error');

    const ct = await request(port, 'POST', '/v1/messages/count_tokens', auth, { messages: 5 });
    assert.strictEqual(ct.status, 400, ct.text);
    assert.strictEqual(ct.json.type, 'error');
    assert.strictEqual(ct.json.error.type, 'invalid_request_error');

    const sys = await request(port, 'POST', '/v1/messages', auth, { system: 5, messages: [] });
    assert.strictEqual(sys.status, 400, sys.text);
    assert.strictEqual(sys.json.type, 'error');

    const chatShape = await request(port, 'POST', '/v1/chat/completions', auth, { messages: 5 });
    assert.strictEqual(chatShape.status, 400, chatShape.text);
    assert.strictEqual(chatShape.json.error.type, 'invalid_request_error');

    const gg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', auth, { contents: 5 });
    assert.strictEqual(gg.status, 400, gg.text);
    assert.strictEqual(gg.json.error.code, 400);
    assert.strictEqual(gg.json.error.status, 'INVALID_ARGUMENT');

    const ggTools = await request(port, 'POST', '/v1beta/models/model-text:generateContent', auth, { tools: 5 });
    assert.strictEqual(ggTools.status, 400, ggTools.text);
    assert.strictEqual(ggTools.json.error.status, 'INVALID_ARGUMENT');

    const ggCt = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth, { contents: 5 });
    assert.strictEqual(ggCt.status, 400, ggCt.text);
    assert.strictEqual(ggCt.json.error.status, 'INVALID_ARGUMENT');

    // 合法空对象 countTokens 仍 200 且零上游
    const okCt = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth, {});
    assert.strictEqual(okCt.status, 200, okCt.text);
    assert.strictEqual(okCt.json.totalTokens, 0);
  } finally {
    child.kill();
  }
});

test('9084 HTTP：非对象 body 与协议字段类型错全部 400（各协议形状），不 500', async () => {
  const data = path.join(tmpDir('dumate-p7b-9084'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'p7b-web-key-0001';
  const port = await freePort();
  const child = startWebGateway(data, port, key);
  try {
    assert.ok(await waitUp(port), '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${key}` };

    const oai = await request(port, 'POST', '/v1/chat/completions', auth, 'null');
    assert.strictEqual(oai.status, 400, oai.text);
    assert.strictEqual(oai.json.error.type, 'invalid_request_error');

    const anth = await request(port, 'POST', '/v1/messages', auth, { messages: 5 });
    assert.strictEqual(anth.status, 400, anth.text);
    assert.strictEqual(anth.json.type, 'error');
    assert.strictEqual(anth.json.error.type, 'invalid_request_error');

    const ct = await request(port, 'POST', '/v1/messages/count_tokens', auth, { messages: 5 });
    assert.strictEqual(ct.status, 400, ct.text);
    assert.strictEqual(ct.json.type, 'error');

    const gg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', auth, { contents: 5 });
    assert.strictEqual(gg.status, 400, gg.text);
    assert.strictEqual(gg.json.error.status, 'INVALID_ARGUMENT');

    const ggCt = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth, { tools: 5 });
    assert.strictEqual(ggCt.status, 400, ggCt.text);
    assert.strictEqual(ggCt.json.error.status, 'INVALID_ARGUMENT');
  } finally {
    child.kill();
  }
});
