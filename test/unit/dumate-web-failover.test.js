// test/unit/dumate-web-failover.test.js - issue #26 回归
//
// www.dumate.cn 自 2026-12-11 起对 quota_overview 回 HTTP 200 + content-length:0，
// 同一 Cookie 换 dumate.baidu.com 拿到完整 JSON。旧判据把空 200 当成功
// （ok:true 但字段全 null），积分明细页因此显示「N/N 取到数据、余额 0」。
// 这里用纯函数钉住两个判据：空 GET 200 判失败 + 值得换域；POST/业务错误不换。
const { test } = require('node:test');
const assert = require('node:assert');
const web = require('../../src/dumate-web');

test('GET 200 空 body 判失败且标 empty（不再冒充成功/余额 0）', () => {
  const r = web.normalizeResult(200, '', 'GET');
  assert.equal(r.ok, false);
  assert.equal(r.empty, true);
  assert.equal(r.status, 200);
  assert.match(r.error, /空响应/);
});

test('GET 204 空 body 是合法无内容，不触发故障判据', () => {
  const r = web.normalizeResult(204, '', 'GET');
  assert.equal(r.ok, true);
  assert.equal(r.empty, true);
  assert.equal(web.shouldFailover(r, 'GET'), false);
});

test('GET 200 正常 JSON 仍成功，不换域', () => {
  const r = web.normalizeResult(200, '{"code":0,"result":{"totalPoints":"100"}}', 'GET');
  assert.equal(r.ok, true);
  assert.equal(r.data.result.totalPoints, '100');
  assert.equal(web.shouldFailover(r, 'GET'), false);
});

test('GET 空 200 触发换域重试', () => {
  assert.equal(web.shouldFailover(web.normalizeResult(200, '', 'GET'), 'GET'), true);
});

test('POST 空 200 保持原判据、不重放副作用动作', () => {
  const r = web.normalizeResult(200, '', 'POST');
  assert.equal(r.ok, true, 'POST 空 body 不按异常处理（签到/抽奖动作语义不变）');
  assert.equal(web.shouldFailover(r, 'POST'), false);
});

test('裸 403 仍触发换域（issue #19 判据不回归）', () => {
  const r = web.normalizeResult(403, '{"error":"forbidden"}', 'GET');
  assert.equal(web.shouldFailover(r, 'GET'), true);
});

test('业务 403 / 401 / 5xx 不换域', () => {
  assert.equal(web.shouldFailover(web.normalizeResult(403, '{"code":1002,"message":"nope"}', 'GET'), 'GET'), false);
  assert.equal(web.shouldFailover(web.normalizeResult(401, '{"code":10001}', 'GET'), 'GET'), false);
  assert.equal(web.shouldFailover(web.normalizeResult(502, '{"code":0}', 'GET'), 'GET'), false);
});

test('登录态失效仍被识别（空 200 换域后的过期判定不受影响）', () => {
  const r = web.normalizeResult(401, '{"code":10001}', 'GET');
  assert.equal(r.expired, true);
  assert.equal(r.ok, false);
});
