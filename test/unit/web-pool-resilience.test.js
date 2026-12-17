// test/unit/web-pool-resilience.test.js - 限流/看门狗 离线单测（2026-12-17，P0-1/P0-2）
//
// 全离线：劫持 https.request 按剧本回包（手法同 continue-gate.test.js /
// verify-web-pool-token.js），不触真实上游、不花积分。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const EventEmitter = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-resilience-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;
delete process.env.DUMATE_DUMATE_STREAM_IDLE_MS;

const pool = require('../../src/web-pool');
const statePool = require('../../src/pool').pool;

const FUTURE = () => new Date(Date.now() + 3600e3).toISOString();
const TOKEN_OK = (t) => () => ({
  status: 200, headers: {},
  body: JSON.stringify({ result: { token: t, expired_at: FUTURE() } }),
});
const seedAccounts = (list) => {
  fs.writeFileSync(path.join(TMP, 'web-accounts.json'), JSON.stringify({
    accounts: list.map((id) => ({
      id, name: `号${id}`, nickname: '', cookie: `cookie-${id}`, enabled: true,
      checkin: { last_at: null, last_result: '', total_times: null, sign_in_days: [], month_points: null },
    })),
  }));
};

// ---------------- https.request 劫持（支持分块/延迟/重复） ----------------
const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const entry = script.shift();
  reqlog.push({
    hostname: opts.hostname,
    path: opts.path,
    auth: (opts.headers && opts.headers.Authorization) || '',
  });
  const state = { destroyed: false, timers: [] };
  const clearTimers = () => {
    for (const t of state.timers) clearTimeout(t);
    state.timers.length = 0;
  };
  const timer = (ms, fn) => {
    const t = setTimeout(() => {
      if (state.destroyed) return;
      fn();
    }, ms);
    if (t.unref) t.unref();
    state.timers.push(t);
  };
  const req = new EventEmitter();
  req.write = () => {};
  req.destroy = () => {
    state.destroyed = true;
    clearTimers();
  };
  req.end = () => {
    const spec = entry ? entry() : { status: 599, headers: {}, body: '{"error":"script exhausted"}' };
    const res = new EventEmitter();
    res.statusCode = spec.status;
    res.headers = spec.headers || {};
    res.setEncoding = () => {};
    res.resume = () => {};
    process.nextTick(() => {
      if (state.destroyed) return;
      cb(res);
      if (spec.chunks) {
        let idx = 0;
        const next = () => {
          if (state.destroyed) return;
          if (idx < spec.chunks.length) {
            const step = spec.chunks[idx++];
            timer(step.delay == null ? 0 : step.delay, () => {
              if (step.end) { res.emit('end'); clearTimers(); return; }
              res.emit('data', step.data);
              next();
            });
            return;
          }
          if (spec.repeat && spec.chunks.length) {
            idx = spec.repeatFrom == null ? 0 : spec.repeatFrom;
            next();
            return;
          }
          if (spec.end !== false) res.emit('end');
        };
        next();
      } else {
        res.emit('data', spec.body == null ? '{}' : spec.body);
        if (spec.end !== false) res.emit('end');
      }
    });
  };
  return req;
};

function resetScript() {
  script.length = 0;
  reqlog.length = 0;
}
const gwCalls = () => reqlog.filter((r) => r.path.includes('/chat/completions')).length;

const SSE_OK = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';

test('callWithFailover：guard-retry-after-ms 优先于 retry-after → 软冷却 + 429 + retryAfterMs', async () => {
  seedAccounts([7101]);
  resetScript();
  script.push(
    TOKEN_OK('TK7101'),
    () => ({
      status: 429,
      headers: { 'guard-retry-after-ms': '7000', 'retry-after': '2' },
      body: JSON.stringify({ error: { code: 'user_rate_limit_exceeded', message: 'too many' } }),
    }),
  );
  const r = await pool.callWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] }, { model: 'model-text' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 429, '全账号 429 不再折叠成 502');
  assert.ok(r.retryAfterMs > 6000 && r.retryAfterMs <= 7000,
    `按 guard 毫秒（不是 retry-after 的 2s）→ ${r.retryAfterMs}`);
  assert.ok(String(r.raw || '').includes('too many'), '末次上游错误体随结果带出');
  assert.strictEqual(r.json && r.json.error && r.json.error.message, 'too many');
  const st = statePool.status(7101);
  assert.strictEqual(st.cooling, true, '账号进入冷却');
  assert.strictEqual(st.cool_kind, 'soft', '是软冷却（429 语义）');
  assert.ok(st.until - Date.now() > 5000, '冷却时长采用显式头');
});

test('callWithFailover：多账号全 429 → 429 + 最小 retryAfterMs，账号各自冷却', async () => {
  seedAccounts([7102, 7103]);
  resetScript();
  script.push(
    TOKEN_OK('TK7102'), () => ({ status: 429, headers: { 'guard-retry-after-ms': '5000' }, body: '{"error":{"message":"r1"}}' }),
    TOKEN_OK('TK7103'), () => ({ status: 429, headers: { 'guard-retry-after-ms': '6000' }, body: '{"error":{"message":"r2"}}' }),
  );
  const r = await pool.callWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [] }, { model: 'model-text', maxAttempts: 2 });
  assert.strictEqual(r.status, 429);
  assert.strictEqual(r.attempts, 2, '两个账号都尝试过');
  assert.ok(r.retryAfterMs >= 4000 && r.retryAfterMs <= 5000,
    `返回最早可重试时长（约 5s）→ ${r.retryAfterMs}`);
  assert.ok(statePool.status(7102).cooling && statePool.status(7103).cooling);
  assert.strictEqual(gwCalls(), 2);
});

test('全池软冷却时直接 429（非流式/流式同口径），不发起上游请求', async () => {
  seedAccounts([7104]);
  resetScript();
  script.push(
    TOKEN_OK('TK7104'),
    () => ({ status: 429, headers: { 'guard-retry-after-ms': '8000' }, body: '{"error":{"message":"limit"}}' }),
  );
  const first = await pool.callWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [] }, { model: 'model-text', maxAttempts: 1 });
  assert.strictEqual(first.status, 429);
  resetScript();
  const second = await pool.callWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [] }, { model: 'model-text' });
  assert.strictEqual(second.status, 429);
  assert.ok(second.retryAfterMs > 0, '冷却中给出剩余可重试时长');
  assert.ok(/限流冷却/.test(second.error), `错误说明可读 → ${second.error}`);
  const chunks = [];
  const third = await pool.callStreamWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [], stream: true }, (c) => chunks.push(c), { model: 'model-text' });
  assert.strictEqual(third.status, 429);
  assert.strictEqual(reqlog.length, 0, '冷却短路不取票也不打网关');
  assert.strictEqual(chunks.length, 0);
});

test('流式 200 + 仅 keepalive：看门狗 504 idleTimeout，前导心跳不外泄', async () => {
  seedAccounts([7105]);
  resetScript();
  script.push(
    TOKEN_OK('TK7105'),
    () => ({
      status: 200, headers: { 'content-type': 'text/event-stream' },
      chunks: [{ delay: 5, data: ': keepalive\n\n' }],
      repeat: true, end: false,
    }),
  );
  const chunks = [];
  const r = await pool.callStreamWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [], stream: true }, (c) => chunks.push(c),
    { model: 'model-text', streamIdleMs: 60, maxAttempts: 1 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 504);
  assert.strictEqual(r.idleTimeout, true);
  assert.ok(/无正文/.test(r.error), `错误可识别 → ${r.error}`);
  assert.strictEqual(chunks.length, 0, '前导 keepalive 被扣住，不置 committed 不外泄');
});

test('流式 keepalive 挂起 → 换号成功；失败账号的心跳不混进成功流', async () => {
  seedAccounts([7106, 7107]);
  resetScript();
  script.push(
    TOKEN_OK('TK7106'),
    () => ({
      status: 200, headers: { 'content-type': 'text/event-stream' },
      chunks: [{ delay: 5, data: ': keepalive\n\n' }], repeat: true, end: false,
    }),
    TOKEN_OK('TK7107'),
    () => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, chunks: [{ delay: 0, data: SSE_OK }] }),
  );
  const chunks = [];
  const r = await pool.callStreamWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [], stream: true }, (c) => chunks.push(c),
    { model: 'model-text', streamIdleMs: 60, maxAttempts: 2 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 200);
  const text = chunks.join('');
  assert.ok(text.includes('"content":"hi"'), '第二个账号的正文到达');
  assert.ok(!text.includes(': keepalive'), '失败账号的心跳未泄漏');
  assert.strictEqual(gwCalls(), 2, '发生了换号重试');
});

test('流式 200 前导 keepalive 后到达真数据：不误杀，原始字节完整透传', async () => {
  seedAccounts([7108]);
  resetScript();
  const wire = ': keepalive\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
  script.push(
    TOKEN_OK('TK7108'),
    () => ({
      status: 200, headers: { 'content-type': 'text/event-stream' },
      chunks: [
        { delay: 5, data: ': keepalive\n\n' },
        { delay: 5, data: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' },
        { delay: 5, data: 'data: [DONE]\n\n' },
      ],
    }),
  );
  const chunks = [];
  const r = await pool.callStreamWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [], stream: true }, (c) => chunks.push(c),
    { model: 'model-text', streamIdleMs: 200, maxAttempts: 1 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(chunks.join(''), wire, '前导心跳与数据帧逐字节保留');
});

test('流式 200 已吐真数据后只剩 keepalive：已提交保留内容，超时按 504 idleTimeout 返回', async () => {
  seedAccounts([7109]);
  resetScript();
  script.push(
    TOKEN_OK('TK7109'),
    () => ({
      status: 200, headers: { 'content-type': 'text/event-stream' },
      chunks: [
        { delay: 0, data: 'data: {"choices":[{"delta":{"content":"A"}}]}\n\n' },
        { delay: 5, data: ': keepalive\n\n' },
      ],
      repeat: true, repeatFrom: 1, end: false,
    }),
  );
  const chunks = [];
  const r = await pool.callStreamWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [], stream: true }, (c) => chunks.push(c),
    { model: 'model-text', streamIdleMs: 60, maxAttempts: 2 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 504);
  assert.strictEqual(r.idleTimeout, true);
  assert.strictEqual(r.committed, true, '已提交的不再换号重试');
  assert.ok(chunks.join('').includes('"content":"A"'), '已透传内容保留');
  assert.strictEqual(gwCalls(), 1, '已提交后不换号');
});

test('流式 429：onStatus 带响应头，结果 429 + retryAfterMs + 上游错误体，错误体不进 onChunk', async () => {
  seedAccounts([7110]);
  resetScript();
  const errBody = JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'slow down' } });
  script.push(
    TOKEN_OK('TK7110'),
    () => ({ status: 429, headers: { 'guard-retry-after-ms': '4000' }, body: errBody }),
  );
  const chunks = [];
  let seenStatus = 0;
  let seenHeaders = null;
  const r = await pool.callStreamWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [], stream: true }, (c) => chunks.push(c),
    {
      model: 'model-text', maxAttempts: 1,
      onStatus: (code, headers) => { seenStatus = code; seenHeaders = headers; },
    });
  assert.strictEqual(seenStatus, 429);
  assert.strictEqual(seenHeaders['guard-retry-after-ms'], '4000');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 429);
  assert.ok(r.retryAfterMs > 3000 && r.retryAfterMs <= 4000);
  assert.strictEqual(chunks.length, 0, '4xx 错误体不交给终端 onChunk');
  assert.ok(String(r.raw || '').includes('slow down'), '末次错误体随结果带出');
  assert.strictEqual(r.json && r.json.error && r.json.error.message, 'slow down');
  const st = statePool.status(7110);
  assert.strictEqual(st.cooling, true);
  assert.strictEqual(st.cool_kind, 'soft');
});

process.on('exit', () => {
  try {
    require('../../src/pool').pool.close();
  } catch (e) { /* 忽略 */ }
  https.request = realRequest;
});
