// test/unit/fallback-retry.test.js - 网页回落伪上游的 429/Retry-After/看门狗错误面单测
// （2026-12-17，P0-1/P0-2）。打桩 web-pool 方法，全离线。
const test = require('node:test');
const assert = require('node:assert');

const pool = require('../../src/web-pool');
const { callWebPool } = require('../../src/fallback-web');

const realStream = pool.callStreamWithFailover;
const realCall = pool.callWithFailover;

function restore() {
  pool.callStreamWithFailover = realStream;
  pool.callWithFailover = realCall;
}

function collect(emitter) {
  const chunks = [];
  emitter.on('data', (c) => chunks.push(String(c)));
  let ended = false;
  const endedP = new Promise((r) => emitter.once('end', () => { ended = true; r(); }));
  return { chunks, endedP, wasEnded: () => ended };
}

test('非流式 429：伪上游透传状态码、上游错误体与 Retry-After / X-Dumate-Cooldown-Ms', async () => {
  const errBody = JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'slow down' } });
  pool.callWithFailover = async () => ({
    ok: false, status: 429, error: '所有账号均被限流', retryAfterMs: 7000,
    raw: errBody, json: JSON.parse(errBody),
  });
  try {
    const { emitter, done, ready, flush } = callWebPool({ stream: false, model: 'model-text', messages: [] }, {});
    const c = collect(emitter);
    await ready;
    assert.strictEqual(emitter.statusCode, 429, 'ready 时状态码已是 429');
    assert.strictEqual(emitter.headers['content-type'], 'application/json');
    assert.strictEqual(emitter.headers['Retry-After'], '7');
    assert.strictEqual(emitter.headers['X-Dumate-Cooldown-Ms'], '7000');
    flush();
    const fin = await done;
    await c.endedP;
    assert.strictEqual(fin.ok, false);
    assert.strictEqual(c.chunks.length, 1, '单段 JSON，不拼接');
    assert.strictEqual(c.chunks.join(''), errBody, '上游错误体原样透传');
  } finally { restore(); }
});

test('流式 429：onStatus 不提前 settle（否则 failover 成功也改不了状态），最终单段错误体 + Retry-After', async () => {
  const errBody = JSON.stringify({ error: { code: 'user_rate_limit_exceeded', message: 'user cap' } });
  let readyResolved = false;
  let onStatusAt = 0;
  pool.callStreamWithFailover = async (p, m, body, onChunk, opts) => {
    opts.onStatus(429, { 'guard-retry-after-ms': '3000' });
    onStatusAt = Date.now();
    await new Promise((r) => setTimeout(r, 25));
    return {
      ok: false, status: 429, error: '所有账号均被限流', retryAfterMs: 3000,
      raw: errBody, json: JSON.parse(errBody),
    };
  };
  try {
    const { emitter, done, ready, flush } = callWebPool({ stream: true, model: 'model-text', messages: [] }, {});
    const c = collect(emitter);
    ready.then(() => { readyResolved = true; });
    await new Promise((r) => setTimeout(r, 8));
    assert.ok(onStatusAt > 0, 'onStatus 已被调用');
    assert.strictEqual(readyResolved, false, '单个账号 429 时 ready 不能提前定状态（可能还会换号成功）');
    await ready;
    assert.strictEqual(emitter.statusCode, 429);
    assert.strictEqual(emitter.headers['Retry-After'], '3');
    assert.strictEqual(emitter.headers['X-Dumate-Cooldown-Ms'], '3000');
    flush();
    const fin = await done;
    await c.endedP;
    assert.strictEqual(fin.ok, false);
    assert.strictEqual(c.chunks.length, 1);
    assert.strictEqual(c.chunks.join(''), errBody);
  } finally { restore(); }
});

test('流式 HTTP 200 + body user_rate_limit_exceeded：翻成 429，带守卫头换算的 Retry-After', async () => {
  const errBody = JSON.stringify({ error: { code: 'user_rate_limit_exceeded', message: 'user cap' } });
  pool.callStreamWithFailover = async (p, m, body, onChunk, opts) => {
    opts.onStatus(200, { 'guard-retry-after-ms': '2500' });
    onChunk(errBody);
    return { ok: true, status: 200, account: { id: 1, name: '测试号' } };
  };
  try {
    const { emitter, done, ready, flush } = callWebPool({ stream: true, model: 'model-text', messages: [] }, {});
    const c = collect(emitter);
    await ready;
    assert.strictEqual(emitter.statusCode, 429, '200 body 里的限流码被识别为 429');
    assert.strictEqual(emitter.headers['Retry-After'], '3', '2500ms 向上取整 3 秒');
    assert.strictEqual(emitter.headers['X-Dumate-Cooldown-Ms'], '2500');
    flush();
    await done;
    await c.endedP;
    assert.strictEqual(c.chunks.length, 1);
    assert.strictEqual(c.chunks.join(''), errBody);
  } finally { restore(); }
});

test('流式已提交后空闲超时：保留已出内容，emit sse_idle_timeout 错误且不伪造正常 end', async () => {
  const frame = 'data: {"choices":[{"delta":{"content":"A"}}]}\n\n';
  pool.callStreamWithFailover = async (p, m, body, onChunk, opts) => {
    opts.onStatus(200, { 'content-type': 'text/event-stream' });
    onChunk(frame);
    return {
      ok: false, status: 504, idleTimeout: true, committed: true, code: 'sse_idle_timeout',
      error: '上游 60 秒无正文响应（疑似限流挂起）',
    };
  };
  try {
    const { emitter, done, ready, flush } = callWebPool({ stream: true, model: 'model-text', messages: [] }, {});
    const c = collect(emitter);
    const errs = [];
    emitter.on('error', (e) => errs.push(e));
    await ready;
    assert.strictEqual(emitter.statusCode, 200);
    flush();
    const fin = await done;
    assert.strictEqual(fin.ok, false);
    assert.strictEqual(errs.length, 1, '已提交超时通过 error 事件交给翻译器/处理器收尾');
    assert.strictEqual(errs[0].code, 'sse_idle_timeout');
    assert.strictEqual(errs[0].statusCode, 504);
    assert.ok(/无正文/.test(errs[0].message));
    assert.strictEqual(c.chunks.join(''), frame, '已转发内容保留');
    await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(c.wasEnded(), false, '不伪造正常 end');
  } finally { restore(); }
});

test('流式仅 keepalive 无正文（未提交）超时：回 504 JSON 错误（不是 200 空响应）', async () => {
  pool.callStreamWithFailover = async (p, m, body, onChunk, opts) => {
    opts.onStatus(200, { 'content-type': 'text/event-stream' });
    return {
      ok: false, status: 504, idleTimeout: true, code: 'sse_idle_timeout',
      error: '上游流式响应超时（长时间无正文）',
    };
  };
  try {
    const { emitter, done, ready, flush } = callWebPool({ stream: true, model: 'model-text', messages: [] }, {});
    const c = collect(emitter);
    await ready;
    assert.strictEqual(emitter.statusCode, 504);
    assert.strictEqual(emitter.headers['content-type'], 'application/json');
    flush();
    const fin = await done;
    await c.endedP;
    assert.strictEqual(fin.ok, false);
    assert.strictEqual(c.chunks.length, 1);
    const j = JSON.parse(c.chunks.join(''));
    assert.ok(/超时/.test(j.error.message), `错误体说明原因 → ${j.error.message}`);
  } finally { restore(); }
});
