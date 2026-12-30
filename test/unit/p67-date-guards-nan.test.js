// test/unit/p67-date-guards-nan.test.js - 日期/时间守卫残留收口（2026-12-31，P67）
//
// 背景：P35 §4 登记过一批「不抛错、只产出 NaN 字段或让窗口比较恒 false」的同类点，
// P65 明确把它们列为「刻意未改」。本批按同一判据（src/time-value.js 的
// finiteMs / localDayKey）收口。与 P65 那批的区别只在**失败形态**：这批不会 500、
// 不毁账本，但会造出 `h:NaN-NaN-NaNTNaN` / `d:NaN-NaN-NaN` 假桶、让窗口比较
// 恒 false（补签窗口反而打开）、把全部历史当成今日用量。
//
// 锁八件事：
//   1. usage-agg：hourScope / dayScope 坏值回 null、addEntry 归到当前小时桶、
//      localHourFloor 坏值回当前本地整点、坏时钟下 snapshot 不抛；
//   2. stats / usage 的 dayKey：坏 r.ts 回 null，不产出 NaN 日期桶；
//   3. logarchive：dateStrOf 坏 ts 回落当前本地日、dosDateTime 坏 ms 回落 ZIP 下限；
//   4. qwenwork 日聚合：坏 ts 不进任何日期桶；
//   5. traework makeup：坏 now 视为「窗口未开」，不再误开窗触发补签；
//   6. traework guard：dayKey 坏值回落当前时刻、usageOf 坏 now 不把历史算今日；
//   7. qoder credits：dayKey 坏值回 null，今日合计不掺坏行。
//
// 全部离线：临时 DUMATE_ADMIN_DATA，不打上游、不碰仓库 data/。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('p67-nan');
process.env.DUMATE_ADMIN_DATA = TMP;

const usageAgg = require('../../src/usage-agg');
const stats = require('../../src/admin/routes/stats');
const usage = require('../../src/admin/routes/usage');
const logarchive = require('../../src/admin/logarchive');
const qwRoutes = require('../../src/admin/routes/qwenwork');
const makeup = require('../../src/traework/makeup');
const guard = require('../../src/traework/guard');
const qoderCredits = require('../../src/qoder/credits');

const DAY = 86400000;
const HOUR = 3600000;

// 独立算出的本地日期键/小时键——与被测代码不同源，用来断言「正常路径逐字不变」
const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const localHour = (ms) => {
  const d = new Date(ms);
  return `${localDay(ms)}T${String(d.getHours()).padStart(2, '0')}`;
};

// 本批的坏值样本：非数字串 / NaN / 有限但超出 Date 范围的数 / 无穷
const BAD = ['garbage', NaN, 1e20, Infinity];

function row(over) {
  return { channel: 'dumate', model: 'm1', status: 200, total_tokens: 1, ...over };
}

// ---- 1. usage-agg 时间片 ----

test('usage-agg hourScope/dayScope：坏时刻回 null，正常键逐字不变', () => {
  for (const bad of [...BAD, undefined, null, {}]) {
    assert.strictEqual(usageAgg.hourScope(bad), null, `hourScope(${String(bad)}) → null`);
    assert.strictEqual(usageAgg.dayScope(bad), null, `dayScope(${String(bad)}) → null`);
  }
  const ts = new Date(2026, 9, 25, 14, 5).getTime();
  assert.strictEqual(usageAgg.hourScope(ts), 'h:2026-10-25T14');
  assert.strictEqual(usageAgg.dayScope(ts), 'd:2026-10-25');
  // 本地时区口径不变：本地 00:30 不会掉到前一天
  const early = new Date(2026, 8, 1, 0, 30).getTime();
  assert.strictEqual(usageAgg.hourScope(early), 'h:2026-09-01T00');
  assert.strictEqual(usageAgg.dayScope(early), 'd:2026-09-01');
});

test('usage-agg localHourFloor：坏 ms 回落到当前本地整点，正常值不变', () => {
  for (const bad of [...BAD, undefined]) {
    const f = usageAgg.localHourFloor(bad);
    assert.ok(Number.isFinite(f), `localHourFloor(${String(bad)}) 应是有限数`);
    const d = new Date(f);
    assert.strictEqual(d.getMinutes(), 0, '分钟归零');
    assert.strictEqual(d.getSeconds(), 0, '秒归零');
    assert.strictEqual(d.getMilliseconds(), 0, '毫秒归零');
  }
  const ts = new Date(2026, 9, 25, 14, 5, 30).getTime();
  assert.strictEqual(usageAgg.localHourFloor(ts), new Date(2026, 9, 25, 14, 0, 0, 0).getTime());
});

test('usage-agg addEntry：坏 ts 归到当前小时桶，不产出 h:NaN-NaN-NaNTNaN', () => {
  const T = new Date(2026, 9, 25, 14, 5).getTime();
  const inst = usageAgg.create({ dir: tmpDir('p67-agg-add'), persist: false, now: () => T });
  for (const bad of [...BAD, undefined]) inst.addEntry(row({ ts: bad }));
  const s = inst.snapshot({});
  assert.strictEqual(s.totals.requests, 5, '坏 ts 不丢条数——按既有语义归到 now');
  assert.strictEqual(s.series.length, 1);
  assert.strictEqual(s.series[0].scope, 'hour');
  assert.strictEqual(s.series[0].t, localHour(T), '全部落在当前时刻的小时桶');
  assert.ok(!String(s.series[0].t).includes('NaN'), '不出现 NaN-NaNTNaN 时间片');
});

test('usage-agg addEntry：正常 ts 逐字不变（本地小时桶）', () => {
  const T = new Date(2026, 9, 25, 14, 5).getTime();
  const inst = usageAgg.create({ dir: tmpDir('p67-agg-ok'), persist: false, now: () => T });
  inst.addEntry(row({ ts: T }));
  inst.addEntry(row({ ts: T - 2 * HOUR }));
  const s = inst.snapshot({});
  assert.deepStrictEqual(s.series.map((p) => p.t).sort(), ['2026-10-25T12', '2026-10-25T14']);
  assert.deepStrictEqual(s.series.map((p) => p.requests), [1, 1]);
});

test('usage-agg addEntry：连当前时刻都不可用时跳过，不造假桶', () => {
  for (const bad of BAD) {
    const inst = usageAgg.create({ dir: tmpDir('p67-agg-skip'), persist: false, now: () => bad });
    assert.strictEqual(inst.addEntry(row({ ts: 'garbage' })), false, `now()=${String(bad)} 时跳过`);
    assert.strictEqual(inst.describe().buckets, 0);
  }
});

test('usage-agg rollup：坏 nowMs 不把新鲜小时桶当超龄', () => {
  const T = new Date(2026, 9, 25, 14, 5).getTime();
  for (const bad of BAD) {
    const inst = usageAgg.create({
      dir: tmpDir('p67-agg-rollup'), persist: false, now: () => T, hourlyKeepMs: 7 * DAY,
    });
    inst.addEntry(row({ ts: T, model: 'fresh' }));
    inst.addEntry(row({ ts: T - 8 * DAY, model: 'old' }));
    assert.strictEqual(inst.rollup(bad), 1, `rollup(${String(bad)}) 只折叠真超龄桶`);
    const s = inst.snapshot({});
    assert.ok(s.series.every((p) => !String(p.t).includes('NaN')), '不出现 NaN 日桶');
    assert.ok(s.series.some((p) => p.scope === 'hour'), '新鲜桶仍是小时桶');
  }
});

test('usage-agg snapshot：坏时钟不抛，窗口与 generated 仍是有效时刻', () => {
  for (const bad of BAD) {
    const inst = usageAgg.create({ dir: tmpDir('p67-agg-clock'), persist: false, now: () => bad });
    assert.strictEqual(inst.addEntry(row({ ts: new Date(2026, 9, 25, 14, 5).getTime() })), true);
    let s;
    assert.doesNotThrow(() => { s = inst.snapshot({ hours: 2 }); });
    assert.strictEqual(s.window.hours, 2);
    assert.ok(Number.isFinite(s.window.from), 'from 是有限时刻');
    assert.ok(!Number.isNaN(Date.parse(s.generated)), 'generated 是可解析的 ISO 串');
  }
});

// ---- 2. stats / usage 的 dayKey 与按天聚合 ----

test('stats.dayKey / usage.dayKey：坏 ts 回 null，正常值逐字不变', () => {
  const ts = new Date(2026, 10, 8, 12, 0).getTime();
  for (const [name, fn] of [['stats', stats.dayKey], ['usage', usage.dayKey]]) {
    for (const bad of [...BAD, undefined, null, {}]) {
      assert.strictEqual(fn(bad), null, `${name}.dayKey(${String(bad)}) → null`);
    }
    assert.strictEqual(fn(ts), '2026-11-08', `${name} 正常毫秒时间戳`);
    assert.strictEqual(fn(new Date(ts)), '2026-11-08', `${name} 正常 Date`);
    // 本地零点切天：本地 00:30 不落到前一天（UTC 口径会）
    assert.strictEqual(fn(new Date(2026, 8, 1, 0, 30).getTime()), '2026-09-01');
  }
});

function writeReqlog(rows) {
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(
    path.join(TMP, 'requests.jsonl'),
    `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`,
  );
}

function fakeRes() {
  return { writeHead() {}, end(body) { this.body = body; } };
}

function routeOf(routes, p) {
  const r = routes.find((x) => x.path === p);
  assert.ok(r, `路由 ${p} 存在`);
  return r.handler;
}

test('stats /daily：坏 ts 不产出 NaN 日期桶，正常行照旧计数', async () => {
  const base = new Date();
  base.setHours(10, 0, 0, 0);
  const t1 = base.getTime();
  writeReqlog([
    { ts: t1, status: 200, total_tokens: 10 },
    { ts: t1 + HOUR, status: 500, total_tokens: 2 },
    '{"ts":1e20,"status":200,"total_tokens":99}',
    '{"ts":"garbage","status":200,"total_tokens":77}',
    '{"ts":null,"status":200,"total_tokens":55}',
  ]);
  const res = fakeRes();
  await routeOf(stats.routes, '/daily')({ res, req: { url: '/daily?days=3' } });
  const body = JSON.parse(res.body);
  assert.ok(body.rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.day)), '日期桶全是合法键');
  const day = body.rows.find((r) => r.day === localDay(t1));
  assert.ok(day, '正常行仍落库');
  assert.strictEqual(day.requests, 2);
  assert.strictEqual(day.total_tokens, 12);
  assert.strictEqual(day.failed, 1);
  assert.strictEqual(body.rows.reduce((a, r) => a + r.requests, 0), 2, '坏行不进任何一天');
});

test('usage /overview：坏 ts 行不进任何日期桶（channel=qwenwork 不触发积分上游）', async () => {
  const base = new Date();
  base.setHours(10, 0, 0, 0);
  const t1 = base.getTime();
  writeReqlog([
    { ts: t1, channel: 'qwenwork', status: 200, total_tokens: 10, ms: 5 },
    { ts: t1 + HOUR, channel: 'qwenwork', status: 500, total_tokens: 2, ms: 5 },
    '{"ts":1e20,"channel":"qwenwork","status":200,"total_tokens":99,"ms":5}',
  ]);
  const res = fakeRes();
  await routeOf(usage.routes, '/overview')({ res, req: { url: '/overview?days=3&channel=qwenwork' } });
  const body = JSON.parse(res.body);
  assert.ok(body.daily.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.day)), '日期桶全是合法键');
  const day = body.daily.find((r) => r.day === localDay(t1));
  assert.ok(day, '正常行仍落库');
  assert.strictEqual(day.requests, 2);
  assert.strictEqual(day.total_tokens, 12);
  assert.strictEqual(day.failed, 1);
  assert.strictEqual(body.daily.reduce((a, r) => a + r.requests, 0), 2, '坏行不进任何一天');
});

// ---- 3. logarchive ----

test('logarchive.dateStrOf：坏 ts 回落当前本地日，正常值逐字不变', () => {
  const today = localDay(Date.now());
  for (const bad of [...BAD, undefined, null]) {
    assert.strictEqual(logarchive.dateStrOf(bad), today, `dateStrOf(${String(bad)})`);
  }
  assert.strictEqual(logarchive.dateStrOf(new Date(2026, 10, 8, 12).getTime()), '2026-11-08');
});

test('logarchive.dosDateTime：坏 ms 回落 ZIP 规范下限，不抛也不写 NaN', () => {
  const fallback = { dosTime: 0, dosDate: (1 << 5) | 1 }; // 本地 1980-01-01 00:00
  for (const bad of [...BAD, undefined]) {
    assert.deepStrictEqual(logarchive.dosDateTime(bad), fallback, `dosDateTime(${String(bad)})`);
  }
  // 正常值逐字不变（本地 2026-11-08 12:34:56，DOS 2 秒精度）
  const d = new Date(2026, 10, 8, 12, 34, 56).getTime();
  assert.deepStrictEqual(logarchive.dosDateTime(d), {
    dosTime: (12 << 11) | (34 << 5) | 28,
    dosDate: ((2026 - 1980) << 9) | (11 << 5) | 8,
  });
  // 7 位年份区间外同样回落下限（不落到 writeUInt16LE 抛 RangeError）
  assert.deepStrictEqual(logarchive.dosDateTime(0), fallback);
  assert.deepStrictEqual(logarchive.dosDateTime(8e15), fallback);
  // 整包导出不再被坏 mtime 打挂
  assert.doesNotThrow(() => logarchive.buildZip([{ name: 'a.log', data: Buffer.from('x'), mtimeMs: 1e20 }]));
});

test('logarchive.append：坏 e.ts 写进当前本地日归档，不是 run-NaN-NaN-NaN', () => {
  for (const bad of BAD) logarchive.append({ ts: bad, level: 'info', ch: 'sys', text: `t-${String(bad)}` });
  const names = fs.readdirSync(logarchive.dirOf());
  assert.ok(names.length >= 1, '确实写了归档');
  assert.ok(names.every((n) => !n.includes('NaN')), `不应出现 NaN 文件名：${names}`);
  assert.ok(names.includes(`run-${localDay(Date.now())}.jsonl`), '落在当前本地日');
});

// ---- 4. qwenwork 日聚合 ----

test('qwenwork dayKey / dailyUsage / todayUsage：坏 ts 不进任何日期桶', () => {
  for (const bad of [...BAD, undefined, null]) assert.strictEqual(qwRoutes.dayKey(bad), null);
  assert.strictEqual(qwRoutes.dayKey(new Date(2026, 10, 8, 12).getTime()), '2026-11-08');

  const base = new Date();
  base.setHours(10, 0, 0, 0);
  const t1 = base.getTime();
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(TMP, 'qwenwork-credits.jsonl'), [
    JSON.stringify({ ts: t1, req_id: 'a', total: 1.5 }),
    JSON.stringify({ ts: t1 + HOUR, req_id: 'b', total: 0.5 }),
    '{"ts":1e20,"req_id":"c","total":99}',
    '{"ts":"garbage","req_id":"d","total":88}',
  ].join('\n') + '\n');

  const days = qwRoutes.dailyUsage(3);
  assert.ok(days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day)), '不产生 NaN 日期桶');
  const today = days[days.length - 1];
  assert.strictEqual(today.day, localDay(t1));
  assert.strictEqual(today.requests, 2, '只数两条正常归因行');
  assert.strictEqual(today.total, 2, '坏行的金额不掺进来');

  const tu = qwRoutes.todayUsage();
  assert.strictEqual(tu.requests, 2);
  assert.strictEqual(tu.total, 2);
});

// ---- 5. traework makeup（补签窗口） ----

test('makeup minuteOfDay / windowState：坏 now 视为窗口未开，不再误开窗', () => {
  const at = (h, m) => new Date(2026, 10, 16, h, m).getTime();
  for (const bad of [...BAD, undefined, null, {}]) assert.strictEqual(makeup.minuteOfDay(bad), null);
  assert.strictEqual(makeup.minuteOfDay(at(10, 5)), 10 * 60 + 5);

  for (const bad of [...BAD, {}]) {
    const st = makeup.windowState({ now: bad });
    assert.strictEqual(st.open, false, `坏 now ${String(bad)} 不应开窗`);
    assert.match(st.reason, /当前时刻无效/, 'reason 说明真原因');
    assert.strictEqual(st.startMin, 9 * 60 + 17);
    assert.strictEqual(st.endMin, 23 * 60 + 30);
  }
  // 正常值逐字不变
  assert.strictEqual(makeup.windowState({ now: at(10, 5) }).open, true);
  assert.match(makeup.windowState({ now: at(9, 16) }).reason, /未到补签窗口/);
  assert.match(makeup.windowState({ now: at(23, 31) }).reason, /补签窗口已过/);
});

// ---- 6. traework guard ----

test('guard dayKey / dayStart：坏值回落到当前时刻，正常值逐字不变', () => {
  const today = localDay(Date.now());
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);

  for (const bad of [...BAD, undefined, null]) {
    assert.strictEqual(guard.dayKey(bad), today, `dayKey(${String(bad)}) 回落当前日`);
    assert.strictEqual(guard.dayStart(bad), midnight.getTime(), `dayStart(${String(bad)}) 回落今日零点`);
  }
  // 0 仍是「没给时刻」的既有分支（`Number(ts) || Date.now()`）
  assert.strictEqual(guard.dayKey(0), today);
  // 正常值 / 数字串（旧口径按 Number() 解读）逐字不变
  const ts = new Date(2026, 10, 8, 12).getTime();
  assert.strictEqual(guard.dayKey(ts), '2026-11-08');
  assert.strictEqual(guard.dayKey(String(ts)), '2026-11-08');
  assert.strictEqual(guard.dayStart(ts), new Date(2026, 10, 8, 0, 0, 0, 0).getTime());
});

test('guard usageOf：坏 now 不把全部历史当成今日用量', () => {
  const now = Date.now();
  const rows = [
    { ts: now - 2 * DAY, channel: 'traework', account_id: 1, total_tokens: 100 },
    { ts: now, channel: 'traework', account_id: 1, total_tokens: 5 },
  ];
  assert.strictEqual(guard.usageOf(rows, { now: 1e20 }).total, 5, '超界 now 回落今日');
  assert.strictEqual(guard.usageOf(rows, { now: 'garbage' }).total, 5, '坏串 now 回落今日');
  assert.strictEqual(guard.usageOf(rows, { now }).total, 5, '正常 now 逐字不变');
});

// ---- 7. qoder credits ----

test('qoder credits.dayKey / todayUsage：坏 ts 回 null，今日合计不掺坏行', () => {
  for (const bad of [...BAD, undefined, null]) assert.strictEqual(qoderCredits.dayKey(bad), null);
  assert.strictEqual(qoderCredits.dayKey(new Date(2026, 10, 8, 12).getTime()), '2026-11-08');

  const base = new Date();
  base.setHours(10, 0, 0, 0);
  const t1 = base.getTime();
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(TMP, 'qoder-credits.jsonl'), [
    JSON.stringify({ ts: t1, req_id: 'a', credits: 1 }),
    JSON.stringify({ ts: t1 + 60000, req_id: 'b', credits: 2 }),
    '{"ts":1e20,"req_id":"c","credits":99}',
    '{"ts":"garbage","req_id":"d","credits":88}',
  ].join('\n') + '\n');

  const t = qoderCredits.todayUsage();
  assert.strictEqual(t.requests, 2, '坏行不进今日合计');
  assert.strictEqual(t.cost, 3);
});
