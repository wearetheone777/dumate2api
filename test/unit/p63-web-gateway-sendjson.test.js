// test/unit/p63-web-gateway-sendjson.test.js - 9084 sendJSON 在 headersSent 后必须收尾（P63）
//
// 背景：9084（src/web-gateway.js）的 sendJSON 用 safeWriteHead，头已发时
// safeWriteHead 返回 false，旧代码直接 return —— **响应既不写也不 end**，
// 表现为「连接挂住、请求永不结束」。9080 的同名函数在这种情况下会抛
// ERR_HTTP_HEADERS_SENT（P16-3 因此加了 safeSendErrorJSON，已发头只 end() 收尾）。
//
// 本批按 9080 口径对齐：已发头但未结束时 safeEnd(res) 收尾并留一行日志。
// 断言只看形状（writeHead 是否被调用、end 是否发生、body 是否被写），不锁日志文案。
//
// 运行：node --test test/unit/p63-web-gateway-sendjson.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

// 数据目录隔离（web-gateway 在 require 时把 reqlog 的落盘目录定在 DUMATE_ADMIN_DATA）
const TMP = tmpDir('dumate-p63-sendjson');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.DUMATE_ADMIN_DATA = DATA;
process.env.DUMATE_POOL_STATE = path.join(DATA, 'pool-state.json');
// 非流式 1xx 保活默认关（P38）；显式钉住，避免外部环境把 102 塞进断言
process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = '0';

const pool = require('../../src/web-pool');
const { handleOpenAIChat } = require('../../src/web-gateway');

function okUpstream() {
  return {
    ok: true,
    json: {
      id: 'chatcmpl-p63',
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    account: null,
  };
}

/** 假 res：行为与真实 ServerResponse 同构（headersSent 一旦置位，writeHead 会抛） */
function makeRes(flags = {}) {
  const calls = [];
  const res = Object.assign({
    _cors: {},
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code) {
      calls.push(['head', code]);
      if (this.headersSent) throw new Error('ERR_HTTP_HEADERS_SENT');
      this.headersSent = true;
    },
    write(chunk) {
      calls.push(['write', String(chunk)]);
      return true;
    },
    end(chunk) {
      calls.push(['end', chunk === undefined ? null : String(chunk)]);
      this.writableEnded = true;
    },
  }, flags);
  res.calls = calls;
  return res;
}

function fakeReq(body) {
  return {
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    _rawBody: JSON.stringify(body),
  };
}

function withUpstream(fn) {
  return async () => {
    const orig = pool.callWithFailover;
    pool.callWithFailover = async () => okUpstream();
    try { await fn(); } finally { pool.callWithFailover = orig; }
  };
}

test('9084 sendJSON：headersSent 后必须 end() 收尾（不得静默挂住），且不再 writeHead', withUpstream(async () => {
  const res = makeRes({ headersSent: true });
  const req = fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
  await handleOpenAIChat(req, res);

  const heads = res.calls.filter((c) => c[0] === 'head');
  const ends = res.calls.filter((c) => c[0] === 'end');
  const writes = res.calls.filter((c) => c[0] === 'write');
  assert.strictEqual(heads.length, 0, 'headersSent 后不得再 writeHead');
  assert.strictEqual(writes.length, 0, 'headersSent 后不得再写 body');
  assert.strictEqual(ends.length, 1, '必须恰好 end() 一次收尾（旧代码 0 次 = 连接挂住）');
  assert.strictEqual(res.writableEnded, true);
}));

test('9084 sendJSON：已结束的 res 不再写、不抛', withUpstream(async () => {
  const res = makeRes({ headersSent: true, writableEnded: true });
  const req = fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
  await handleOpenAIChat(req, res);
  assert.deepStrictEqual(res.calls, [], '已结束的响应不得再有任何写操作');
}));

test('9084 sendJSON：正常路径仍写 200 + JSON body（收口不改变可达路径）', withUpstream(async () => {
  const res = makeRes();
  const req = fakeReq({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] });
  await handleOpenAIChat(req, res);

  assert.deepStrictEqual(res.calls.filter((c) => c[0] === 'head'), [['head', 200]]);
  const ends = res.calls.filter((c) => c[0] === 'end');
  assert.strictEqual(ends.length, 1);
  const body = JSON.parse(ends[0][1]);
  assert.strictEqual(body.id, 'chatcmpl-p63');
  assert.strictEqual(body.choices[0].message.content, 'hi');
  assert.strictEqual(res.writableEnded, true);
}));
