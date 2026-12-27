// test/unit/dumate-rate-alert.test.js - rate_drift 规则（2026-12-24，P1-2 / issue #32）
//
// 背景：百度**单向暗改**积分倍率、不发通知。46dd8f2 已能测出漂移（qwen38-flash
// 0.0909 → 0.106 = +16.61%），但只躺在模型页 tooltip 里要人自己看。
// 这条规则把它接进告警面（持久横幅 + 可推送）。
//
// 三条口径纪律：
//   * 无 drift 数据不判（没可比历史 = 未知，既不报「涨了」也不报「没涨」）；
//   * 只报涨价（降价是好消息，报它是噪声）；
//   * 两种单位（pts/1k_out / pts/1k_tok）各自独立判、绝不互比，文案带单位。
//
// 运行：node --test test/unit/dumate-rate-alert.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tmpDir } = require('../helpers/tmpdir');

// rateDriftFacts 读 dumate-rate-cache.json（走 DUMATE_ADMIN_DATA），必须隔离，
// 否则会读到/污染本机真实运行数据。tmpDir 会在进程退出时收尾（test/helpers/tmpdir.js 的约定）
process.env.DUMATE_ADMIN_DATA = tmpDir('rate-alert');

const alerts = require('../../src/admin/alerts');
const billing = require('../../src/dumate-billing');

const NOW = 1_700_000_000_000;
const DAY = 86400000;

/** 一条倍率事实（形状与 dumate-billing.rateDriftFacts 产出一致） */
const row = (over = {}) => ({
  model: 'qwen3.8-flash',
  value: 0.106,
  unit: 'pts/1k_out',
  unitText: '积分/千out',
  source: 'two-point',
  measuredAt: NOW - 3 * DAY,
  ageDays: 3,
  fresh: true,
  stale: false,
  drift: { prev: 0.0909, prevAt: NOW - 20 * DAY, deltaPct: 16.61 },
  ...over,
});

const factsOf = (...rows) => ({
  channels: {}, accounts: [], requests: [], taskFailStreak: 0, rateSnapshot: rows,
});

const hits = (list) => list.filter((a) => a.rule === 'rate_drift');

test('规则清单含 rate_drift；阈值 15% 的依据写进 defaults', () => {
  assert.ok(alerts.RULES.includes('rate_drift'));
  const d = alerts.defaults();
  assert.strictEqual(d.rateDriftPct, 15);
  assert.strictEqual(d.rateDriftLookbackDays, 0, '0 = 不限回看（老数据也提醒）');
  assert.strictEqual(d.rateDriftEnabled, 1, '默认开：门槛是「有没有实测数据」，不是用户意图');
});

test('#32 真机数据：+16.61% → 命中 warn，文案带单位与涨价幅度', () => {
  const list = hits(alerts.evaluate(factsOf(row()), {}, NOW));
  assert.strictEqual(list.length, 1);
  const a = list[0];
  assert.strictEqual(a.level, 'warn');
  assert.strictEqual(a.id, 'rate_drift:qwen3.8-flash:pts/1k_out');
  assert.match(a.message, /0\.106 积分\/千out/);
  assert.match(a.message, /较上次 0\.0909 涨 16\.61%/);
  assert.match(a.message, /测于 3 天前/);
  assert.match(a.message, /无法阻止上游改价/);
});

test('阈值边界：+15% 命中，+14.99% 不命中', () => {
  const hit = hits(alerts.evaluate(factsOf(row({ drift: { prev: 1, prevAt: 0, deltaPct: 15 } })), {}, NOW));
  assert.strictEqual(hit.length, 1);
  const miss = hits(alerts.evaluate(factsOf(row({ drift: { prev: 1, prevAt: 0, deltaPct: 14.99 } })), {}, NOW));
  assert.strictEqual(miss.length, 0);
});

test('+10% 不命中（默认阈值下不吵）', () => {
  const list = hits(alerts.evaluate(factsOf(row({ drift: { prev: 1, prevAt: 0, deltaPct: 10 } })), {}, NOW));
  assert.strictEqual(list.length, 0);
});

test('降价不告警（负漂移是好消息）', () => {
  const list = hits(alerts.evaluate(factsOf(row({ drift: { prev: 1, prevAt: 0, deltaPct: -50 } })), {}, NOW));
  assert.strictEqual(list.length, 0);
});

test('无 drift（没有可比历史）不判 —— 不猜「没涨」也不猜「涨了」', () => {
  assert.strictEqual(hits(alerts.evaluate(factsOf(row({ drift: null })), {}, NOW)).length, 0);
  assert.strictEqual(hits(alerts.evaluate(factsOf(row({ drift: {} })), {}, NOW)).length, 0);
  assert.strictEqual(hits(alerts.evaluate(factsOf(row({ drift: { prev: 1, deltaPct: null } })), {}, NOW)).length, 0);
  assert.strictEqual(hits(alerts.evaluate(factsOf(), {}, NOW)).length, 0);
  assert.strictEqual(hits(alerts.evaluate({ channels: {} }, {}, NOW)).length, 0);
});

test('分母不合法不判（prev<=0 时百分比是编出来的）', () => {
  assert.strictEqual(hits(alerts.evaluate(factsOf(row({ drift: { prev: 0, deltaPct: 99 } })), {}, NOW)).length, 0);
  assert.strictEqual(hits(alerts.evaluate(factsOf(row({ drift: { prev: -1, deltaPct: 99 } })), {}, NOW)).length, 0);
});

test('两种单位各自独立判、不互比，文案各带自己的单位', () => {
  const out = [
    // out 口径涨了 20% → 命中
    row({ unit: 'pts/1k_out', unitText: '积分/千out', value: 2.4, drift: { prev: 2.0, prevAt: 0, deltaPct: 20 } }),
    // tok 口径同一后端降了 → 不命中，且不许拿 out 的 prev 当基准
    row({ unit: 'pts/1k_tok', unitText: '积分/千tok', value: 1.2, drift: { prev: 3.5, prevAt: 0, deltaPct: -65.71 } }),
  ];
  const list = hits(alerts.evaluate(factsOf(...out), {}, NOW));
  assert.strictEqual(list.length, 1, '只有 out 那条命中');
  assert.match(list[0].id, /pts\/1k_out$/);
  assert.match(list[0].message, /积分\/千out/);
});

test('同一后端两种单位都超阈 → 两条独立告警（id 不撞）', () => {
  const out = [
    row({ unit: 'pts/1k_out', drift: { prev: 2, deltaPct: 20 } }),
    row({ unit: 'pts/1k_tok', unitText: '积分/千tok', drift: { prev: 3, deltaPct: 33.33 } }),
  ];
  const list = hits(alerts.evaluate(factsOf(...out), {}, NOW));
  assert.strictEqual(list.length, 2);
  assert.notStrictEqual(list[0].id, list[1].id);
});

test('rateDriftEnabled=0 时整条规则关闭', () => {
  const list = hits(alerts.evaluate(factsOf(row()), { rateDriftEnabled: 0 }, NOW));
  assert.strictEqual(list.length, 0);
});

test('rateDriftLookbackDays：太久以前测的不算「现在涨价」；0=不限', () => {
  const old = row({ ageDays: 40, stale: true, measuredAt: NOW - 40 * DAY });
  assert.strictEqual(hits(alerts.evaluate(factsOf(old), { rateDriftLookbackDays: 30 }, NOW)).length, 0);
  assert.strictEqual(hits(alerts.evaluate(factsOf(old), { rateDriftLookbackDays: 0 }, NOW)).length, 1);
  assert.strictEqual(hits(alerts.evaluate(factsOf(old), { rateDriftLookbackDays: 60 }, NOW)).length, 1);
});

test('rateDriftPct 可配（阈值改 5 后 +10% 就命中）', () => {
  const list = hits(alerts.evaluate(
    factsOf(row({ drift: { prev: 1, deltaPct: 10 } })),
    { rateDriftPct: 5 }, NOW,
  ));
  assert.strictEqual(list.length, 1);
});

test('assess：迟滞需 2 轮才 notify，恢复后重来', () => {
  function fakeIo() {
    let st = { active: {}, lastSent: {}, streaks: {} };
    return { load: () => st, save: (s) => { st = s; }, get state() { return st; } };
  }
  const io = fakeIo();
  const cfg = { hysteresis: 2, silenceMs: DAY };
  const f = factsOf(row());
  const r1 = alerts.assess(f, { config: cfg, now: NOW, io });
  assert.strictEqual(r1.notify.length, 0, '第一轮只攒迟滞');
  assert.strictEqual(r1.candidates.length, 1, '候选已经能看到（界面可显示「疑似」）');
  const r2 = alerts.assess(f, { config: cfg, now: NOW + DAY, io });
  assert.strictEqual(r2.notify.length, 1, '第二轮推送');
  assert.strictEqual(r2.active.length, 1);
  // 上游把价格改回去（或用户重测发现是噪声）→ 连续 2 轮不命中才 resolved
  const r3 = alerts.assess(factsOf(row({ drift: null })), { config: cfg, now: NOW + 2 * DAY, io });
  assert.strictEqual(r3.resolved.length, 0, '第一轮消失只记 clear_streak');
  const r4 = alerts.assess(factsOf(row({ drift: null })), { config: cfg, now: NOW + 3 * DAY, io });
  assert.strictEqual(r4.resolved.length, 1);
  assert.strictEqual(r4.active.length, 0);
});

// ---------------------------------------------------------------------------
// 事实采集端：dumate-billing.rateDriftFacts（只读本地缓存）
// ---------------------------------------------------------------------------
test('rateDriftFacts：两种口径各出一条，跨后端各自成条，零上游调用', () => {
  const fs = require('node:fs');
  fs.mkdirSync(process.env.DUMATE_ADMIN_DATA, { recursive: true });
  const file = path.join(process.env.DUMATE_ADMIN_DATA, 'facts-rate-cache.json');
  fs.writeFileSync(file, JSON.stringify({
    'qwen3.8-flash': {
      pointsPerKOut: 0.106, pointsPerKOutAt: NOW - 3 * DAY,
      billed: 0.09, billedAt: NOW - 4 * DAY,
      history: [
        { at: NOW - 20 * DAY, unit: 'pts/1k_out', value: 0.0909 },
        { at: NOW - 3 * DAY, unit: 'pts/1k_out', value: 0.106 },
        { at: NOW - 30 * DAY, unit: 'pts/1k_tok', value: 0.05 },
        { at: NOW - 4 * DAY, unit: 'pts/1k_tok', value: 0.09 },
      ],
    },
    'glm-5.2': { billed: 1.0, billedAt: NOW - DAY, history: [{ at: NOW - DAY, unit: 'pts/1k_tok', value: 1.0 }] },
  }));
  process.env.DUMATE_DUMATE_RATE_FILE = file;
  try {
    const facts = billing.rateDriftFacts(NOW);
    assert.strictEqual(facts.length, 3, 'qwen 两个口径 + glm 一个');
    const out = facts.find((f) => f.unit === 'pts/1k_out');
    assert.equal(out.drift.deltaPct, 16.61);
    assert.equal(out.value, 0.106);
    const tok = facts.find((f) => f.model === 'qwen3.8-flash' && f.unit === 'pts/1k_tok');
    assert.equal(tok.drift.deltaPct, 80, 'tok 口径跟自己的上一条 0.05 比，不是跟 out 的 0.0909');
    const glm = facts.find((f) => f.model === 'glm-5.2');
    assert.equal(glm.drift, null, '只有一条样本 = 没变过 = null（不编 0）');
    // 直接喂进 evaluate：glm 不该命中，qwen 两个口径都命中
    const hit = alerts.evaluate({ rateSnapshot: facts }, {}, NOW).filter((a) => a.rule === 'rate_drift');
    assert.deepEqual(hit.map((h) => h.id).sort(), [
      'rate_drift:qwen3.8-flash:pts/1k_out', 'rate_drift:qwen3.8-flash:pts/1k_tok',
    ]);
  } finally {
    delete process.env.DUMATE_DUMATE_RATE_FILE;
  }
});

test('rateDriftFacts：缓存缺失/坏文件 → 空数组（不抛、不猜）', () => {
  process.env.DUMATE_DUMATE_RATE_FILE = path.join(process.env.DUMATE_ADMIN_DATA, 'nope.json');
  try {
    assert.deepEqual(billing.rateDriftFacts(NOW), []);
  } finally {
    delete process.env.DUMATE_DUMATE_RATE_FILE;
  }
});
