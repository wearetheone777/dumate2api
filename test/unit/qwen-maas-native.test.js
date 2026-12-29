// test/unit/qwen-maas-native.test.js - MaaS 链路的原生能力（2026-12-30，P61 ⑦）
//
// 锁四件事（都对着改前的缺口写，先红后绿）：
//   1. 出站组装：`模型@档位` 的档位、reasoning_effort、parallel_tool_calls/
//      stop/seed 等字段**原先被白名单吞掉**；developer 角色要改写成 system；
//      流式要补 `stream_options.include_usage`（否则 token 恒 0）。
//   2. 图像：MaaS 链路此前**没有**走 `vision.assertWithinLimits`，超限会白撞上游。
//   3. 聚合：没有 index 的整包 tool_calls 会被旧实现全部压进 index 0（多工具并成
//      一个）；上游 `id` 被丢。
//   4. 四协议：Google / Anthropic 请求经 maas.send 后，翻译层能拿回
//      functionCall / tool_use 与 thought / thinking。
const { test } = require('node:test');
const assert = require('assert');

const maasPath = require.resolve('../../src/qwenwork/maas');

function withMaas(fn) {
  const prev = process.env.DUMATE_QWENWORK_MAAS;
  process.env.DUMATE_QWENWORK_MAAS = '1';
  delete require.cache[maasPath];
  const maas = require('../../src/qwenwork/maas');
  maas._resetMint();
  return Promise.resolve(fn(maas)).finally(() => {
    maas._resetMint();
    delete require.cache[maasPath];
    if (prev === undefined) delete process.env.DUMATE_QWENWORK_MAAS;
    else process.env.DUMATE_QWENWORK_MAAS = prev;
  });
}

const ACCOUNT = { id: 7, nickname: 'maas-test', accessToken: 'oauth-token' };

/** 假上游：记录请求，按预设帧回流。模拟 MaaS 的 SSE（含 [DONE]）。 */
function fakeStream(frames, out) {
  return async (url, body, headers, onChunk) => {
    if (out) { out.url = url; out.body = JSON.parse(body); out.headers = headers; }
    const text = frames.map((f) => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
    if (onChunk) for (const f of frames) onChunk(typeof f === 'string' ? f : JSON.stringify(f));
    return { status: 200, headers: {}, raw: text };
  };
}

/** 假换票：返回带 session_id 的 201（CN 真机形状） */
function fakeMintOut() {
  return {
    status: 201,
    raw: JSON.stringify({
      access_token: 'mm-token-abc',
      base_url: 'https://api9.qwenwork.cn',
      session_id: 'sid-0001',
      expires_at_ms: Date.now() + 7200000,
      ttl_ms: 7200000,
    }),
  };
}

test('出站组装：档位 / reasoning_effort / 原生工具字段不再被吞', () => withMaas((maas) => {
  const out = maas.buildOutboundPayload({
    model: 'qwen/pro@high',
    messages: [
      { role: 'developer', content: '系统' },
      { role: 'user', content: 'hi' },
    ],
    stream: true,
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    stop: ['END'],
    seed: 42,
    presence_penalty: 0.1,
    frequency_penalty: 0.2,
    temperature: 0.3,
    top_p: 0.9,
    response_format: { type: 'json_object' },
  }, { model: 'pro', effort: 'high' });
  assert.strictEqual(out.model, 'pro');
  assert.strictEqual(out.reasoning_effort, 'high');
  assert.deepStrictEqual(out.messages.map((m) => m.role), ['system', 'user'], 'developer 必须改成 system');
  assert.deepStrictEqual(out.stream_options, { include_usage: true }, '流式必须显式要 usage');
  assert.strictEqual(out.parallel_tool_calls, true);
  assert.deepStrictEqual(out.stop, ['END']);
  assert.strictEqual(out.seed, 42);
  assert.strictEqual(out.presence_penalty, 0.1);
  assert.strictEqual(out.frequency_penalty, 0.2);
  assert.strictEqual(out.temperature, 0.3);
  assert.strictEqual(out.tool_choice, 'auto');
  assert.ok(Array.isArray(out.tools) && out.tools.length === 1);
  assert.deepStrictEqual(out.response_format, { type: 'json_object' });
}));

test('出站组装：没有档位时透传 body 的 reasoning_effort；非流式不注入 stream_options', () => withMaas((maas) => {
  const out = maas.buildOutboundPayload({
    model: 'x', messages: [], stream: false, reasoning_effort: 'low',
  }, { model: 'x', effort: '' });
  assert.strictEqual(out.reasoning_effort, 'low');
  assert.strictEqual(out.stream_options, undefined);
}));

test('图像：各协议图像块归一成 image_url，超限 400 且一个字节都不发', () => withMaas(async (maas) => {
  const msgs = maas.prepareMessages({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        { type: 'inlineData', inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } },
        { type: 'input_image', image_url: 'https://example.com/a.png' },
      ],
    }],
  });
  const parts = msgs[0].content.filter((p) => p.type === 'image_url');
  assert.strictEqual(parts.length, 3, '三种来源都要变成 image_url');
  assert.ok(String(parts[0].image_url.url).startsWith('data:image/png;base64,'));

  let called = 0;
  const deps = {
    post: () => { called++; return fakeMintOut(); },
    postStream: () => { called++; return { status: 200, raw: '' }; },
  };
  await assert.rejects(
    maas.send({
      model: 'qwen3.8-flash',
      messages: [{
        role: 'user',
        content: Array.from({ length: 33 }, () => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } })),
      }],
    }, null, { account: ACCOUNT, deps }),
    (e) => {
      assert.strictEqual(e.statusCode, 400);
      assert.strictEqual(e.code, 'image_limit_exceeded');
      return true;
    },
  );
  assert.strictEqual(called, 0, '超限必须在碰凭证/上游之前拦下');
}));

test('聚合：多工具（含无 index 的整包 message）不并成一个，id/reasoning/usage 保留', () => withMaas((maas) => {
  const payloads = [
    { id: 'chatcmpl-1', choices: [{ index: 0, delta: { reasoning_content: '想一想' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"pa' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }, { index: 1, id: 'call_b', type: 'function', function: { name: 'write', arguments: '{"x":1}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 } },
  ].map((x) => JSON.stringify(x));
  const agg = maas.aggregate(payloads, 'pro');
  assert.strictEqual(agg.id, 'chatcmpl-1');
  assert.strictEqual(agg.choices[0].finish_reason, 'tool_calls');
  assert.strictEqual(agg.choices[0].message.reasoning_content, '想一想');
  const calls = agg.choices[0].message.tool_calls;
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].id, 'call_a');
  assert.strictEqual(calls[0].function.name, 'read');
  assert.strictEqual(calls[0].function.arguments, '{"path":"a"}');
  assert.strictEqual(calls[1].id, 'call_b');
  assert.deepStrictEqual(agg.usage, { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 });

  // 整包 message（上游偶尔在 SSE 里直接回完整 tool_calls，没有 index）
  const whole = maas.aggregate([JSON.stringify({
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        tool_calls: [
          { id: 'a', type: 'function', function: { name: 'f1', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'f2', arguments: '{}' } },
        ],
      },
    }],
  })], 'pro');
  assert.strictEqual(whole.choices[0].message.tool_calls.length, 2, '无 index 的两个调用不能并成一个');
}));

test('MaaS 请求：带桌面会话头（x-session-id / x-mm-client-request-id）、模型去后缀', () => withMaas(async (maas) => {
  const seen = {};
  const res = await maas.send(
    {
      model: 'qwen/pro@high',
      messages: [{ role: 'user', content: '你好' }],
      stream: false,
      max_tokens: 100,
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    },
    null,
    { account: ACCOUNT, reqId: 'req-1', deps: { post: () => fakeMintOut(), postStream: fakeStream([{ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }], seen) } },
  );
  assert.strictEqual(res.choices[0].message.content, 'hi');
  assert.strictEqual(seen.body.model, 'pro');
  assert.strictEqual(seen.body.reasoning_effort, 'high', '@high 必须在 MaaS 链路上生效');
  assert.strictEqual(seen.body.max_tokens, 100);
  assert.ok(Array.isArray(seen.body.tools));
  assert.strictEqual(seen.headers['x-session-id'], 'sid-0001');
  assert.ok(/^[0-9a-f-]{36}$/i.test(seen.headers['x-mm-client-request-id'] || ''), 'turn_id 必须是 uuid');
  assert.strictEqual(seen.headers['x-mm-client-request-source'], 'qwenwork_desktop');
  assert.ok(String(seen.url).endsWith('/v1/chat/completions'));
  assert.strictEqual(seen.headers.Authorization, 'Bearer mm-token-abc');
}));

test('四协议：Google 请求经 MaaS 回来仍是 functionCall + thought', () => withMaas(async (maas) => {
  const google = require('../../src/google');
  const { anthropicToOpenAI, openAIToAnthropic } = require('../../src/anthropic');

  const openaiReq = google.googleToOpenAI({
    model: 'models/qwen3.8-flash',
    contents: [{ role: 'user', parts: [{ text: '查一下天气' }] }],
    tools: [{ functionDeclarations: [{ name: 'get_weather', parameters: { type: 'OBJECT', properties: { city: { type: 'STRING' } } } }] }],
  });
  const frames = [
    { choices: [{ index: 0, delta: { reasoning_content: '需要调工具' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 } },
  ];
  const out = await maas.send(openaiReq, null, {
    account: ACCOUNT,
    reqId: 'req-g',
    deps: { post: () => fakeMintOut(), postStream: fakeStream(frames) },
  });
  const g = google.openAIToGoogle(out, 'qwen3.8-flash');
  const parts = g.candidates[0].content.parts;
  assert.ok(parts.some((p) => p.thought === true && /需要调工具/.test(p.text)), 'thought 透传');
  assert.ok(parts.some((p) => p.functionCall && p.functionCall.name === 'get_weather'), 'functionCall 透传');
  assert.strictEqual(g.usageMetadata.totalTokenCount, 11);

  // Anthropic：thinking + tool_use 两条都要出现
  const anthReq = anthropicToOpenAI({
    model: 'qwen3.8-flash',
    max_tokens: 64,
    messages: [{ role: 'user', content: '查天气' }],
    tools: [{ name: 'get_weather', description: '天气', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
  }, { nativeTools: true });
  const out2 = await maas.send(anthReq, null, {
    account: ACCOUNT,
    reqId: 'req-a',
    deps: { post: () => fakeMintOut(), postStream: fakeStream(frames) },
  });
  const a = openAIToAnthropic(out2, 'qwen3.8-flash');
  assert.ok(a.content.some((b) => b.type === 'thinking'));
  assert.ok(a.content.some((b) => b.type === 'tool_use' && b.name === 'get_weather'));
  assert.strictEqual(a.stop_reason, 'tool_use');
}));

test('每日积分保护命中：MaaS 回落应用链路（不直接 429，主链路可能还有别的号）', async () => {
  const idxPath = require.resolve('../../src/qwenwork/index');
  const savedIdx = require.cache[idxPath];
  let fallback = 0;
  require.cache[idxPath] = { id: idxPath, filename: idxPath, loaded: true, exports: { send: async () => { fallback++; return { fallback: true }; } } };
  const prev = {
    m: process.env.DUMATE_QWENWORK_MAAS,
    p: process.env.DUMATE_QWENWORK_DAILY_PROTECT,
    t: process.env.DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD,
  };
  process.env.DUMATE_QWENWORK_MAAS = '1';
  process.env.DUMATE_QWENWORK_DAILY_PROTECT = '1';
  process.env.DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD = '1';
  delete require.cache[maasPath];
  const maas = require('../../src/qwenwork/maas');
  maas._resetMint();
  let upstream = 0;
  try {
    const r = await maas.send(
      { model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }], stream: false },
      null,
      {
        account: ACCOUNT,
        deps: {
          post: () => { upstream++; return fakeMintOut(); },
          postStream: () => { upstream++; return { status: 200, raw: '' }; },
          protect: { fetchWallets: async () => ({ ok: true, daily: 0, longterm: 500, dailyWindowActive: false }) },
        },
      },
    );
    assert.deepStrictEqual(r, { fallback: true });
    assert.strictEqual(fallback, 1);
    assert.strictEqual(upstream, 0, '被保护时一个上游请求都不该发');
  } finally {
    maas._resetMint();
    delete require.cache[maasPath];
    if (savedIdx) require.cache[idxPath] = savedIdx; else delete require.cache[idxPath];
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('DUMATE_QWENWORK_MAAS', prev.m);
    restore('DUMATE_QWENWORK_DAILY_PROTECT', prev.p);
    restore('DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD', prev.t);
  }
});
