// test/unit/p34-tolerated-429.test.js - 429 冷却的业界口径（P34，2026-12-28）
//
// 背景：旧口径「首次 429 就软冷却 5 分钟」把一次瞬时限流放大成账号 5 分钟
// 不可用——同池第二个请求根本不出网，被全池软冷却短路挡成本地 429（issue #35）。
// 本批改成：
//   1. 容忍：连续第 1 次 429 不冷却；第 2 次起才冷却；
//   2. 指数退避 + 抖动：带 Retry-After → clamp(RA,10s,300s)；不带 →
//      clamp(30s·2^(连续次数-1),30s,300s)；再乘 (1 + rand×0.1)；
//   3. 网关侧 429（source=gateway）不计拒绝次数、不冷却账号；
//   4. 连续成功 3 次才把「连续 429 次数」清零。
//
// 全离线：池级用例用假时钟（createPool({now})），web-pool 级用例劫持
// https.request 按剧本回包。不触真实上游、不花积分。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const EventEmitter = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-p34-soft429-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;
delete process.env.DUMATE_DUMATE_STREAM_IDLE_MS;
// 抖动关掉：本文件要断言精确时长；抖动区间由纯函数用例单独锁。
process.env.DUMATE_SOFT_429_JITTER = '0';

const soft429 = require('../../src/soft-429');
const { createPool } = require('../../src/pool');
const webPool = require('../../src/web-pool');
const statePool = require('../../src/pool').pool;

const TOLERANT = { softPolicy: 'tolerant' };
const BASE_CFG = {
  tolerance: 1, baseMs: 30000, raMinMs: 10000, maxMs: 300000, jitterRatio: 0, okReset: 3,
};

// ---------------- https.request 劫持（同 p28/web-pool-resilience） ----------------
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
      res.emit('data', spec.body == null ? '{}' : spec.body);
      if (spec.end !== false) res.emit('end');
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

// ============================================================================
// 1. 纯策略：容忍 / 指数 / RA 优先与夹取 / 抖动区间
// ============================================================================
test('computeDelay：首次 429 容忍（delay=0），第 2 次起 30s·2^(n-1)，封顶 300s', () => {
  const cfg = { ...BASE_CFG };
  assert.deepStrictEqual(
    soft429.computeDelay({ consecutive429: 1, cfg, rand: 0 }),
    { delayMs: 0, basis: 'tolerated', bareMs: 0 },
    '首次 429 不冷却',
  );
  assert.strictEqual(soft429.computeDelay({ consecutive429: 2, cfg, rand: 0 }).delayMs, 60000,
    '第 2 次 = 30s × 2^1');
  assert.strictEqual(soft429.computeDelay({ consecutive429: 3, cfg, rand: 0 }).delayMs, 120000);
  assert.strictEqual(soft429.computeDelay({ consecutive429: 4, cfg, rand: 0 }).delayMs, 240000);
  assert.strictEqual(soft429.computeDelay({ consecutive429: 5, cfg, rand: 0 }).delayMs, 300000,
    '第 5 次起封顶 300s');
  assert.strictEqual(soft429.computeDelay({ consecutive429: 99, cfg, rand: 0 }).delayMs, 300000,
    '大计数不溢出、不突破封顶');
});

test('computeDelay：Retry-After 优先并夹到 [10s, 300s]', () => {
  const cfg = { ...BASE_CFG };
  const ra = (ms) => soft429.computeDelay({ consecutive429: 2, retryAfterMs: ms, cfg, rand: 0 });
  assert.strictEqual(ra(60000).delayMs, 60000, 'RA 在区间内原样用（优先于指数 60s，虽然同值）');
  assert.strictEqual(ra(60000).basis, 'retry-after');
  assert.strictEqual(ra(2000).delayMs, 10000, 'RA 低于下限 → 10s');
  assert.strictEqual(ra(3600000).delayMs, 300000, 'RA 高于上限（上游可给 1h~14h）→ 300s');
  // 反证：不带 RA 才是指数（第 3 次 120s），带了 30s 就按 30s（夹取后）
  assert.strictEqual(ra(30000).delayMs, 30000);
  assert.strictEqual(soft429.computeDelay({ consecutive429: 3, cfg, rand: 0 }).delayMs, 120000);
});

test('computeDelay：抖动只加不减，落在 [d, 1.1d]', () => {
  const cfg = { ...BASE_CFG, jitterRatio: 0.1 };
  const at = (rand) => soft429.computeDelay({ consecutive429: 2, cfg, rand }).delayMs;
  assert.strictEqual(at(0), 60000, 'rand=0 → 无抖动');
  assert.strictEqual(at(0.5), 63000, 'rand=0.5 → +5%');
  const hi = at(0.999);
  assert.ok(hi >= 60000 && hi <= 66000, `rand→1 仍在 0~10% 区间 → ${hi}`);
  assert.ok(hi > 60000, '只加不减');
});

test('computeDelay：tolerance=0 退化成「首次即冷却」；okReset 不影响单次计算', () => {
  const cfg = { ...BASE_CFG, tolerance: 0 };
  assert.strictEqual(soft429.computeDelay({ consecutive429: 1, cfg, rand: 0 }).delayMs, 30000,
    '容忍 0 次 → 首次 429 就 30s');
});

test('soft-429.load：env 合法值生效、非法值回落默认（不产生 NaN/反向区间）', () => {
  const old = { ...process.env };
  try {
    process.env.DUMATE_SOFT_429_TOLERANCE = '0';
    process.env.DUMATE_SOFT_429_BASE_MS = '15000';
    process.env.DUMATE_SOFT_429_MAX_MS = '90000';
    process.env.DUMATE_SOFT_429_OK_RESET = '5';
    process.env.DUMATE_SOFT_429_JITTER = '0.25';
    let cfg = soft429.load();
    assert.strictEqual(cfg.tolerance, 0);
    assert.strictEqual(cfg.baseMs, 15000);
    assert.strictEqual(cfg.maxMs, 90000);
    assert.strictEqual(cfg.okReset, 5);
    assert.strictEqual(cfg.jitterRatio, 0.25);

    process.env.DUMATE_SOFT_429_TOLERANCE = 'abc';
    process.env.DUMATE_SOFT_429_BASE_MS = '';
    process.env.DUMATE_SOFT_429_JITTER = 'x';
    process.env.DUMATE_SOFT_429_MAX_MS = '1000'; // 小于 base 默认 30s
    cfg = soft429.load();
    assert.strictEqual(cfg.tolerance, soft429.DEFAULTS.tolerance, '非法 → 默认');
    assert.strictEqual(cfg.baseMs, soft429.DEFAULTS.baseMs);
    assert.strictEqual(cfg.jitterRatio, soft429.DEFAULTS.jitterRatio);
    assert.strictEqual(cfg.maxMs, cfg.baseMs, 'max < base 时抬到 base，clamp 不会反向');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    for (const [k, v] of Object.entries(old)) process.env[k] = v;
  }
});

// ============================================================================
// 2. 池级：假时钟，锁状态机行为（成功清零 / 冷却不叠加 / revive 清计数）
// ============================================================================
test('池级：首次容忍、第 2 次冷却 60s、冷却中不叠加、第 3 次 120s', () => {
  let NOW = 1_700_000_000_000;
  const p = createPool({ now: () => NOW, file: null, soft429: { ...BASE_CFG }, random: () => 0 });
  const e = (msg) => p.noteError('a', { kind: 'soft', status: 429, message: msg }, TOLERANT);

  e('第一次');
  let st = p.status('a');
  assert.strictEqual(st.cooling, false, '首次 429 不冷却');
  assert.strictEqual(st.soft_429_streak, 1);
  assert.strictEqual(st.err_total, 1, '上游 429 仍计入拒绝次数');

  NOW += 1000;
  e('第二次');
  st = p.status('a');
  assert.strictEqual(st.cooling, true, '第 2 次进入冷却');
  assert.strictEqual(st.cool_kind, 'soft');
  assert.strictEqual(st.until, NOW + 60000, '30s × 2^(2-1) = 60s');
  const until2 = st.until;

  NOW += 1000;
  e('冷却中再撞');
  st = p.status('a');
  assert.strictEqual(st.until, until2, '冷却中不叠加、不延长');
  assert.strictEqual(st.soft_429_streak, 2, '冷却中的 429 不再加计数');

  NOW = until2 + 1;
  e('第三次');
  st = p.status('a');
  assert.strictEqual(st.until, NOW + 120000, '第 3 次 = 30s × 2^2 = 120s');
});

test('池级：连续成功 3 次才清零连续 429 计数（单次成功不清）', () => {
  let NOW = 1_700_000_000_000;
  const p = createPool({ now: () => NOW, file: null, soft429: { ...BASE_CFG }, random: () => 0 });
  const fail = () => p.noteError('b', { kind: 'soft', status: 429, message: '429' }, TOLERANT);

  fail(); fail();
  assert.strictEqual(p.status('b').soft_429_streak, 2);
  NOW += 61_000; // 让冷却自然到期（不挡 noteSuccess）

  p.noteSuccess('b');
  p.noteSuccess('b');
  assert.strictEqual(p.status('b').soft_429_streak, 2, '两次成功不清零');
  p.noteSuccess('b');
  assert.strictEqual(p.status('b').soft_429_streak, 0, '第 3 次成功清零');
  assert.strictEqual(p.status('b').soft_ok_streak, 0, '计数同轮回零');

  fail();
  const st = p.status('b');
  assert.strictEqual(st.cooling, false, '清零后再撞 429 又是「首次」，重新容忍');
  assert.strictEqual(st.soft_429_streak, 1);
});

test('池级：revive 清容忍计数；不传 softPolicy 的调用方仍是旧口径（直连四通道）', () => {
  let NOW = 1_700_000_000_000;
  const p = createPool({ now: () => NOW, file: null, soft429: { ...BASE_CFG }, random: () => 0 });
  p.noteError('c', { kind: 'soft', status: 429, message: '429' }, TOLERANT);
  p.noteError('c', { kind: 'soft', status: 429, message: '429' }, TOLERANT);
  assert.strictEqual(p.status('c').soft_429_streak, 2);
  p.revive('c');
  let st = p.status('c');
  assert.strictEqual(st.soft_429_streak, 0, 'revive 清容忍计数');
  assert.strictEqual(st.cooling, false);

  // 旧口径对照：直连四通道（channel-pool）不带 softPolicy → 首次无 RA 429 就冷却
  p.noteError('qwenwork:x', { kind: 'soft', status: 429, message: '429' });
  st = p.status('qwenwork:x');
  assert.strictEqual(st.cooling, true, '旧口径首次 429 就冷却（直连通道行为不变）');
  assert.strictEqual(st.soft_streak, 1, '旧口径用 soft_streak');
  assert.strictEqual(st.soft_429_streak, 0, '旧口径不动容忍计数');
});

// ============================================================================
// 3. 网关侧 429 不冷却账号（web-pool.markFailure 守卫）
// ============================================================================
test('gateway 429：不计拒绝次数、不加计数、不冷却（上游 429 照常计数）', () => {
  const id = 9401;
  seedAccounts([id]);
  statePool.revive(id);
  const before = statePool.status(id);

  const out = webPool.markFailure(id, {
    status: 429, message: '没有可用账号（全部处于限流冷却中）', rateLimitSource: 'gateway',
  });
  assert.strictEqual(out, false);
  let st = statePool.status(id);
  assert.strictEqual(st.err_total, before.err_total, '网关 429 不计入拒绝次数');
  assert.strictEqual(st.soft_429_streak, 0, '不加连续 429 计数');
  assert.strictEqual(st.cooling, false, '不冷却账号');

  // 正对照：上游 429 照常进状态机（首次容忍 = 计数 1、不冷却）
  webPool.markFailure(id, { status: 429, message: 'upstream limited' });
  st = statePool.status(id);
  assert.strictEqual(st.err_total, before.err_total + 1, '上游 429 计入拒绝次数');
  assert.strictEqual(st.soft_429_streak, 1);
  assert.strictEqual(st.cooling, false, '首次容忍');
  statePool.revive(id);
});

// ============================================================================
// 4. 端到端（web-pool）：两次上游 429 后冷却；第三次短路成 gateway 429，
//    响应头带来源 / Retry-After，且账号计数不再增加
// ============================================================================
test('web-pool：首次 429 容忍、第 2 次冷却、第 3 次被短路成 gateway 429（带来源头与 Retry-After）', async () => {
  const id = 9402;
  seedAccounts([id]);
  statePool.revive(id);
  resetScript();
  script.push(
    TOKEN_OK('TK9402'),
    () => ({ status: 429, headers: { 'guard-retry-after-ms': '60000' }, body: '{"error":{"message":"limited"}}' }),
    () => ({ status: 429, headers: { 'guard-retry-after-ms': '60000' }, body: '{"error":{"message":"limited"}}' }),
  );

  const body = { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] };
  const r1 = await webPool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(r1.status, 429);
  assert.strictEqual(r1.rateLimitSource, 'upstream');
  assert.strictEqual(r1.retryAfterMs, 60000, '首次 429 即使不冷却，响应仍如实带上游的 Retry-After');
  let st = statePool.status(id);
  assert.strictEqual(st.cooling, false, '第 1 次：不冷却（旧口径这里是 5 分钟）');
  assert.strictEqual(st.soft_429_streak, 1);
  assert.strictEqual(gwCalls(), 1);

  const r2 = await webPool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(r2.status, 429);
  st = statePool.status(id);
  assert.strictEqual(st.cooling, true, '第 2 次：进入冷却');
  assert.ok(Math.abs((st.until - Date.now()) - 60000) < 2000, `冷却 60s（RA 60000）→ ${st.until - Date.now()}`);
  assert.ok(r2.retryAfterMs > 50000 && r2.retryAfterMs <= 60000, `第 2 条响应给剩余时长 → ${r2.retryAfterMs}`);
  assert.strictEqual(gwCalls(), 2, '第 2 条真的又打了上游（旧口径这里不出网）');
  const errTotal = st.err_total;

  // 第 3 条：全池软冷却短路 —— 不发上游、来源 gateway、带 Retry-After
  resetScript();
  const r3 = await webPool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
  assert.strictEqual(r3.status, 429);
  assert.strictEqual(r3.rateLimitSource, 'gateway', '短路 429 的来源是网关');
  assert.ok(r3.retryAfterMs > 0, '短路 429 带 Retry-After');
  assert.strictEqual(gwCalls(), 0, '短路不发起上游调用');
  assert.strictEqual(statePool.status(id).err_total, errTotal, '网关 429 不增加账号拒绝次数');
  assert.strictEqual(statePool.status(id).soft_429_streak, 2, '网关 429 不加连续计数');

  // 响应面的来源头与 Retry-After（P28 的 source 字段在 HTTP 出口的落点）
  const { callWebPool } = require('../../src/fallback-web');
  const { emitter, done, ready, flush } = callWebPool({ stream: false, model: 'model-text', messages: [] }, {});
  await ready;
  assert.strictEqual(emitter.statusCode, 429);
  assert.strictEqual(emitter.headers['X-Dumate-Rate-Limit-Source'], 'gateway');
  assert.ok(Number(emitter.headers['Retry-After']) >= 1, 'Retry-After 是正整数秒');
  flush();
  await done;
});

test('web-pool：Retry-After 优先并夹到上限（600s → 300s；2s → 10s）', async () => {
  const mk = async (id, ra) => {
    seedAccounts([id]);
    statePool.revive(id);
    resetScript();
    script.push(
      TOKEN_OK(`TK${id}`),
      () => ({ status: 429, headers: { 'guard-retry-after-ms': String(ra) }, body: '{"error":{"message":"l"}}' }),
      () => ({ status: 429, headers: { 'guard-retry-after-ms': String(ra) }, body: '{"error":{"message":"l"}}' }),
    );
    const body = { model: 'model-text', messages: [] };
    await webPool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
    await webPool.callWithFailover('/chat/completions', 'POST', body, { model: 'model-text' });
    return statePool.status(id);
  };

  const hi = await mk(9403, 600000);
  assert.ok(Math.abs((hi.until - Date.now()) - 300000) < 2000, `RA 600s 夹到 300s → ${hi.until - Date.now()}`);

  const lo = await mk(9404, 2000);
  assert.ok(Math.abs((lo.until - Date.now()) - 10000) < 2000, `RA 2s 抬到 10s → ${lo.until - Date.now()}`);
});

process.on('exit', () => {
  try { statePool.close(); } catch (e) { /* 忽略 */ }
  https.request = realRequest;
});
