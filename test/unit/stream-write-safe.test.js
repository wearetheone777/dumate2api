// test/unit/stream-write-safe.test.js - 流式响应写入安全守卫（P7-E）
//
// 背景：9084 的 streamOpenAI / translateStreamToAnthropic / handleGoogleGenerate
// 流式分支与 9080 的 google.js translateStreamToGoogle 都直接 res.writeHead/write/end；
// 客户端中途断开（res.writableEnded/destroyed）后上游才返回时可能抛
// ERR_STREAM_WRITE_AFTER_END 一类未捕获异常（CLAUDE.md 踩过的崩溃级坑）。
//
// 口径：新增 src/sse-write.js 的 safeWriteHead / safeWrite / safeEnd——已结束/已销毁
// 跳过、try/catch 吞写失败返回 false；假 res 缺字段视为可写；收尾回调/埋点照常。
//
// 运行：node --test test/unit/stream-write-safe.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { tmpDir } = require('../helpers/tmpdir');

// 数据目录隔离（reqlog 在 require 时按 DUMATE_ADMIN_DATA 定目录）
const TMP = tmpDir('dumate-p7e-stream');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.DUMATE_ADMIN_DATA = DATA;
process.env.DUMATE_POOL_STATE = path.join(DATA, 'pool-state.json');

const sse = require('../../src/sse-write');

// ---------- 1. 纯函数 ----------
test('sse-write：正常 res 透传并返回 true；缺标志位视为可写', () => {
  const calls = [];
  const res = {
    writeHead(code, headers) { calls.push(['head', code, headers && headers['Content-Type']]); },
    write(s) { calls.push(['write', s]); return true; },
    end() { calls.push(['end']); },
  };
  assert.strictEqual(sse.safeWriteHead(res, 200, { 'Content-Type': 'text/event-stream' }), true);
  assert.strictEqual(sse.safeWrite(res, 'data: x\n\n'), true);
  assert.strictEqual(sse.safeEnd(res), true);
  assert.deepStrictEqual(calls, [
    ['head', 200, 'text/event-stream'],
    ['write', 'data: x\n\n'],
    ['end'],
  ]);
});

test('sse-write：已结束 / 已销毁不调用任何写方法，返回 false', () => {
  for (const flags of [{ writableEnded: true }, { destroyed: true }, { writableEnded: true, destroyed: true }]) {
    const res = Object.assign({
      writeHead() { throw new Error('writeHead after end'); },
      write() { throw new Error('write after end'); },
      end() { throw new Error('end after end'); },
    }, flags);
    assert.strictEqual(sse.safeWriteHead(res, 200, {}), false);
    assert.strictEqual(sse.safeWrite(res, 'x'), false);
    assert.strictEqual(sse.safeEnd(res), false);
  }
});

test('sse-write：headersSent 后不再 writeHead（但 write 仍可写）；写抛错被吞返回 false', () => {
  let headCalls = 0;
  let writes = 0;
  const res = {
    headersSent: true,
    writeHead() { headCalls++; },
    write() { writes++; return true; },
    end() { throw new Error('boom'); },
  };
  assert.strictEqual(sse.safeWriteHead(res, 200, {}), false);
  assert.strictEqual(headCalls, 0);
  assert.strictEqual(sse.safeWrite(res, 'x'), true);
  assert.strictEqual(writes, 1);
  assert.strictEqual(sse.safeEnd(res), false);

  const bad = { writeHead() { throw new Error('h'); }, write() { throw new Error('w'); } };
  assert.strictEqual(sse.safeWriteHead(bad, 200, {}), false);
  assert.strictEqual(sse.safeWrite(bad, 'x'), false);
});

// ---------- 2. 9084 三路流式 handler 对已销毁 res 不抛 ----------
function fakeReq(body) {
  return {
    headers: {}, socket: { remoteAddress: '127.0.0.1' },
    _rawBody: JSON.stringify(body),
  };
}

function deadRes() {
  return {
    writableEnded: true,
    destroyed: true,
    headersSent: true,
    _cors: {},
    writeHead() { throw new Error('writeHead after end'); },
    write() { throw new Error('write after end'); },
    end() { throw new Error('end after end'); },
  };
}

test('9084 handleGoogleGenerate：客户端已断开时流式收尾不抛', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  pool.callWithFailover = async () => ({
    ok: true,
    json: {
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    account: null,
  });
  try {
    const { handleGoogleGenerate } = require('../../src/web-gateway');
    const req = fakeReq({ contents: [{ parts: [{ text: 'hi' }] }] });
    await handleGoogleGenerate(req, deadRes(), 'model-text', true);
    assert.ok(true);
  } finally {
    pool.callWithFailover = orig;
  }
});

test('9084 handleAnthropicMessages：客户端已断开时流式翻译不抛', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  pool.callWithFailover = async () => ({
    ok: true,
    json: {
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    account: null,
  });
  try {
    const { handleAnthropicMessages } = require('../../src/web-gateway');
    const req = fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }], stream: true });
    await handleAnthropicMessages(req, deadRes());
    assert.ok(true);
  } finally {
    pool.callWithFailover = orig;
  }
});

test('9084 handleOpenAIChat：客户端已断开时流式转换不抛', async () => {
  const pool = require('../../src/web-pool');
  const orig = pool.callWithFailover;
  pool.callWithFailover = async () => ({
    ok: true,
    json: {
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    account: null,
  });
  try {
    const gw = require('../../src/web-gateway');
    assert.strictEqual(typeof gw.handleOpenAIChat, 'function', 'handleOpenAIChat 应导出供单测');
    const req = fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }], stream: true });
    await gw.handleOpenAIChat(req, deadRes());
    assert.ok(true);
  } finally {
    pool.callWithFailover = orig;
  }
});

// ---------- 3. 9080 Google 翻译器 ----------
test('google.translateStreamToGoogle：已销毁 res 上不抛，onDone 仍收 200 且只调一次', () => {
  const { translateStreamToGoogle } = require('../../src/google');
  const upstream = new EventEmitter();
  const calls = [];
  translateStreamToGoogle(upstream, deadRes(), 'model-text', (usage, status) => calls.push([usage, status]));
  upstream.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n'));
  upstream.emit('end');
  upstream.emit('error', new Error('late error'));
  assert.strictEqual(calls.length, 1, 'onDone 只能调一次');
  assert.strictEqual(calls[0][1], 200);
  assert.strictEqual(calls[0][0].output, 0);
});
