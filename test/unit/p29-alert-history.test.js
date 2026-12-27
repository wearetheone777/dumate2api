// test/unit/p29-alert-history.test.js - 告警事件历史流水（2026-12-27，P29 / issue #32）
//
// 背景：P1-2 落地了 rate_drift 告警规则，但告警只存在 alerts-state.json 的
// **活跃快照**里——告警一旦恢复就从 active 里删掉，事后想翻「那次倍率涨价到底
// 什么时候触发、什么时候推送、什么时候恢复」翻不到。本批补一份只追加的
// alert-events.jsonl，让告警「事后能翻账」。
//
// 三条不变量：
//   1. 评估的三种结局（触发 / 静默窗内不推 / 恢复）都落历史，且带 trigger；
//   2. 历史是只追加流水，坏行不抛、读回倒序、坏行静默跳过（与 readAudit 同口径）；
//   3. 注入假 history 写入器时**不落盘**（离线测试不写真实 data/）。
//
// 运行：node --test test/unit/p29-alert-history.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('../helpers/tmpdir');

// rateDriftFacts 与历史流水都走 DUMATE_ADMIN_DATA，必须隔离，否则会读到/污染
// 本机真实运行数据。tmpDir 在进程退出时收尾。
process.env.DUMATE_ADMIN_DATA = tmpDir('alert-history');

const alerts = require('../../src/admin/alerts');

const NOW = 1_700_000_000_000;
const DAY = 86400000;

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

function fakeIo() {
  let st = { active: {}, lastSent: {}, streaks: {} };
  return { load: () => st, save: (s) => { st = s; }, get state() { return st; } };
}

function collectHistory() {
  const seen = [];
  return {
    recorder: (ev) => { seen.push(ev); },
    get: () => seen,
  };
}

test('评估三种结局都落历史：fired / silence / resolved，且带 trigger', () => {
  const io = fakeIo();
  const cfg = { hysteresis: 1, silenceMs: DAY };
  const hist = collectHistory();

  // 第一轮：命中 → 进活跃（fired）
  alerts.assess(factsOf(row()), { config: cfg, now: NOW, io, history: hist.recorder });
  assert.deepEqual(hist.get().map((e) => e.action), ['fired']);
  assert.strictEqual(hist.get()[0].trigger, undefined, '不传 trigger 时不编');

  // 第二轮：仍命中但落在静默窗内 → 不推，但要记 silence
  alerts.assess(factsOf(row()), { config: cfg, now: NOW + 1000, io, history: hist.recorder });
  assert.deepEqual(hist.get().map((e) => e.action), ['fired', 'silence']);

  // 上游改回去 → 连续一轮不命中（hysteresis=1）→ resolved
  alerts.assess(factsOf(row({ drift: null })), { config: cfg, now: NOW + 2 * DAY, io, history: hist.recorder });
  const acts = hist.get().map((e) => e.action);
  assert.deepEqual(acts, ['fired', 'silence', 'resolved']);
  const resolved = hist.get().find((e) => e.action === 'resolved');
  assert.strictEqual(resolved.rule, 'rate_drift');
  assert.strictEqual(resolved.object, 'qwen3.8-flash:pts/1k_out');
});

test('触发/恢复事件带 rule/object/message，事后可翻账', () => {
  const io = fakeIo();
  const hist = collectHistory();
  alerts.assess(factsOf(row()), { config: { hysteresis: 1 }, now: NOW, io, history: hist.recorder });
  const fired = hist.get()[0];
  assert.strictEqual(fired.rule, 'rate_drift');
  assert.strictEqual(fired.object, 'qwen3.8-flash:pts/1k_out');
  assert.match(fired.message, /0\.106 积分\/千out/);
  assert.match(fired.message, /涨 16\.61%/);
});

test('注入假 history 写入器时不落盘（离线零写盘）', () => {
  const io = fakeIo();
  const hist = collectHistory();
  // 清掉可能的残留，确保断言的是「本调用没写」
  const file = path.join(process.env.DUMATE_ADMIN_DATA, alerts.HISTORY_FILE);
  try { fs.unlinkSync(file); } catch (e) { /* 没有就不存在 */ }
  alerts.assess(factsOf(row()), { config: { hysteresis: 1 }, now: NOW, io, history: hist.recorder });
  assert.strictEqual(fs.existsSync(file), false, '注入假写入器时不该写真实历史文件');
  assert.strictEqual(hist.get().length, 1);
});

test('显式传真实 appendEvent 时落盘：写进 alert-events.jsonl，读回倒序', () => {
  const io = fakeIo();
  // assess 默认 no-op（避免直接调用者污染真实 data/）；路由层显式传落盘 recorder。
  // 这里用真实的 alerts.appendEvent 验证「该写的时候确实写进文件」。
  alerts.assess(factsOf(row()), {
    config: { hysteresis: 1 }, now: NOW, io,
    history: (ev) => alerts.appendEvent(ev, NOW),
  });
  alerts.assess(factsOf(row({ drift: null })), {
    config: { hysteresis: 1 }, now: NOW + DAY, io,
    history: (ev) => alerts.appendEvent(ev, NOW + DAY),
  });

  const events = alerts.readHistory();
  assert.ok(events.length >= 2, '两条事件都应落盘');
  // 倒序：最新的（resolved）在最前
  assert.strictEqual(events[0].action, 'resolved');
  const fired = events.find((e) => e.action === 'fired');
  assert.ok(fired && fired.ts, '每条事件带 ts');
});

test('assess 缺省 history 是 no-op：不传时不落盘（直接调用不污染 data/）', () => {
  const io = fakeIo();
  // 先清掉前面测试可能留下的文件，确保断言的是「本调用没写」
  const file = path.join(process.env.DUMATE_ADMIN_DATA, alerts.HISTORY_FILE);
  try { fs.unlinkSync(file); } catch (e) { /* 没有就不存在 */ }
  alerts.assess(factsOf(row()), { config: { hysteresis: 1 }, now: NOW, io });
  assert.strictEqual(fs.existsSync(file), false, '缺省不落盘，避免直接调用者写真实数据目录');
});

test('readHistory：坏行静默跳过、读不到给空数组、limit 生效', () => {
  const file = path.join(process.env.DUMATE_ADMIN_DATA, alerts.HISTORY_FILE);
  // 清掉前面的落盘，写一份含坏行的
  fs.writeFileSync(file, [
    JSON.stringify({ ts: 1, action: 'fired', rule: 'rate_drift', object: 'a' }),
    '{ 这不是 JSON',
    JSON.stringify({ ts: 2, action: 'resolved', rule: 'rate_drift', object: 'b' }),
  ].join('\n'));

  const all = alerts.readHistory();
  assert.strictEqual(all.length, 2, '坏行被跳过');
  assert.strictEqual(all[0].action, 'resolved', '倒序：最新在前');

  const limited = alerts.readHistory(1);
  assert.strictEqual(limited.length, 1, 'limit 生效');

  // 读不到文件时给空数组，不抛
  fs.unlinkSync(file);
  assert.deepEqual(alerts.readHistory(), []);
});

test('未评估过（无状态文件）时 GET 路由的 history 是空数组，不报错', () => {
  const alertsRoutes = require('../../src/admin/routes/alerts').routes;
  const hit = alertsRoutes.find((r) => r.method === 'GET' && r.path === '');
  const out = { status: 0, body: null };
  const res = {
    out,
    setHeader() {},
    writeHead(code) { out.status = code; return this; },
    write() { return true; },
    end(chunk) { if (chunk) { try { out.body = JSON.parse(String(chunk)); } catch (e) { out.body = String(chunk); } } return this; },
    get headersSent() { return out.status !== 0; },
    writableEnded: false, destroyed: false,
  };
  hit.handler({ req: { method: 'GET', url: '/api/admin/alerts', headers: {} }, res, body: null, params: [], user: null });
  assert.strictEqual(out.status, 200);
  assert.ok(Array.isArray(out.body.history), 'history 字段存在');
  assert.strictEqual(out.body.history.length, 0, '没评估过就是空');
});

test('历史文件在 storage 分类表里登记为 logs（可删、有说明）', () => {
  const storage = require('../../src/admin/routes/storage');
  // storage.js 的 KNOWN 不导出，从源码守卫：新文件必须被登记，否则落到
  // other/protected（存储页看不见，等于没交付）
  const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'admin', 'routes', 'storage.js'), 'utf8');
  assert.match(src, /'alert-events\.jsonl'/);
  assert.match(src, /category: 'logs'/);
});
