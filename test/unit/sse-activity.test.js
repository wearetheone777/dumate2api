// test/unit/sse-activity.test.js - SSE 真实正文识别（P0-2）
const { test } = require('node:test');
const assert = require('node:assert');
const { createSseActivityTracker } = require('../../src/sse-activity');

function feedAll(chunks) {
  const t = createSseActivityTracker();
  return chunks.map((c) => t.feed(c));
}

test('注释/空行/空 data 行不算正文', () => {
  assert.deepEqual(feedAll([': keepalive\n\n', '\n', 'data:\r\n', 'data:   \n', ': ping\n']), [false, false, false, false, false]);
});

test('正常 data 事件算正文', () => {
  assert.deepEqual(feedAll(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n']), [true]);
  assert.deepEqual(feedAll(['event: message\ndata: {}\n\n']), [true], 'event 行/带内容的 data 都算');
  assert.deepEqual(feedAll(['id: 1\n']), [true]);
});

test('data: 前缀与注释跨 chunk 切分：状态保持', () => {
  assert.deepEqual(feedAll(['da', 'ta: {"x":1}\n\n']), [false, true]);
  assert.deepEqual(feedAll([': keep', 'alive\n\n', 'data: {}\n']), [false, false, true]);
  assert.deepEqual(feedAll(['data:\n', 'data: payload\n']), [false, true]);
});

test('空 data 行夹在正常帧之间不会续期（看门狗应触发）', () => {
  const t = createSseActivityTracker();
  assert.equal(t.feed('data: {"ok":1}\n\n'), true);
  assert.equal(t.feed('data:\r\n'), false);
  assert.equal(t.feed(': keepalive\n'), false);
  assert.equal(t.feed('data: {"ok":2}\n\n'), true);
});

test('非 SSE 的 JSON 错误体（裸 {）算正文，交给上层嗅探', () => {
  assert.deepEqual(feedAll(['{"error":{"message":"x"}}']), [true]);
});
