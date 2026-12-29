// test/unit/p59-outbound-options.test.js - 搭子出站请求体两个默认关的可选抬头
// （G9 extra_parameters / G11 自动路由默认关思考，P59，2026-12-30）
//
// 锁的是「默认逐字不变」这条主不变量：
//   ① 未开时 apply 不碰 body（JSON 逐字相等）；
//   ② 开了也只增约定的键/值，其余字段深相等；
//   ③ 只对 needsModelMap（搭子）路径生效，非搭子 route 原样返回；
//   ④ G11 必须在 dumateReasoning.apply 之前跑（否则显式档位已被剥掉、
//      被误判成「客户端没给」）；
//   ⑤ 客户端显式给了档位就不动。
'use strict';
const { test } = require('node:test');
const assert = require('assert');

const extra = require('../../src/dumate-extra-params');
const noThink = require('../../src/dumate-auto-nothink');
const outbound = require('../../src/dumate-outbound-options');
const reasoned = require('../../src/dumate-reasoning');

const DUMATE_ROUTE = { channel: 'dumate', target: { needsModelMap: true } };
const QIANFAN_ROUTE = { channel: 'dumate', target: { needsModelMap: false } };
const QWEN_ROUTE = { channel: 'qwenwork', target: { needsModelMap: false } };

const G9_ON = { DUMATE_DUMATE_EXTRA_PARAMS: '1', DUMATE_DUMATE_REQUEST_SOURCE: 'web', DUMATE_DUMATE_USER_DOMAIN_ID: 'dom-1' };
const G11_ON = { DUMATE_DUMATE_AUTO_NO_THINKING: '1' };
const OFF = {};

function sampleBody(model) {
  return {
    model: model || 'glm-5',
    messages: [{ role: 'user', content: '你好' }],
    max_tokens: 4096,
    temperature: 0.7,
  };
}

// ---------------- G9 · extra_parameters ----------------

test('G9 默认关：body 逐字不变（JSON 相等）', () => {
  const body = sampleBody();
  const before = JSON.stringify(body);
  assert.strictEqual(extra.apply(body, OFF), false);
  assert.strictEqual(JSON.stringify(body), before);
  assert.strictEqual('extra_parameters' in body, false);
});

test('G9 开关打开但两个值都没配：什么都不加（空对象不是抬头）', () => {
  const body = sampleBody();
  const before = JSON.stringify(body);
  assert.strictEqual(extra.apply(body, { DUMATE_DUMATE_EXTRA_PARAMS: '1' }), false);
  assert.strictEqual(JSON.stringify(body), before);
});

test('G9 只配一个值：只写这一个键（缺省不写该键）', () => {
  const body = sampleBody();
  assert.strictEqual(extra.apply(body, { DUMATE_DUMATE_EXTRA_PARAMS: '1', DUMATE_DUMATE_REQUEST_SOURCE: '  web  ' }), true);
  assert.deepStrictEqual(body.extra_parameters, { request_source: 'web' });
});

test('G9 两个值都配：extra_parameters 恰好两个键，值来自配置，顶层只多这一个键', () => {
  const body = sampleBody();
  const topBefore = Object.keys(body).sort();
  assert.strictEqual(extra.apply(body, G9_ON), true);
  assert.deepStrictEqual(body.extra_parameters, { request_source: 'web', user_domain_id: 'dom-1' });
  assert.deepStrictEqual(Object.keys(body).sort(), [...topBefore, 'extra_parameters'].sort());
  // 其余字段深相等
  assert.deepStrictEqual(body.messages, [{ role: 'user', content: '你好' }]);
  assert.strictEqual(body.max_tokens, 4096);
  assert.strictEqual(body.temperature, 0.7);
});

test('G9 客户端自带 extra_parameters：合并、配置值优先、其余键保留', () => {
  const body = sampleBody();
  body.extra_parameters = { request_source: 'client', trace: 't-1' };
  assert.strictEqual(extra.apply(body, G9_ON), true);
  assert.deepStrictEqual(body.extra_parameters, { request_source: 'web', trace: 't-1', user_domain_id: 'dom-1' });
});

test('G9 开关词表：1/on/true/yes 开，0/空/其他关', () => {
  for (const v of ['1', 'on', 'TRUE', ' yes ']) {
    assert.strictEqual(extra.enabled({ DUMATE_DUMATE_EXTRA_PARAMS: v }), true, v);
  }
  for (const v of ['0', 'off', 'false', 'no', '', '  ', undefined, 'enabled']) {
    assert.strictEqual(extra.enabled({ DUMATE_DUMATE_EXTRA_PARAMS: v }), false, String(v));
  }
});

test('G9 非字符串/空白值被忽略；畸形 body 不抛异常', () => {
  const env = { DUMATE_DUMATE_EXTRA_PARAMS: '1', DUMATE_DUMATE_REQUEST_SOURCE: 42, DUMATE_DUMATE_USER_DOMAIN_ID: '   ' };
  const body = sampleBody();
  assert.strictEqual(extra.apply(body, env), false);
  for (const b of [null, undefined, 'invalid JSON', 42, []]) {
    assert.doesNotThrow(() => extra.apply(b, G9_ON));
    assert.strictEqual(extra.apply(b, G9_ON), false);
  }
});

// ---------------- G11 · 自动路由默认关思考 ----------------

test('G11 默认关：body 逐字不变', () => {
  const body = sampleBody('model-text');
  const before = JSON.stringify(body);
  assert.strictEqual(noThink.apply(body, { mappedModel: 'model-text', env: OFF }), false);
  assert.strictEqual(JSON.stringify(body), before);
});

test('G11 开启 + 自动路由 + 无档位：补 thinking disabled + enable_thinking:false（与 none 档同口径）', () => {
  for (const model of ['model-text', 'dm-auto-model/text.L0', 'dm-auto-model/text.L1', 'dm-auto-model/text.L2', 'dm-auto-model/mm.L1']) {
    const body = sampleBody(model);
    assert.strictEqual(noThink.apply(body, { mappedModel: model, env: G11_ON }), true, model);
    assert.deepStrictEqual(body.thinking, { type: 'disabled' }, model);
    assert.strictEqual(body.enable_thinking, false, model);
    assert.strictEqual('reasoning_effort' in body, false, model);
  }
  // 与 dumate-reasoning 的 none 档输出逐字同形
  const a = sampleBody('model-text');
  noThink.apply(a, { mappedModel: 'model-text', env: G11_ON });
  const b = sampleBody('model-text');
  b.reasoning_effort = 'none';
  reasoned.apply(b, { mappedModel: 'model-text' });
  assert.deepStrictEqual(a.thinking, b.thinking);
  assert.strictEqual(a.enable_thinking, b.enable_thinking);
});

test('G11 客户端显式给档位：三个键任一存在就完全不动', () => {
  const cases = [
    { reasoning_effort: 'high' },
    { reasoning_effort: 'none' },
    { thinking: { type: 'enabled' } },
    { enable_thinking: true },
    { enable_thinking: false },
  ];
  for (const extraKeys of cases) {
    const body = Object.assign(sampleBody('model-text'), extraKeys);
    const before = JSON.stringify(body);
    assert.strictEqual(noThink.apply(body, { mappedModel: 'model-text', env: G11_ON }), false, JSON.stringify(extraKeys));
    assert.strictEqual(JSON.stringify(body), before, JSON.stringify(extraKeys));
  }
});

test('G11 指定模型（非自动路由）：不动', () => {
  for (const model of ['glm-5', 'glm-53', 'kimi-k31', 'qwen38-flash', 'deepseek-v4-pro', 'model-artifact-validate']) {
    const body = sampleBody(model);
    const before = JSON.stringify(body);
    assert.strictEqual(noThink.apply(body, { mappedModel: model, env: G11_ON }), false, model);
    assert.strictEqual(JSON.stringify(body), before, model);
  }
  assert.strictEqual(noThink.isAutoRoute('model-text'), true);
  assert.strictEqual(noThink.isAutoRoute('dm-auto-model/text.L0'), true);
  assert.strictEqual(noThink.isAutoRoute('glm-5'), false);
});

test('G11 模型名归一：剥 [1M]、大小写不敏感；mappedModel 缺省取 body.model', () => {
  for (const model of ['MODEL-TEXT[1M]', 'DM-AUTO-MODEL/text.L0[1M]']) {
    const body = sampleBody(model);
    assert.strictEqual(noThink.apply(body, { env: G11_ON }), true, model);
    assert.deepStrictEqual(body.thinking, { type: 'disabled' }, model);
  }
  assert.strictEqual(noThink.apply(null, { env: G11_ON }), false);
  assert.strictEqual(noThink.apply('x', { env: G11_ON }), false);
});

// ---------------- 共享入口 · 只对搭子路径生效 ----------------

test('共享入口：非搭子 route（含 qianfan / 直连通道）两个开关全开也不改 body', () => {
  const env = Object.assign({}, G9_ON, G11_ON);
  for (const route of [QIANFAN_ROUTE, QWEN_ROUTE, null, undefined, {}]) {
    const body = sampleBody('model-text');
    const before = JSON.stringify(body);
    assert.strictEqual(outbound.apply(body, route, env), false, JSON.stringify(route));
    assert.strictEqual(JSON.stringify(body), before, JSON.stringify(route));
  }
});

test('共享入口：搭子 route 同时命中两个开关', () => {
  const env = Object.assign({}, G9_ON, G11_ON);
  const body = sampleBody('model-text');
  assert.strictEqual(outbound.apply(body, DUMATE_ROUTE, env), true);
  assert.deepStrictEqual(body.extra_parameters, { request_source: 'web', user_domain_id: 'dom-1' });
  assert.deepStrictEqual(body.thinking, { type: 'disabled' });
  assert.strictEqual(body.enable_thinking, false);
});

test('调用顺序：先 outbound 后 dumateReasoning —— 显式 medium 不被误判成「没给档位」', () => {
  // 翻译路径（Responses / Anthropic）会剥掉不认识的 reasoning_effort。
  // 若顺序反了，medium 先被剥、G11 再看就是「没给」，于是错误地关思考。
  const env = Object.assign({}, G9_ON, G11_ON);

  const right = sampleBody('model-text');
  right.reasoning_effort = 'medium';
  outbound.apply(right, DUMATE_ROUTE, env);
  reasoned.apply(right, { mappedModel: 'model-text' }); // 翻译路径：stripUnsupported 默认 true
  assert.strictEqual('reasoning_effort' in right, false, 'medium 仍被剥（既有行为）');
  assert.strictEqual('thinking' in right, false, '但不得因此补「关思考」');
  assert.strictEqual('enable_thinking' in right, false);

  const wrong = sampleBody('model-text');
  wrong.reasoning_effort = 'medium';
  reasoned.apply(wrong, { mappedModel: 'model-text' });
  outbound.apply(wrong, DUMATE_ROUTE, env);
  assert.deepStrictEqual(wrong.thinking, { type: 'disabled' }, '反序会错误关思考（此断言证明顺序是硬要求）');
});
