// test/unit/qwen-daily-protect.test.js - 额度三桶 + 每日积分保护（2026-12-30，P61 ⑧-a）
//
// 两件事分两组：
//   A. `wallet-buckets.js`：三桶 + 到期时刻的推导（口径来自 cpa-qwenwork 的
//      `quota.go`，按 valid_to 距离 36h / 35d 切分；daily 无批次时按次日 0 点 CST）；
//   B. `protect.js`：开关/阈值、触发、次日恢复、跨日边界、账号隔离、fail-open。
const { test } = require('node:test');
const assert = require('assert');

const buckets = require('../../src/qwenwork/wallet-buckets');
const protect = require('../../src/qwenwork/protect');

const ISO = (ms) => new Date(ms).toISOString();
const CST_OFFSET = 8 * 3600 * 1000;

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  protect._resetLogState();
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    protect._resetLogState();
  }
}

// ---------------- A. 三桶推导 ----------------

test('nextCstMidnight：北京时间次日 0 点（跨日边界）', () => {
  // 2026-12-30 15:59:00Z = 23:59 CST → 次日 00:00 CST = 16:00Z
  assert.strictEqual(ISO(buckets.nextCstMidnight(Date.parse('2026-12-30T15:59:00Z'))), '2026-12-30T16:00:00.000Z');
  // 正好 00:00 CST 时返回「下一个」0 点，不是当下
  assert.strictEqual(ISO(buckets.nextCstMidnight(Date.parse('2026-12-30T16:00:00Z'))), '2026-12-31T16:00:00.000Z');
  // 2026-12-30 17:30Z = 01:30 CST（次日）→ 回到 12-31 16:00Z
  assert.strictEqual(ISO(buckets.nextCstMidnight(Date.parse('2026-12-30T17:30:00Z'))), '2026-12-31T16:00:00.000Z');
});

test('三桶归类：≤36h → daily、≤35d → 30d、其余 → longterm，各取最早', () => {
  const now = Date.parse('2026-12-30T04:00:00Z');
  const w = buckets.classifyWindows([
    { balance: 5, valid_to: ISO(now + 10 * 3600 * 1000) },        // daily
    { balance: 30, valid_to: ISO(now + 20 * 86400000) },          // 30d
    { balance: 30, valid_to: ISO(now + 18 * 86400000) },          // 30d（更早）
    { balance: 50, valid_to: ISO(now + 60 * 86400000) },          // longterm
    { balance: 1, valid_to: 'not-a-date' },                        // 忽略
  ], now);
  assert.strictEqual(ISO(w.dailyResetAt), ISO(now + 10 * 3600 * 1000));
  assert.strictEqual(ISO(w.monthlyResetAt), ISO(now + 18 * 86400000));
  assert.strictEqual(ISO(w.longtermExpiresAt), ISO(now + 60 * 86400000));
  const empty = buckets.classifyWindows(null, now);
  assert.deepStrictEqual(empty, { dailyResetAt: null, monthlyResetAt: null, longtermExpiresAt: null });
});

test('bucketsOf：没有真实每日批次时给次日 0 点兜底，但 dailyWindowActive=false', () => {
  const now = Date.parse('2026-12-30T04:00:00Z');
  const v = buckets.bucketsOf({
    daily: 0, monthly: 777.8767, longterm: 0,
    wallets: [{ balance: 777, valid_to: ISO(now + 20 * 86400000) }],
    nowMs: now,
  });
  assert.strictEqual(v.dailyWindowActive, false);
  assert.strictEqual(ISO(Date.parse(v.dailyResetAt)), ISO(buckets.nextCstMidnight(now)));
  assert.strictEqual(v.monthlyResetAt, ISO(now + 20 * 86400000));
  assert.strictEqual(v.longtermExpiresAt, null);
  assert.deepStrictEqual(v.buckets.map((b) => [b.window, b.balance]), [
    ['daily', 0], ['30d', 777.8767], ['longterm', 0],
  ]);
});

test('bucketsOf：余额未知（null）原样保留，不补 0', () => {
  const v = buckets.bucketsOf({ daily: null, monthly: null, longterm: null, wallets: [], nowMs: 0 });
  assert.deepStrictEqual(v.buckets.map((b) => b.balance), [null, null, null]);
});

// ---------------- B. 每日积分保护 ----------------

const WALLET_OK = (over = {}) => ({ ok: true, daily: 0, monthly: 100, longterm: 10, ...over });

test('默认关：开关/阈值任一未设都不生效，一次余额都不读', async () => {
  await withEnv({
    DUMATE_QWENWORK_DAILY_PROTECT: undefined,
    DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD: undefined,
  }, async () => {
    assert.strictEqual(protect.active(), false);
    let reads = 0;
    const g = await protect.guard([{ id: 1 }], { fetchWallets: async () => { reads++; return WALLET_OK(); } });
    assert.strictEqual(g.active, false);
    assert.strictEqual(g.blocked.size, 0);
    assert.strictEqual(reads, 0, '默认关时绝不读余额');
  });
});

test('阈值 0 / 未设时即便开关打开也不生效（任务口径）', () => withEnv({
  DUMATE_QWENWORK_DAILY_PROTECT: '1',
  DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD: '0',
}, () => {
  assert.strictEqual(protect.enabled(), true);
  assert.strictEqual(protect.threshold(), 0);
  assert.strictEqual(protect.active(), false);
  const d = protect.decide(WALLET_OK({ daily: 0 }), { threshold: 0 });
  assert.strictEqual(d.blocked, false);
  assert.strictEqual(d.skipped, 'no_threshold');
}));

test('低阈值触发：daily ≤ 阈值且有 longterm 可保护 → 拦到次日 0 点（CST）', () => withEnv({
  DUMATE_QWENWORK_DAILY_PROTECT: '1',
  DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD: '1',
}, () => {
  const now = Date.parse('2026-12-30T02:00:00Z'); // 10:00 CST
  const d = protect.decide(WALLET_OK({ daily: 0.5, longterm: 500 }), { threshold: 1, nowMs: now });
  assert.strictEqual(d.blocked, true);
  assert.strictEqual(d.resetAtMs, buckets.nextCstMidnight(now));
  assert.strictEqual(d.retryAfterMs, d.resetAtMs - now);
  assert.ok(/每日积分保护/.test(d.reason));
  // 高于阈值不拦
  assert.strictEqual(protect.decide(WALLET_OK({ daily: 1.5, longterm: 500 }), { threshold: 1, nowMs: now }).blocked, false);
}));

test('真的每日批次：按那笔的 valid_to 恢复（不是硬编码 0 点）', () => {
  const now = Date.parse('2026-12-30T02:00:00Z');
  const reset = now + 5 * 3600 * 1000;
  const d = protect.decide(WALLET_OK({
    daily: 0, longterm: 0, dailyWindowActive: true, dailyResetAt: ISO(reset),
  }), { threshold: 1, nowMs: now });
  assert.strictEqual(d.blocked, true, '有真实日批次时可保护它自己');
  assert.strictEqual(d.resetAtMs, reset);
});

test('没有可保护的东西就不拦（真机现状 daily=0 / longterm=0，不能因此封通道）', () => {
  const now = Date.parse('2026-12-30T02:00:00Z');
  const d = protect.decide(WALLET_OK({ daily: 0, longterm: 0, dailyWindowActive: false }), { threshold: 1, nowMs: now });
  assert.strictEqual(d.blocked, false);
  assert.strictEqual(d.skipped, 'nothing_to_protect');
  // 余额未知（坏读）同样不拦——「不知道」不是「用完了」
  assert.strictEqual(protect.decide(WALLET_OK({ daily: null, longterm: 500 }), { threshold: 1, nowMs: now }).skipped, 'daily_unknown');
  assert.strictEqual(protect.decide({ ok: false, error: 'HTTP 401' }, { threshold: 1, nowMs: now }).skipped, 'no_wallet');
});

test('跨日边界：23:59:30 CST 距次日 0 点只剩 30s，Retry-After 仍至少 60s', () => {
  const now = Date.parse('2026-12-30T15:59:30Z');
  const d = protect.decide(WALLET_OK({ daily: 0, longterm: 5 }), { threshold: 1, nowMs: now });
  assert.strictEqual(d.blocked, true);
  assert.strictEqual(d.retryAfterMs, 60000);
  assert.strictEqual(d.resetAtMs, buckets.nextCstMidnight(now));
});

test('账号隔离：只有一个号被拦，另一个照常；余额查询失败 fail-open', async () => withEnv({
  DUMATE_QWENWORK_DAILY_PROTECT: '1',
  DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD: '1',
}, async () => {
  const now = Date.parse('2026-12-30T02:00:00Z');
  const g = await protect.guard([{ id: 1 }, { id: 2 }, { id: 3 }], {
    now: () => now,
    fetchWallets: async ({ account }) => {
      if (account.id === 1) return WALLET_OK({ daily: 0, longterm: 500 });
      if (account.id === 2) return WALLET_OK({ daily: 20, longterm: 500 });
      throw new Error('network down');
    },
  });
  assert.strictEqual(g.active, true);
  assert.deepStrictEqual([...g.blocked.keys()], ['1']);
  assert.strictEqual(g.errors.length, 1);
  assert.strictEqual(g.errors[0].id, '3');
  assert.strictEqual(g.checked, 2);
}));

test('blockedError：429 + 最长的 Retry-After + rateLimitSource=gateway', () => {
  const m = new Map([
    ['1', { reason: '每日积分保护：账号 1', retryAfterMs: 1000 }],
    ['2', { reason: '每日积分保护：账号 2', retryAfterMs: 5000 }],
  ]);
  const e = protect.blockedError(m);
  assert.strictEqual(e.statusCode, 429);
  assert.strictEqual(e.code, 'daily_protect');
  assert.strictEqual(e.retryAfterMs, 5000);
  assert.strictEqual(e.rateLimitSource, 'gateway');
  assert.ok(/每日积分保护/.test(e.message));
});

test('CST 偏移常量与次日 0 点的关系（防时区回归）', () => {
  assert.strictEqual(buckets.CST_OFFSET_MS, CST_OFFSET);
  const now = Date.parse('2026-12-30T00:30:00Z');
  const next = buckets.nextCstMidnight(now);
  // 北京时间 08:30 → 次日 0 点 = 16:00Z 当天
  assert.strictEqual(ISO(next), '2026-12-30T16:00:00.000Z');
});
