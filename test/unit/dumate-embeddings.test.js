// test/unit/dumate-embeddings.test.js - 搭子嵌入（P50-G8，2026-12-29）
//
// 依据：真机探针 probe-dumate-embed.js —— POST /gateway/apis/v1/embeddings
// （model=qwen3-embedding-4b）HTTP 200，响应是 OpenAI embeddings 形状。
// 本文件锁三件事：
//   1. 模型名路由判据：只有 qwen3-embedding-4b（含 dumate/、dumate: 前缀）
//      归搭子；bge-m3 等其它名字**不能**被搭子吞掉（WorkBuddy 链路不变）。
//   2. 请求形状：路径 `/embeddings`、body { model, input }（input 保持调用方
//      的 string/array 形态，单条探针实测的是 string）。
//   3. 响应校验：data 条数必须与输入条数一致，错位宁可不返回（502）。
//
// 全程桩掉 webPool.callWithFailover，零网络、零凭证。
// 运行：node --test test/unit/dumate-embeddings.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const webPool = require('../../src/web-pool');
const emb = require('../../src/dumate-embeddings');

test('normalizeDumateEmbeddingModel：裸名 / dumate/ / dumate: / 大小写', () => {
  assert.strictEqual(emb.normalizeDumateEmbeddingModel('qwen3-embedding-4b'), 'qwen3-embedding-4b');
  assert.strictEqual(emb.normalizeDumateEmbeddingModel('dumate/qwen3-embedding-4b'), 'qwen3-embedding-4b');
  assert.strictEqual(emb.normalizeDumateEmbeddingModel('dumate:qwen3-embedding-4b'), 'qwen3-embedding-4b');
  assert.strictEqual(emb.normalizeDumateEmbeddingModel('  QWEN3-EMBEDDING-4B  '), 'qwen3-embedding-4b');
});

test('normalizeDumateEmbeddingModel：bge-m3 / 未知名 / 空 一律 null', () => {
  for (const n of ['bge-m3', 'workbuddy/bge-m3', 'text-embedding-3-small', '', null, undefined, 'dumate/']) {
    assert.strictEqual(emb.normalizeDumateEmbeddingModel(n), null, `name=${JSON.stringify(n)}`);
    assert.strictEqual(emb.isDumateEmbeddingModel(n), false);
  }
});

test('normalizeInput：string 原样；数组全字符串；空/空白/数字数组 拒绝', () => {
  assert.deepStrictEqual(emb.normalizeInput('hi'), { input: 'hi', count: 1 });
  assert.deepStrictEqual(emb.normalizeInput(['a', 'b']), { input: ['a', 'b'], count: 2 });
  for (const bad of ['', '   ', [], ['a', ''], [1, 2], null, 42]) {
    assert.strictEqual(emb.normalizeInput(bad), null, `input=${JSON.stringify(bad)}`);
  }
});

function withStub(fn, run) {
  const orig = webPool.callWithFailover;
  const calls = [];
  webPool.callWithFailover = async (...args) => {
    calls.push(args);
    return fn(...args);
  };
  return Promise.resolve(run(calls)).finally(() => { webPool.callWithFailover = orig; });
}

test('sendEmbeddings：单条 string → POST /embeddings {model,input}，响应透传', () => withStub(
  () => ({
    ok: true, status: 200,
    json: {
      object: 'list', model: 'qwen3-embedding-4b',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
      usage: { prompt_tokens: 4, total_tokens: 4 },
    },
  }),
  async (calls) => {
    const r = await emb.sendEmbeddings({ model: 'qwen3-embedding-4b', input: 'hi' }, { key: { id: 7 } });
    assert.strictEqual(calls.length, 1);
    const [path, method, body, opts] = calls[0];
    assert.strictEqual(path, '/embeddings');
    assert.strictEqual(method, 'POST');
    assert.deepStrictEqual(body, { model: 'qwen3-embedding-4b', input: 'hi' });
    assert.strictEqual(opts.key.id, 7, 'API key 要传给池做账号白名单');
    assert.strictEqual(r.object, 'list');
    assert.strictEqual(r.model, 'qwen3-embedding-4b');
    assert.strictEqual(r.data.length, 1);
    assert.deepStrictEqual(r.data[0].embedding, [0.1, 0.2, 0.3]);
    assert.strictEqual(r.usage.prompt_tokens, 4);
  },
));

test('sendEmbeddings：dumate/ 前缀剥掉后再发上游；数组批量保持数组', () => withStub(
  () => ({ ok: true, status: 200, json: { data: [{ embedding: [1] }, { embedding: [2] }], model: 'qwen3-embedding-4b' } }),
  async (calls) => {
    const r = await emb.sendEmbeddings({ model: 'dumate/qwen3-embedding-4b', input: ['甲', '乙'] });
    assert.deepStrictEqual(calls[0][2], { model: 'qwen3-embedding-4b', input: ['甲', '乙'] });
    assert.strictEqual(r.data.length, 2);
    assert.strictEqual(r.usage, null);
  },
));

test('sendEmbeddings：缺省模型名回落 qwen3-embedding-4b', () => withStub(
  () => ({ ok: true, status: 200, json: { data: [{ embedding: [1] }], model: 'qwen3-embedding-4b' } }),
  async (calls) => {
    await emb.sendEmbeddings({ input: 'hi' });
    assert.strictEqual(calls[0][2].model, 'qwen3-embedding-4b');
  },
));

test('sendEmbeddings：条数不符 → 502（不静默错位）', () => withStub(
  () => ({ ok: true, status: 200, json: { data: [{ embedding: [1] }], model: 'qwen3-embedding-4b' } }),
  async () => {
    await assert.rejects(
      () => emb.sendEmbeddings({ model: 'qwen3-embedding-4b', input: ['a', 'b'] }),
      (e) => e.statusCode === 502 && /条数不符/.test(e.message),
    );
  },
));

test('sendEmbeddings：显式未知模型 → 400，不静默换成默认', () => withStub(
  () => { throw new Error('不应调用上游'); },
  async (calls) => {
    await assert.rejects(
      () => emb.sendEmbeddings({ model: 'bge-m3', input: 'hi' }),
      (e) => e.statusCode === 400 && /未知的搭子嵌入模型/.test(e.message),
    );
    assert.strictEqual(calls.length, 0);
  },
));

test('sendEmbeddings：input 非法 → 400 且不打上游', () => withStub(
  () => { throw new Error('不应调用上游'); },
  async (calls) => {
    await assert.rejects(
      () => emb.sendEmbeddings({ model: 'qwen3-embedding-4b', input: [] }),
      (e) => e.statusCode === 400,
    );
    assert.strictEqual(calls.length, 0);
  },
));

test('sendEmbeddings：上游失败透传状态码与原因（429 保留 rateLimitSource）', () => withStub(
  () => ({ ok: false, status: 429, error: '所有账号均被限流', rateLimitSource: 'upstream' }),
  async () => {
    await assert.rejects(
      () => emb.sendEmbeddings({ model: 'qwen3-embedding-4b', input: 'hi' }),
      (e) => e.statusCode === 429 && e.rateLimitSource === 'upstream' && /限流/.test(e.message),
    );
  },
));
