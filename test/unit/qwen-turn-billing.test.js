// test/unit/qwen-turn-billing.test.js - 逐轮账单归因（2026-12-30，P61 ⑧-b）
//
// 锁五件事：
//   1. 端点形状：站点域 `qwenwork.cn`（不是 gateway）、路径
//      `/user/billings/sessions/{sid}/turns/{tid}/details`、桌面端请求头；
//   2. 结算判据：404 / 空 details / 正数 = 还没算完；负数 = 实扣；
//   3. 轮询：注入的时刻表按顺序打，结算即停；401/403 直接放弃；
//   4. 落账形状：`source:'turn'`、`transaction_amount` 原值（带符号 0.0001）、
//      `total` = |amount|、req_id 可配对；
//   5. 接线：maas.send 成功后**异步**触发（不阻塞响应），失败/未结算不落账。
const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const turnBilling = require('../../src/qwenwork/turn-billing');

function tmpData() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p61-turn-'));
  process.env.DUMATE_ADMIN_DATA = dir;
  return {
    dir,
    rows() {
      try {
        return fs.readFileSync(path.join(dir, 'qwenwork-credits.jsonl'), 'utf8')
          .split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch (e) { return []; }
    },
    restore() { delete process.env.DUMATE_ADMIN_DATA; },
  };
}

test('端点与请求头：站点域 + 桌面端身份（不是 MaaS 分片、不是 gateway）', () => {
  const url = turnBilling.detailsUrl('sid/1', 'turn 2');
  assert.ok(url.startsWith('https://qwenwork.cn/user/billings/sessions/'));
  assert.ok(url.includes('/sessions/sid%2F1/turns/turn%202/details'), '两个 id 都要编码');
  const h = turnBilling.billingHeaders('oauth-token');
  assert.strictEqual(h.Authorization, 'Bearer oauth-token');
  assert.strictEqual(h['x-client-source'], 'desktop');
  assert.strictEqual(h['x-mule-language'], 'zh-CN');
  assert.ok(/^QwenWork\//.test(h['User-Agent']), 'UA 要带 QwenWork/ 前缀');
});

test('结算判据：404/空 details/正数 = 未结算；负数 = 实扣且保留 0.0001 精度', () => {
  assert.deepStrictEqual(turnBilling.parseDetails({ status: 404 }), { settled: false, status: 404, pending: true });
  const empty = turnBilling.parseDetails({ status: 200, body: JSON.stringify({ data: { transaction_amount: 0, details: [] } }) });
  assert.strictEqual(empty.settled, false);
  assert.strictEqual(empty.pending, true);
  const positive = turnBilling.parseDetails({ status: 200, body: JSON.stringify({ data: { transaction_amount: 1.2, details: [{ amount: 1.2 }] } }) });
  assert.strictEqual(positive.settled, false, '正数不能当消耗');
  const ok = turnBilling.parseDetails({
    status: 200,
    body: JSON.stringify({ data: { transaction_amount: -0.0012, details: [{ amount: -0.0012 }] } }),
  });
  assert.strictEqual(ok.settled, true);
  assert.strictEqual(ok.credits, 0.0012);
  assert.strictEqual(ok.amount, -0.0012);
  // 字符串数值也认（社区实现两种都兼容）
  const str = turnBilling.parseDetails({ status: 200, body: JSON.stringify({ data: { transaction_amount: '-0.0100', details: [{}] } }) });
  assert.strictEqual(str.settled, true);
  assert.strictEqual(str.credits, 0.01);
});

test('轮询：按注入时刻表重试，结算即停；401 立即放弃', async () => {
  let calls = 0;
  const sleeps = [];
  const r = await turnBilling.fetchTurnDetails({
    token: 't', sessionId: 's', turnId: 'u',
    deps: {
      offsets: [0, 10, 20],
      now: () => 0,
      sleep: async (ms) => { sleeps.push(ms); },
      get: async () => {
        calls++;
        if (calls === 1) return { status: 404 };
        if (calls === 2) return { status: 200, body: JSON.stringify({ data: { transaction_amount: 0, details: [] } }) };
        return { status: 200, body: JSON.stringify({ data: { transaction_amount: -0.5, details: [{ amount: -0.5 }] } }) };
      },
    },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.credits, 0.5);
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(sleeps, [10, 20]);

  let n = 0;
  const bad = await turnBilling.fetchTurnDetails({
    token: 't', sessionId: 's', turnId: 'u',
    deps: { offsets: [0, 0, 0], now: () => 0, sleep: async () => {}, get: async () => { n++; return { status: 401 }; } },
  });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(n, 1, '鉴权失败重试也是同一个答案');
  assert.strictEqual(bad.error, 'unauthorized');
});

test('落账：source=turn、transaction_amount 原值、total=|amount|、req_id 可配对', async () => {
  const data = tmpData();
  try {
    const entry = await turnBilling.attributeTurn({
      account: { id: 3, nickname: 'qw', accessToken: 'oauth' },
      reqId: 'req-9',
      sessionId: 'sid-9',
      turnId: 'turn-9',
      model: 'pro',
      startedAt: Date.now() - 100,
      durationMs: 1234,
      deps: {
        offsets: [0], now: () => 0, sleep: async () => {},
        get: async () => ({ status: 200, body: JSON.stringify({ data: { transaction_amount: -0.0042, details: [{ amount: -0.0042 }] } }) }),
      },
    });
    assert.ok(entry);
    const rows = data.rows();
    assert.strictEqual(rows.length, 1);
    const r = rows[0];
    assert.strictEqual(r.req_id, 'req-9');
    assert.strictEqual(r.source, 'turn');
    assert.strictEqual(r.total, 0.0042);
    assert.strictEqual(r.transaction_amount, -0.0042);
    assert.strictEqual(r.turn_id, 'turn-9');
    assert.strictEqual(r.session_id, 'sid-9');
    assert.strictEqual(r.account_id, 3);
    assert.strictEqual(r.ms, 1234, 'ms 记请求耗时（调用方传），不是归因时刻差');
    assert.strictEqual(r.account.name, 'qw');
    // 与请求日志配对的索引口径同源
    const idx = require('../../src/qwenwork/credits').indexByReqId();
    assert.strictEqual(idx.get('req-9').total, 0.0042);
  } finally { data.restore(); }
});

test('未结算 / 缺 req_id / 开关关闭：一律不落账且不抛', async () => {
  const data = tmpData();
  try {
    const never = async () => ({ status: 404 });
    const a = await turnBilling.attributeTurn({
      account: { id: 1 }, reqId: 'r', sessionId: 's', turnId: 't',
      deps: { offsets: [0], now: () => 0, sleep: async () => {}, get: never },
    });
    assert.strictEqual(a, null);
    const b = await turnBilling.attributeTurn({
      account: { id: 1 }, reqId: '', sessionId: 's', turnId: 't',
      deps: { offsets: [0], now: () => 0, sleep: async () => {}, get: never },
    });
    assert.strictEqual(b, null, '没有 req_id 无法配对，不该写');
    process.env.DUMATE_QWENWORK_TURN_BILLING = '0';
    try {
      const c = await turnBilling.attributeTurn({
        account: { id: 1 }, reqId: 'r2', sessionId: 's', turnId: 't',
        deps: { offsets: [0], now: () => 0, sleep: async () => {},
          get: async () => ({ status: 200, body: JSON.stringify({ data: { transaction_amount: -1, details: [{}] } }) }) },
      });
      assert.strictEqual(c, null);
    } finally { delete process.env.DUMATE_QWENWORK_TURN_BILLING; }
    assert.strictEqual(data.rows().length, 0);
  } finally { data.restore(); }
});

test('接线：maas.send 成功后异步归因，不阻塞响应；免费档不查账单', async () => {
  const data = tmpData();
  const prev = { m: process.env.DUMATE_QWENWORK_MAAS, b: process.env.DUMATE_QWENWORK_TURN_BILLING };
  process.env.DUMATE_QWENWORK_MAAS = '1';
  process.env.DUMATE_QWENWORK_TURN_BILLING = '1';
  const maasPath = require.resolve('../../src/qwenwork/maas');
  delete require.cache[maasPath];
  const maas = require('../../src/qwenwork/maas');
  maas._resetMint();
  const ACCOUNT = { id: 5, nickname: 'n', accessToken: 'oauth-token' };
  const mint = () => ({
    status: 201,
    raw: JSON.stringify({ access_token: 'mm', base_url: 'https://api9.qwenwork.cn', session_id: 'sid-x', expires_at_ms: Date.now() + 3600000 }),
  });
  let billed = 0;
  const billing = {
    offsets: [0], now: () => 0, sleep: async () => {},
    get: async (url) => {
      billed++;
      assert.ok(url.includes('/sessions/sid-x/turns/'), '账单要按 mint 回来的 session + turn 查');
      return { status: 200, body: JSON.stringify({ data: { transaction_amount: -0.02, details: [{ amount: -0.02 }] } }) };
    },
  };
  const postStream = async () => ({ status: 200, raw: 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' });
  try {
    const res = await maas.send(
      { model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }], stream: false },
      null,
      { account: ACCOUNT, reqId: 'req-wire', startedAt: Date.now(), deps: { post: mint, postStream, billing } },
    );
    assert.strictEqual(res.choices[0].message.content, 'ok', '主响应不等归因');
    // 归因是 fire-and-forget：等一个 tick
    for (let i = 0; i < 20 && data.rows().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(billed, 1);
    const rows = data.rows();
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].req_id, 'req-wire');
    assert.strictEqual(rows[0].transaction_amount, -0.02);

    // 免费档（minimax）不查账单：换号再发一次
    maas._resetMint();
    const before = billed;
    await maas.send(
      { model: 'minimax3.1flash', messages: [{ role: 'user', content: 'hi' }], stream: false },
      null,
      { account: ACCOUNT, reqId: 'req-free', deps: { post: mint, postStream, billing } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(billed, before, '免费档上游不出账单行，不该轮询');
  } finally {
    maas._resetMint();
    delete require.cache[maasPath];
    if (prev.m === undefined) delete process.env.DUMATE_QWENWORK_MAAS; else process.env.DUMATE_QWENWORK_MAAS = prev.m;
    if (prev.b === undefined) delete process.env.DUMATE_QWENWORK_TURN_BILLING; else process.env.DUMATE_QWENWORK_TURN_BILLING = prev.b;
    data.restore();
  }
});
