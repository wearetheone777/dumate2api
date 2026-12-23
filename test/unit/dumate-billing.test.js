// test/unit/dumate-billing.test.js - 搭子计费自检纯函数（2026-11-01）
//
// 搭子没有标称倍率（上游不吐 price_factor），探针只给实测「每千 token 积分
// 成本」。四态判定与 billedRate 边界在这里钉死。
const { test } = require('node:test');
const assert = require('node:assert');
const billing = require('../../src/dumate-billing');

test('billedRate：cost ÷ (tokens/1000)，四位小数', () => {
  assert.equal(billing.billedRate(0.5, 1000), 0.5);
  assert.equal(billing.billedRate(0.05, 500), 0.1);
  assert.equal(billing.billedRate(1, 3), 333.3333, '短请求噪声大——四位小数保留可判读的精度');
  assert.equal(billing.billedRate(0.136, 91), 1.4945);
});

test('billedRate：测不到的边界如实 null（不编 0）', () => {
  assert.equal(billing.billedRate(null, 1000), null);
  assert.equal(billing.billedRate(0.5, 0), null);
  assert.equal(billing.billedRate(0.5, undefined), null);
});

test('verdictOf：四态判定（unmeasured/zero/negative/ok），负值不粉饰', () => {
  assert.deepEqual(billing.verdictOf(null), { state: 'unmeasured' });
  assert.deepEqual(billing.verdictOf(0), { state: 'zero' });
  assert.deepEqual(billing.verdictOf(-0.3), { state: 'negative' });
  assert.deepEqual(billing.verdictOf(0.37), { state: 'ok' });
});

// ---------------------------------------------------------------------------
// 实测倍率历史 / 过期快照 / 漂移（2026-12-23，#32 积分消耗异常可观测性）
//
// 搭子没有标称倍率，上游改价只能在两次实测之间看出来。缓存里只剩一个数字时
// 「变了」无从发现——这三件事把「上次测于何时 / 已过期 / 较上次变化多少」
// 落成可断言的数据。
// ---------------------------------------------------------------------------
const fs = require('node:fs');
const { makeTmpData } = require('../helpers/tmpdata');

function withRateFile(fn) {
  const tmp = makeTmpData('rate-drift');
  process.env.DUMATE_DUMATE_RATE_FILE = tmp.file('rate-cache.json');
  try { return fn(tmp.file('rate-cache.json')); }
  finally { delete process.env.DUMATE_DUMATE_RATE_FILE; }
}

test('漂移：两次不同测量写进 history，deltaPct = (新-旧)/旧', () => {
  withRateFile(() => {
    const t0 = Date.now() - 20 * 86400000;
    billing.saveRateEntry('model-text', { pointsPerKOut: 4.0, tokens: 'old', measuredAt: t0 });
    billing.saveRateEntry('model-text', { pointsPerKOut: 3.0, tokens: 'new' });
    const e = billing.readRateCache()['deepseek-v4.1-flash-low-latency'];
    assert.equal(e.history.length, 2, '历史两条：旧值 + 新值');
    assert.deepEqual(e.history.map((h) => h.value), [4, 3]);
    const snap = billing.rateSnapshotForTarget('model-text');
    assert.equal(snap.stale, false);
    assert.equal(snap.value, 3);
    assert.equal(snap.drift.prev, 4);
    assert.equal(snap.drift.deltaPct, -25, '3 相对 4 是 -25%（变便宜）');
  });
});

test('漂移：同值重复测量不堆同样本，只刷新时刻', () => {
  withRateFile(() => {
    billing.saveRateEntry('model-text', { pointsPerKOut: 2.0, tokens: 'a' });
    billing.saveRateEntry('model-text', { pointsPerKOut: 2.0, tokens: 'b' });
    billing.saveRateEntry('model-text', { pointsPerKOut: 2.0, tokens: 'c' });
    const e = billing.readRateCache()['deepseek-v4.1-flash-low-latency'];
    assert.equal(e.history.length, 1, '同样的值不算「变了」');
    assert.equal(billing.rateSnapshotForTarget('model-text').drift, null, '没变过就不编变化率');
  });
});

test('过期快照：rateValueForTarget 仍如实 null，但 rateSnapshotForTarget 带 stale + 上次值', () => {
  withRateFile(() => {
    const old = Date.now() - 10 * 86400000;
    billing.saveRateEntry('model-text', { pointsPerKOut: 2.02, tokens: 'x', measuredAt: old });
    assert.equal(billing.rateValueForTarget('model-text'), null, '过期数字不能当新鲜用');
    const snap = billing.rateSnapshotForTarget('model-text');
    assert.equal(snap.stale, true);
    assert.equal(snap.value, 2.02, '过期了也要能说出上次测到的是多少');
    assert.equal(snap.ageDays, 10);
    assert.equal(snap.measuredAt, old);
  });
});

test('历史功能上线前的老缓存：第一次新测量自动补旧值，漂移不丢', () => {
  withRateFile((file) => {
    const old = Date.now() - 15 * 86400000;
    // 模拟老缓存：只有当前值 + measuredAt，没有 history
    fs.writeFileSync(file, JSON.stringify({
      'deepseek-v4.1-flash-low-latency': { pointsPerKOut: 4.0, measuredAt: old, tokens: 'legacy' },
    }));
    billing.saveRateEntry('model-text', { pointsPerKOut: 2.0, tokens: 'new' });
    const snap = billing.rateSnapshotForTarget('model-text');
    assert.equal(snap.value, 2.0);
    assert.equal(snap.drift.prev, 4.0, '补进历史的旧值参与了比较');
    assert.equal(snap.drift.deltaPct, -50);
  });
});

test('漂移：两种口径（pts/1k_out 与 pts/1k_tok）各有各的历史，不混比', () => {
  withRateFile(() => {
    billing.saveRateEntry('model-text', { pointsPerKOut: 2.0, tokens: 'out-1' });
    billing.saveRateEntry('model-text', { billed: 3.5, tokens: 'tok-1' });
    billing.saveRateEntry('model-text', { pointsPerKOut: 2.5, tokens: 'out-2' });
    const snap = billing.rateSnapshotForTarget('model-text');
    assert.equal(snap.unit, 'pts/1k_out');
    assert.equal(snap.drift.prev, 2.0, '只跟同口径的上一条比，不拿 billed 3.5 当「上次」');
  });
});

test('历史条数封顶，不会无限增长', () => {
  withRateFile(() => {
    for (let i = 1; i <= billing.RATE_HISTORY_MAX + 5; i++) {
      billing.saveRateEntry('model-text', { pointsPerKOut: i });
    }
    const e = billing.readRateCache()['deepseek-v4.1-flash-low-latency'];
    assert.equal(e.history.length, billing.RATE_HISTORY_MAX);
    assert.equal(e.history[e.history.length - 1].value, billing.RATE_HISTORY_MAX + 5);
  });
});
