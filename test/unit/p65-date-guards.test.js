// test/unit/p65-date-guards.test.js - 时间戳/日期守卫残留收口（2026-12-31，P65）
//
// 背景：P32 修了两处 `new Date(x).toISOString()` 空值守卫、P35 修了三处，
// 两批都在各自的落地记录 §4 登记了剩余同类点。本批把其中六处收口，
// 口径仍是 P32/P35 那条：**先判是不是一个能用的时刻，坏值按各端点既有语义回落**，
// 正常路径逐字不变。
//
// 锁六件事：
//   1. records.dailySummary：坏/超界时间戳不再抛 RangeError，那条记录跳过；
//   2. shouldCatchup（keepalive / qoder / workbuddy 三处）：坏 last_run_at
//      不再被当成「今天没跑过」——三处同一判据、同一结论；
//   3. admin/routes/accounts.aggregateExpiring：坏 expire_at 不产出 NaN 日期键；
//   4. qoder/grants.expiryDistribution：坏 expiresAt 不产出 NaN 日期键 / NaN daysLeft；
//   5. traework/credits.dayKey：坏时间戳不再拼出 NaN-NaN-NaN 桶；
//   6. qwenwork/auth.adoptOfficialAndRefresh：坏 expiresAt 显式跳过写回，
//      不靠「抛出来再 catch」把原因说成写回失败。
//
// 全部离线：临时 DUMATE_ADMIN_DATA，不打上游、不碰仓库 data/。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('p65-guards');
process.env.DUMATE_ADMIN_DATA = TMP;

const records = require('../../src/records');
const keepalive = require('../../src/keepalive');
const qoderAuto = require('../../src/qoder/autocheckin');
const wbAuto = require('../../src/workbuddy/autocheckin');
const { aggregateExpiring } = require('../../src/admin/routes/accounts');
const grants = require('../../src/qoder/grants');
const twCredits = require('../../src/traework/credits');
const qwAuth = require('../../src/qwenwork/auth');

const DAY = 86400000;
// 独立算出的本地日期键——与被测代码不同源，用来断言「正常路径逐字不变」
const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ---- 1. records.dailySummary（签到日历） ----

function writeActivity(rows) {
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(TMP, 'activity.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

test('dailySummary：坏/超界时间戳不抛、该条跳过，正常行逐字不变', () => {
  const good1 = Date.now() - 2 * DAY;
  const good2 = Date.now() - 1 * DAY;
  writeActivity([
    { ts: good1, account_id: 1, account: '账号 1', type: 'checkin' },
    // 超界数值：能过 read() 的 `>= since` 过滤，但 new Date().toISOString() 抛 RangeError
    { ts: 1e20, account_id: 1, account: '账号 1', type: 'draw' },
    { ts: 'not-a-date', account_id: 1, account: '账号 1', type: 'task' },
    { ts: good2, account_id: 2, account: '账号 2', type: 'checkin' },
  ]);

  let daily;
  assert.doesNotThrow(() => { daily = records.dailySummary(30); });

  const a1 = daily.find((d) => Number(d.account_id) === 1);
  const a2 = daily.find((d) => Number(d.account_id) === 2);
  assert.ok(a1 && a2, '两条正常记录各自成桶');
  assert.deepStrictEqual(Object.keys(a1.days), [new Date(good1).toISOString().slice(0, 10)],
    'UTC 日期键口径不变；坏值那条不进任何一天');
  assert.deepStrictEqual(a1.days[new Date(good1).toISOString().slice(0, 10)], { checkin: 1 });
  assert.deepStrictEqual(a1.counts, { checkin: 1 }, '坏值那条也不计入计数——它放不进日历');
  assert.deepStrictEqual(a2.counts, { checkin: 1 });
});

test('dailySummary：正常数据逐字不变（多类型同日累加）', () => {
  const ts = Date.now() - DAY;
  writeActivity([
    { ts, account_id: 7, account: '账号 7', type: 'checkin' },
    { ts, account_id: 7, account: '账号 7', type: 'draw' },
    { ts, account_id: 7, account: '账号 7', type: 'draw' },
  ]);
  const daily = records.dailySummary(30);
  assert.strictEqual(daily.length, 1);
  const key = new Date(ts).toISOString().slice(0, 10);
  assert.deepStrictEqual(daily[0].days, { [key]: { checkin: 1, draw: 2 } });
  assert.deepStrictEqual(daily[0].counts, { checkin: 1, draw: 2 });
});

// ---- 2. shouldCatchup（三通道） ----

const CATCHUPS = [
  ['keepalive', keepalive.internals.shouldCatchup],
  ['qoder', qoderAuto.shouldCatchup],
  ['workbuddy', wbAuto.shouldCatchup],
];

test('shouldCatchup：坏 last_run_at 按「未知」处置，不补跑（三通道同口径）', () => {
  const cfg = { enabled: true, hour: 10, minute: 15 };
  const now = new Date(2026, 11, 31, 15, 0, 0, 0).getTime(); // 时点已过
  // 只收**真值**坏值：falsy（null / 0 / ''，以及过不了 JSON 的 NaN）本来就是
  // 「从未跑过」那条既有分支，语义是补跑，不在本批要改的范围里。
  const badValues = ['garbage', 1e20, Infinity, '2026-13-45', {}];
  for (const [name, fn] of CATCHUPS) {
    for (const bad of badValues) {
      assert.strictEqual(fn(now, cfg, bad), false,
        `${name}: last_run_at=${String(bad)} 无法证伪「今天跑过」→ 不补跑`);
    }
  }
});

test('shouldCatchup：正常路径逐字不变（三通道同口径）', () => {
  const cfg = { enabled: true, hour: 10, minute: 15 };
  const now = new Date(2026, 11, 31, 15, 0, 0, 0).getTime();
  const todayEarly = new Date(2026, 11, 31, 9, 0).getTime();
  const yesterday = new Date(2026, 11, 30, 10, 20).getTime();
  const exact = new Date(2026, 11, 31, 10, 15).getTime();
  for (const [name, fn] of CATCHUPS) {
    assert.strictEqual(fn(now, cfg, null), true, `${name}: 没跑过（null）→ 补`);
    assert.strictEqual(fn(now, cfg, 0), true, `${name}: 0 仍是「没跑过」的既有分支`);
    assert.strictEqual(fn(now, cfg, todayEarly), false, `${name}: 今天跑过 → 不补`);
    assert.strictEqual(fn(now, cfg, yesterday), true, `${name}: 昨天跑过 → 补`);
    assert.strictEqual(fn(now, cfg, exact), false, `${name}: 恰好时点跑过 → 不补`);
    assert.strictEqual(fn(exact, cfg, null), true, `${name}: 恰好等于时点且没跑 → 补`);
    assert.strictEqual(fn(now, { ...cfg, enabled: false }, null), false, `${name}: 关着 → 不补`);
  }
});

// ---- 3. admin/routes/accounts.aggregateExpiring ----

test('aggregateExpiring：坏 expire_at 跳过，不产出 NaN 日期键，正常分组逐字不变', () => {
  const now = Date.now();
  const p1 = now + 2 * DAY + 3600000;
  const p2 = now + 2 * DAY + 7200000;
  const out = aggregateExpiring([
    { expire_at: p1, left: 10, source: 'login_bonus' },
    { expire_at: p2, left: 5, source: 'growth_plan' },
    { expire_at: 'not-a-date', left: 100, source: 'broken' },
    { expire_at: 'abc', left: 1, source: 'broken' },
  ], 1);

  assert.ok(out.every((r) => !r.date.includes('NaN')), '不出现 NaN-NaN-NaN 日期键');
  assert.ok(out.every((r) => Number.isFinite(r.daysLeft) && Number.isFinite(r.latest)));
  const day = localDay(p1);
  const row = out.find((r) => r.date === day);
  assert.ok(row, '两个正常包落在同一天');
  assert.strictEqual(row.points, 15, '金额按正常包合计，坏值不掺进来');
  assert.strictEqual(row.count, 2);
  assert.strictEqual(row.latest, p2, 'latest 取当日最晚到期时刻');
  assert.strictEqual(row.daysLeft, Math.max(0, Math.ceil((p2 - now) / DAY)));
  assert.deepStrictEqual(row.sources.sort(), ['growth_plan', 'login_bonus']);
});

test('aggregateExpiring：正常路径逐字不变（单包单日）', () => {
  const now = Date.now();
  const at = now + 5 * DAY;
  const out = aggregateExpiring([{ expire_at: at, left: 42, package_type: 'pkg' }], 1);
  assert.deepStrictEqual(out, [{
    date: localDay(at),
    points: 42,
    count: 1,
    sources: ['pkg'],
    daysLeft: Math.max(0, Math.ceil((at - now) / DAY)),
    latest: at,
  }]);
});

// ---- 4. qoder/grants.expiryDistribution ----

const NOW = new Date(2026, 10, 8, 15, 0, 0, 0).getTime();

test('expiryDistribution：坏 expiresAt 跳过，不产出 NaN 日期键 / NaN daysLeft', () => {
  const dist = grants.expiryDistribution([
    { grantId: 'ok', accountId: 1, amount: 100, expiresAt: NOW + 2 * DAY, estimatedRemaining: 100 },
    { grantId: 'bad', accountId: 1, amount: 50, expiresAt: 'not-a-date', estimatedRemaining: 50 },
  ], NOW);
  assert.strictEqual(dist.length, 1, '只有正常批次进分布');
  assert.strictEqual(dist[0].date, localDay(NOW + 2 * DAY));
  assert.ok(Number.isFinite(dist[0].daysLeft));
  assert.ok(dist.every((r) => !r.date.includes('NaN')));
});

test('expiryDistribution：正常路径逐字不变（同日合并 / 已过期剔除）', () => {
  const dist = grants.expiryDistribution([
    { grantId: 'a', accountId: 1, amount: 100, expiresAt: NOW + 2 * DAY, estimatedRemaining: 100 },
    { grantId: 'b', accountId: 2, amount: 100, expiresAt: NOW + 2 * DAY, estimatedRemaining: 50 },
    { grantId: 'c', accountId: 1, amount: 100, expiresAt: NOW - DAY, estimatedRemaining: 999 },
  ], NOW);
  assert.strictEqual(dist.length, 1);
  assert.strictEqual(dist[0].grantCount, 2);
  assert.strictEqual(dist[0].amounts, 200);
  assert.strictEqual(dist[0].remaining, 150);
  assert.deepStrictEqual(dist[0].accounts.sort(), [1, 2]);
  assert.strictEqual(dist[0].daysLeft, 2);
});

// ---- 5. traework/credits.dayKey 与按天聚合 ----

function writeTraework(rows) {
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(TMP, 'traework-credits.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

test('traework dayKey：坏时间戳回 null，不拼出 NaN-NaN-NaN；正常路径不变', () => {
  for (const bad of ['garbage', NaN, 1e20, Infinity]) {
    assert.strictEqual(twCredits.dayKey(bad), null, `坏值 ${String(bad)} → null`);
  }
  const ts = new Date(2026, 10, 8, 12, 0, 0, 0).getTime();
  assert.strictEqual(twCredits.dayKey(ts), '2026-11-08');
});

test('traework 按天聚合：坏 ts 归因行不进任何一天，正常行照旧', () => {
  const todayMs = (() => {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    return d.getTime();
  })();
  writeTraework([
    { ts: todayMs - 3600000, req_id: 'r1', account_id: 1, consumed: 100 },
    { ts: todayMs, req_id: 'r2', account_id: 1, consumed: 150 },
    { ts: 'garbage', req_id: 'r3', account_id: 1, consumed: 900 },
  ]);

  const days = twCredits.dailyUsage(3);
  assert.ok(days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day)), '不产生 NaN 日期桶');
  assert.ok(days.every((d) => Number.isFinite(d.cost) && Number.isFinite(d.requests)));
  assert.strictEqual(days[days.length - 1].day, localDay(todayMs), '最后一天是今天');
  assert.strictEqual(days[days.length - 1].requests, 2, '只数两条正常归因行');

  const today = twCredits.todayUsage();
  assert.strictEqual(today.requests, 2);
  assert.strictEqual(today.cost, 50, '差值口径不变（150 - 100）');

  const byAcc = twCredits.creditsTodayByAccount();
  assert.strictEqual(byAcc.get('1'), 50);
});

// ---- 6. qwenwork/auth.adoptOfficialAndRefresh ----

test('adoptOfficialAndRefresh：expiresAt 坏值显式跳过写回，不抛、结果照常', async () => {
  const logs = [];
  let wrote = null;
  const cred = {
    decryptAuth: () => ({
      refreshToken: 'official-rt', token: 'official-at', uid: 'u1', expiresAt: '2026-12-01T00:00:00.000Z',
    }),
    encryptAuth: (doc) => { wrote = doc; },
  };
  const exchangeOnce = async () => ({
    ok: true,
    patch: { accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: 'not-a-date' },
  });
  const r = await qwAuth.adoptOfficialAndRefresh(
    { refreshToken: 'old-rt', uid: 'u1' },
    { credentials: cred, exchangeOnce, log: (m) => logs.push(String(m)) },
  );
  assert.ok(r && r.ok, '收编本身成功，不因写回失败而回 null');
  assert.strictEqual(r.patch.adoptedFrom, 'official-desktop');
  assert.strictEqual(wrote, null, '坏 expiresAt 时不写回官方文件（与修前一致）');
  assert.ok(logs.some((m) => m.includes('expiresAt')),
    `日志要说得出真原因（expiresAt 非法），不是「写回失败」：${JSON.stringify(logs)}`);
});

test('adoptOfficialAndRefresh：正常 expiresAt 照旧写回 ISO 串', async () => {
  const ms = Date.parse('2027-01-15T08:00:00Z');
  let wrote = null;
  const cred = {
    decryptAuth: () => ({ refreshToken: 'official-rt', token: 'official-at', uid: 'u1', expiresAt: '2026-12-01T00:00:00.000Z' }),
    encryptAuth: (doc) => { wrote = doc; },
  };
  const exchangeOnce = async () => ({
    ok: true,
    patch: { accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: ms },
  });
  const r = await qwAuth.adoptOfficialAndRefresh(
    { refreshToken: 'old-rt', uid: 'u1' },
    { credentials: cred, exchangeOnce, log: () => {} },
  );
  assert.ok(r && r.ok);
  assert.ok(wrote, '正常值仍写回官方文件');
  assert.strictEqual(wrote.expiresAt, new Date(ms).toISOString());
  assert.strictEqual(wrote.refreshToken, 'new-rt');
  assert.strictEqual(wrote.token, 'new-at');
});
