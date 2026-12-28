// test/unit/web-gateway-stream-upstream-body.test.js - 9084 流式请求的**上游请求体**（P41）
//
// 背景（P41 真机复验踩到）：9084（web-gateway.js）的上游调用是整包缓冲的
// `callWithFailover` → `httpsJSON`（只解析 JSON），客户端要的 stream 由
// `translateStreamToAnthropic` / `streamOpenAI` 用**完整结果**改写成 SSE。
// 但请求侧 translator 会把客户端的 `stream:true` 原样带进上游请求体——上游于是
// 回 SSE 文本，`JSON.parse` 失败 → 502 `upstream_invalid_json`。此前 9084 的
// 流式路径没有任何真机断言，这个断裂一直没暴露。
//
// 本文件锁住修法：**上游请求体恒为 stream:false 且不带 stream_options**，
// 而客户端仍然拿到合法的 SSE（Anthropic 事件序列 / OpenAI chat.completion.chunk
// + [DONE]）。全部离线：monkey-patch `pool.callWithFailover`，不发任何真实请求。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('wg-stream-upstream-body');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');

const { handleAnthropicMessages, handleOpenAIChat } = require('../../src/web-gateway');
const pool = require('../../src/web-pool');

function fakeRes() {
  const out = { status: null, body: '', headers: {} };
  return {
    out,
    headersSent: false,
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; this.headersSent = true; },
    end(s) { if (s) out.body += s; this.writableEnded = true; },
    write(s) { out.body += s; },
  };
}

function fakeReq(body) {
  return {
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    _rawBody: JSON.stringify(body),
  };
}

function parseEvents(body) {
  const events = [];
  for (const chunk of String(body || '').split('\n\n')) {
    if (!chunk.trim()) continue;
    let ev = null;
    let data = null;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event: ')) ev = line.slice(7);
      else if (line.startsWith('data: ')) {
        const raw = line.slice(6);
        try { data = JSON.parse(raw); } catch (e) { data = raw; }
      }
    }
    if (ev) events.push({ event: ev, data });
  }
  return events;
}

test('9084 Anthropic 流式：上游体 stream:false、无 stream_options，客户端仍拿到 tool_use SSE', async () => {
  const orig = pool.callWithFailover;
  let captured = null;
  pool.callWithFailover = async (p, method, body) => {
    captured = { p, method, body };
    return {
      ok: true,
      account: null,
      json: {
        id: 'chatcmpl-1',
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
      },
    };
  };
  try {
    const res = fakeRes();
    await handleAnthropicMessages(fakeReq({
      model: 'qwen38-flash',
      max_tokens: 64,
      stream: true,
      tools: [{
        name: 'get_weather',
        description: '查询指定城市的当前天气',
        input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      }],
      messages: [{ role: 'user', content: '北京天气怎么样？' }],
    }), res);

    assert.ok(captured, '应调用上游');
    assert.strictEqual(captured.body.stream, false,
      '上游必须按非流式调用（stream:true 会让 httpsJSON 解析失败 → 502）');
    assert.strictEqual(captured.body.stream_options, undefined,
      'stream_options 不应发给非流式上游');
    assert.strictEqual(res.out.status, 200);
    const events = parseEvents(res.out.body);
    const names = events.map((e) => e.event);
    assert.strictEqual(names[0], 'message_start');
    assert.strictEqual(names[names.length - 1], 'message_stop');
    const tool = events.find((e) => e.event === 'content_block_start'
      && e.data && e.data.content_block && e.data.content_block.type === 'tool_use');
    assert.ok(tool && tool.data.content_block.name === 'get_weather', 'SSE 应含 tool_use 块');
    const delta = events.find((e) => e.event === 'message_delta');
    assert.strictEqual(delta.data.delta.stop_reason, 'tool_use');
  } finally {
    pool.callWithFailover = orig;
  }
});

test('9084 OpenAI 流式：上游体 stream:false、无 stream_options，客户端仍拿到 chunk + [DONE]', async () => {
  const orig = pool.callWithFailover;
  let captured = null;
  pool.callWithFailover = async (p, method, body) => {
    captured = { p, method, body };
    return {
      ok: true,
      account: null,
      json: {
        id: 'chatcmpl-2',
        choices: [{ message: { content: '收到' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
      },
    };
  };
  try {
    const res = fakeRes();
    await handleOpenAIChat(fakeReq({
      model: 'qwen38-flash',
      messages: [{ role: 'user', content: '只回复两个字：收到' }],
      max_tokens: 16,
      stream: true,
    }), res);

    assert.ok(captured, '应调用上游');
    assert.strictEqual(captured.body.stream, false,
      '上游必须按非流式调用（stream:true 会让 httpsJSON 解析失败 → 502）');
    assert.strictEqual(captured.body.stream_options, undefined,
      'stream_options 不应发给非流式上游');
    assert.strictEqual(res.out.status, 200);
    assert.match(res.out.body, /"object":"chat\.completion\.chunk"/);
    assert.match(res.out.body, /data: \[DONE\]/);
  } finally {
    pool.callWithFailover = orig;
  }
});
