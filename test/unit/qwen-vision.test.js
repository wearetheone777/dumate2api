// test/unit/qwen-vision.test.js - 千问办公识图透传（2026-12-30，P60 P0-1）
//
// 锁 VISION.md 的两个必要条件：imageUrls 非空 + messages[].content 保持含
// image_url 的数组。另锁三种来源归一化、只取最后一条 user 消息、以及上游的
// 数量/字节上限（超限 400，不请求上游）。
const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DUMATE_ADMIN_DATA = path.join(os.tmpdir(), `qw-vision-${process.pid}`);
fs.mkdirSync(process.env.DUMATE_ADMIN_DATA, { recursive: true });

const chat = require('../../src/qwenwork/chat');
const vision = require('../../src/qwenwork/vision');

function body(payload, model = 'pro') {
  return JSON.parse(chat.buildBody(model, payload, {}));
}

const DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

test('OpenAI image_url 对象：imageUrls 有值、content 数组不被拍平、text 不含 base64', () => {
  const b = body({
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: '这张图里是什么？' }, { type: 'image_url', image_url: { url: DATA_URI } }],
    }],
  });
  assert.deepStrictEqual(b.chat_context.imageUrls, [DATA_URI]);
  assert.ok(Array.isArray(b.messages[0].content), 'content 必须是数组');
  assert.strictEqual(b.messages[0].content[1].type, 'image_url');
  assert.strictEqual(b.messages[0].content[1].image_url.url, DATA_URI);
  assert.strictEqual(b.chat_context.text, '这张图里是什么？');
  assert.ok(!b.chat_context.text.includes('base64'), 'base64 不能进 text');
});

test('OpenAI image_url 字符串简写也认', () => {
  const b = body({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: DATA_URI }] }] });
  assert.deepStrictEqual(b.chat_context.imageUrls, [DATA_URI]);
});

test('Anthropic image/source base64 与 url 都转成 data URL / 外链', () => {
  const b = body({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '对比两张图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
        { type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } },
      ],
    }],
  });
  assert.deepStrictEqual(b.chat_context.imageUrls, [
    'data:image/jpeg;base64,QUJD',
    'https://example.com/x.png',
  ]);
  assert.ok(b.messages[0].content.every((p) => p.type === 'text' || p.type === 'image_url'));
});

test('Google inlineData / fileData 归一化', () => {
  const b = body({
    messages: [{
      role: 'user',
      content: [
        { text: '看图' },
        { inlineData: { mimeType: 'image/webp', data: 'QUJD' } },
        { fileData: { mimeType: 'image/png', fileUri: 'https://example.com/f.png' } },
      ],
    }],
  });
  assert.deepStrictEqual(b.chat_context.imageUrls, [
    'data:image/webp;base64,QUJD',
    'https://example.com/f.png',
  ]);
});

test('Responses input_image 归一化', () => {
  const b = body({ messages: [{ role: 'user', content: [{ type: 'input_image', image_url: DATA_URI }] }] });
  assert.deepStrictEqual(b.chat_context.imageUrls, [DATA_URI]);
});

test('只取最后一条 user 消息的图：历史图保留在 messages 里但不进 imageUrls', () => {
  const b = body({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '旧图' }, { type: 'image_url', image_url: { url: 'https://example.com/old.png' } }] },
      { role: 'assistant', content: '看到了' },
      { role: 'user', content: '新问题（无图）' },
    ],
  });
  assert.strictEqual(b.chat_context.imageUrls, null, '最后一条 user 没图 → null');
  // 历史图仍在 messages 里（原样透传，不删）
  assert.ok(JSON.stringify(b.messages).includes('https://example.com/old.png'));
});

test('修复轮追加的 REPAIR_NUDGE 不被当成「最后一条 user」——图片仍进 imageUrls', () => {
  const repair = require('../../src/repair');
  const b = body({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: DATA_URI } }] },
      { role: 'assistant', content: '进度：1/8' },
      { role: 'user', content: repair.REPAIR_NUDGE },
    ],
  });
  assert.deepStrictEqual(b.chat_context.imageUrls, [DATA_URI]);
});

test('无图时 imageUrls 为 null（与官方客户端同形）', () => {
  const b = body({ messages: [{ role: 'user', content: 'hi' }] });
  assert.strictEqual(b.chat_context.imageUrls, null);
});

test('数量上限 32 张：33 张 400，不请求上游', () => {
  const content = [{ type: 'text', text: '批量' }];
  for (let i = 0; i < 33; i++) content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,QUJD${i}` } });
  assert.throws(
    () => body({ messages: [{ role: 'user', content }] }),
    (e) => e.statusCode === 400 && /最多 32 张/.test(e.message),
  );
});

test('单张字节上限 1MiB：超限 400', () => {
  const big = `data:image/png;base64,${'A'.repeat(Math.ceil((1024 * 1024 + 10) * 4 / 3))}`;
  assert.throws(
    () => body({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: big } }] }] }),
    (e) => e.statusCode === 400 && /单张上限/.test(e.message),
  );
});

test('合计字节上限 6MiB：7 张各 1MiB 超限 400', () => {
  const oneMiB = `data:image/png;base64,${'A'.repeat(Math.ceil(1024 * 1024 * 4 / 3))}`;
  const content = [{ type: 'text', text: '七张' }];
  for (let i = 0; i < 7; i++) content.push({ type: 'image_url', image_url: { url: oneMiB } });
  assert.throws(
    () => body({ messages: [{ role: 'user', content }] }),
    (e) => e.statusCode === 400 && /合计/.test(e.message),
  );
});

test('外链 URL 只计数不校验字节（VISION.md 的取舍）', () => {
  const long = `https://example.com/${'x'.repeat(2 * 1024 * 1024)}.png`;
  const b = body({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: long } }] }] });
  assert.strictEqual(b.chat_context.imageUrls.length, 1);
});

test('validateImages 在选号前拦截（供 index.send 调用）', () => {
  const content = [];
  for (let i = 0; i < 33; i++) content.push({ type: 'image_url', image_url: { url: 'https://e/x.png' } });
  assert.throws(() => chat.validateImages({ messages: [{ role: 'user', content }] }),
    (e) => e.statusCode === 400);
  assert.doesNotThrow(() => chat.validateImages({ messages: [{ role: 'user', content: 'plain' }] }));
});

test('dataUrlBytes 按 base64 长度换算（含 padding）', () => {
  assert.strictEqual(vision.dataUrlBytes('data:image/png;base64,QUJD'), 3);      // 4 chars, no pad → 3
  assert.strictEqual(vision.dataUrlBytes('data:image/png;base64,QUI='), 2);      // 1 pad → 2
  assert.strictEqual(vision.dataUrlBytes('data:image/png;base64,QQ=='), 1);      // 2 pad → 1
  assert.strictEqual(vision.dataUrlBytes('https://example.com/a.png'), null);
});
