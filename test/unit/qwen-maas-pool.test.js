// test/unit/qwen-maas-pool.test.js - MaaS 链路接池选号（2026-12-30，P62 ①）
//
// P61 登记的已知缺口：MaaS 链路只调 `authStore.preferred()`，**不过 Key 的
// `account_allowlist`，也不走池的冷却/熔断/轮换**。本批把它做成**默认关**的
// 开关 `DUMATE_QWENWORK_MAAS_POOL`：
//
//   - 关闭（未设）：行为与 P61 逐字一致——只用一个 preferred 账号，
//     `findUsable` 都不调用，白名单不生效；
//   - 开启：与 `index.send` 复用同一套 `filterCandidatesByKey` /
//     `pickCandidate` / `noteSuccess` / `noteError` / `release`，白名单、
//     冷却、故障转移全部生效；显式 `opts.account` 仍然直接用它（测试/探针）。
//
// 全部离线：deps.post 模拟换票、deps.postStream 模拟聊天，不发任何真实请求。
const { test, beforeEach } = require('node:test');
const assert = require('assert');
const {
  A, B, maas, channelPool, pool,
  fakeStore, fakeDeps, resetPool, stubIndexSend,
} = require('./helpers/maas-fixtures');

beforeEach(() => {
  delete process.env.DUMATE_QWENWORK_MAAS_POOL;
  resetPool();
});

test('默认关：只用 preferred；白名单不含 preferred → 不换票、回落应用链路（不读 findUsable）', async () => {
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  // 白名单只放行 B——P68 起默认路径也应用白名单：preferred(A) 不放行，
  // 不得拿 A 换票/发 MaaS，而是回落应用链路（由它按同一白名单选号）。
  const key = { id: 9, account_allowlist: [String(B.id)] };
  const payload = { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false };
  const opts = { key, deps, reqId: 'r-off' };
  let got = null;
  const restore = stubIndexSend(async (p, c, o) => { got = { p, c, o }; return { fallback: true }; });
  try {
    const r = await maas.send(payload, null, opts);
    assert.deepStrictEqual(r, { fallback: true });
    assert.ok(got, '白名单不放行 preferred 时必须回落应用链路');
    assert.strictEqual(got.p, payload, '回落必须原样带同一 payload');
    assert.strictEqual(got.o, opts, '回落必须原样带同一 opts');
    assert.deepStrictEqual(seen.posts, [], '白名单不放行 preferred → 不得发 MaaS');
    assert.deepStrictEqual(seen.mints, [], '不得拿被白名单排除的账号换票');
    assert.strictEqual(calls.findUsable, 0, '默认关不得进入池选号');
    assert.strictEqual(calls.preferred, 1);
  } finally { restore(); }
});

test('开启：白名单过滤生效，选中被放行的账号', async () => {
  process.env.DUMATE_QWENWORK_MAAS_POOL = '1';
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  const key = { id: 9, account_allowlist: [String(B.id)] };
  const r = await maas.send(
    { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false },
    null,
    { key, deps, reqId: 'r-allow' },
  );
  assert.strictEqual(r.choices[0].message.content, 'hi');
  assert.strictEqual(calls.findUsable, 1, '开启后必须走池候选');
  assert.deepStrictEqual(seen.mints, ['Bearer at-B'], '白名单只放行 B');
  assert.deepStrictEqual(seen.posts, ['Bearer ticket-B']);
});

test('开启：冷却中的账号被跳过，不撞一次失败', async () => {
  process.env.DUMATE_QWENWORK_MAAS_POOL = '1';
  // 把 A 打进软冷却（429）：池选号必须直接选 B
  channelPool.noteError('qwenwork', A.id, { status: 429, message: 'rate limited', model: 'pro' });
  const { store } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  const r = await maas.send(
    { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false },
    null,
    { deps, reqId: 'r-cool' },
  );
  assert.strictEqual(r.choices[0].message.content, 'hi');
  assert.deepStrictEqual(seen.mints, ['Bearer at-B'], '冷却账号 A 不该被换票/请求');
  assert.deepStrictEqual(seen.posts, ['Bearer ticket-B']);
});

test('开启：401 换票后仍失败 → 故障转移到下一个账号（onAccount 两次）', async () => {
  process.env.DUMATE_QWENWORK_MAAS_POOL = '1';
  const { store } = fakeStore(A);
  // 池的选号是**加权随机**的，所以不断言「先 A 后 B」：只断言「第一个账号吃
  // 401（重换后仍失败）→ 必须换到另一个账号并成功」，与选中顺序无关。
  const seen = { mints: [], posts: [] };
  const post = async (url, body, headers) => {
    seen.mints.push(headers.Authorization);
    const who = String(headers.Authorization || '').replace(/^Bearer /, '').replace(/^at-/, '');
    return {
      status: 201,
      raw: JSON.stringify({
        access_token: `ticket-${who}`,
        base_url: 'https://api9.qwenwork.cn',
        session_id: `sid-${who}`,
        expires_at_ms: Date.now() + 7200000,
      }),
    };
  };
  const postStream = async (url, body, headers, onChunk) => {
    seen.posts.push(headers.Authorization);
    if (seen.posts.length === 1) return { status: 401, headers: {}, raw: '{"error":"expired"}' };
    if (onChunk) onChunk('{"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}');
    return { status: 200, headers: {}, raw: 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n' };
  };
  const accounts = [];
  const r = await maas.send(
    { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false },
    null,
    {
      deps: { authStore: store, post, postStream },
      reqId: 'r-failover',
      onAccount: (name, id) => accounts.push(`${name}:${id}`),
    },
  );
  assert.strictEqual(r.choices[0].message.content, 'hi');
  assert.strictEqual(seen.posts.length, 2, '第一个账号 401 后必须再试一个');
  assert.notStrictEqual(seen.posts[0], seen.posts[1], '必须换到**另一个**账号（不能拿同一个号重复打）');
  const ids = accounts.map((x) => x.split(':')[1]);
  assert.strictEqual(new Set(ids).size, 2, 'onAccount 必须按实际尝试的账号上报（两个不同账号）');
  assert.strictEqual(seen.mints.filter((x) => /^Bearer at-/.test(x)).length >= 2, true, '两个账号都要换票');
});

test('开启：流式已吐帧后失败 → 不换号（e.sent 语义），只发一次请求', async () => {
  process.env.DUMATE_QWENWORK_MAAS_POOL = '1';
  const { store } = fakeStore(A);
  const { deps, seen } = fakeDeps(store, { fail: () => 'after-frames' });
  const frames = [];
  await assert.rejects(
    () => maas.send(
      { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: true },
      (f) => frames.push(f),
      { deps, reqId: 'r-sent' },
    ),
    (e) => e.sent === true,
  );
  assert.strictEqual(seen.posts.length, 1, '已吐过帧不能再换号重来（只发一次请求）');
  assert.ok(frames.some((f) => /半句/.test(f)), '已发出的帧仍是有效的');
});

test('开启：全部账号失败 → 错误带上最后一个上游状态码（429）', async () => {
  process.env.DUMATE_QWENWORK_MAAS_POOL = '1';
  const { store } = fakeStore(A);
  const { deps, seen } = fakeDeps(store, { fail: () => 429 });
  await assert.rejects(
    () => maas.send(
      { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false },
      null,
      { deps, reqId: 'r-all429' },
    ),
    (e) => {
      assert.strictEqual(e.statusCode, 429);
      return true;
    },
  );
  assert.strictEqual(seen.posts.length, 2, '两个账号都要试一次');
});

test('开启：全部换票失败 → 回落应用链路，且不冷却账号（MaaS 故障不连坐主链路）', async () => {
  process.env.DUMATE_QWENWORK_MAAS_POOL = '1';
  const { store } = fakeStore(A);
  const idx = require('../../src/qwenwork/index');
  const orig = idx.send;
  let fallback = 0;
  idx.send = async () => { fallback++; return { fallback: true }; };
  const deps = {
    authStore: store,
    loadFile: () => null, // 不碰 DPAPI
    post: async () => ({ status: 500, raw: '{"error":"mint down"}' }),
    postStream: async () => ({ status: 200, headers: {}, raw: '' }),
  };
  try {
    const r = await maas.send(
      { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false },
      null,
      { deps, reqId: 'r-nocred' },
    );
    assert.deepStrictEqual(r, { fallback: true });
    assert.strictEqual(fallback, 1, '全部拿不到票 → 回落应用链路');
    const st = pool.status(channelPool.uidOf('qwenwork', A.id));
    assert.notStrictEqual(st.state, 'cooling', '换票失败不该把同池的应用链路账号打冷');
  } finally { idx.send = orig; }
});

test('显式 opts.account：即使开关开启也直接用它，不进池选号', async () => {
  process.env.DUMATE_QWENWORK_MAAS_POOL = '1';
  const { store, calls } = fakeStore(A);
  const { deps, seen } = fakeDeps(store);
  const r = await maas.send(
    { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: false },
    null,
    { account: B, deps, reqId: 'r-explicit' },
  );
  assert.strictEqual(r.choices[0].message.content, 'hi');
  assert.strictEqual(calls.findUsable, 0, '显式账号路径不读池');
  assert.deepStrictEqual(seen.posts, ['Bearer ticket-B']);
});
