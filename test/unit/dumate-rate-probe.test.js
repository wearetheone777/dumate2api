// test/unit/dumate-rate-probe.test.js - 实测倍率探针核心 + 自动重测排程（2026-12-24，P1-2 / #32）
//
// 全部离线：探针碰到的每个外呼（余额快照 / 对话调用 / 用量解析 / 落盘）都是
// 注入的假函数，断言「未授权时零外呼」是验收硬条件——探针是计费请求，
// 默认关闭态下多打一次上游就是真花用户的积分。
//
// 运行：node --test test/unit/dumate-rate-probe.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('../helpers/tmpdir');

// store 的 DATA_DIR 在 require 时固化，所以 env 必须先设再 require
const TMP = tmpDir('rate-probe');
process.env.DUMATE_ADMIN_DATA = TMP;

const probe = require('../../src/dumate-rate-probe');
const { beijingDay } = require('../../src/task-caps');

const DAY = 86400000;

// ---------------------------------------------------------------------------
// 假依赖：每个外呼都计数，任何一次意外调用都能被断言抓到
// ---------------------------------------------------------------------------
function spies() {
  const calls = { snapshotBalances: 0, call: 0, costOf: 0, mapModel: 0, pickUsage: 0, saveRateEntry: 0, listAccounts: 0 };
  const sent = [];
  const saved = [];
  const balances = [];
  const hit = (name) => () => { calls[name]++; };
  return {
    calls, sent, saved,
    balances,
    /** 余额序列：measureOnce 前后各拍一次，costOf 拿两次差值 */
    makeDeps(over = {}) {
      let snapIdx = 0;
      return {
        snapshotBalances: async () => {
          calls.snapshotBalances++;
          const map = new Map(balances[Math.min(snapIdx, balances.length - 1)] || []);
          snapIdx++;
          return map;
        },
        costOf: (id, before, after) => {
          calls.costOf++;
          if (!id || !before || !after) return null;
          const b = before.get(id);
          const a = after.get(id);
          if (typeof b !== 'number' || typeof a !== 'number') return null;
          return Math.round((b - a) * 100) / 100;
        },
        call: async (p, m, body, opts) => {
          calls.call++;
          sent.push({ p, m, body, opts });
          return over.reply || { ok: true, json: { usage: over.usage || { prompt_tokens: 20, completion_tokens: 100, total_tokens: 120 } }, account: over.account || { id: 7, nickname: '小号' } };
        },
        mapModel: (n) => { calls.mapModel++; return over.mapped || 'model-text'; },
        pickUsage: (u) => { calls.pickUsage++; return over.usageObj || { total: (u && u.total_tokens) || 0 }; },
        saveRateEntry: (model, entry) => { calls.saveRateEntry++; saved.push({ model, entry }); return true; },
        rateSnapshot: over.rateSnapshot || (() => null),
        listAccounts: () => { calls.listAccounts++; return over.accounts || [{ id: 7 }]; },
        now: over.now || (() => 1_700_000_000_000),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// A. measureOnce —— 余额差 → billed → 落盘；四态只有 ok 写缓存
// ---------------------------------------------------------------------------
test('measureOnce：余额差算出 billed 并落盘，响应形状与老端点一致', async () => {
  const s = spies();
  s.balances.push([[7, 100]], [[7, 99.8]]);   // 前后差 0.2 积分
  const r = await probe.measureOnce({ model: 'qwen38-flash', deps: s.makeDeps() });
  assert.equal(r.ok, true);
  assert.equal(r.model, 'qwen38-flash');
  assert.equal(r.mapped, 'model-text', 'mapModel 的兜底结果要透出（review #7）');
  assert.equal(r.cost, 0.2);
  assert.equal(r.costState, 'ok');
  assert.equal(r.tokens, 120);
  assert.equal(r.billed, 1.6667, '0.2 / (120/1000)');
  assert.equal(r.expected, null, '搭子无标称倍率，恒 null（不编）');
  assert.equal(typeof r.elapsedMs, 'number');
  assert.match(r.note, /不可互比/);
  assert.equal(s.saved.length, 1);
  assert.equal(s.saved[0].entry.billed, 1.6667);
  assert.equal(s.sent[0].body.max_tokens, 512, '探针预算固定 512（与老实现一致）');
  assert.equal(s.sent[0].opts.probe, true, 'probe:true = 失败不惩罚账号');
});

test('measureOnce：dumate/ 前缀剥掉（口径与老端点一致）', async () => {
  const s = spies();
  s.balances.push([[7, 10]], [[7, 9]]);
  const r = await probe.measureOnce({ model: 'dumate/glm-5', deps: s.makeDeps() });
  assert.equal(r.model, 'glm-5');
});

test('measureOnce：调用抛异常 → ok:false 且不再算成本（形状照老端点）', async () => {
  const s = spies();
  s.balances.push([[7, 10]], [[7, 9]]);
  const deps = s.makeDeps();
  deps.call = async () => { s.calls.call++; throw new Error('socket hang up'); };
  const r = await probe.measureOnce({ model: 'model-text', deps });
  assert.equal(r.ok, false);
  assert.equal(r.model, 'model-text');
  assert.equal(r.error, 'socket hang up');
  assert.equal(typeof r.elapsedMs, 'number');
  assert.equal(s.saved.length, 0);
  assert.equal(s.calls.costOf, 0, '调用失败时不再算成本');
});

test('measureOnce：上游非 2xx → error 取错误体或状态码', async () => {
  const s = spies();
  s.balances.push([[7, 10]], [[7, 9]]);
  const deps = s.makeDeps({ reply: { ok: false, status: 429 } });
  const r = await probe.measureOnce({ model: 'model-text', deps });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'HTTP 429', '没有 error 字段时回状态码（与老端点逐字一致）');
  const deps2 = s.makeDeps({ reply: { ok: false, status: 400, error: 'prompt too long' } });
  const r2 = await probe.measureOnce({ model: 'model-text', deps: deps2 });
  assert.equal(r2.error, 'prompt too long');
});

for (const [label, cost, before, after, expectState, expectSaved] of [
  ['ok', 0.2, 10, 9.8, 'ok', 1],
  ['zero（低于余额精度）', 0, 10, 10, 'zero', 0],
  ['negative（上游结算异常）', -0.5, 10, 10.5, 'negative', 0],
  ['unmeasured（余额读不到）', null, null, null, 'unmeasured', 0],
]) {
  test(`measureOnce 四态：${label} → 写缓存 ${expectSaved} 次`, async () => {
    const s = spies();
    s.balances.push([[7, before]], [[7, after]]);
    const deps = s.makeDeps();
    deps.costOf = (id, b, a) => {
      s.calls.costOf++;
      if (cost === null) return null;
      if (!id || !b || !a) return null;
      const x = b.get(id); const y = a.get(id);
      return typeof x === 'number' && typeof y === 'number' ? Math.round((x - y) * 100) / 100 : null;
    };
    const r = await probe.measureOnce({ model: 'model-text', deps });
    assert.equal(r.ok, true);
    assert.equal(r.costState, expectState);
    assert.equal(s.saved.length, expectSaved, '非正数不能当倍率落盘');
    if (expectSaved) assert.equal(s.saved[0].entry.billed, billingRound(cost, 120));
  });
}

/** billedRate 的同款算式（写没写、写了多少都要对上） */
function billingRound(cost, tokens) {
  return Math.round((cost / (tokens / 1000)) * 10000) / 10000;
}

test('measureOnce：billed>0 才落盘，且键用 mapped（不是请求名）', async () => {
  const s = spies();
  s.balances.push([[7, 5]], [[7, 4.9]]);
  await probe.measureOnce({ model: 'claude-opus-4-1', deps: s.makeDeps({ mapped: 'model-text' }) });
  assert.equal(s.saved[0].model, 'model-text', '倍率记在真实后端上（saveRateEntry 再归一 backendOf）');
});

test('默认依赖是惰性的：注入 deps 后不会把 web-pool / chatlab 拉进进程', async () => {
  const s = spies();
  s.balances.push([[7, 5]], [[7, 4.9]]);
  await probe.measureOnce({ model: 'model-text', deps: s.makeDeps() });
  // 上游链路模块（web-pool / admin/routes/chatlab）不该被这个调用 require 进来
  const loaded = Object.keys(require.cache);
  assert.ok(!loaded.some((f) => f.endsWith(path.join('src', 'web-pool.js'))), '不应 require web-pool');
  assert.ok(!loaded.some((f) => f.endsWith(path.join('chatlab.js'))), '不应 require chatlab');
});

// ---------------------------------------------------------------------------
// B. 未授权时零外呼（验收硬条件）
// ---------------------------------------------------------------------------
test('enabled:false 时 runScheduled 不产生任何外呼（连账号清单都不读）', async () => {
  const s = spies();
  const r = await probe.runScheduled({
    config: { ...probe.state, enabled: false, models: ['qwen38-flash'] },
    deps: s.makeDeps(),
  });
  assert.equal(r.gate, 'disabled');
  assert.equal(r.attempted, 0);
  assert.deepEqual(s.calls, {
    snapshotBalances: 0, call: 0, costOf: 0, mapModel: 0, pickUsage: 0, saveRateEntry: 0, listAccounts: 0,
  });
});

test('enabled:false 时 schedule() 不排定时器，next_run_at 为 null', () => {
  const prev = { enabled: probe.state.enabled, lastRunTs: probe.state.lastRunTs };
  try {
    probe.state.enabled = false;
    probe.schedule();
    assert.equal(probe.status().schedule_active, false);
    assert.equal(probe.status().next_run_at, null);
  } finally {
    probe.stop();
    probe.state.enabled = prev.enabled;
    probe.state.lastRunTs = prev.lastRunTs;
  }
});

test('出厂默认必须是关闭（没有首启动自动打开的路径）', () => {
  const raw = fs.readFileSync(require.resolve('../../src/dumate-rate-probe.js'), 'utf8');
  assert.match(raw, /enabled: saved\.enabled === true/, 'loadConfig 只认真显 true，缺省即关');
  // 环境变量后门：本模块刻意不提供「=1 强制开启」（balance-refresh 有，那是纯读接口）
  assert.ok(!/process\.env\.DUMATE_RATE_MONITOR\s*===/.test(raw), '不得提供强制开启的环境变量');
});

// ---------------------------------------------------------------------------
// C. 只重测过期模型
// ---------------------------------------------------------------------------
test('runScheduled：新鲜的不测、过期的测、无记录的测', async () => {
  const s = spies();
  s.balances.push([[7, 5]], [[7, 4.9]]);
  const snaps = {
    'qwen38-flash': { stale: false, fresh: true, ageDays: 2, drift: null },
    'glm-5': { stale: true, fresh: false, ageDays: 12, drift: null },
  };
  const deps = s.makeDeps({
    rateSnapshot: (m) => (m in snaps ? snaps[m] : null),
  });
  const r = await probe.runScheduled({
    force: true,
    config: { ...probe.state, models: ['qwen38-flash', 'glm-5', 'model-text'], maxModelsPerRound: 4, dailyPerAccountCap: 5 },
    deps, sleep: async () => {},
  });
  assert.equal(r.attempted, 2, 'glm-5（stale）+ model-text（从未测）');
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.results.map((x) => [x.model, x.skipped || 'measured']), [
    ['qwen38-flash', 'fresh'], ['glm-5', 'measured'], ['model-text', 'measured'],
  ]);
  assert.equal(s.calls.snapshotBalances, 4, '每次探针前后各一次');
});

test('runScheduled：interval 未到也不算过期（ageDays ≤ intervalDays 跳过）', async () => {
  const s = spies();
  const deps = s.makeDeps({ rateSnapshot: () => ({ stale: false, fresh: true, ageDays: 6 }) });
  const r = await probe.runScheduled({
    force: true,
    config: { ...probe.state, intervalDays: 7, models: ['a'], dailyPerAccountCap: 5 },
    deps, sleep: async () => {},
  });
  assert.equal(r.attempted, 0);
  assert.equal(r.skipped, 1);
});

// ---------------------------------------------------------------------------
// D. 每账号每日上限（独立计数文件，北京日界归零）
// ---------------------------------------------------------------------------
test('日上限 cap=2：第 3 次被拦下，capped 计数正确', async () => {
  const s = spies();
  s.balances.push([[7, 5]], [[7, 4.9]]);
  const deps = s.makeDeps({ rateSnapshot: () => null, accounts: [{ id: 7 }] });
  const now = Date.UTC(2026, 11, 20, 3, 0, 0);
  const r = await probe.runScheduled({
    force: true, now,
    config: { ...probe.state, models: ['m1', 'm2', 'm3', 'm4'], maxModelsPerRound: 4, dailyPerAccountCap: 2 },
    deps, sleep: async () => {},
  });
  assert.equal(r.attempted, 2, '只测得动 2 次');
  assert.equal(r.capped, 2, '第 3、4 个模型记成触顶（不静默吞掉）');
  assert.equal(r.measured, 2);
  const capsFile = JSON.parse(fs.readFileSync(path.join(TMP, probe.CAPS_FILE), 'utf8'));
  assert.equal(capsFile.accounts['7'].probes, 2);
  assert.equal(capsFile.accounts['7'].day, beijingDay(now));
});

test('日上限跨北京日界自动归零（UTC 15:59 当天 / 16:00 翻日）', async () => {
  const d1 = Date.UTC(2026, 11, 17, 15, 59, 59);
  const d2 = Date.UTC(2026, 11, 17, 16, 0, 0);
  probe.capConsume(311, d1);
  probe.capConsume(311, d1);
  assert.equal(probe.capUsed(311, d1), 2);
  assert.equal(probe.capRemaining(311, d1, 2), 0);
  assert.equal(probe.capUsed(311, d2), 0, '新的一天归零');
  assert.equal(probe.capRemaining(311, d2, 2), 2);
  assert.equal(probe.capsExhausted([{ id: 311 }], d1, 2), true);
  assert.equal(probe.capsExhausted([{ id: 311 }], d2, 2), false);
});

test('capsExhausted：账号清单为空时不拦（由探针自己失败，不静默收轮）', () => {
  assert.equal(probe.capsExhausted([], Date.now(), 2), false);
});

// ---------------------------------------------------------------------------
// E. 排程：runOnce 落盘、重启读回、补跑不自燃
// ---------------------------------------------------------------------------
test('runOnce(manual) 即使 enabled=false 也跑（显式点击=授权），并落盘 last_run_at', async () => {
  const s = spies();
  s.balances.push([[7, 5]], [[7, 4.9]]);
  const deps = s.makeDeps({ rateSnapshot: () => null });
  const now = Date.UTC(2026, 11, 21, 2, 0, 0);
  const prev = { ...probe.state };
  try {
    probe.state.enabled = false;
    probe.state.models = ['qwen38-flash'];
    const r = await probe.runOnce('manual', { deps, now, config: { models: ['qwen38-flash'], dailyPerAccountCap: 5, maxModelsPerRound: 4, intervalDays: 7 } });
    assert.equal(r.trigger, 'manual');
    assert.equal(r.attempted, 1);
    assert.equal(probe.state.lastRunTs, now, '记的是注入的时钟（不用 Date.now）');
    const saved = JSON.parse(fs.readFileSync(path.join(TMP, probe.CONFIG_FILE), 'utf8'));
    assert.equal(saved.last_run_at, now);
    assert.equal(saved.last_run_day, beijingDay(now));
    assert.equal(saved.enabled, false, '手动跑一轮不等于打开开关');
  } finally {
    Object.assign(probe.state, prev);
  }
});

test('配置与上次运行时刻重启读回（定时器只活在进程内）', () => {
  const now = Date.UTC(2026, 11, 22, 1, 0, 0);
  probe.state.enabled = true;
  probe.state.intervalDays = 9;
  probe.state.hour = 5;
  probe.state.minute = 20;
  probe.state.dailyPerAccountCap = 3;
  probe.state.maxModelsPerRound = 2;
  probe.state.models = ['qwen38-flash', 'glm-5'];
  probe.state.lastRunTs = now;
  probe.state.lastRunDay = beijingDay(now);
  probe.saveConfig();
  const reloaded = probe.loadConfig();
  assert.equal(reloaded.enabled, true);
  assert.equal(reloaded.intervalDays, 9);
  assert.equal(reloaded.hour, 5);
  assert.equal(reloaded.minute, 20);
  assert.equal(reloaded.dailyPerAccountCap, 3);
  assert.equal(reloaded.maxModelsPerRound, 2);
  assert.deepEqual(reloaded.models, ['qwen38-flash', 'glm-5']);
  assert.equal(reloaded.lastRunTs, now, 'last_run_at 必须持久化——只存日期会让「每天重启=每天补跑=每天烧积分」');
});

test('configure 校验：非法值抛错、models 截断、重排生效', () => {
  const prev = { ...probe.state };
  try {
    assert.throws(() => probe.configure({ intervalDays: 0 }), /1-90/);
    assert.throws(() => probe.configure({ intervalDays: 999 }), /1-90/);
    assert.throws(() => probe.configure({ hour: 24 }), /0-23/);
    assert.throws(() => probe.configure({ dailyPerAccountCap: 0 }), /1-20/);
    assert.throws(() => probe.configure({ models: 'x' }), /数组/);
    assert.throws(() => probe.configure({ enabled: 'yes' }), /布尔/);
    const snap = probe.configure({ intervalDays: 12, models: ['a', '', ' b '] });
    assert.equal(snap.interval_days, 12);
    assert.deepEqual(snap.models, ['a', 'b'], '空条目丢弃、名字 trim');
  } finally {
    probe.stop();
    Object.assign(probe.state, prev);
  }
});

test('排程时刻：从未跑过 → 等下一个时点；跑过 → last + interval（含抖动上界）', () => {
  const prev = { ...probe.state };
  try {
    probe.state.enabled = true;
    probe.state.intervalDays = 7;
    probe.state.hour = 4;
    probe.state.minute = 30;
    probe.state.lastRunTs = 0;
    const t = probe.nextRunAt(Date.UTC(2026, 11, 24, 12, 0, 0));
    assert.ok(t > Date.UTC(2026, 11, 24, 12, 0, 0), '未跑过时指向未来的时点');
    probe.state.lastRunTs = Date.UTC(2026, 11, 10, 12, 0, 0);
    assert.equal(probe.nextRunAt(Date.UTC(2026, 11, 24, 12, 0, 0)), Date.UTC(2026, 11, 17, 12, 0, 0));
    probe.state.enabled = false;
    assert.equal(probe.nextRunAt(Date.now()), null, '关闭态没有下次');
  } finally {
    Object.assign(probe.state, prev);
  }
});

test('recheckDue：四种判定各自如实（never_measured / stale / interval_elapsed / fresh）', () => {
  const cfg = { intervalDays: 7 };
  const none = { rateSnapshot: () => null };
  assert.deepEqual(pick2(probe.recheckDue('m', cfg, none, 1)), { due: true, reason: 'never_measured' });
  const stale = { rateSnapshot: () => ({ stale: true, ageDays: 1 }) };
  assert.deepEqual(pick2(probe.recheckDue('m', cfg, stale, 1)), { due: true, reason: 'stale' });
  const noTs = { rateSnapshot: () => ({ stale: false, ageDays: null }) };
  assert.deepEqual(pick2(probe.recheckDue('m', cfg, noTs, 1)), { due: true, reason: 'no_timestamp' });
  const elapsed = { rateSnapshot: () => ({ stale: false, ageDays: 8 }) };
  assert.deepEqual(pick2(probe.recheckDue('m', cfg, elapsed, 1)), { due: true, reason: 'interval_elapsed' });
  const fresh = { rateSnapshot: () => ({ stale: false, ageDays: 3 }) };
  assert.deepEqual(pick2(probe.recheckDue('m', cfg, fresh, 1)), { due: false, reason: 'fresh' });
});

function pick2(o) { return { due: o.due, reason: o.reason }; }

// ---------------------------------------------------------------------------
// F. 快照形状（父会话照它写前端卡片与横幅）
// ---------------------------------------------------------------------------
test('snapshot 提供界面要的全部字段', () => {
  const prev = { ...probe.state };
  try {
    probe.state.enabled = true;
    probe.state.models = ['qwen38-flash'];
    probe.state.intervalDays = 7;
    probe.state.dailyPerAccountCap = 2;
    probe.state.maxModelsPerRound = 4;
    const s = spies();
    const snap = probe.snapshot(Date.UTC(2026, 11, 24, 0, 0, 0), { deps: s.makeDeps({ rateSnapshot: () => null }) });
    for (const k of ['ok', 'enabled', 'running', 'interval_days', 'hour', 'minute', 'last_run_at', 'last_run_day',
      'next_run_at', 'next_due_at', 'last_result', 'schedule_active', 'models', 'max_models_per_round',
      'daily_per_account_cap', 'per_model_delay_ms', 'caps', 'due', 'drift_alert', 'alert_pipeline', 'note', 'rationale', 'catchup_reason']) {
      assert.ok(k in snap, `缺字段 ${k}`);
    }
    assert.deepEqual(snap.due, [{ model: 'qwen38-flash', due: true, reason: 'never_measured', ageDays: null }]);
    assert.match(snap.note, /默认关闭/);
    assert.ok(snap.rationale.length >= 4);
    assert.equal(snap.drift_alert.source, 'alerts-config', '阈值单一来源是 alerts 配置，本模块不存数字');
  } finally {
    Object.assign(probe.state, prev);
  }
});

// ---------------------------------------------------------------------------
// G. 排程两个真问题（写完代码复核时抓到的，不是先有测试）
// ---------------------------------------------------------------------------
test('抖动只延后不提前：开启后 next_run_at 必须晚于排程时刻（schedule 内部读真实时钟）', () => {
  const prev = { ...probe.state };
  try {
    Object.assign(probe.state, {
      enabled: true, intervalDays: 7, hour: 4, minute: 30, lastRunTs: 0, lastRunDay: '',
    });
    const realNow = Date.now();
    for (let i = 0; i < 200; i++) {
      probe.schedule();
      const nx = probe.state.next_run_at;
      // 关键不变量：绝不因为抖动落到过去（那会被 clamp 成「1 分钟后就跑」→ 凭空一次计费请求）
      assert.ok(nx > realNow, `下次时刻不在未来（第 ${i} 次）：${(nx - realNow) / 1000}s`);
      // 也不许比「下一个时点 + 抖动上限」更晚
      assert.ok(nx - realNow <= 8 * DAY + 2 * 3600000, '排程窗口失控');
    }
  } finally {
    probe.stop();
    Object.assign(probe.state, prev);
  }
});

test('空清单的一轮不写 last_run_at、不盖 last_result（否则界面显示「刚刚重测」实际啥也没测）', async () => {
  const prev = { ...probe.state };
  try {
    Object.assign(probe.state, {
      enabled: true, models: [], lastRunTs: 0, lastRunDay: '', last_result: null,
    });
    const r = await probe.runOnce('manual', { models: [], sleep: async () => {} });
    assert.equal(r.gate, 'no_models');
    assert.equal(probe.state.lastRunTs, 0, '空轮不算跑过');
    assert.equal(probe.state.last_result, null, '不覆盖上一次真结果');
  } finally {
    Object.assign(probe.state, prev);
  }
});

test('catchup 先记账再跑：清单为空也不会无限递归补跑', async () => {
  const s = spies();
  const prev = { ...probe.state };
  let reentry = 0;
  try {
    Object.assign(probe.state, {
      enabled: true, models: [], intervalDays: 1, lastRunTs: Date.now() - 3 * 86400000,
      lastRunDay: '', hour: 4, minute: 30,
    });
    // 补跑会走 Promise 链，跑完 finally 里再 schedule —— 若没先记 lastRunDay 就是死循环。
    // 这里只断言同步返回后 lastRunDay 已写（记账发生在发起之前）。
    probe.schedule();
    assert.equal(probe.state.lastRunDay, beijingDay(), '补跑发起前就记了今天');
    reentry = 1;
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    probe.stop();
    Object.assign(probe.state, prev);
  }
  assert.equal(reentry, 1);
});

test('alertPipeline 指出「提前告警」缺哪一步（三把开关都算上）', () => {
  const prev = probe.state.enabled;
  try {
    probe.state.enabled = false;
    const p = probe.alertPipeline();
    assert.equal(Array.isArray(p.steps), true);
    assert.equal(p.steps.length, 3, '重测 / 自动评估 / 推送 三步');
    assert.equal(p.steps[0].on, false);
    assert.equal(p.complete, false);
    assert.ok(p.missing.includes('probe'));
    probe.state.enabled = true;
    assert.equal(probe.alertPipeline().missing.includes('probe'), false, '开了就不该再报缺');
  } finally {
    probe.state.enabled = prev;
  }
});

test('runOnce 置位 running（补跑轮与手动 /run 撞车 = 同号双份计费），结束后必清', async () => {
  const prev = { ...probe.state };
  let seenRunning = false;
  try {
    Object.assign(probe.state, { models: ['m1'], enabled: true, running: false });
    const s = spies();
    s.balances.push([[7, 5]], [[7, 4.9]]);
    const deps = s.makeDeps({ rateSnapshot: () => null });
    const inner = deps.call;
    deps.call = async (...a) => { seenRunning = probe.state.running; return inner(...a); };
    const p = probe.runOnce('manual', { deps, sleep: async () => {} });
    const dup = await probe.runOnce('manual', { deps, sleep: async () => {} });
    assert.equal(dup.skipped, 'already_running', '第二轮立刻被挡');
    assert.equal(dup.attempted, 0);
    await p;
    assert.equal(seenRunning, true, '探针执行中必须看得到 running=true');
    assert.equal(probe.state.running, false, 'finally 清标志');
  } finally {
    Object.assign(probe.state, prev);
  }
});

test('响应键集与搬移前的 billing-check 逐字一致（前端/文档依赖）', async () => {
  const s = spies();
  s.balances.push([[7, 5]], [[7, 4.9]]);
  const r = await probe.measureOnce({ model: 'model-text', deps: s.makeDeps() });
  // 老端点成功响应就这些键；measureOnce 多给的 accountId 由路由剥掉（见 verify 脚本）
  assert.deepEqual(Object.keys(r).filter((k) => k !== 'accountId').sort(), [
    'account', 'billed', 'cost', 'costState', 'elapsedMs', 'expected', 'mapped', 'model', 'note', 'ok', 'tokens',
  ].sort());
  const deps2 = s.makeDeps();
  deps2.call = async () => { throw new Error('boom'); };
  const f = await probe.measureOnce({ model: 'model-text', deps: deps2 });
  assert.deepEqual(Object.keys(f).sort(), ['elapsedMs', 'error', 'mapped', 'model', 'ok'].sort());
});

test('configure 是 all-or-nothing：后面的字段非法，前面的 enabled 不得生效', () => {
  const prev = { ...probe.state };
  try {
    probe.state.enabled = false;
    probe.state.intervalDays = 7;
    // 一次请求里同时传「打开监控」+「非法 intervalDays」→ 必须整体拒绝
    assert.throws(() => probe.configure({ enabled: true, intervalDays: 999 }), /1-90/);
    assert.equal(probe.state.enabled, false, '失败的保存不得留下任何改动（否则 = 未经授权使用计费探针）');
    assert.equal(probe.state.intervalDays, 7);
    assert.equal(probe.status().schedule_active, false, '没打开就不该排定时器');
    // models 非法同理
    assert.throws(() => probe.configure({ enabled: true, models: 'x' }), /数组/);
    assert.equal(probe.state.enabled, false);
    // 合法保存才生效
    probe.configure({ enabled: true, intervalDays: 11 });
    assert.equal(probe.state.enabled, true);
    assert.equal(probe.state.intervalDays, 11);
  } finally {
    probe.stop();
    Object.assign(probe.state, prev);
    probe.schedule();
  }
});
