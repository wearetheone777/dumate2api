// test/unit/think-scrub.test.js - <think> 推理文本跨分片剥离纯函数（2026-12-17，P1-5）
const test = require('node:test');
const assert = require('node:assert');
const scrub = require('../../src/think-scrub');

test('isTargetModel：只认 gpt-6-1-sol / gpt-6-2-astra（含 [1M] 剥壳/大小写）', () => {
  assert.strictEqual(scrub.isTargetModel('gpt-6-1-sol'), true);
  assert.strictEqual(scrub.isTargetModel('gpt-6-2-astra'), true);
  assert.strictEqual(scrub.isTargetModel('GPT-6-1-SOL[1M]'), true);
  assert.strictEqual(scrub.isTargetModel('glm-5'), false);
  assert.strictEqual(scrub.isTargetModel(''), false);
});

test('createThinkScrubber：跨分片标签、内容剥离、正文保留', () => {
  const s = scrub.createThinkScrubber();
  assert.strictEqual(s.push('你好<thi'), '你好');
  assert.strictEqual(s.push('nk>内部推理</think'), '');
  assert.strictEqual(s.push('>世界'), '世界');
  assert.strictEqual(s.push('！', true), '！');
});

test('createThinkScrubber：大小写/属性/空格标签；落单闭合标签剥离', () => {
  const s = scrub.createThinkScrubber();
  assert.strictEqual(s.push('A<THINK class="x">secret</Think >B'), 'AB');
  const s2 = scrub.createThinkScrubber();
  assert.strictEqual(s2.push('x</think>y', true), 'xy');
});

test('createThinkScrubber：未闭合 <think> 丢弃到流尾；普通文本原样', () => {
  const s = scrub.createThinkScrubber();
  assert.strictEqual(s.push('正文<think>永远不闭合'), '正文');
  assert.strictEqual(s.push('还在推理', true), '');
  const s2 = scrub.createThinkScrubber();
  assert.strictEqual(s2.push('a < b 且 c > d', true), 'a < b 且 c > d');
  // 半个 '<' 前缀在 non-final 时保留
  const s3 = scrub.createThinkScrubber();
  assert.strictEqual(s3.push('a<'), 'a');
  assert.strictEqual(s3.push('b', true), '<b');
});

test('createSseThinkScrubber：只改 delta.content，保留其它字段/usage/帧分隔；跨 chunk 可拼', () => {
  const raw = [
    'data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":"<think>想</think>答"}}]}\n\n',
    'data: {"id":"1","choices":[{"index":0,"delta":{"content":"案"}}]}\n\n',
    'data: {"id":"1","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const sse = scrub.createSseThinkScrubber();
  // 故意按 7 字节切片喂，模拟跨 chunk
  let out = '';
  for (let i = 0; i < raw.length; i += 7) out += sse.push(raw.slice(i, i + 7));
  out += sse.push('', true);
  const frames = out.split('\n\n').filter(Boolean);
  assert.ok(frames[0].includes('"content":"答"'), frames[0]);
  assert.ok(!out.includes('think'), '标签与推理文本被剥离');
  assert.ok(frames[0].includes('"role":"assistant"'), '其它 delta 字段保留');
  assert.ok(out.includes('"usage":{"prompt_tokens":3,"completion_tokens":5}'), 'usage 帧原样');
  assert.ok(out.includes('data: [DONE]'));
});

test('createSseThinkScrubber：无 <think> 的帧逐字节原样（不重排 JSON）', () => {
  const raw = 'data: {"choices":[{"index":0,"delta":{"content":"普通"},"extra":1}],"x":2}\n\n';
  const sse = scrub.createSseThinkScrubber();
  assert.strictEqual(sse.push(raw, true), raw);
});

test('scrubThinkJson：非流式 message.content 剥离；无变化返回 null', () => {
  const body = {
    id: 'x',
    choices: [{ index: 0, message: { role: 'assistant', content: '<think>r</think>hi' } }],
    usage: { total_tokens: 3 },
  };
  const out = scrub.scrubThinkJson(body);
  assert.strictEqual(out.choices[0].message.content, 'hi');
  assert.deepStrictEqual(out.usage, { total_tokens: 3 });
  assert.strictEqual(body.choices[0].message.content, '<think>r</think>hi', '不改原对象');
  assert.strictEqual(scrub.scrubThinkJson({ choices: [{ message: { content: 'plain' } }] }), null);
});
