// test/unit/body-slim.test.js - 请求体无损去重（2026-12-17，P2-4，默认关）
const test = require('node:test');
const assert = require('node:assert');
const slim = require('../../src/body-slim');

test('enabled：默认关；1/true/on 开', () => {
  assert.strictEqual(slim.enabled({}), false);
  assert.strictEqual(slim.enabled({ DUMATE_DUMATE_BODY_DEDUPE: '0' }), false);
  assert.strictEqual(slim.enabled({ DUMATE_DUMATE_BODY_DEDUPE: '1' }), true);
  assert.strictEqual(slim.enabled({ DUMATE_DUMATE_BODY_DEDUPE: 'true' }), true);
  assert.strictEqual(slim.enabled({ DUMATE_DUMATE_BODY_DEDUPE: 'on' }), true);
});

test('apply：相邻逐字节相同的普通消息只留一份', () => {
  const body = {
    messages: [
      { role: 'user', content: '你好' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在' },
    ],
  };
  const r = slim.apply(body);
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.removed, 1);
  assert.strictEqual(body.messages.length, 2);
  assert.strictEqual(body.messages[0].content, '你好');
  assert.strictEqual(body.messages[1].content, '在');
});

test('apply：不相邻的相同消息不折叠；内容不同的相邻消息不折叠', () => {
  const body = {
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '嗯' },
      { role: 'user', content: '你好' },
    ],
  };
  assert.strictEqual(slim.apply(body).changed, false);
  assert.strictEqual(body.messages.length, 3);
});

test('apply：连续重复 system 折叠一份；tool / function / 带 tool_calls 的 assistant 永远豁免', () => {
  const body = {
    messages: [
      { role: 'system', content: '规则' },
      { role: 'system', content: '规则' },
      { role: 'tool', tool_call_id: 'a', content: 'out' },
      { role: 'tool', tool_call_id: 'a', content: 'out' },
      { role: 'function', name: 'f', content: 'x' },
      { role: 'function', name: 'f', content: 'x' },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'user', content: 'hi' },
    ],
  };
  const r = slim.apply(body);
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.removed, 1, '只折叠了重复 system');
  assert.strictEqual(body.messages.length, 8);
  assert.strictEqual(body.messages.filter((m) => m.role === 'tool').length, 2, 'tool 保留');
  assert.strictEqual(body.messages.filter((m) => m.role === 'function').length, 2, 'function 保留');
  assert.strictEqual(body.messages.filter((m) => m.tool_calls).length, 2, '带 tool_calls 的 assistant 保留');
});

test('stableStringify：区分 Infinity / -Infinity / -0 / NaN，键序无关', () => {
  assert.notStrictEqual(slim.stableStringify(Infinity), slim.stableStringify(1e308));
  assert.notStrictEqual(slim.stableStringify(-Infinity), slim.stableStringify(Infinity));
  assert.notStrictEqual(slim.stableStringify(-0), slim.stableStringify(0));
  assert.notStrictEqual(slim.stableStringify(NaN), slim.stableStringify(0));
  assert.strictEqual(slim.stableStringify({ b: 1, a: 2 }), slim.stableStringify({ a: 2, b: 1 }));
});

test('apply：键序不同但语义相同的对象视为相同；-0 与 0 不视为相同', () => {
  const a = slim.apply({ messages: [{ role: 'user', content: { b: 1, a: 2 } }, { role: 'user', content: { a: 2, b: 1 } }] });
  assert.strictEqual(a.changed, true);
  const b = slim.apply({ messages: [{ role: 'user', content: 0 }, { role: 'user', content: -0 }] });
  assert.strictEqual(b.changed, false);
});

test('apply：非法输入/无 messages 不抛错；不改原数组以外字段', () => {
  assert.strictEqual(slim.apply(null).changed, false);
  assert.strictEqual(slim.apply({}).changed, false);
  const body = { model: 'x', messages: [{ role: 'user', content: 'a' }], stream: true };
  assert.strictEqual(slim.apply(body).changed, false);
  assert.deepStrictEqual(Object.keys(body), ['model', 'messages', 'stream']);
});
