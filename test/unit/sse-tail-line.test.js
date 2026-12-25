// test/unit/sse-tail-line.test.js - SSE 收尾残留行处理与畸形输入容错（P9-C）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

const NL = String.fromCharCode(10);
const google = require('../../src/google');
const responses = require('../../src/responses');

function mockRes() {
  const writes = [];
  const res = {
    headersSent: false, writableEnded: false, destroyed: false, _cors: {},
    writeHead() { this.headersSent = true; },
    write(chunk) { writes.push(String(chunk)); return true; },
    end(chunk) { if (chunk !== undefined) writes.push(String(chunk)); this.writableEnded = true; },
  };
  res._writes = writes;
  return res;
}
function frames(res) {
  return res._writes.filter((w) => w.startsWith('data: ')).map((w) => w.slice(6).trim());
}

test('google：上游末帧无尾换行时，最后一个 data 事件不被丢弃', () => {
  const res = mockRes();
  const up = new EventEmitter();
  google.translateStreamToGoogle(up, res, 'm', () => {});
  up.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}'));
  up.emit('end');
  const fs2 = frames(res);
  const contentFrame = fs2.find((f) => f.includes('"content"') && f.includes('hi'));
  assert.ok(contentFrame, '无尾换行的末帧 content 应被发出，实际帧：' + JSON.stringify(fs2));
});

test('google：空 data 行与非 JSON data 载荷不抛异常、不产出坏帧', () => {
  const res = mockRes();
  const up = new EventEmitter();
  google.translateStreamToGoogle(up, res, 'm', () => {});
  up.emit('data', Buffer.from('data: ' + NL + NL + 'data: {not json}' + NL + NL));
  up.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"ok"}}]}' + NL + NL));
  up.emit('end');
  const fs2 = frames(res);
  assert.ok(fs2.some((f) => f.includes('ok')), '正常帧仍应发出：' + JSON.stringify(fs2));
  assert.ok(!fs2.some((f) => f === '{not json}' || f === ''), '非 JSON / 空 data 不应成帧');
});

test('google：末帧是 usage 事件且无尾换行时 usage 不丢', () => {
  const res = mockRes();
  const up = new EventEmitter();
  google.translateStreamToGoogle(up, res, 'm', () => {});
  up.emit('data', Buffer.from('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}' + NL + NL));
  up.emit('data', Buffer.from('data: {"usage":{"prompt_tokens":3,"completion_tokens":5}}'));
  up.emit('end');
  const fs2 = frames(res);
  assert.ok(fs2.some((f) => f.includes('usageMetadata')), '无尾换行的 usage 帧应被处理：' + JSON.stringify(fs2));
});

test('responses：上游末帧无尾换行时，最后一个正文 delta 不被丢弃', () => {
  const res = mockRes();
  const up = new EventEmitter();
  responses.translateStreamToResponses(up, res, 'm', () => {});
  up.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}'));
  up.emit('end');
  const all = res._writes.join('');
  assert.ok(all.includes('hi'), '无尾换行的末帧正文 delta 应被发出：' + all);
});

test('responses：空 data 行与非 JSON 载荷不抛异常', () => {
  const res = mockRes();
  const up = new EventEmitter();
  responses.translateStreamToResponses(up, res, 'm', () => {});
  up.emit('data', Buffer.from('data: ' + NL + NL + 'data: {bad}' + NL + NL + 'data: {"choices":[{"delta":{"content":"ok"}}]}' + NL + NL));
  up.emit('end');
  const all = res._writes.join('');
  assert.ok(all.includes('ok'), '正常帧仍应发出');
});
