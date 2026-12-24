// test/unit/web-gateway-count-tokens.test.js - 9084 Anthropic count_tokens 本地估算（P6-B）
//
// 背景：9080 早有 /v1/messages/count_tokens（本地字符数/4 估算、零上游零计费），
// 9084 没有这条路由——Claude Code / Anthropic SDK 把 base_url 指到 9084 时
// count_tokens 直接 404（P5 的 Anthropic 错误封套会让它回 Anthropic 404）。
//
// 口径：与 9080 同一份公式（src/anthropic-count.js）：system 按 estimateTokens，
// 每条 message +4，tools 的 description + input_schema JSON；响应
// { type:'count_tokens_result', input_tokens } 与 9080 一致。
//
// 运行：node --test test/unit/web-gateway-count-tokens.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const { estimateTokens, estimateAnthropicTokens } = require('../../src/anthropic-count');

// ---------- 1. 纯函数 ----------
test('estimateTokens：字符串/数组内容块/其它值 与 9080 公式逐字一致', () => {
  assert.strictEqual(estimateTokens(null), 0);
  assert.strictEqual(estimateTokens(undefined), 0);
  assert.strictEqual(estimateTokens('hello world'), 3); // ceil(11/4)
  assert.strictEqual(estimateTokens('汉字'), 1); // UTF-16 码元 2 → ceil(2/4)
  assert.strictEqual(estimateTokens([{ text: 'abcd' }, { text: 'efgh' }]), 2);
  assert.strictEqual(estimateTokens([{ input: { a: 1 } }]), Math.ceil(JSON.stringify({ a: 1 }).length / 4));
  assert.strictEqual(estimateTokens([{ content: 'abcdefgh' }]), Math.ceil(JSON.stringify('abcdefgh').length / 4));
  assert.strictEqual(estimateTokens(['abcd', 12345678]), 1);
  assert.strictEqual(estimateTokens(12345678), 2);
});

test('estimateAnthropicTokens：system + 每条 message +4 + tools', () => {
  // system 'hello world' → 3；messages 两条：'hello world'→3 +4，'hi'→1 +4 → 12；tools：desc 4 + schema
  const body = {
    system: 'hello world',
    messages: [
      { role: 'user', content: 'hello world' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    ],
    tools: [{ name: 't', description: 'abcd', input_schema: { type: 'object', properties: {} } }],
  };
  const schemaLen = JSON.stringify({ type: 'object', properties: {} }).length;
  const expected = 3 + (3 + 4) + (1 + 4) + 1 + Math.ceil(schemaLen / 4);
  assert.strictEqual(estimateAnthropicTokens(body), expected);
  // 空 / 缺字段不抛
  assert.strictEqual(estimateAnthropicTokens({}), 0);
  assert.strictEqual(estimateAnthropicTokens(null), 0);
  // system 数组块（Anthropic 形状）按块文本估算
  assert.strictEqual(estimateAnthropicTokens({ system: [{ type: 'text', text: 'abcd' }] }), 1);
});

// ---------- 2. HTTP：9084 临时进程 ----------
const TMP = tmpDir('dumate-wg-count-tokens');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const KEY = 'wg-count-key-0001';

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
      DUMATE2API_KEY: KEY,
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

test('9084 HTTP：三条 count_tokens 路径返回同一结果（零上游）', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };
    const body = {
      model: 'glm-53',
      system: 'hello world',
      messages: [{ role: 'user', content: 'hello world' }],
      tools: [{ name: 'read', description: 'read file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
    };
    const expected = estimateAnthropicTokens(body);
    assert.ok(expected > 0);

    for (const p of ['/v1/messages/count_tokens', '/messages/count_tokens', '/api/v1/messages/count_tokens']) {
      const r = await request(port, 'POST', p, auth, body);
      assert.strictEqual(r.status, 200, `${p} → 200：${r.text}`);
      assert.deepStrictEqual(r.json, { type: 'count_tokens_result', input_tokens: expected });
    }

    // 未带 key → 仍是 Anthropic 401 封套（路由在鉴权之后）
    const noKey = await request(port, 'POST', '/v1/messages/count_tokens', {}, body);
    assert.strictEqual(noKey.status, 401, noKey.text);
    assert.strictEqual(noKey.json.type, 'error');
    assert.strictEqual(noKey.json.error.type, 'authentication_error');
  } finally {
    child.kill();
  }
});

test('9084 HTTP：count_tokens 坏 JSON 400 / 过大体 413 都是 Anthropic 封套', async () => {
  const { child, port, up } = await startWebGateway();
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };

    const bad = await request(port, 'POST', '/v1/messages/count_tokens', auth, '{"messages": [');
    assert.strictEqual(bad.status, 400, bad.text);
    assert.strictEqual(bad.json.type, 'error');
    assert.strictEqual(bad.json.error.type, 'invalid_request_error');
    assert.match(bad.json.error.message, /Invalid JSON/);

    const big = JSON.stringify({ model: 'glm-53', messages: [{ role: 'user', content: 'x'.repeat(1.2 * 1024 * 1024) }] });
    const tooBig = await request(port, 'POST', '/v1/messages/count_tokens', auth, big);
    assert.strictEqual(tooBig.status, 413, String(tooBig.status));
    assert.strictEqual(tooBig.json.type, 'error');
    assert.strictEqual(tooBig.json.error.type, 'invalid_request_error');
  } finally {
    child.kill();
  }
});
