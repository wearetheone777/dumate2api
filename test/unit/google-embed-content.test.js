// test/unit/google-embed-content.test.js - Google `:embedContent` / `:batchEmbedContents`（P5 批 B 项）
//
// 背景：Gemini SDK 的 `models.embedContent()` / `embedContentBatch()` 调
// `POST /v1beta/models/{model}:embedContent` 与 `:batchEmbedContents`，此前直接 404。
// 上游只有 WorkBuddy 的 bge-m3 嵌入（`/v1/embeddings` 已接，见
// src/workbuddy/embeddings.js），本项把 Gemini 协议形状翻译进去/出来。
//
// 三条边界（写在这里，改前先读）：
//   1. 模型名归一化：`models/bge-m3` / `workbuddy/bge-m3` / `bge-m3` / 空 → `bge-m3`；
//      其它名字原样传上游，由 sendEmbeddings 的 11351 分诊回 400 + 「实测可用：bge-m3」。
//   2. `outputDimensionality`：上游 bge-m3 固定 1024 维、无降维参数——给了且不等于
//      实际维度回 400（不静默返回被忽略的维度）；`taskType` / `title` 忽略（上游无对应参数）。
//   3. 响应形状：single `{ embedding: { values } }`；batch `{ embeddings: [{ values }...] }`。
//
// 运行：node --test test/unit/google-embed-content.test.js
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

// ---------- 1. 纯函数 ----------
const { normalizeEmbedModel, parseGoogleEmbedRequest, openAIEmbedToGoogle } = require('../../src/google');

test('normalizeEmbedModel：去 models/ 与 workbuddy/ 前缀，空回 bge-m3', () => {
  assert.strictEqual(normalizeEmbedModel('bge-m3'), 'bge-m3');
  assert.strictEqual(normalizeEmbedModel('models/bge-m3'), 'bge-m3');
  assert.strictEqual(normalizeEmbedModel('workbuddy/bge-m3'), 'bge-m3');
  assert.strictEqual(normalizeEmbedModel('models/workbuddy/bge-m3'), 'bge-m3');
  assert.strictEqual(normalizeEmbedModel('  bge-m3  '), 'bge-m3');
  assert.strictEqual(normalizeEmbedModel(''), 'bge-m3');
  assert.strictEqual(normalizeEmbedModel(null), 'bge-m3');
  assert.strictEqual(normalizeEmbedModel('text-embedding-004'), 'text-embedding-004');
});

test('parseGoogleEmbedRequest：单条 content → parts 文本用换行连接', () => {
  const r = parseGoogleEmbedRequest({ content: { parts: [{ text: '甲' }, { text: '乙' }] } }, 'bge-m3', false);
  assert.deepStrictEqual(r, { model: 'bge-m3', inputs: ['甲\n乙'], outputDimensionality: null });
});

test('parseGoogleEmbedRequest：缺 content / 无非空 text → error', () => {
  assert.ok(parseGoogleEmbedRequest({}, 'bge-m3', false).error);
  assert.ok(parseGoogleEmbedRequest({ content: { parts: [{ inlineData: { data: 'x' } }] } }, 'bge-m3', false).error);
  assert.ok(parseGoogleEmbedRequest({ content: { parts: [{ text: '   ' }] } }, 'bge-m3', false).error);
});

test('parseGoogleEmbedRequest：路径模型与 body 模型都归一化；路径优先', () => {
  const r = parseGoogleEmbedRequest({ content: { parts: [{ text: 'a' }] }, model: 'models/workbuddy/bge-m3' },
    'models/bge-m3', false);
  assert.strictEqual(r.model, 'bge-m3');
  const r2 = parseGoogleEmbedRequest({ content: { parts: [{ text: 'a' }] }, model: 'models/other' }, '', false);
  assert.strictEqual(r2.model, 'other');
});

test('parseGoogleEmbedRequest：outputDimensionality 非法（0 / 负数 / 小数 / 字符串）→ error', () => {
  for (const d of [0, -1, 1.5, '1024', null]) {
    const body = { content: { parts: [{ text: 'a' }] } };
    if (d !== null) body.outputDimensionality = d;
    const r = parseGoogleEmbedRequest(body, 'bge-m3', false);
    if (d === null) assert.ok(!r.error, '未给维度不算错');
    else assert.ok(r.error, `dim=${JSON.stringify(d)} 应报错`);
  }
});

test('parseGoogleEmbedRequest：batch 多条 → 合成 input 数组；空 / 混合模型 / 维度不一致 → error', () => {
  const ok = parseGoogleEmbedRequest({
    requests: [
      { model: 'models/bge-m3', content: { parts: [{ text: 'a' }] } },
      { model: 'models/bge-m3', content: { parts: [{ text: 'b' }] }, outputDimensionality: 1024 },
    ],
  }, 'bge-m3', true);
  assert.deepStrictEqual(ok, { model: 'bge-m3', inputs: ['a', 'b'], outputDimensionality: 1024 });

  assert.ok(parseGoogleEmbedRequest({ requests: [] }, 'bge-m3', true).error);
  assert.ok(parseGoogleEmbedRequest({}, 'bge-m3', true).error);
  assert.ok(parseGoogleEmbedRequest({
    requests: [
      { model: 'models/bge-m3', content: { parts: [{ text: 'a' }] } },
      { model: 'models/other', content: { parts: [{ text: 'b' }] } },
    ],
  }, 'bge-m3', true).error, '混合模型 400');
  assert.ok(parseGoogleEmbedRequest({
    requests: [
      { content: { parts: [{ text: 'a' }] }, outputDimensionality: 1024 },
      { content: { parts: [{ text: 'b' }] }, outputDimensionality: 512 },
    ],
  }, 'bge-m3', true).error, '维度不一致 400');
  assert.ok(parseGoogleEmbedRequest({
    requests: [{ content: { parts: [{ text: '' }] } }],
  }, 'bge-m3', true).error, '某条没 text 400');
});

test('openAIEmbedToGoogle：single → {embedding:{values}}；batch → {embeddings:[{values}]}', () => {
  const data = { data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3, 0.4] }], model: 'bge-m3' };
  assert.deepStrictEqual(openAIEmbedToGoogle(data, { batch: false }),
    { response: { embedding: { values: [0.1, 0.2] } } });
  assert.deepStrictEqual(openAIEmbedToGoogle(data, { batch: true }),
    { response: { embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }] } });
});

test('openAIEmbedToGoogle：维度不符 / 缺 embedding → error（不静默给错维度）', () => {
  const data = { data: [{ embedding: [0.1, 0.2] }], model: 'bge-m3' };
  const bad = openAIEmbedToGoogle(data, { batch: false, outputDimensionality: 1024 });
  assert.ok(bad.error && /1024/.test(bad.error));
  assert.ok(openAIEmbedToGoogle(data, { batch: false, outputDimensionality: 2 }).response);
  assert.ok(openAIEmbedToGoogle({ data: [{}] }, { batch: false }).error);
  assert.ok(openAIEmbedToGoogle({}, { batch: false }).error);
});

// ---------- 2. HTTP（临时网关，零上游：校验错误在调上游前返回） ----------
const TMP = tmpDir('dumate-google-embed');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const KEY = 'google-embed-test-key';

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
    mkKey(11, 'gemb-wb-bound-0001', { channel: 'workbuddy' }),
    mkKey(12, 'gemb-dumate-bound-0002', { channel: 'dumate' }),
    mkKey(13, 'gemb-allow-bge-0003', { model_allowlist: ['bge-m3'] }),
    mkKey(14, 'gemb-allow-other-0004', { model_allowlist: ['glm-5'] }),
  ],
}, null, 2));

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

let child = null;
let port = 0;

test.before(async () => {
  port = await freePort();
  child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE2API_KEY: KEY,
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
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
  assert.ok(up, '临时网关应在 12s 内就绪');
});

test.after(() => { if (child) child.kill(); });

test('HTTP：校验错误在调上游前返回 400 Google 形状（两条路径一致）', async () => {
  const auth = { Authorization: `Bearer ${KEY}` };
  for (const [pathname, body, hint] of [
    ['/v1beta/models/bge-m3:embedContent', {}, /content/],
    ['/v1beta/models/bge-m3:embedContent', { content: { parts: [{ text: 'a' }] }, outputDimensionality: 0 }, /outputDimensionality/],
    ['/v1beta/models/bge-m3:batchEmbedContents', { requests: [] }, /requests/],
    ['/v1beta/models/bge-m3:batchEmbedContents', { requests: [
      { model: 'models/bge-m3', content: { parts: [{ text: 'a' }] } },
      { model: 'models/other', content: { parts: [{ text: 'b' }] } },
    ] }, /混合模型/],
  ]) {
    const r = await request(port, 'POST', pathname, auth, body);
    assert.strictEqual(r.status, 400, `${pathname} → ${r.status} ${r.text}`);
    assert.ok(r.json && r.json.error && r.json.error.code === 400, `${pathname} 应为 Google 错误形状：${r.text}`);
    assert.strictEqual(r.json.error.status, 'INVALID_ARGUMENT');
    assert.ok(hint.test(r.json.error.message), `${pathname} message 应含 ${hint}，实际：${r.json.error.message}`);
  }
});

test('HTTP：坏 JSON / 坏百分号编码 → 400 Google 形状；无 Key → 401', async () => {
  const auth = { Authorization: `Bearer ${KEY}` };
  const badJson = await request(port, 'POST', '/v1beta/models/bge-m3:embedContent', auth, '{not json');
  assert.strictEqual(badJson.status, 400, badJson.text);
  assert.strictEqual(badJson.json.error.status, 'INVALID_ARGUMENT');

  const badEnc = await request(port, 'POST', '/v1beta/models/%E0%A4%A:embedContent', auth, {});
  assert.strictEqual(badEnc.status, 400, badEnc.text);
  assert.ok(badEnc.json && badEnc.json.error && badEnc.json.error.code === 400, '坏编码 400 Google 形状');

  const noKey = await request(port, 'POST', '/v1beta/models/bge-m3:embedContent', {}, {});
  assert.strictEqual(noKey.status, 401, noKey.text);
});

test('HTTP：通道归属 workbuddy 先于 body.model resolve（绑定通道的 Key 不误杀）', async () => {
  const body = {}; // 校验错误 → 400 说明已进入 handler；403 说明被鉴权段误杀
  const wb = await request(port, 'POST', '/v1beta/models/bge-m3:embedContent',
    { Authorization: 'Bearer gemb-wb-bound-0001' }, body);
  assert.strictEqual(wb.status, 400, `workbuddy 绑定 key 应进入 handler（400），实际 ${wb.status} ${wb.text}`);

  const dm = await request(port, 'POST', '/v1beta/models/bge-m3:embedContent',
    { Authorization: 'Bearer gemb-dumate-bound-0002' }, body);
  assert.strictEqual(dm.status, 403, `dumate 绑定 key 应 403，实际 ${dm.status} ${dm.text}`);

  const allow = await request(port, 'POST', '/v1beta/models/bge-m3:embedContent',
    { Authorization: 'Bearer gemb-allow-bge-0003' }, body);
  assert.strictEqual(allow.status, 400, `allowlist 命中 bge-m3 应进入 handler，实际 ${allow.status} ${allow.text}`);

  const deny = await request(port, 'POST', '/v1beta/models/bge-m3:embedContent',
    { Authorization: 'Bearer gemb-allow-other-0004' }, body);
  assert.strictEqual(deny.status, 403, `allowlist 不含 bge-m3 应 403，实际 ${deny.status} ${deny.text}`);
});

test('HTTP：Google 协议既有路径不受影响（清单 / countTokens 仍 200）', async () => {
  const auth = { Authorization: `Bearer ${KEY}` };
  const list = await request(port, 'GET', '/v1beta/models', auth);
  assert.strictEqual(list.status, 200, list.text);
  // 清单**不**新增 bge-m3（嵌入与对话两套注册表；见计划稿取舍）
  assert.ok(!(list.json.models || []).some((m) => /bge-m3/.test(m.name || '')), '清单不应列 bge-m3');
  const ct = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth,
    { contents: [{ parts: [{ text: 'hello world' }] }] });
  assert.strictEqual(ct.status, 200, ct.text);
});
