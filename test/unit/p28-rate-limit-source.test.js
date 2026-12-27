// test/unit/p28-rate-limit-source.test.js - issue #35「dumate 只能发一条消息，然后就 429」
// 的离线复现与来源标记回归（2026-12-27，P28 批）。
//
// 背景：用户报「发一条消息后就 429」。离线可复现的机制是——第一次请求撞上游
// 429 → 账号进本地软冷却 → 第二次请求**根本没出网**，被本网关的「全池软冷却
// 短路」挡成 429。两次 429 的响应体形状完全相同（type/code 一致），请求日志里
// 也都记 `error:'upstream_error'`，用户与排障的人分不清「上游限我」还是「我
// 自己拦的」。
//
// 本文件锁四件事：
//   1. **复现核心路径**：单账号连续撞上游 429，冷却生效后的下一条被网关短路
//      挡成 429，且来源标 `gateway`（与上游 429 的 `upstream` 区分）。
//      **P34 起口径变了**：首次 429 不再冷却（容忍），所以复现需要两次上游
//      429 才进入冷却，第三条才短路——旧断言「第一条后即冷却」是 P34 要修的
//      行为本身（见 docs/LANDING-2026-12-28-P34.md §2）；
//   2. **failoverSummary 的来源判据**：全池软冷却短路 → 'gateway'；所有尝试都
//      吃上游 429 → 'upstream'；
//   3. **fallback-web 的透传与合成**：有上游错误体时体逐字节透传（P13-2 口径
//      不动），来源由响应头表达；无上游错误体时合成体带 `source`；
//   4. **单账号排队上限**：单账号时 maxAttempts=3 但实际只尝试 1 次（tried
//      集合挡掉后续），第二条必然走短路。
//
// 全离线：劫持 https.request 按剧本回包，不触真实上游、不花积分。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const EventEmitter = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-p28-rls-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;
delete process.env.DUMATE_DUMATE_STREAM_IDLE_MS;

const pool = require('../../src/web-pool');
const statePool = require('../../src/pool').pool;
const { callWebPool } = require('../../src/fallback-web');
const pe = require('../../src/protocol-error');

// ---------------- https.request 劫持（同 web-pool-resilience.test.js） ----------------
const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const entry = script.shift();
  reqlog.push({ path: opts.path });
  const state = { destroyed: false, timers: [] };
  const clearTimers = () => { for (const t of state.timers) clearTimeout(t); state.timers.length = 0; };
  const timer = (ms, fn) => {
    const t = setTimeout(() => { if (state.destroyed) return; fn(); }, ms);
    state.timers.push(t);
  };
  const req = new EventEmitter();
  req.write = () => {};
  req.destroy = () => { state.destroyed = true; clearTimers(); };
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

function resetScript() { script.length = 0; reqlog.length = 0; }
const gwCalls = () => reqlog.filter((r) => r.path.includes('/chat/completions')).length;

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

function collect(emitter) {
  const chunks = [];
  emitter.on('data', (c) => chunks.push(String(c)));
  let ended = false;
  const endedP = new Promise((r) => emitter.once('end', () => { ended = true; r(); }));
  return { chunks, endedP, wasEnded: () => ended };
}

process.on('exit', () => {
  try { statePool.close(); } catch (e) { /* 忽略 */ }
  https.request = realRequest;
});

// ---------------- 1. 复现核心路径：连续撞上游 429，冷却后在位请求被网关短路 ----------------
test('复现 issue #35：单账号连撞两条上游 429 后冷却，第三条被网关短路（不发上游）', async () => {
  seedAccounts([8201]);
  resetScript();
  const limited = () => ({
    status: 429,
    headers: { 'guard-retry-after-ms': '60000' },
    body: JSON.stringify({ error: { code: 'user_rate_limit_exceeded', message: 'upstream limited' } }),
  });
  script.push(TOKEN_OK('TK8201'), limited, limited);

  const body = { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] };

  // 第一条：真打了上游，吃 429；P34 口径下首次容忍、账号仍可选。
  const first = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text', maxAttempts: 1 });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.status, 429, '第一条：上游 429 原样返回');
  assert.strictEqual(first.rateLimitSource, 'upstream', '第一条：来源是上游（真打了上游）');
  assert.strictEqual(gwCalls(), 1, '第一条：发生了一次上游调用');
  let st = statePool.status(8201);
  assert.strictEqual(st.cooling, false, '第一条：P34 容忍，不冷却');

  // 第二条：又真打上游，吃 429 → 进入软冷却（60s，RA 60000 夹取后）。
  const second = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(second.status, 429, '第二条：仍是上游 429');
  assert.strictEqual(second.rateLimitSource, 'upstream');
  assert.strictEqual(gwCalls(), 2, '第二条：真的又发了上游（旧口径这里已被本地挡掉）');
  st = statePool.status(8201);
  assert.strictEqual(st.cooling, true, '第二条后账号进入软冷却');
  assert.strictEqual(st.cool_kind, 'soft', '是软冷却（429 语义）');

  // 第三条：清空脚本（若还打上游就会拿不到回包而失败），验证短路不发上游。
  resetScript();
  const third = await pool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(third.ok, false);
  assert.strictEqual(third.status, 429, '第三条：被挡成 429');
  assert.strictEqual(third.rateLimitSource, 'gateway', '第三条：来源是网关（本次没出网，短路挡的）');
  assert.strictEqual(gwCalls(), 0, '第三条：没有发起任何上游调用（短路）');
  assert.ok(/限流冷却/.test(third.error), `第三条的错误文案说明是冷却短路 → ${third.error}`);
  assert.ok(third.retryAfterMs > 0, '第三条：给出剩余可重试时长');
});

// ---------------- 2. failoverSummary 的来源判据 ----------------
test('failoverSummary：全池软冷却短路 → gateway；所有尝试都吃上游 429 → upstream', async () => {
  // 全池软冷却短路：errors 为空，走 allCoolingInfo 分支。
  // 直接构造：先让账号进冷却，再调一次（errors 会为空）。
  // 这里用纯函数层面的判据：errors 为空 + allCoolingInfo 命中 → 'gateway'。
  // 通过上面复现用例已覆盖，这里再锁一次 errors 非空的分支。
  const all429 = [
    { status: 429, retryAfterMs: 5000 },
    { status: 429, retryAfterMs: 7000 },
  ];
  // failoverSummary 是模块内私有函数，通过 callWithFailover 的多账号全 429 路径触发。
  // 多账号：两个号都回 429，errors 非空 → 'upstream'。
  seedAccounts([8202, 8203]);
  resetScript();
  script.push(
    TOKEN_OK('TK8202'), () => ({ status: 429, headers: { 'guard-retry-after-ms': '5000' }, body: '{"error":{"message":"r1"}}' }),
    TOKEN_OK('TK8203'), () => ({ status: 429, headers: { 'guard-retry-after-ms': '7000' }, body: '{"error":{"message":"r2"}}' }),
  );
  const r = await pool.callWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [] }, { model: 'model-text', maxAttempts: 2 });
  assert.strictEqual(r.status, 429);
  assert.strictEqual(r.attempts, 2, '两个账号都尝试过');
  assert.strictEqual(r.rateLimitSource, 'upstream', '所有尝试都吃上游 429 → 来源是上游');
  assert.ok(r.retryAfterMs >= 4000 && r.retryAfterMs <= 5000, '取最早可重试时长');
});

// ---------------- 3. fallback-web：透传体不动，合成体带 source ----------------
test('fallback-web：无上游错误体时合成 429 体带 source，响应头带来源', async () => {
  const realCall = pool.callWithFailover;
  // 桩：返回网关短路形状（无上游错误体，errors 为空）
  pool.callWithFailover = async () => ({
    ok: false, status: 429, error: '没有可用账号（全部处于限流冷却中）',
    retryAfterMs: 8000, rateLimitSource: 'gateway',
  });
  try {
    const { emitter, done, ready, flush } = callWebPool({ stream: false, model: 'model-text', messages: [] }, {});
    const c = collect(emitter);
    await ready;
    assert.strictEqual(emitter.statusCode, 429);
    assert.strictEqual(emitter.headers['X-Dumate-Rate-Limit-Source'], 'gateway', '响应头带来源');
    assert.strictEqual(emitter.headers['Retry-After'], '8');
    flush();
    await done;
    await c.endedP;
    const j = JSON.parse(c.chunks.join(''));
    assert.strictEqual(j.error.code, 'rate_limit_exceeded', '合成体带稳定 code');
    assert.strictEqual(j.error.source, 'gateway', '合成体带 source');
  } finally { pool.callWithFailover = realCall; }
});

test('fallback-web：有上游错误体时逐字节透传（P13-2 口径），来源由响应头表达', async () => {
  const realCall = pool.callWithFailover;
  const upstreamBody = JSON.stringify({ error: { code: 'user_rate_limit_exceeded', message: 'upstream says slow' } });
  pool.callWithFailover = async () => ({
    ok: false, status: 429, error: '所有账号均被限流',
    retryAfterMs: 3000, rateLimitSource: 'upstream',
    raw: upstreamBody, json: JSON.parse(upstreamBody),
  });
  try {
    const { emitter, done, ready, flush } = callWebPool({ stream: false, model: 'model-text', messages: [] }, {});
    const c = collect(emitter);
    await ready;
    assert.strictEqual(emitter.statusCode, 429);
    assert.strictEqual(emitter.headers['X-Dumate-Rate-Limit-Source'], 'upstream', '透传分支来源由头表达');
    flush();
    await done;
    await c.endedP;
    // 体逐字节透传，不注入 source（P13-2 口径不动）
    assert.strictEqual(c.chunks.join(''), upstreamBody, '上游错误体原样透传，未被改写');
    const j = JSON.parse(c.chunks.join(''));
    assert.strictEqual(j.error.source, undefined, '透传体不带 source 字段（来源靠头）');
  } finally { pool.callWithFailover = realCall; }
});

// ---------------- 4. 单账号排队上限：maxAttempts=3 但实际只尝试 1 次 ----------------
test('单账号排队上限：maxAttempts=3 时实际只尝试 1 次（tried 集合挡掉后续）', async () => {
  seedAccounts([8204]);
  resetScript();
  script.push(
    TOKEN_OK('TK8204'),
    () => ({ status: 429, headers: { 'guard-retry-after-ms': '5000' }, body: '{"error":{"message":"r"}}' }),
  );
  const r = await pool.callWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [] }, { model: 'model-text', maxAttempts: 3 });
  assert.strictEqual(r.status, 429);
  assert.strictEqual(r.attempts, 1, '单账号时只尝试 1 次（tried 集合挡住后续，无第二个号可换）');
  assert.strictEqual(gwCalls(), 1, '只打了一次网关');
});

// ---------------- 5. protocol-error：source 只在 429 出现 ----------------
test('upstreamErrorBody：429 带 source，非 429 不引入 source 字段', () => {
  const oai429 = pe.upstreamErrorBody({}, '/v1/chat/completions', 429, 'slow', { source: 'upstream' });
  assert.strictEqual(oai429.body.error.source, 'upstream', 'OpenAI 429 带 source');
  assert.deepStrictEqual(Object.keys(oai429.body.error).sort(), ['code', 'message', 'source', 'type']);

  const oai502 = pe.upstreamErrorBody({}, '/v1/chat/completions', 502, 'boom', { source: 'upstream' });
  assert.strictEqual(oai502.body.error.source, undefined, '非 429 不引入 source 字段');
  assert.deepStrictEqual(Object.keys(oai502.body.error).sort(), ['code', 'message', 'type']);

  const anth429 = pe.upstreamErrorBody({ headers: {} }, '/v1/messages', 429, 'slow', { source: 'gateway' });
  assert.strictEqual(anth429.body.error.source, 'gateway', 'Anthropic 429 带 source');

  const gg429 = pe.upstreamErrorBody({}, '/v1beta/models/x:generateContent', 429, 'slow', { source: 'upstream' });
  assert.strictEqual(gg429.body.error.source, 'upstream', 'Google 429 带 source');
  assert.deepStrictEqual(Object.keys(gg429.body.error).sort(), ['code', 'message', 'source', 'status']);
});

test('rateLimitSourceField / rateLimitSourceHeaders：非法来源不输出', () => {
  assert.deepStrictEqual(pe.rateLimitSourceField(429, 'upstream'), { source: 'upstream' });
  assert.deepStrictEqual(pe.rateLimitSourceField(429, 'gateway'), { source: 'gateway' });
  assert.deepStrictEqual(pe.rateLimitSourceField(429, 'bogus'), {}, '非法来源不输出');
  assert.deepStrictEqual(pe.rateLimitSourceField(502, 'upstream'), {}, '非 429 不输出');
  assert.deepStrictEqual(pe.rateLimitSourceHeaders('upstream'), { 'X-Dumate-Rate-Limit-Source': 'upstream' });
  assert.deepStrictEqual(pe.rateLimitSourceHeaders(''), {}, '空来源不输出头');
});
