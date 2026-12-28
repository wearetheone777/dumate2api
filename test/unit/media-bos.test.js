// test/unit/media-bos.test.js - 搭子参考图（图生图）BOS 上传模块离线测试（2026-12-29，P42）
//
// 协议依据：搭子 ASR 侧 P1-4 真机闭环（docs/LANDING-2026-12-17.md）平移到图片侧。
// 这里锁住：格式白名单（魔数判定）、体量上限、上传请求形状（签名头/路径/预签名
// URL）与错误面（401/403 如实透传）。上游全部用注入 http 的桩，零真实请求。
const test = require('node:test');
const assert = require('node:assert');
const b = require('../../src/media-bos');

// ---- 测试图片字节（魔数正确即可，内容无意义）----
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(32)]);
const GARBAGE = Buffer.from('这不是图片，只是一段文字'.repeat(4));

const BOS_SESSION = {
  bucket: 'dumate-upload',
  accessKeyId: 'AKTEST',
  secretAccessKey: 'SKTEST',
  sessionToken: 'TOKTEST',
  endpoint: 'bj.bcebos.com',
  sessionUniqId: 'uniq-1',
};

/** 桩 http：按序返回预设响应，并记录收到的请求。 */
function stubHttp(responses) {
  const calls = [];
  const http = async (opts) => {
    calls.push(opts);
    return responses[calls.length - 1];
  };
  return { http, calls };
}

test('detectImageFormat：PNG / JPEG / WEBP 按魔数识别', () => {
  const png = b.detectImageFormat(PNG);
  assert.strictEqual(png.ok, true);
  assert.strictEqual(png.format, 'png');
  assert.strictEqual(png.contentType, 'image/png');
  assert.strictEqual(png.ext, 'png');
  const jpg = b.detectImageFormat(JPEG);
  assert.strictEqual(jpg.ok, true);
  assert.strictEqual(jpg.format, 'jpeg');
  assert.strictEqual(jpg.contentType, 'image/jpeg');
  assert.strictEqual(jpg.ext, 'jpg');
  const webp = b.detectImageFormat(WEBP);
  assert.strictEqual(webp.ok, true);
  assert.strictEqual(webp.format, 'webp');
  assert.strictEqual(webp.ext, 'webp');
});

test('detectImageFormat：非图片魔数 / 长度不足 → ref_bad_format', () => {
  assert.strictEqual(b.detectImageFormat(GARBAGE).code, 'ref_bad_format');
  assert.strictEqual(b.detectImageFormat(Buffer.alloc(8)).code, 'ref_bad_format');
  assert.strictEqual(b.detectImageFormat(null).code, 'ref_bad_format');
});

test('validateReferenceImage：空 / 超限 / 坏格式的稳定 code', () => {
  assert.strictEqual(b.validateReferenceImage(Buffer.alloc(0)).code, 'ref_empty');
  assert.strictEqual(b.validateReferenceImage(null).code, 'ref_empty');
  const big = Buffer.alloc(b.MAX_REF_IMAGE_BYTES + 1);
  const r = b.validateReferenceImage(big);
  assert.strictEqual(r.code, 'ref_too_large');
  assert.match(r.error, /超过上限/);
  assert.strictEqual(b.validateReferenceImage(GARBAGE).code, 'ref_bad_format');
  const ok = b.validateReferenceImage(PNG);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.bytes, PNG.length);
});

test('uploadReferenceImage：sessionToken → BOS PUT（签名头齐全）→ 预签名 URL', async () => {
  const sessResp = {
    status: 200, headers: {},
    body: Buffer.from(JSON.stringify({ code: 0, success: true, result: BOS_SESSION })),
  };
  const putResp = { status: 200, headers: { etag: '"abc123"' }, body: Buffer.alloc(0) };
  const { http, calls } = stubHttp([sessResp, putResp]);

  const r = await b.uploadReferenceImage({
    cookie: 'cookie-x', csrfToken: 'csrf-x', deviceId: 'dev-x',
    image: PNG, http, now: Date.UTC(2026, 11, 29, 8, 0, 0),
  });

  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.bytes, PNG.length);
  assert.strictEqual(r.format, 'png');
  // ① sessionToken 请求：桌面 console 头
  assert.strictEqual(calls[0].method, 'GET');
  assert.match(calls[0].path, /\/api\/dumate\/system\/sessionToken$/);
  assert.strictEqual(calls[0].headers.Cookie, 'cookie-x');
  assert.strictEqual(calls[0].headers['X-Dumate-Client-Type'], 'desktop');
  // ② BOS PUT：路径含 sessionUniqId 前缀 + image-<uuid>.png
  const put = calls[1];
  assert.strictEqual(put.method, 'PUT');
  assert.strictEqual(put.hostname, 'dumate-upload.bj.bcebos.com');
  assert.match(put.path, /^\/uniq-1\/image-[0-9a-f-]+\.png$/);
  assert.strictEqual(put.headers.Host, 'dumate-upload.bj.bcebos.com');
  assert.strictEqual(put.headers['Content-Type'], 'image/png');
  assert.strictEqual(put.headers['Content-Length'], String(PNG.length));
  assert.strictEqual(put.headers['x-bce-date'], '2026-12-29T08:00:00Z');
  assert.strictEqual(put.headers['x-bce-security-token'], 'TOKTEST');
  assert.match(put.headers.Authorization, /^bce-auth-v1\/AKTEST\/2026-12-29T08:00:00Z\/\d+\/content-length;content-type;host;x-bce-date;x-bce-security-token\/[0-9a-f]+$/);
  assert.deepStrictEqual(put.body, PNG);
  // ③ 预签名 URL：/v1/<key> + 三个查询参数（只签 host，P1-4 定案）
  const u = new URL(r.url);
  assert.strictEqual(u.host, 'dumate-upload.bj.bcebos.com');
  assert.strictEqual(u.pathname, '/v1' + put.path);
  assert.ok(u.searchParams.get('x-bce-date'));
  assert.strictEqual(u.searchParams.get('x-bce-security-token'), 'TOKTEST');
  assert.match(u.searchParams.get('authorization'), /^bce-auth-v1\/AKTEST\//);
  assert.ok(r.key.startsWith('uniq-1/image-'));
});

test('uploadReferenceImage：sessionToken 401 → 如实回 401', async () => {
  const { http } = stubHttp([{ status: 401, headers: {}, body: Buffer.from('{"message":"no auth"}') }]);
  const r = await b.uploadReferenceImage({ cookie: 'c', image: PNG, http });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 401);
  assert.match(r.error, /sessionToken 失败/);
});

test('uploadReferenceImage：BOS PUT 403 → 如实回 403 且带错误体', async () => {
  const sessResp = {
    status: 200, headers: {},
    body: Buffer.from(JSON.stringify({ code: 0, success: true, result: BOS_SESSION })),
  };
  const { http } = stubHttp([sessResp, { status: 403, headers: {}, body: Buffer.from('SignatureDoesNotMatch') }]);
  const r = await b.uploadReferenceImage({ cookie: 'c', image: JPEG, http });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 403);
  assert.match(r.error, /BOS 上传失败（HTTP 403）/);
  assert.match(r.error, /SignatureDoesNotMatch/);
});

test('uploadReferenceImage：坏图片在发请求前就被拦下（零出网）', async () => {
  let called = 0;
  const http = async () => { called += 1; return { status: 200, headers: {}, body: Buffer.alloc(0) }; };
  const r = await b.uploadReferenceImage({ cookie: 'c', image: GARBAGE, http });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'ref_bad_format');
  assert.strictEqual(called, 0);
});

test('uploadReferenceImage：缺 cookie → 不出网直接失败', async () => {
  let called = 0;
  const http = async () => { called += 1; return { status: 200, headers: {}, body: Buffer.alloc(0) }; };
  const r = await b.uploadReferenceImage({ image: PNG, http });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /缺少账号 Cookie/);
  assert.strictEqual(called, 0);
});
