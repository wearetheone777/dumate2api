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
// P34：429 冷却改成容忍 + 指数 + 抖动；本文件的断言要精确时长，抖动关掉。
// 抖动区间由 test/unit/p34-tolerated-429.test.js 的纯函数用例单独锁。
process.env.DUMATE_SOFT_429_JITTER = '0';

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

test('callWithFailover：guard-retry-after-ms 优先于 retry-after → 第 2 次 429 按显式头冷却', async () => {
  seedAccounts([7101]);
  resetScript();
  const limited = () => ({
    status: 429,
    headers: { 'guard-retry-after-ms': '25000', 'retry-after': '2' },
    body: JSON.stringify({ error: { code: 'user_rate_limit_exceeded', message: 'too many' } }),
  });
  script.push(TOKEN_OK('TK7101'), limited, limited);
  const body = { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] };
  // P34：首次 429 容忍（不冷却），第二次才冷却——两次的 Retry-After 都应是
  // guard 头的 25s（而不是 retry-after 的 2s）。
  const first = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(first.status, 429, '全账号 429 不再折叠成 502');
  assert.strictEqual(first.retryAfterMs, 25000, `按 guard 毫秒（不是 retry-after 的 2s）→ ${first.retryAfterMs}`);
  assert.strictEqual(statePool.status(7101).cooling, false, '首次 429 容忍');
  const r = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 429);
  assert.ok(r.retryAfterMs > 20000 && r.retryAfterMs <= 25000,
    `第 2 次按显式头冷却 → ${r.retryAfterMs}`);
  assert.ok(String(r.raw || '').includes('too many'), '末次上游错误体随结果带出');
  assert.strictEqual(r.json && r.json.error && r.json.error.message, 'too many');
  const st = statePool.status(7101);
  assert.strictEqual(st.cooling, true, '第 2 次后账号进入冷却');
  assert.strictEqual(st.cool_kind, 'soft', '是软冷却（429 语义）');
  assert.ok(st.until - Date.now() > 20000, '冷却时长采用显式头');
});

test('callWithFailover：多账号连续全 429 → 首次都容忍，第 2 轮各自冷却 + 最小 retryAfterMs', async () => {
  seedAccounts([7102, 7103]);
  resetScript();
  const limited = (ms) => () => ({ status: 429, headers: { 'guard-retry-after-ms': String(ms) }, body: '{"error":{"message":"r"}}' });
  script.push(TOKEN_OK('TK7102'), limited(5000), TOKEN_OK('TK7103'), limited(6000));
  const body = { model: 'model-text', messages: [] };
  const r1 = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text', maxAttempts: 2 });
  assert.strictEqual(r1.status, 429);
  assert.strictEqual(r1.attempts, 2, '两个账号都尝试过');
  assert.ok(r1.retryAfterMs >= 5000 && r1.retryAfterMs <= 6000, `首次容忍时按上游头回时长 → ${r1.retryAfterMs}`);
  assert.strictEqual(statePool.status(7102).cooling, false, '首次 429 两个号都容忍');
  assert.strictEqual(statePool.status(7103).cooling, false);

  // 第 2 轮：都吃 429 → 各自冷却（RA 5000/6000 被抬到下限 10s）
  script.push(limited(5000), limited(6000));
  const r2 = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text', maxAttempts: 2 });
  assert.strictEqual(r2.status, 429);
  assert.ok(r2.retryAfterMs >= 9000 && r2.retryAfterMs <= 10000, `返回最早可重试时长（约 10s）→ ${r2.retryAfterMs}`);
  assert.ok(statePool.status(7102).cooling && statePool.status(7103).cooling, '第 2 轮各自冷却');
  assert.strictEqual(gwCalls(), 4);
});

test('全池软冷却时直接 429（非流式/流式同口径），不发起上游请求', async () => {
  seedAccounts([7104]);
  resetScript();
  const limited = () => ({ status: 429, headers: { 'guard-retry-after-ms': '8000' }, body: '{"error":{"message":"limit"}}' });
  script.push(TOKEN_OK('TK7104'), limited, limited);
  const body = { model: 'model-text', messages: [] };
  // P34：两次上游 429 之后才进冷却（首次容忍）。
  const first = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text', maxAttempts: 1 });
  assert.strictEqual(first.status, 429);
  const pre = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(pre.status, 429);
  resetScript();
  const second = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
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
  // P34：首次 429 容忍（旧口径这里已进 5 分钟软冷却）。
  const st = statePool.status(7110);
  assert.strictEqual(st.cooling, false, '首次 429 不冷却');
  assert.strictEqual(st.soft_429_streak, 1, '连续 429 计数 = 1（第 2 次才冷却）');
});

process.on('exit', () => {
  try {
    require('../../src/pool').pool.close();
  } catch (e) { /* 忽略 */ }
  https.request = realRequest;
});
