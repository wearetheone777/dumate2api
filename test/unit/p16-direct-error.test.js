'use strict';
// test/unit/p16-direct-error.test.js - 直连通道错误封套（P16 条目①）与已发头安全收尾（条目③）
//
// 锁两件事：
//   1. `respondDirectError` 的封套选择必须跟着请求协议走（Anthropic / Google / OpenAI），
//      且带与其它上游失败出口同一份稳定 code 与 Retry-After；
//   2. `safeSendErrorJSON` 在 `headersSent` 后**不得再 writeHead**——旧代码在这里抛
//      ERR_HTTP_HEADERS_SENT（dispatchDirect 的注释误以为 sendJSON 会吞）。
//
// 全程离线：只调纯函数，不起网关、无网络。
const test = require('node:test');
const assert = require('node:assert');
const dere = require('../../src/direct-error');

function reqFor(url, headers) {
  return { url, headers: headers || {} };
}

const ANTH = () => reqFor('/v1/messages', { 'anthropic-version': '2023-06-01' });
const GOOGLE = () => reqFor('/v1beta/models/model-x:generateContent');
const OAI = () => reqFor('/v1/chat/completions');

test('429：Anthropic / Google / OpenAI 各自封套 + 稳定 code + Retry-After', () => {
  const anth = dere.directErrorResponse(ANTH(), 429, 'upstream rate limited', 2500);
  assert.strictEqual(anth.status, 429);
  assert.deepStrictEqual(Object.keys(anth.body).sort(), ['error', 'type'], 'Anthropic 顶层键');
  assert.strictEqual(anth.body.type, 'error');
  assert.deepStrictEqual(Object.keys(anth.body.error).sort(), ['code', 'message', 'type'], 'Anthropic error 键集合');
  assert.strictEqual(anth.body.error.type, 'rate_limit_error');
  assert.strictEqual(anth.body.error.code, 'rate_limit_exceeded');
  assert.strictEqual(anth.body.error.message, 'upstream rate limited');
  assert.strictEqual(anth.headers['Retry-After'], '3');

  const google = dere.directErrorResponse(GOOGLE(), 429, 'upstream rate limited', 2500);
  assert.strictEqual(google.status, 429);
  assert.deepStrictEqual(Object.keys(google.body), ['error'], 'Google 顶层只有 error');
  assert.deepStrictEqual(Object.keys(google.body.error).sort(), ['code', 'message', 'status'], 'Google error 键集合');
  assert.strictEqual(google.body.error.code, 429, 'Google code 必须是数字');
  assert.strictEqual(google.body.error.status, 'RESOURCE_EXHAUSTED');
  assert.strictEqual(google.body.error.message, 'upstream rate limited');
  assert.strictEqual(google.headers['Retry-After'], '3');

  const oai = dere.directErrorResponse(OAI(), 429, 'upstream rate limited', 2500);
  assert.deepStrictEqual(oai.body, {
    error: { message: 'upstream rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  });
  assert.strictEqual(oai.headers['Retry-After'], '3');
});

test('502：三协议形状与稳定 code（非 429 不带 Retry-After）', () => {
  const anth = dere.directErrorResponse(ANTH(), 502, 'boom');
  assert.strictEqual(anth.status, 502);
  assert.strictEqual(anth.body.type, 'error');
  assert.strictEqual(anth.body.error.type, 'api_error');
  assert.strictEqual(anth.body.error.code, 'upstream_error');
  assert.strictEqual(anth.headers, null, '没有 retryAfterMs 时不得编造 Retry-After');

  const google = dere.directErrorResponse(GOOGLE(), 502, 'boom');
  assert.strictEqual(google.body.error.code, 502);
  assert.strictEqual(google.body.error.status, 'UNAVAILABLE');

  const oai = dere.directErrorResponse(OAI(), 502, 'boom');
  assert.strictEqual(oai.body.error.code, 'upstream_error');
  assert.strictEqual(oai.body.error.type, 'api_error');
});

test('未发头：正常交给 sendJSON，并透传 Retry-After', () => {
  const calls = [];
  const res = { headersSent: false, writableEnded: false };
  const out = { status: 429, body: { error: { message: 'x' } }, headers: { 'Retry-After': '2' } };
  const ret = dere.safeSendErrorJSON(res, out, (r, s, b, h) => { calls.push({ s, b, h }); return 'sent'; });
  assert.strictEqual(ret, 'sent');
  assert.deepStrictEqual(calls, [{ s: 429, b: out.body, h: { 'Retry-After': '2' } }]);
});

test('已发头：不再 writeHead，不抛错，但必须把响应收尾（条目③回归）', () => {
  let ended = 0;
  const res = {
    headersSent: true,
    writableEnded: false,
    end() { ended += 1; },
    destroy() { /* noop */ },
  };
  let called = false;
  const sendJSON = () => {
    called = true;
    const e = new Error('Cannot set headers after they are sent to the client');
    e.code = 'ERR_HTTP_HEADERS_SENT';
    throw e;
  };
  assert.doesNotThrow(() => dere.safeSendErrorJSON(res, { status: 502, body: {}, headers: null }, sendJSON));
  assert.strictEqual(called, false, '已发头不能再调 sendJSON（旧代码在这里抛 ERR_HTTP_HEADERS_SENT）');
  assert.strictEqual(ended, 1, '必须 end() 收尾，否则客户端挂在半开连接上');
});

test('已结束的响应：既不 writeHead 也不重复 end', () => {
  let ended = 0;
  const res = { headersSent: true, writableEnded: true, end() { ended += 1; } };
  assert.doesNotThrow(() => dere.safeSendErrorJSON(res, { status: 502, body: {}, headers: null }, () => { throw new Error('不应到达'); }));
  assert.strictEqual(ended, 0);
});
