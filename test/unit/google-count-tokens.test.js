// test/unit/google-count-tokens.test.js - Google `:countTokens`（P3 批 A 项）
//
// 背景：Gemini SDK 的 `model.count_tokens()` 调 `POST /v1beta/models/{model}:countTokens`。
// Anthropic 侧早有 `/v1/messages/count_tokens`（字符数/4 估算，零计费），
// Google 侧此前直接 404。本项补齐这半边，口径与 Anthropic 保持一致：
//   - 只做本地估算，不调用上游（零计费、不打真流量）
//   - 估算纯函数在 src/google.js（estimateGoogleTokens），可脱离网关单测
//   - 体形状兼容 {contents,...} 与 {generateContentRequest:{...}}（SDK 两种都发）
//   - 响应 { totalTokens }
//
// 估算公式（写死在这里，改公式必须同步改测试——防漂移）：
//   part: text → ceil(length/4)
//         functionCall.args / functionResponse.response → ceil(JSON.stringify(x).length/4)
//         inlineData: image/* → 258（Gemini 文档口径），其它 → ceil(data.length/4)
//   content 每条 +4（与 Anthropic count_tokens 同款轮次开销）
//   systemInstruction/system_instruction 按 parts 估算（不加 +4）
//   tools 每个 → ceil(JSON.stringify(tool).length/4)
//   其它字段（generationConfig 等）不计
//
// 运行：node --test test/unit/google-count-tokens.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

// ---------- 1. 纯函数 ----------
const { estimateGoogleTokens } = require('../../src/google');

test('纯函数：text part 按字符数/4 + 每条 content +4', () => {
  // 'hello world' = 11 字符 → ceil(11/4)=3；单条 content +4 → 7
  assert.strictEqual(
    estimateGoogleTokens({ contents: [{ role: 'user', parts: [{ text: 'hello world' }] }] }),
    7,
  );
  // 两条 content：各 +4
  assert.strictEqual(
    estimateGoogleTokens({ contents: [
      { role: 'user', parts: [{ text: 'abcd' }] },      // 4/4=1 +4
      { role: 'model', parts: [{ text: 'efghij' }] },   // 6/4→2 +4
    ] }),
    11,
  );
});

test('纯函数：空/缺省体为 0，不抛异常', () => {
  assert.strictEqual(estimateGoogleTokens({}), 0);
  assert.strictEqual(estimateGoogleTokens({ contents: [] }), 0);
  assert.strictEqual(estimateGoogleTokens(null), 0);
  assert.strictEqual(estimateGoogleTokens(undefined), 0);
});

test('纯函数：generateContentRequest 包裹形状与直接形状等价', () => {
  const inner = { contents: [{ role: 'user', parts: [{ text: 'hello world' }] }] };
  assert.strictEqual(
    estimateGoogleTokens({ generateContentRequest: inner }),
    estimateGoogleTokens(inner),
  );
});

test('纯函数：systemInstruction / tools / functionCall / functionResponse 都计入', () => {
  const base = estimateGoogleTokens({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
  const withSystem = estimateGoogleTokens({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    systemInstruction: { parts: [{ text: 'x'.repeat(40) }] }, // 40/4 = 10
  });
  assert.strictEqual(withSystem, base + 10, 'systemInstruction 计入且不加 +4');

  const withTool = estimateGoogleTokens({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{ functionDeclarations: [{ name: 'f', description: 'desc' }] }],
  });
  assert.ok(withTool > base, 'tools 定义必须计入');

  const args = { a: 1, city: '北京' };
  const withCall = estimateGoogleTokens({
    contents: [{ role: 'model', parts: [{ functionCall: { name: 'f', args } }] }],
  });
  assert.strictEqual(withCall, 4 + Math.ceil(JSON.stringify(args).length / 4), 'functionCall.args 计入');

  const resp = { result: 'ok' };
  const withResp = estimateGoogleTokens({
    contents: [{ role: 'user', parts: [{ functionResponse: { name: 'f', response: resp } }] }],
  });
  assert.strictEqual(withResp, 4 + Math.ceil(JSON.stringify(resp).length / 4), 'functionResponse.response 计入');
});

test('纯函数：inlineData 图片按固定 258 计，非图片按 data 长度/4', () => {
  const img = estimateGoogleTokens({
    contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data: 'x'.repeat(4000) } }] }],
  });
  assert.strictEqual(img, 4 + 258, '图片占位固定 258（不按 base64 长度膨胀）');

  const bin = estimateGoogleTokens({
    contents: [{ parts: [{ inlineData: { mimeType: 'audio/wav', data: 'x'.repeat(400) } }] }],
  });
  assert.strictEqual(bin, 4 + 100, '非图片 inlineData 用 data.length/4');
});

test('纯函数：单调性——文本更长估算更大', () => {
  const short = estimateGoogleTokens({ contents: [{ parts: [{ text: 'a' }] }] });
  const long = estimateGoogleTokens({ contents: [{ parts: [{ text: 'a'.repeat(400) }] }] });
  assert.ok(long > short);
});

// ---------- 2. HTTP（临时网关，零上游） ----------
const TMP = tmpDir('dumate-google-count');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const KEY = 'google-count-test-key';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function request(port, method, pathname, body, headers) {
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

async function startGateway(dataDir = DATA) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE2API_KEY: KEY,
      DUMATE_ADMIN_DATA: dataDir,
      DUMATE_POOL_STATE: path.join(dataDir, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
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

test('HTTP：POST /v1beta/models/{model}:countTokens → 200 { totalTokens }（本地估算）', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };
    const body = { contents: [{ role: 'user', parts: [{ text: 'hello world' }] }] };

    const r = await request(port, 'POST', '/v1beta/models/model-text:countTokens', body, auth);
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json, { totalTokens: 7 });

    // SDK 的包裹形状
    const r2 = await request(port, 'POST', '/v1beta/models/model-text:countTokens',
      { generateContentRequest: body }, auth);
    assert.strictEqual(r2.status, 200, r2.text);
    assert.deepStrictEqual(r2.json, { totalTokens: 7 });

    // 带斜杠的通道前缀名 + %2F 编码形态都必须能用（路径解析不截断）
    const r3 = await request(port, 'POST', '/v1beta/models/dm-auto-model/text.L0:countTokens', body, auth);
    assert.strictEqual(r3.status, 200, r3.text);
    assert.strictEqual(r3.json.totalTokens, 7);
    const r4 = await request(port, 'POST', '/v1beta/models/qwen%2Fpro:countTokens', body, auth);
    assert.strictEqual(r4.status, 200, r4.text);
    assert.strictEqual(r4.json.totalTokens, 7);
  } finally {
    child.kill();
  }
});

test('HTTP：countTokens 走统一鉴权（无 Key 401）；坏 JSON 400 且是 Google 错误形状', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const body = { contents: [{ parts: [{ text: 'hi' }] }] };

    const noKey = await request(port, 'POST', '/v1beta/models/model-text:countTokens', body);
    assert.strictEqual(noKey.status, 401, noKey.text);

    const bad = await request(port, 'POST', '/v1beta/models/model-text:countTokens', '{not json',
      { Authorization: `Bearer ${KEY}` });
    assert.strictEqual(bad.status, 400, bad.text);
    assert.ok(bad.json && bad.json.error && bad.json.error.code === 400, 'Google 错误形状 error.code=400');
  } finally {
    child.kill();
  }
});

test('HTTP：绑定通道的 Key 下，坏百分号编码在 Google 三条路径都回 400 而不是 500', async () => {
  const DATA2 = path.join(TMP, 'data-bound');
  fs.mkdirSync(DATA2, { recursive: true });
  const TOKEN = 'google-count-bound-0001';
  fs.writeFileSync(path.join(DATA2, 'keys.json'), JSON.stringify({
    keys: [{
      id: 7,
      name: 'bound-selftest',
      prefix: TOKEN.slice(0, 12),
      hash: require('crypto').createHash('sha256').update(TOKEN).digest('hex'),
      created_at: Date.now(),
      enabled: true,
      channel: 'dumate',
    }],
  }, null, 2));
  const { child, port, up } = await startGateway(DATA2);
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const body = { contents: [{ parts: [{ text: 'hi' }] }] };
    const cases = [
      ['POST', '/v1beta/models/%E0%A4%A:countTokens', body],
      ['POST', '/v1beta/models/%E0%A4%A:generateContent', body],
      ['GET', '/v1beta/models/%E0%A4%A', undefined],
    ];
    for (const [method, pathname, b] of cases) {
      const r = await request(port, method, pathname, b, auth);
      assert.strictEqual(r.status, 400, `${method} ${pathname} → ${r.status} ${r.text}`);
      assert.ok(r.json && r.json.error && r.json.error.code === 400, `${method} ${pathname} 应为 Google 错误形状`);
    }
    // 对照：合法编码的模型名在绑定通道的 Key 下仍正常
    const ok = await request(port, 'POST', '/v1beta/models/model-text:countTokens', body, auth);
    assert.strictEqual(ok.status, 200, ok.text);
  } finally {
    child.kill();
  }
});
