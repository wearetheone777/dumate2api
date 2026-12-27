// test/unit/p35-timestamp-guards.test.js - 三处「时间戳/数值未守卫」的坏值回归（2026-12-28，P35）
//
// 背景：P32 修了 qwenwork /status 与 keepalive /health 两处 `new Date(x).toISOString()`
// 空值守卫，同批在 docs/LANDING-2026-12-28-P32.md §4 登记了剩余同类点。本批把其中
// 三处收口，口径与 P32 一致：`Number.isFinite` 守卫 + 非法值按各端点既有语义回落。
//
// 锁三件事：
//   1. points-agg：上游 granted_at 坏值不再抛，按「没有发放日」跳过（与缺字段同形）；
//   2. langfuse-export：requests.jsonl 的 ts 坏值不再抛，导出事件回落当前时刻；
//   3. task-caps：beijingDay / dayStartMs 收到非有限数值不再抛 / 不再产出 NaN。
// 全部离线：临时 DUMATE_ADMIN_DATA，不打上游、不碰仓库 data/。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('p35-guards');
process.env.DUMATE_ADMIN_DATA = TMP;

const pointsAgg = require('../../src/points-agg');
const lf = require('../../src/langfuse-export');
const caps = require('../../src/task-caps');

// ---- 1. points-agg：aggregateByDay / aggregateBySource 的 granted_at ----

test('aggregateByDay：granted_at 坏值不抛，按「无发放日」跳过，正常包逐字不变', () => {
  const good = Date.parse('2026-12-01T04:00:00Z'); // 北京时间 12-01 12:00
  const r = pointsAgg.aggregate([
    { total: 10, used: 1, granted_at: good, source: 's' },
    { total: 20, used: 0, granted_at: 'not-a-date', source: 's' },
    { total: 30, used: 0, granted_at: NaN, source: 's' },
    { total: 40, used: 0, source: 's' }, // 缺字段的既有分支
  ]);
  assert.deepStrictEqual(
    r.daily_grant,
    [{ day: '2026-12-01', granted: 10, used: 1, count: 1 }],
    '坏值与缺字段都不进每日曲线，只有正常包按原日期聚合',
  );
  // 按来源聚合仍计入金额（坏值只影响日期派生字段，不影响金额）
  const s = r.sources.find((x) => x.source === 's');
  assert.equal(s.total, 100);
  assert.equal(s.active_days, 1, '只有正常包计入活跃天');
  assert.equal(s.first_at, good);
});

test('aggregateByDay：正常路径逐字不变（毫秒时间戳 → 同一 ISO 日期键）', () => {
  const ms = Date.parse('2026-12-17T16:00:00Z');
  const r = pointsAgg.aggregate([{ total: 5, used: 2, granted_at: ms, source: 's' }]);
  // 这层按 UTC 日期键聚合（不套北京时间偏移），保持既有口径
  assert.deepStrictEqual(r.daily_grant, [{ day: '2026-12-17', granted: 5, used: 2, count: 1 }]);
});

test('aggregateBySource：granted_at 坏值不抛，first_at/last_at 回 null（与缺字段同形）', () => {
  const r = pointsAgg.aggregate([{ total: 7, used: 1, granted_at: 'bad', source: 'only' }]);
  const s = r.sources[0];
  assert.equal(s.first_at, null);
  assert.equal(s.last_at, null);
  assert.equal(s.active_days, 0);
  assert.equal(s.days_since_last, null);
  assert.equal(s.total, 7, '金额照常累加');
});

// ---- 2. langfuse-export：entry.ts 坏值 ----

test('buildEvent：ts 坏值不抛，回落当前时刻，事件形状与正常分支一致', () => {
  const evt = lf.buildEvent({ channel: 'qwenwork', req_id: 'bad-ts', ts: 'not-a-date', ms: 5 });
  assert.ok(evt, '坏 ts 仍应产出事件（导出路径失败只影响这一条，不整批丢）');
  const parsed = JSON.parse(evt.body);
  const [trace, span] = parsed.batch;
  assert.ok(Number.isFinite(Date.parse(trace.timestamp)), 'trace 时间戳是有效 ISO');
  assert.ok(Number.isFinite(Date.parse(span.body.startTime)));
  assert.ok(Number.isFinite(Date.parse(span.body.endTime)));
  assert.equal(Date.parse(span.body.endTime) - Date.parse(trace.timestamp), 5, 'endTime 仍等于 ts+ms');
  assert.equal(evt.id, 'bad-ts');
});

test('buildEvent：正常 ts 逐字产出同一 ISO 串', () => {
  const ts = Date.parse('2026-11-27T00:00:00Z');
  const evt = lf.buildEvent({ channel: 'qwenwork', req_id: 'ok-ts', ts, ms: 1234 });
  const parsed = JSON.parse(evt.body);
  assert.equal(parsed.batch[0].timestamp, '2026-11-27T00:00:00.000Z');
  assert.equal(parsed.batch[1].body.endTime, new Date(ts + 1234).toISOString());
});

// ---- 3. task-caps：beijingDay / dayStartMs 的非有限数值 ----

test('beijingDay / dayStartMs：非有限数值不抛、不产出 NaN，回落到默认时刻', () => {
  for (const bad of [NaN, 'not-a-date', Infinity, -Infinity]) {
    const day = caps.beijingDay(bad);
    assert.match(day, /^\d{4}-\d{2}-\d{2}$/, `beijingDay(${String(bad)}) 应是合法日期键`);
    const start = caps.dayStartMs(bad);
    assert.ok(Number.isFinite(start), `dayStartMs(${String(bad)}) 不应是 NaN`);
    assert.ok(start <= Date.now(), '默认时刻的日界不晚于现在');
    assert.ok(Date.now() - start <= 86400000, '默认时刻的日界在最近一天内');
  }
});

test('beijingDay：正常路径逐字不变', () => {
  assert.equal(caps.beijingDay(Date.UTC(2026, 11, 17, 15, 59, 59)), '2026-12-17');
  assert.equal(caps.beijingDay(Date.UTC(2026, 11, 17, 16, 0, 0)), '2026-12-18');
});
