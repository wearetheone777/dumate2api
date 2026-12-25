'use strict';
// test/unit/p16-upstream-envelope-parity.test.js - 9080 / 9084 上游失败封套一致性（P16 条目②）
//
// 两端口的上游失败出口必须只走一份封套实现（src/protocol-error.js）：
//   - 同一类失败（429 / 5xx / 502 解析失败）在三协议下的 code / type / status 必须一致；
//   - 9080 不得再手写 OpenAI 形状的「Upstream parse error」（9084 同场景是 upstream_error）；
//   - Google 路径的 502 不得回 INTERNAL（Gemini SDK 把它当不可重试，而 HTML 拦截页是暂时性的）。
//
// 分两部分：纯函数矩阵（真调 upstreamErrorBody）+ 源码守卫（防手写体回流）。全程离线。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const pe = require('../../src/protocol-error');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const reqFor = (url, headers) => ({ url, headers: headers || {} });
const ANTH = () => reqFor('/v1/messages', { 'anthropic-version': '2023-06-01' });
const GOOGLE = () => reqFor('/v1beta/models/m:generateContent');
const OAI = () => reqFor('/v1/chat/completions');

// [status, 期望的 anthropic error.type, 期望的稳定 code（anthropic/openai）, 期望的 google status]
const CASES = [
  [429, 'rate_limit_error', 'rate_limit_exceeded', 'RESOURCE_EXHAUSTED'],
  [500, 'api_error', 'upstream_error', 'UNAVAILABLE'],
  [502, 'api_error', 'upstream_error', 'UNAVAILABLE'],
  [503, 'api_error', 'upstream_error', 'UNAVAILABLE'],
  [504, 'api_error', 'upstream_error', 'UNAVAILABLE'],
];

test('upstreamErrorBody：三协议 × 五种上游失败状态，形状与 code 一致', () => {
  for (const [status, anthType, code, googleStatus] of CASES) {
    const anth = pe.upstreamErrorBody(ANTH(), '/v1/messages', status, 'upstream failed');
    assert.strictEqual(anth.status, status, `anthropic ${status} 状态码`);
    assert.deepStrictEqual(Object.keys(anth.body).sort(), ['error', 'type'], `anthropic ${status} 顶层键`);
    assert.strictEqual(anth.body.type, 'error');
    assert.strictEqual(anth.body.error.type, anthType, `anthropic ${status} error.type`);
    assert.strictEqual(anth.body.error.code, code, `anthropic ${status} 稳定 code`);
    assert.strictEqual(anth.body.error.message, 'upstream failed');

    const google = pe.upstreamErrorBody(GOOGLE(), '/v1beta/models/m:generateContent', status, 'upstream failed');
    assert.strictEqual(google.status, status, `google ${status} 状态码`);
    assert.deepStrictEqual(Object.keys(google.body), ['error'], 'Google 顶层只有 error');
    assert.deepStrictEqual(Object.keys(google.body.error).sort(), ['code', 'message', 'status'], `google ${status} 键集合`);
    assert.strictEqual(google.body.error.code, status, `google ${status} code 必须是数字`);
    assert.strictEqual(google.body.error.status, googleStatus, `google ${status} status`);

    const oai = pe.upstreamErrorBody(OAI(), '/v1/chat/completions', status, 'upstream failed');
    assert.strictEqual(oai.status, status, `openai ${status} 状态码`);
    assert.strictEqual(oai.body.error.type, status === 429 ? 'rate_limit_error' : 'api_error');
    assert.strictEqual(oai.body.error.code, code, `openai ${status} 稳定 code`);
  }
});

test('retryAfterHeaders：只有一个实现，非法/零值不输出头', () => {
  assert.deepStrictEqual(pe.retryAfterHeaders(2500), { 'Retry-After': '3' });
  assert.deepStrictEqual(pe.retryAfterHeaders(1), { 'Retry-After': '1' });
  assert.strictEqual(pe.retryAfterHeaders(0), null);
  assert.strictEqual(pe.retryAfterHeaders(-5), null);
  assert.strictEqual(pe.retryAfterHeaders('abc'), null);
  assert.strictEqual(pe.retryAfterHeaders(undefined), null);
});

test('源码守卫：9080 不得再手写上游解析失败的 OpenAI 形状 / INTERNAL', () => {
  const src = read('src/server.js');
  assert.strictEqual((src.match(/Upstream parse error/g) || []).length, 0,
    'server.js 仍有手写的 Upstream parse error 分支（应改调 upstreamErrorBody，与 9084 同文案）');
  assert.strictEqual((src.match(/status:\s*'INTERNAL'/g) || []).length, 0,
    'server.js 仍把 Google 502 写成 INTERNAL（应为 UNAVAILABLE，可重试）');
  assert.ok((src.match(/upstreamErrorBody\(/g) || []).length >= 5,
    '上游失败出口应全部收口到 upstreamErrorBody（期望 ≥ 5 处：responses/anth/google 失败 + 三处解析失败）');
  assert.match(src, /function respondDirectError[\s\S]{0,2000}?directErrorResponse\(/,
    'respondDirectError 必须走 directErrorResponse（三协议封套唯一入口）');
});

test('源码守卫：9084 的上游失败出口仍走同一份 upstreamErrorBody/retryAfterHeaders', () => {
  const src = read('src/web-gateway.js');
  assert.ok((src.match(/upstreamErrorBody\(/g) || []).length >= 3,
    '9084 三协议的失败出口应走 upstreamErrorBody');
  assert.ok((src.match(/retryAfterHeaders\(/g) || []).length >= 4,
    '9084 的失败出口应统一用 retryAfterHeaders');
  assert.strictEqual((src.match(/Upstream parse error/g) || []).length, 0, '9084 不得手写解析失败体');
});
