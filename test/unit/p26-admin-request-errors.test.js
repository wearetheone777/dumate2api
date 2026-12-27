'use strict';
// test/unit/p26-admin-request-errors.test.js - 管理端「请求错 / 服务错」的分类（P26 条目②）
//
// 改前：src/admin/server.js 的两个 catch 把**任何**异常都收成
//   500 { error: 'internal_error' }
// 于是「我传错了」（非法百分号编码、请求体超限）与「服务炸了」在调用方看来一模一样。
//
// 本批口径（最小改动，只加不加）：
//   - 明确带 status/code 的 RequestError → 原样按 4xx 回 { error: code }；
//   - URIError（decodeURIComponent 的 URI malformed）→ 400 { error: 'invalid_encoding' }；
//   - 请求体超限 → 413 { error: 'body_too_large' }（改前是 500）；
//   - 其余未知异常 → 500 { error: 'internal_error' }（**逐字不变**）。
// 已有 4xx/5xx 的字段形状不动：仍是 { error: <string> }，不新增 message/detail 字段。
const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('stream');

const router = require('../../src/admin/router');

function fakeRes() {
  return {
    headersSent: false, writableEnded: false, destroyed: false, _cors: {},
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
    json() { return JSON.parse(this.body); },
  };
}

// 与 server.js 的接线同形：handle 的 rejection 交给 sendError 分类
async function call(method, p, { body } = {}) {
  const res = fakeRes();
  const req = body === undefined
    ? { method, url: p, headers: {} }
    : Object.assign(Readable.from([Buffer.from(body)]), { method, url: p, headers: {} });
  try {
    await router.handle(req, res, p.split('?')[0]);
  } catch (err) {
    router.sendError(res, err);
  }
  return res;
}

router.register('GET', '/api/admin/t/ok', ({ res }) => router.sendJSON(res, 200, { ok: true }), { public: true });
router.register('GET', '/api/admin/t/uri', () => { decodeURIComponent('%zz'); }, { public: true });
router.register('GET', '/api/admin/t/boom', () => { throw new Error('boom'); }, { public: true });
router.register('GET', '/api/admin/t/param/:x', ({ res, params }) => router.sendJSON(res, 200, { x: params[0] }), { public: true });
router.register('POST', '/api/admin/t/small', ({ res }) => router.sendJSON(res, 200, { ok: true }), { public: true, maxBody: 64 });

test('正常路由不受影响（200 + 原信封）', async () => {
  const res = await call('GET', '/api/admin/t/ok');
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.json(), { ok: true });
});

test('URIError 归因为请求错误：400 invalid_encoding（改前 500）', async () => {
  const res = await call('GET', '/api/admin/t/uri');
  assert.strictEqual(res.status, 400, '非法百分号编码是可归因于请求的错误，实际 ' + res.status);
  assert.deepStrictEqual(res.json(), { error: 'invalid_encoding' });
});

test('未知异常仍是 500 internal_error（服务端错逐字不变）', async () => {
  const res = await call('GET', '/api/admin/t/boom');
  assert.strictEqual(res.status, 500);
  assert.deepStrictEqual(res.json(), { error: 'internal_error' });
});

test('请求体超限 → 413 body_too_large（改前 500）', async () => {
  const res = await call('POST', '/api/admin/t/small', { body: 'x'.repeat(200) });
  assert.strictEqual(res.status, 413, '超限是客户端错，不该报成服务端内部错误，实际 ' + res.status);
  assert.deepStrictEqual(res.json(), { error: 'body_too_large' });
});

test('非法百分号编码的路径参数不再抛 URIError（坏编码原样交给 handler）', async () => {
  for (const raw of ['%zz', '%E0%A4%A', '%']) {
    const res = await call('GET', '/api/admin/t/param/' + raw);
    assert.strictEqual(res.status, 200, raw + ' 不应变成 4xx/5xx');
    assert.strictEqual(res.json().x, raw, '坏编码按原样传给 handler，由 handler 判非法');
  }
});

test('合法路径参数照旧解码（%E4%BD%A0 -> 你）', async () => {
  const res = await call('GET', '/api/admin/t/param/%E4%BD%A0');
  assert.strictEqual(res.json().x, '你');
});

test('错误体形状不变：4xx/5xx 都只有一个 error 字段', async () => {
  const cases = [
    ['GET', '/api/admin/t/uri', undefined],
    ['GET', '/api/admin/t/boom', undefined],
    ['POST', '/api/admin/t/small', 'x'.repeat(200)],
  ];
  for (const [m, p, body] of cases) {
    const res = await call(m, p, body === undefined ? {} : { body });
    assert.deepStrictEqual(Object.keys(res.json()), ['error'], p + ' 的封套形状不能变');
  }
});
