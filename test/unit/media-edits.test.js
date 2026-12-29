// test/unit/media-edits.test.js - OpenAI /v1/images/edits（multipart 参考图生图）离线测试（2026-12-29，P46）
//
// 三层：
//   1. 纯函数：multipart 解析（单图/多图/坏 content-type/缺 boundary）、
//      buildEditRequest（dataURL 生成、缺 image/prompt 400、mask 400、坏格式 400、
//      超限 413、模型通道分流 400）；
//   2. 端点处理函数（桩 media.generateImage）：入参正确（imageUrls 是 dataURL）、
//      响应形态、上游错误透传；
//   3. HTTP 级（临时网关子进程 + 临时数据目录）：鉴权 401、非 multipart 400、
//      缺 prompt 400、不支持通道 400、请求体超限 413。零真实上游、真实 data/ 零写入。
//
// 运行：node --test test/unit/media-edits.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const edits = require('../../src/media-edits');
const media = require('../../src/media');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const GARBAGE = Buffer.from('这不是一张图片，长度够过 12 字节门槛但魔数不对');

const BOUNDARY = '----dumate-p46-test';
function buildMultipart(parts, boundary = BOUNDARY) {
  const chunks = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    let disp = `Content-Disposition: form-data; name="${p.name}"`;
    if (p.filename != null) disp += `; filename="${p.filename}"`;
    chunks.push(Buffer.from(disp + '\r\n'));
    if (p.contentType) chunks.push(Buffer.from(`Content-Type: ${p.contentType}\r\n`));
    chunks.push(Buffer.from('\r\n'));
    chunks.push(Buffer.isBuffer(p.value) ? p.value : Buffer.from(String(p.value)));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

// ---------- 1. 纯函数：multipart 解析 ----------
test('parseMultipartImages：单图 + 文本字段', () => {
  const { body, contentType } = buildMultipart([
    { name: 'prompt', value: '把背景换成海边' },
    { name: 'model', value: 'dumate-image2.2' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
  ]);
  const p = edits.parseMultipartImages(body, contentType);
  assert.strictEqual(p.fields.prompt, '把背景换成海边');
  assert.strictEqual(p.fields.model, 'dumate-image2.2');
  assert.strictEqual(p.files.length, 1);
  assert.strictEqual(p.files[0].field, 'image');
  assert.strictEqual(p.files[0].filename, 'a.png');
  assert.strictEqual(p.files[0].contentType, 'image/png');
  assert.ok(p.files[0].bytes.equals(PNG), '文件字节必须逐字节保真');
});

test('parseMultipartImages：多图（image 重复 + image[] 归一）', () => {
  const { body, contentType } = buildMultipart([
    { name: 'prompt', value: 'x' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
    { name: 'image[]', filename: 'b.jpg', contentType: 'image/jpeg', value: JPEG },
  ]);
  const p = edits.parseMultipartImages(body, contentType);
  assert.strictEqual(p.files.length, 2);
  assert.strictEqual(p.files[0].field, 'image');
  assert.strictEqual(p.files[1].field, 'image', 'image[] 归一成 image');
  assert.ok(p.files[1].bytes.equals(JPEG));
});

test('parseMultipartImages：非 multipart content-type → 400 not_multipart', () => {
  assert.throws(() => edits.parseMultipartImages(Buffer.from('{}'), 'application/json'), (e) => {
    assert.strictEqual(e.statusCode, 400);
    assert.strictEqual(e.code, 'not_multipart');
    return true;
  });
});

test('parseMultipartImages：multipart 但缺 boundary → 400 missing_boundary', () => {
  assert.throws(() => edits.parseMultipartImages(Buffer.from('x'), 'multipart/form-data'), (e) => {
    assert.strictEqual(e.statusCode, 400);
    assert.strictEqual(e.code, 'missing_boundary');
    return true;
  });
});

test('parseMultipartImages：空请求体 → 400', () => {
  assert.throws(() => edits.parseMultipartImages(Buffer.alloc(0), 'multipart/form-data; boundary=x'), /请求体为空/);
});

// ---------- 2. 纯函数：buildEditRequest ----------
function parsedOf(parts) {
  const { body, contentType } = buildMultipart(parts);
  return edits.parseMultipartImages(body, contentType);
}

test('buildEditRequest：单图 → imageUrls 是 dataURL（按魔数定 content-type）', () => {
  const r = edits.buildEditRequest(parsedOf([
    { name: 'prompt', value: '海边' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
  ]));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.args.prompt, '海边');
  assert.strictEqual(r.args.model, media.DEFAULT_IMAGE_MODEL);
  assert.strictEqual(r.args.imageUrls.length, 1);
  assert.strictEqual(r.args.imageUrls[0], `data:image/png;base64,${PNG.toString('base64')}`);
});

test('buildEditRequest：多图 → 多张 dataURL，顺序保持', () => {
  const r = edits.buildEditRequest(parsedOf([
    { name: 'prompt', value: 'x' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
    { name: 'image', filename: 'b.jpg', contentType: 'image/jpeg', value: JPEG },
  ]));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.args.imageUrls.length, 2);
  assert.ok(r.args.imageUrls[0].startsWith('data:image/png;base64,'));
  assert.ok(r.args.imageUrls[1].startsWith('data:image/jpeg;base64,'));
});

test('buildEditRequest：缺 image → 400 image_required', () => {
  const r = edits.buildEditRequest(parsedOf([{ name: 'prompt', value: 'x' }]));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.code, 'image_required');
});

test('buildEditRequest：缺 prompt（有图）→ 400 prompt_required', () => {
  const r = edits.buildEditRequest(parsedOf([
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
  ]));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.code, 'prompt_required');
});

test('buildEditRequest：mask 部件 → 400 mask_not_supported（不静默忽略）', () => {
  const r = edits.buildEditRequest(parsedOf([
    { name: 'prompt', value: 'x' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
    { name: 'mask', filename: 'm.png', contentType: 'image/png', value: PNG },
  ]));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.code, 'mask_not_supported');
});

test('buildEditRequest：坏魔数图 → 400 ref_bad_format（不信声明 content-type）', () => {
  const r = edits.buildEditRequest(parsedOf([
    { name: 'prompt', value: 'x' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: GARBAGE },
  ]));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.code, 'ref_bad_format');
});

test('buildEditRequest：单图超限 → 413 ref_too_large', () => {
  const big = Buffer.concat([PNG, Buffer.alloc(edits.MAX_IMAGE_BYTES)]);
  const r = edits.buildEditRequest({
    fields: { prompt: 'x' },
    files: [{ field: 'image', filename: 'big.png', contentType: 'image/png', bytes: big }],
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 413);
  assert.strictEqual(r.code, 'ref_too_large');
});

test('buildEditRequest：搭子生图模型名归一（dumate/ 前缀、大小写、标准 OpenAI 名）', () => {
  const mk = (model) => edits.buildEditRequest({
    fields: { prompt: 'x', model },
    files: [{ field: 'image', filename: 'a.png', contentType: 'image/png', bytes: PNG }],
  });
  assert.strictEqual(mk('dumate-image2.1').args.model, 'dumate-image2.1');
  assert.strictEqual(mk('dumate/dumate-image1.2').args.model, 'dumate-image1.2');
  assert.strictEqual(mk('DALL-E-2').args.model, media.DEFAULT_IMAGE_MODEL, '标准 OpenAI 名归搭子并回落默认');
  assert.strictEqual(mk('gpt-image-1').args.model, media.DEFAULT_IMAGE_MODEL);
  assert.strictEqual(mk('no-such-model').args.model, media.DEFAULT_IMAGE_MODEL, '无前缀未知名归搭子回落默认');
});

test('buildEditRequest：非搭子通道前缀 → 400 unsupported_channel（不静默回落）', () => {
  const mk = (model) => edits.buildEditRequest({
    fields: { prompt: 'x', model },
    files: [{ field: 'image', filename: 'a.png', contentType: 'image/png', bytes: PNG }],
  });
  const q = mk('qwen/pro');
  assert.strictEqual(q.ok, false);
  assert.strictEqual(q.status, 400);
  assert.strictEqual(q.code, 'unsupported_channel');
  const t = mk('traework/glm-5.2');
  assert.strictEqual(t.code, 'unsupported_channel');
});

test('buildEditRequest：未知通道前缀 → 400 unsupported_model', () => {
  const r = edits.buildEditRequest({
    fields: { prompt: 'x', model: 'qwn/pro' },
    files: [{ field: 'image', filename: 'a.png', contentType: 'image/png', bytes: PNG }],
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.code, 'unsupported_model');
});

// ---------- 3. 端点处理函数（桩 media.generateImage） ----------
function fakeRes() {
  return {
    status: null, body: null, headersSent: false, _cors: {},
    writeHead(status) { this.status = status; this.headersSent = true; },
    end() {},
  };
}

function makeDeps(buf, contentType) {
  const res = fakeRes();
  const logs = [];
  const deps = {
    sendJSON(r, status, body) { r.status = status; r.body = body; },
    sendBodyTooLarge(r) { r.status = 413; r.body = { error: { message: 'Request body too large', type: 'invalid_request_error' } }; },
    logRequest(req, r, startedAt, info, status, usage, extra) { logs.push({ status, extra }); },
    readBodyBuffer: async () => buf,
    maxBodyBytes: 32 * 1024 * 1024,
  };
  const req = { headers: { 'content-type': contentType } };
  return { req, res, deps, logs };
}

test('handleImagesEdits：把 multipart 转 dataURL 喂给 media.generateImage，回 {created,data}', async () => {
  const { body, contentType } = buildMultipart([
    { name: 'prompt', value: '把背景换成海边' },
    { name: 'model', value: 'dumate-image2.2' },
    { name: 'n', value: '1' },
    { name: 'size', value: '1024x1024' },
    { name: 'response_format', value: 'url' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
  ]);
  const { req, res, deps, logs } = makeDeps(body, contentType);
  const orig = media.generateImage;
  let captured = null;
  media.generateImage = async (args) => {
    captured = args;
    return { ok: true, model: 'dumate-image2.2', created: 123, data: [{ url: 'https://x/y.png' }] };
  };
  try {
    await edits.handleImagesEdits(req, res, deps);
  } finally {
    media.generateImage = orig;
  }
  assert.ok(captured, 'media.generateImage 必须被调用');
  assert.strictEqual(captured.prompt, '把背景换成海边');
  assert.strictEqual(captured.model, 'dumate-image2.2');
  assert.deepStrictEqual(captured.imageUrls, [`data:image/png;base64,${PNG.toString('base64')}`]);
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body, { created: 123, data: [{ url: 'https://x/y.png' }] });
  assert.strictEqual(req._logPath, '/v1/images/edits');
  assert.strictEqual(req._channel, 'dumate');
  assert.ok(logs.some((l) => l.status === 200 && l.extra.media === 'image_edit'));
});

test('handleImagesEdits：上游失败 → 透传状态码 + api_error（5xx）', async () => {
  const { body, contentType } = buildMultipart([
    { name: 'prompt', value: 'x' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
  ]);
  const { req, res, deps } = makeDeps(body, contentType);
  const orig = media.generateImage;
  media.generateImage = async () => ({ ok: false, status: 502, error: '上游返回成功但没有图片地址' });
  try {
    await edits.handleImagesEdits(req, res, deps);
  } finally {
    media.generateImage = orig;
  }
  assert.strictEqual(res.status, 502);
  assert.strictEqual(res.body.error.type, 'api_error');
  assert.match(res.body.error.message, /没有图片地址/);
});

test('handleImagesEdits：缺 prompt → 400 且不调用 media.generateImage', async () => {
  const { body, contentType } = buildMultipart([
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
  ]);
  const { req, res, deps } = makeDeps(body, contentType);
  const orig = media.generateImage;
  let called = false;
  media.generateImage = async () => { called = true; return { ok: true }; };
  try {
    await edits.handleImagesEdits(req, res, deps);
  } finally {
    media.generateImage = orig;
  }
  assert.strictEqual(called, false, '参数校验必须先于出网');
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error.code, 'prompt_required');
});

test('handleImagesEdits：非 multipart → 400 invalid_request_error', async () => {
  const buf = Buffer.from('{"prompt":"x"}');
  const { req, res, deps } = makeDeps(buf, 'application/json');
  await edits.handleImagesEdits(req, res, deps);
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error.type, 'invalid_request_error');
  assert.strictEqual(res.body.error.code, 'not_multipart');
});

test('handleImagesEdits：鉴权段预读的多图（req._multipartImages）直接复用，不再读流', async () => {
  const parsed = parsedOf([
    { name: 'prompt', value: 'x' },
    { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
  ]);
  const res = fakeRes();
  let readCalls = 0;
  const deps = {
    sendJSON(r, status, body) { r.status = status; r.body = body; },
    sendBodyTooLarge(r) { r.status = 413; },
    logRequest() {},
    readBodyBuffer: async () => { readCalls += 1; return Buffer.alloc(0); },
    maxBodyBytes: 32 * 1024 * 1024,
  };
  const req = { headers: {}, _multipartImages: parsed };
  const orig = media.generateImage;
  media.generateImage = async () => ({ ok: true, model: 'dumate-image2.2', created: 1, data: [{ url: 'u' }] });
  try {
    await edits.handleImagesEdits(req, res, deps);
  } finally {
    media.generateImage = orig;
  }
  assert.strictEqual(readCalls, 0, '已预读时不应再次读流');
  assert.strictEqual(res.status, 200);
});

// ---------- 4. HTTP 级（临时网关子进程） ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const h = Object.assign({}, headers || {});
    if (body != null) { h['Content-Length'] = Buffer.byteLength(body); }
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
    if (body != null) r.write(body);
    r.end();
  });
}

async function waitUp(port) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if ((await request(port, 'GET', '/health')).status === 200) return true;
  }
  return false;
}

function startMainGateway(data, port, key) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE2API_KEY: key,
      DUMATE_MAX_BODY_MB: '1',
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

test('9080 HTTP：/v1/images/edits 鉴权与参数错误面（临时网关，零真实上游）', async () => {
  const data = path.join(tmpDir('dumate-p46-edits'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'p46-edits-key';
  const port = await freePort();
  const child = startMainGateway(data, port, key);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 12s 内就绪');

    const { body, contentType } = buildMultipart([
      { name: 'prompt', value: 'x' },
      { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
    ]);

    // 1) 无 key → 401
    const noAuth = await request(port, 'POST', '/v1/images/edits', { 'Content-Type': contentType }, body);
    assert.strictEqual(noAuth.status, 401, noAuth.text);

    const auth = { Authorization: `Bearer ${key}` };

    // 2) 非 multipart → 400 not_multipart
    const jsonCt = await request(port, 'POST', '/v1/images/edits',
      Object.assign({ 'Content-Type': 'application/json' }, auth), Buffer.from('{"prompt":"x"}'));
    assert.strictEqual(jsonCt.status, 400, jsonCt.text);
    assert.strictEqual(jsonCt.json.error.code, 'not_multipart');

    // 3) 缺 prompt → 400 prompt_required
    const noPrompt = buildMultipart([
      { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
    ]);
    const np = await request(port, 'POST', '/v1/images/edits',
      Object.assign({ 'Content-Type': noPrompt.contentType }, auth), noPrompt.body);
    assert.strictEqual(np.status, 400, np.text);
    assert.strictEqual(np.json.error.code, 'prompt_required');

    // 4) 非搭子通道前缀 → 400 unsupported_channel（不静默回落）
    const qwen = buildMultipart([
      { name: 'prompt', value: 'x' },
      { name: 'model', value: 'qwen/pro' },
      { name: 'image', filename: 'a.png', contentType: 'image/png', value: PNG },
    ]);
    const q = await request(port, 'POST', '/v1/images/edits',
      Object.assign({ 'Content-Type': qwen.contentType }, auth), qwen.body);
    assert.strictEqual(q.status, 400, q.text);
    assert.strictEqual(q.json.error.code, 'unsupported_channel');

    // 5) 合法 multipart（临时数据目录无网页账号）→ 走到 media.generateImage 但因
    //    无可用账号 502 ——证明鉴权/解析/接线端到端通且不悬挂；零上游。
    const noAcc = await request(port, 'POST', '/v1/images/edits',
      Object.assign({ 'Content-Type': contentType }, auth), body);
    assert.strictEqual(noAcc.status, 502, noAcc.text);
    assert.match(noAcc.json.error.message, /账号/);

    // 6) 请求体超限（DUMATE_MAX_BODY_MB=1）→ 413
    const big = buildMultipart([
      { name: 'prompt', value: 'x' },
      { name: 'image', filename: 'big.png', contentType: 'image/png', value: Buffer.concat([PNG, Buffer.alloc(1.1 * 1024 * 1024)]) },
    ]);
    const tooBig = await request(port, 'POST', '/v1/images/edits',
      Object.assign({ 'Content-Type': big.contentType }, auth), big.body);
    assert.strictEqual(tooBig.status, 413, tooBig.text);
    assert.strictEqual(tooBig.json.error.type, 'invalid_request_error');
  } finally {
    child.kill();
  }
});
