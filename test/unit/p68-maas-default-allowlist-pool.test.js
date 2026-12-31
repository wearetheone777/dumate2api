// test/unit/p68-maas-default-allowlist-pool.test.js - MaaS 默认路径补白名单与池冷却（P68，2026-12-31）
//
// P61 §7 登记的 MaaS 缺口：默认关 `DUMATE_QWENWORK_MAAS_POOL` 时，默认路径
// （`sendSingle`）绕过 Key 的 `account_allowlist` 与池的冷却/熔断。P68 在默认
// 路径的换票前补两道只读闸门，并保持「正常情况下仍只用 preferred 一个号」：
//
//   - 白名单不放行（含显式 `opts.account`）→ 不换票/不发 MaaS，回落应用链路；
//   - 非显式账号在池里不可用（冷却/熔断/模型负缓存/凭证失效/禁用暂停/在途满）
//     → 回落应用链路（应用链路按同一池状态选号）；
//   - 通过后仍只打这一个账号；成功/真实上游 HTTP 错误按 sendPooled 同口径喂池，
//     换票失败（NO_CRED）/网络层不喂池，探针不写型惩罚。
//
// 全部离线：deps.post 模拟换票、deps.postStream 模拟聊天，不发任何真实请求。
const { test, beforeEach } = require('node:test');
const assert = require('assert');
const {
  A, B, maas, channelPool, pool,
  fakeStore, fakeDeps, resetPool, stubIndexSend,
} = require('./helpers/maas-fixtures');

const CHANNEL = 'qwenwork';
const payloadOf = () => ({ model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false });
const statusOf = (id) => pool.status(channelPool.uidOf(CHANNEL, id));

beforeEach(() => {
  delete process.env.DUMATE_QWENWORK_MAAS_POOL;
  delete A.lastError;
  delete B.lastError;
  resetPool();
});

test('默认路径 + 白名单不含 preferred：不换票/不发 MaaS，回落应用链路（同一 payload+opts）', async () => {
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  const key = { id: 9, account_allowlist: [String(B.id)] };
  const payload = payloadOf();
  const opts = { key, deps, reqId: 'p68-allow-fallback' };
  let got = null;
  const restore = stubIndexSend(async (p, c, o) => { got = { p, c, o }; return { fallback: true }; });
  try {
    const r = await maas.send(payload, null, opts);
    assert.deepStrictEqual(r, { fallback: true });
    assert.ok(got, '必须回落应用链路');
    assert.strictEqual(got.p, payload, '回落必须原样带同一 payload');
    assert.strictEqual(got.o, opts, '回落必须原样带同一 opts');
    assert.deepStrictEqual(seen.mints, [], '不得拿被白名单排除的 preferred 换票');
    assert.deepStrictEqual(seen.posts, [], '不得发 MaaS');
    assert.strictEqual(calls.preferred, 1);
    assert.strictEqual(calls.findUsable, 0, '默认关仍不进入池选号');
  } finally { restore(); }
});

test('默认路径 + 白名单挡空：回落应用链路后抛 403 account_not_allowed', async () => {
  const { store } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  const auth = require('../../src/qwenwork/auth');
  const origFind = auth.findUsable;
  auth.findUsable = () => [A]; // 应用链路只有 A，而白名单只放行 B → 全被挡
  try {
    await assert.rejects(
      () => maas.send(payloadOf(), null, {
        key: { id: 9, account_allowlist: [String(B.id)] },
        deps,
        reqId: 'p68-allow-403',
      }),
      (e) => {
        assert.strictEqual(e.statusCode, 403);
        assert.strictEqual(e.code, 'account_not_allowed');
        return true;
      },
    );
    assert.deepStrictEqual(seen.mints, [], '全被挡时不得换票');
    assert.deepStrictEqual(seen.posts, [], '全被挡时不得发 MaaS');
  } finally { auth.findUsable = origFind; }
});

test('默认路径 + 白名单含 preferred：仍走 MaaS（正常路径不变）', async () => {
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  const r = await maas.send(payloadOf(), null, {
    key: { id: 9, account_allowlist: [String(A.id)] },
    deps,
    reqId: 'p68-allow-ok',
  });
  assert.strictEqual(r.choices[0].message.content, 'hi');
  assert.deepStrictEqual(seen.mints, ['Bearer at-A']);
  assert.deepStrictEqual(seen.posts, ['Bearer ticket-A']);
  assert.strictEqual(calls.findUsable, 0, '默认路径仍只用 preferred，不进池选号');
});

test('默认路径 + 无白名单：仍走 MaaS（回归）', async () => {
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  const r = await maas.send(payloadOf(), null, { deps, reqId: 'p68-no-allow' });
  assert.strictEqual(r.choices[0].message.content, 'hi');
  assert.deepStrictEqual(seen.mints, ['Bearer at-A']);
  assert.deepStrictEqual(seen.posts, ['Bearer ticket-A']);
  assert.strictEqual(calls.preferred, 1);
  assert.strictEqual(calls.findUsable, 0);
});

test('默认路径 + preferred 池冷却（429）：不撞 MaaS，回落应用链路', async () => {
  channelPool.noteError(CHANNEL, A.id, { status: 429, message: 'rate limited', model: 'pro' });
  assert.strictEqual(statusOf(A.id).state, 'cooling', '前提：A 在池里处于冷却态');
  const { store } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  let fallback = 0;
  const restore = stubIndexSend(async () => { fallback++; return { fallback: true }; });
  try {
    const r = await maas.send(payloadOf(), null, { deps, reqId: 'p68-cool' });
    assert.deepStrictEqual(r, { fallback: true });
    assert.strictEqual(fallback, 1);
    assert.deepStrictEqual(seen.mints, [], '冷却账号不得被换票');
    assert.deepStrictEqual(seen.posts, [], '冷却账号不得被发 MaaS');
  } finally { restore(); }
});

test('默认路径 + preferred 模型级负缓存：不撞 MaaS，回落应用链路；换模型仍可用', async () => {
  channelPool.noteError(CHANNEL, A.id, {
    status: 403, message: 'Model is not available for this user', model: 'pro',
  });
  const { store } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  let fallback = 0;
  const restore = stubIndexSend(async () => { fallback++; return { fallback: true }; });
  try {
    const r = await maas.send(payloadOf(), null, { deps, reqId: 'p68-model-block' });
    assert.deepStrictEqual(r, { fallback: true });
    assert.strictEqual(fallback, 1);
    assert.deepStrictEqual(seen.mints, [], '模型负缓存命中不得换票');
    assert.deepStrictEqual(seen.posts, [], '模型负缓存命中不得发 MaaS');

    // 换一个模型：负缓存是按 (账号, 模型) 一格，flash 不该被 pro 的负缓存挡住
    const r2 = await maas.send(
      { model: 'flash', messages: [{ role: 'user', content: 'hi' }], stream: false },
      null, { deps, reqId: 'p68-model-block-2' },
    );
    assert.strictEqual(r2.choices[0].message.content, 'hi');
    assert.deepStrictEqual(seen.posts, ['Bearer ticket-A']);
  } finally { restore(); }
});

test('默认路径 MaaS 成功：noteSuccess 清掉既有失败计数与 lastError 标记', async () => {
  // 两次 5xx 但未达熔断阈值（3）：账号仍健康、过得了池闸门，breaker.fails 记 2
  channelPool.noteError(CHANNEL, A.id, { status: 500, message: 'boom', model: 'pro' });
  channelPool.noteError(CHANNEL, A.id, { status: 500, message: 'boom', model: 'pro' });
  assert.strictEqual(statusOf(A.id).breaker_fails, 2, '前提：既有失败计数 2');
  A.lastError = '旧错误';
  const { store, calls } = fakeStore(A);
  const { deps } = fakeDeps(store);
  const r = await maas.send(payloadOf(), null, { deps, reqId: 'p68-success' });
  assert.strictEqual(r.choices[0].message.content, 'hi');
  assert.strictEqual(statusOf(A.id).breaker_fails, 0, '成功必须喂池清掉既有失败计数');
  assert.ok(calls.patches.some((p) => p.id === A.id && p.lastError === ''),
    '成功必须清掉账号上的 lastError 标记');
});

test('默认路径 MaaS 真实上游 HTTP 错误（非 probe）：账号进池冷却，下次回落应用链路', async () => {
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store, { fail: () => 429 });
  let fallback = 0;
  const restore = stubIndexSend(async () => { fallback++; return { fallback: true }; });
  try {
    await assert.rejects(
      () => maas.send(payloadOf(), null, { deps, reqId: 'p68-429' }),
      (e) => e.statusCode === 429,
    );
    assert.strictEqual(statusOf(A.id).state, 'cooling', '真实上游 429 必须喂池进冷却');
    assert.ok(calls.patches.some((p) => p.id === A.id && p.lastError && p.lastError.length > 0),
      '失败必须写 lastError 标记');
    assert.strictEqual(fallback, 0, '首个请求本身不回落，错误原样抛出');

    const r = await maas.send(payloadOf(), null, { deps, reqId: 'p68-429-next' });
    assert.deepStrictEqual(r, { fallback: true });
    assert.strictEqual(fallback, 1, '冷却后下一次请求回落应用链路');
    assert.strictEqual(seen.posts.length, 1, '冷却后不得再拿该账号打 MaaS');
    assert.strictEqual(seen.mints.length, 1, '冷却后也不该再换票');
  } finally { restore(); }
});

test('默认路径 + probe 真实上游 HTTP 错误：不写型惩罚，下次仍走 MaaS', async () => {
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store, { fail: () => 429 });
  await assert.rejects(
    () => maas.send(payloadOf(), null, { deps, probe: true, reqId: 'p68-probe-1' }),
    (e) => e.statusCode === 429,
  );
  const st = statusOf(A.id);
  assert.notStrictEqual(st.state, 'cooling', '探针失败不得把账号打冷');
  assert.strictEqual(st.err_total, 0, '探针不得写 err_total（noteError 未调）');
  assert.strictEqual(pool.lastPickAt(channelPool.uidOf(CHANNEL, A.id)), 0,
    '选号闸门只读，不得 markPicked');
  assert.strictEqual(calls.patches.length, 0, '探针不得写 lastError');

  // 没有冷却拦截：第二次探针仍打到 MaaS（不是回落）
  await assert.rejects(
    () => maas.send(payloadOf(), null, { deps, probe: true, reqId: 'p68-probe-2' }),
    (e) => e.statusCode === 429,
  );
  assert.strictEqual(seen.posts.length, 2, '探针失败后仍能继续打 MaaS（未冷却）');
});

test('默认路径换票失败 NO_CRED：回落应用链路且不冷却（既有行为回归）', async () => {
  const { store } = fakeStore(A);
  let fallback = 0;
  const restore = stubIndexSend(async () => { fallback++; return { fallback: true }; });
  const deps = {
    authStore: store,
    loadFile: () => null,
    post: async () => ({ status: 500, raw: '{"error":"mint down"}' }),
    postStream: async () => ({ status: 200, headers: {}, raw: '' }),
  };
  try {
    const r = await maas.send(payloadOf(), null, { deps, reqId: 'p68-nocred' });
    assert.deepStrictEqual(r, { fallback: true });
    assert.strictEqual(fallback, 1, '拿不到票必须回落应用链路');
    const st = statusOf(A.id);
    assert.notStrictEqual(st.state, 'cooling', '换票失败不得把同池主链路账号打冷');
    assert.strictEqual(st.err_total, 0, '换票失败（code 0）不喂池');
  } finally { restore(); }
});

test('显式 opts.account：白名单仍约束；不受池冷却拦截', async () => {
  const { store } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);

  // 白名单只放行 A，显式指定 B → 不得拿 B 换票，回落应用链路
  let fallback = 0;
  const restore = stubIndexSend(async () => { fallback++; return { fallback: true }; });
  try {
    const r = await maas.send(payloadOf(), null, {
      account: B,
      key: { id: 9, account_allowlist: [String(A.id)] },
      deps,
      reqId: 'p68-explicit-allow',
    });
    assert.deepStrictEqual(r, { fallback: true });
    assert.strictEqual(fallback, 1);
    assert.deepStrictEqual(seen.mints, [], '显式账号也不得越过白名单换票');
    assert.deepStrictEqual(seen.posts, [], '显式账号也不得越过白名单发 MaaS');
  } finally { restore(); }

  // 显式账号即使被池冷却也不受拦截（单测/探针语义）
  channelPool.noteError(CHANNEL, B.id, { status: 429, message: 'rate limited', model: 'pro' });
  assert.strictEqual(statusOf(B.id).state, 'cooling');
  const r2 = await maas.send(payloadOf(), null, { account: B, deps, reqId: 'p68-explicit-cool' });
  assert.strictEqual(r2.choices[0].message.content, 'hi');
  assert.deepStrictEqual(seen.posts, ['Bearer ticket-B']);
});
