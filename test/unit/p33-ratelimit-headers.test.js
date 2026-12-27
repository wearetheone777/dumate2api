// test/unit/p33-ratelimit-headers.test.js - 上游限流余量响应头（x-ratelimit-*）的读取（P33，2026-12-27）
//
// 背景：P31 真机探针（docs/LANDING-2026-12-27-P31.md §3）确认——搭子云端网关只在
// **流式**响应上带四个头：
//   x-ratelimit-limit-requests / x-ratelimit-remaining-requests
//   x-ratelimit-limit-tokens   / x-ratelimit-remaining-tokens
// 非流式一个都不带。网关此前把它们整个丢弃，属于白丢的可观测性。
//
// 本文件锁四件事（只做观测，不改任何限流行为）：
//   1. `ratelimit.pick` 的口径：有则记、无则无、脏值照记（原值字符串，不纠偏）；
//   2. 网页链路（fallback-web）在**流式**响应头到达时把读数交给调用方；
//   3. 头不存在时**不产生任何字段**（绝不造 0 / -1）；
//   4. 非流式响应即使带这些头也不产生字段（P31 观测：上游非流式不带；口径固定为
//      「流式响应头才记」，避免以后把非流式的头误写进埋点）。
//
// 全离线：桩掉 web-pool 的调用，不触真实上游。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-p33-rl-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;

const pool = require('../../src/web-pool');
const fallbackWeb = require('../../src/fallback-web');
const ratelimit = require('../../src/ratelimit');

const FIELDS = [
  'up_ratelimit_limit_requests',
  'up_ratelimit_remaining_requests',
  'up_ratelimit_limit_tokens',
  'up_ratelimit_remaining_tokens',
];

/** 收一次 callWebPool 的流式响应（与 server.js 用法一致：ready → flush → done） */
async function runStream(body, opts, headers) {
  const orig = pool.callStreamWithFailover;
  pool.callStreamWithFailover = async (p, m, b, onChunk, o) => {
    if (o && typeof o.onStatus === 'function') o.onStatus(200, headers || {});
    onChunk('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
    onChunk('data: [DONE]\n\n');
    return { ok: true, status: 200, text: 'data: ok\n\n', account: { id: 33, name: 'p33-stub' }, streamed: true };
  };
  try {
    const { emitter, done, flush } = fallbackWeb.callWebPool(body, opts);
    emitter.on('data', () => { /* drain */ });
    flush();
    return await done;
  } finally {
    pool.callStreamWithFailover = orig;
  }
}

/** 收一次非流式 callWebPool（桩 callWithFailover，headers 里故意带上四个头） */
async function runNonStream(body, opts, headers) {
  const orig = pool.callWithFailover;
  pool.callWithFailover = async () => ({
    ok: true,
    status: 200,
    headers,
    json: {
      id: 'x', object: 'chat.completion', model: 'model-text',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
    },
    raw: JSON.stringify({ choices: [{ message: { content: 'hi' } }] }),
    account: { id: 33, name: 'p33-stub' },
  });
  try {
    const { emitter, done, flush } = fallbackWeb.callWebPool(body, opts);
    emitter.on('data', () => { /* drain */ });
    flush();
    return await done;
  } finally {
    pool.callWithFailover = orig;
  }
}

test('P33-1 pick：四个头齐全 → 四个字段；原值保留为字符串（含脏值，不纠正）', () => {
  const headers = {
    'x-ratelimit-limit-requests': '200060',
    'x-ratelimit-remaining-requests': '198735',
    'x-ratelimit-limit-tokens': '1001000000',
    'x-ratelimit-remaining-tokens': '847690192',
  };
  assert.deepStrictEqual(ratelimit.pick(headers), {
    up_ratelimit_limit_requests: '200060',
    up_ratelimit_remaining_requests: '198735',
    up_ratelimit_limit_tokens: '1001000000',
    up_ratelimit_remaining_tokens: '847690192',
  });

  // 脏值照记：负数、非数字、remaining > limit、前导零——**一个字符都不改**。
  // 埋点不承担「解释上游」的职责，纠偏会把「上游给了奇怪的东西」这件事本身抹掉。
  const dirty = {
    'x-ratelimit-limit-requests': '20060',
    'x-ratelimit-remaining-requests': '99999999',
    'x-ratelimit-limit-tokens': '-1',
    'x-ratelimit-remaining-tokens': 'abc',
  };
  assert.deepStrictEqual(ratelimit.pick(dirty), {
    up_ratelimit_limit_requests: '20060',
    up_ratelimit_remaining_requests: '99999999',
    up_ratelimit_limit_tokens: '-1',
    up_ratelimit_remaining_tokens: 'abc',
  });
});

test('P33-2 pick：只有部分头 / 大小写混写 / 数组值 / 空对象', () => {
  // 只回两个头 → 只产出两个字段，其它键不存在（不是 0、不是 null、不是 -1）
  const partial = ratelimit.pick({
    'x-ratelimit-remaining-requests': '7',
    'x-ratelimit-remaining-tokens': '100',
  });
  assert.deepStrictEqual(partial, {
    up_ratelimit_remaining_requests: '7',
    up_ratelimit_remaining_tokens: '100',
  });

  // 大小写不敏感（Node 会小写化，但桩/别处传来的对象未必）
  assert.deepStrictEqual(ratelimit.pick({
    'X-RateLimit-Limit-Requests': '100',
  }), { up_ratelimit_limit_requests: '100' });

  // 多个同名头的数组：原样拼成字符串（与 HTTP 语义一致，不做数字合并）
  assert.deepStrictEqual(ratelimit.pick({
    'x-ratelimit-limit-tokens': ['10', '20'],
  }), { up_ratelimit_limit_tokens: '10, 20' });

  // 空头对象 / 非对象 → 空；空串头是「头在但没值」，如实记空串
  assert.strictEqual(ratelimit.pick({}), null);
  assert.strictEqual(ratelimit.pick(null), null);
  assert.strictEqual(ratelimit.pick(undefined), null);
  assert.deepStrictEqual(ratelimit.pick({ 'x-ratelimit-limit-requests': '' }),
    { up_ratelimit_limit_requests: '' });
});

test('P33-3 网页链路流式：响应头一到就把读数交给调用方', async () => {
  const got = [];
  const headers = {
    'content-type': 'text/event-stream',
    'x-ratelimit-limit-requests': '200060',
    'x-ratelimit-remaining-requests': '198735',
    'x-ratelimit-limit-tokens': '1001000000',
    'x-ratelimit-remaining-tokens': '847690192',
  };
  const r = await runStream(
    { model: 'model-text', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    { onRateLimit: (rl) => got.push(rl) },
    headers,
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(got.length, 1, '应恰好上报一次');
  assert.deepStrictEqual(got[0], {
    up_ratelimit_limit_requests: '200060',
    up_ratelimit_remaining_requests: '198735',
    up_ratelimit_limit_tokens: '1001000000',
    up_ratelimit_remaining_tokens: '847690192',
  });
});

test('P33-4 网页链路流式：头不存在 → 不上报（不造 0 / -1）', async () => {
  const got = [];
  const r = await runStream(
    { model: 'model-text', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    { onRateLimit: (rl) => got.push(rl) },
    { 'content-type': 'text/event-stream' },
  );
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(got, [], '没有这四个头就只能没有字段');
});

test('P33-5 网页链路非流式：即使上游头里带了四个值也不上报（口径＝流式响应头）', async () => {
  const got = [];
  const r = await runNonStream(
    { model: 'model-text', stream: false, messages: [{ role: 'user', content: 'hi' }] },
    { onRateLimit: (rl) => got.push(rl) },
    {
      'content-type': 'application/json',
      'x-ratelimit-limit-requests': '200060',
      'x-ratelimit-remaining-requests': '198735',
    },
  );
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(got, [], '非流式不产生这四个字段（P31 实测上游也不带）');
});
