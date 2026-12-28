// test/unit/media-ref-route.test.js - 管理端「参考图上传」路由离线测试（2026-12-29，P42）
//
// 走真实路由表（router.mount 挂 media 路由表）+ 真实鉴权（auth.issueToken 铸
// admin 会话），验证：参数校验（400/415/413）在**出网之前**完成、无账号时 503、
// 成功路径的响应形状。BOS 上传与账号选择用桩替换（web-pool 的 pick/getToken 与
// media-bos 的 uploadReferenceImage），零真实请求、零真实 data/ 写入
//（DUMATE_ADMIN_DATA 指向临时目录）。
const { test, before } = require('node:test');
const assert = require('node:assert');
const { Readable } = require('stream');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('dumate-media-ref-route');
process.env.DUMATE_ADMIN_DATA = TMP;

const router = require('../../src/admin/router');
const auth = require('../../src/admin/auth');
const webPool = require('../../src/web-pool');
const mediaBos = require('../../src/media-bos');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const PNG_B64 = PNG.toString('base64');

function fakeRes() {
  return {
    headersSent: false, writableEnded: false, destroyed: false, _cors: {},
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
    json() { return JSON.parse(this.body); },
  };
}

let token = '';
before(() => {
  auth.bootstrapUsers();
  token = auth.issueToken('admin', 'admin');
  router.mount('/api/admin/media', require('../../src/admin/routes/media').routes);
});

async function post(bodyObj) {
  const res = fakeRes();
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(bodyObj))]), {
    method: 'POST',
    url: '/api/admin/media/reference-image',
    headers: { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(token)}`, 'content-type': 'application/json' },
  });
  await router.handle(req, res, '/api/admin/media/reference-image');
  return res;
}

test('缺 image_base64 → 400，且不触碰账号池', async () => {
  const res = await post({});
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(res.json(), { ok: false, error: '缺少 image_base64（PNG / JPEG / WEBP）' });
});

test('mime_type 不在白名单 → 415（先于任何出网）', async () => {
  const res = await post({ image_base64: PNG_B64, mime_type: 'image/gif' });
  assert.strictEqual(res.status, 415);
  assert.strictEqual(res.json().code, 'ref_bad_format');
});

test('坏格式图片 → 415 ref_bad_format（魔数判定，不信任声明）', async () => {
  const res = await post({ image_base64: Buffer.from('这不是图片').toString('base64') });
  assert.strictEqual(res.status, 415);
  assert.strictEqual(res.json().code, 'ref_bad_format');
});

test('超限图片 → 413 ref_too_large', async () => {
  const big = Buffer.alloc(mediaBos.MAX_REF_IMAGE_BYTES + 1);
  const res = await post({ image_base64: big.toString('base64') });
  assert.strictEqual(res.status, 413);
  assert.strictEqual(res.json().code, 'ref_too_large');
});

test('无可用账号 → 503（临时数据目录里没有账号文件）', async () => {
  const res = await post({ image_base64: PNG_B64 });
  assert.strictEqual(res.status, 503);
  assert.match(res.json().error, /没有可用网页账号/);
});

test('成功路径：200 + url/bytes/format（BOS 上传与选号用桩）', async () => {
  const picked = { account: { id: 7, cookie: 'fake-cookie' } };
  const origPick = webPool.pick;
  const origGetToken = webPool.getToken;
  const origUpload = mediaBos.uploadReferenceImage;
  webPool.pick = () => picked;
  webPool.getToken = async () => ({ ok: true, token: 'fake-token' });
  mediaBos.uploadReferenceImage = async () => ({
    ok: true, url: 'https://dumate-upload.bj.bcebos.com/v1/u/image-x.png?a=1',
    bytes: PNG.length, format: 'png',
  });
  try {
    const res = await post({ image_base64: PNG_B64 });
    assert.strictEqual(res.status, 200);
    const j = res.json();
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.url, 'https://dumate-upload.bj.bcebos.com/v1/u/image-x.png?a=1');
    assert.strictEqual(j.bytes, PNG.length);
    assert.strictEqual(j.format, 'png');
  } finally {
    webPool.pick = origPick;
    webPool.getToken = origGetToken;
    mediaBos.uploadReferenceImage = origUpload;
  }
});

test('BOS 上传失败（非 401）→ 502 带上游错误', async () => {
  const origPick = webPool.pick;
  const origGetToken = webPool.getToken;
  const origUpload = mediaBos.uploadReferenceImage;
  webPool.pick = () => ({ account: { id: 7, cookie: 'fake-cookie' } });
  webPool.getToken = async () => ({ ok: true, token: 'fake-token' });
  mediaBos.uploadReferenceImage = async () => ({ ok: false, status: 500, error: 'BOS 上传失败（HTTP 500）：boom' });
  try {
    const res = await post({ image_base64: PNG_B64 });
    assert.strictEqual(res.status, 502);
    assert.match(res.json().error, /BOS 上传失败/);
  } finally {
    webPool.pick = origPick;
    webPool.getToken = origGetToken;
    mediaBos.uploadReferenceImage = origUpload;
  }
});

test('取网关 token 失败 → 401', async () => {
  const origPick = webPool.pick;
  const origGetToken = webPool.getToken;
  webPool.pick = () => ({ account: { id: 7, cookie: 'fake-cookie' } });
  webPool.getToken = async () => ({ ok: false, error: 'token 过期' });
  try {
    const res = await post({ image_base64: PNG_B64 });
    assert.strictEqual(res.status, 401);
    assert.match(res.json().error, /token 过期/);
  } finally {
    webPool.pick = origPick;
    webPool.getToken = origGetToken;
  }
});

test('管理端 /image 把 image_urls 转发给 generateImage（图生图接线）', async () => {
  const media = require('../../src/media');
  const orig = media.generateImage;
  let captured = null;
  media.generateImage = async (o) => { captured = o; return { ok: true, model: 'dumate-image2.2', taskId: 't', data: [{ url: 'https://x/y.png' }] }; };
  try {
    const res = fakeRes();
    const body = { prompt: 'x', image_urls: ['https://dumate-upload.bj.bcebos.com/v1/u/image-x.png?a=1'] };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST', url: '/api/admin/media/image',
      headers: { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(token)}`, 'content-type': 'application/json' },
    });
    await router.handle(req, res, '/api/admin/media/image');
    assert.strictEqual(res.status, 200);
    assert.ok(captured, 'generateImage 应被调用');
    assert.deepStrictEqual(captured.imageUrls, body.image_urls);
  } finally {
    media.generateImage = orig;
  }
});

test('未带会话 → 401 unauthorized（路由层鉴权不动）', async () => {
  const res = fakeRes();
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ image_base64: PNG_B64 }))]), {
    method: 'POST', url: '/api/admin/media/reference-image', headers: {},
  });
  await router.handle(req, res, '/api/admin/media/reference-image');
  assert.strictEqual(res.status, 401);
  assert.deepStrictEqual(res.json(), { error: 'unauthorized' });
});
