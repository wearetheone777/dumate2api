// test/unit/qwen-model-spec.test.js - `model@effort` 后缀与输出预算（2026-12-30，P60 P0-2/P0-3）
//
// 两件事：
//   1. `qwen/pro@high` 在**共享解析点**（provider 的 runOnce/buildRound）剥后缀，
//      并用后缀覆盖 body 的 reasoning_effort——四个协议入口都走同一条路径。
//   2. buildBody 的 max_tokens 默认 65536、按模型上限夹（glm-5.3 → 131072）。
const { test, beforeEach } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = path.join(os.tmpdir(), `qw-spec-${process.pid}`);
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, `pool-${process.pid}.json`);
fs.mkdirSync(TMP, { recursive: true });

const authStore = require('../../src/qwenwork/auth');
const bridge = require('../../src/qwenwork/bridge');
const chat = require('../../src/qwenwork/chat');
const credits = require('../../src/qwenwork/credits');
const qwen = require('../../src/qwenwork/index');

const ACCOUNT = { id: 8801, uid: 'uid-spec', nickname: 'spec', accessToken: 'at', machineId: 'mid' };

beforeEach(() => {
  authStore.findUsable = () => [ACCOUNT];
  chat.ensureAccount = async () => ACCOUNT;
  credits.capture = () => Promise.resolve();
});

function captureBodies(script) {
  const bodies = [];
  let i = 0;
  chat.postStream = async (url, body, headers, onChunk) => {
    bodies.push(JSON.parse(body));
    const frames = script[Math.min(i, script.length - 1)];
    i++;
    for (const f of frames) onChunk(f);
    return { status: 200, headers: {} };
  };
  return bodies;
}

const frame = (o) => JSON.stringify(o);
const DONE = [frame({ choices: [{ index: 0, delta: { content: '好' }, finish_reason: 'stop' }] }), '[DONE]'];

test('resolveModelSpec：四档后缀生效，大小写不敏感', () => {
  assert.deepStrictEqual(chat.resolveModelSpec('pro@high'), { model: 'pro', effort: 'high' });
  assert.deepStrictEqual(chat.resolveModelSpec('pro@XHIGH'), { model: 'pro', effort: 'xhigh' });
  assert.deepStrictEqual(chat.resolveModelSpec('deepseek-v4.1-flash@low'), { model: 'deepseek-flash', effort: 'low' });
});

test('resolveModelSpec：不认识的后缀 / 空基础名 / 无后缀 → 原模型名、无档位', () => {
  assert.deepStrictEqual(chat.resolveModelSpec('pro@bogus'), { model: 'pro@bogus', effort: '' });
  assert.deepStrictEqual(chat.resolveModelSpec('@high'), { model: '@high', effort: '' });
  assert.deepStrictEqual(chat.resolveModelSpec('pro'), { model: 'pro', effort: '' });
  assert.deepStrictEqual(chat.resolveModelSpec(''), { model: 'pro', effort: '' });
});

test('@ 只在最后一个生效（含 @ 的模型名不被误伤）', () => {
  assert.deepStrictEqual(chat.resolveModelSpec('vendor/model@v2@medium'), { model: 'vendor/model@v2', effort: 'medium' });
});

test('send：后缀档位覆盖 body 的 reasoning_effort，mapped_model 报剥掉后缀的键', async () => {
  bridge.prepareInferAsync = async ({ bodyJson }) => ({ url: 'https://mock', body: bodyJson, headers: {} });
  const bodies = captureBodies([DONE]);
  const mapped = [];
  await qwen.chatCompletionStream(
    { model: 'pro@high', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'low' },
    () => {},
    { onModel: (m) => mapped.push(m) },
  );
  assert.strictEqual(bodies[0].parameters.reasoning_effort, 'high');
  assert.strictEqual(bodies[0].chat_context.extra.modelConfig.key, 'pro');
  assert.deepStrictEqual(mapped, ['pro']);
});

test('send：没有后缀时保留 body 原档位', async () => {
  bridge.prepareInferAsync = async ({ bodyJson }) => ({ url: 'https://mock', body: bodyJson, headers: {} });
  const bodies = captureBodies([DONE]);
  await qwen.chatCompletionStream(
    { model: 'pro', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'medium' },
    () => {},
    {},
  );
  assert.strictEqual(bodies[0].parameters.reasoning_effort, 'medium');
});

test('max_tokens：客户端没给 → 默认 65536', () => {
  const b = JSON.parse(chat.buildBody('pro', { messages: [{ role: 'user', content: 'hi' }] }));
  assert.strictEqual(b.parameters.max_tokens, 65536);
});

test('max_tokens：显式值不超过上限照用（不抬升）', () => {
  const b = JSON.parse(chat.buildBody('glm-5.3', { messages: [{ role: 'user', content: 'hi' }], max_tokens: 32768 }));
  assert.strictEqual(b.parameters.max_tokens, 32768);
});

test('max_tokens：超过模型上限夹到 131072 并写 out.maxTokens', () => {
  const out = {};
  const b = JSON.parse(chat.buildBody('glm-5.3', { messages: [{ role: 'user', content: 'hi' }], max_tokens: 400000 }, out));
  assert.strictEqual(b.parameters.max_tokens, 131072);
  assert.strictEqual(out.maxTokens.clamped, true);
  assert.strictEqual(out.maxTokens.requested, 400000);
  assert.strictEqual(out.maxTokens.cap, 131072);
});

test('max_tokens：认 OpenAI 新名 max_completion_tokens（max_tokens 缺省时）', () => {
  const b = JSON.parse(chat.buildBody('pro', { messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 40960 }));
  assert.strictEqual(b.parameters.max_tokens, 40960);
});

test('max_tokens：max_tokens 优先于 max_completion_tokens', () => {
  const b = JSON.parse(chat.buildBody('pro', {
    messages: [{ role: 'user', content: 'hi' }], max_tokens: 20000, max_completion_tokens: 40000,
  }));
  assert.strictEqual(b.parameters.max_tokens, 20000);
});
