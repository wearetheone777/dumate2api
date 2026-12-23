// test/verify-dumate-rate-monitor.js - 实测倍率监控的离线不变量（2026-12-24，P1-2 / #32）
//
// 单测（test/unit/dumate-rate-*.test.js）验的是纯函数与注入 deps 的行为；这里锁的是
// **出厂态三条不能破的不变量**，一旦被「顺手加个默认开」改坏，跑回归就该红：
//
//   1. 默认关闭 → 排程与一轮自动重测都是**零外呼**（探针是计费请求）；
//   2. 只重测「新鲜度超期」的模型（新鲜的跳过，不白烧积分）；
//   3. 管理端 GET / PUT 的响应形状与校验（父会话的前端卡片照这些字段写）。
//
// 手法照 verify-qoder-model-locks-api.js：不启管理端，直接调 handler。
// **不打 POST /run 的有效清单**——那会发真探针；只打空清单，验证它也零外呼。
//
// 用法：node test/verify-dumate-rate-monitor.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { tmpDir } = require('./helpers/tmpdir');
const TMP = tmpDir('rate-monitor-verify');
// 必须在 require 任何读 store / billing 的模块之前设好（DATA_DIR 在 require 时固化）
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_DUMATE_RATE_FILE = path.join(TMP, 'rate-cache.json');

const probe = require('../src/dumate-rate-probe');
const billing = require('../src/dumate-billing');
const rateRoutes = require('../src/admin/routes/dumate-rate').routes;

let failures = 0;
async function check(label, fn) {
  try { await fn(); console.log(`[PASS] ${label}`); } catch (e) { failures++; console.log(`[FAIL] ${label} — ${e.message}`); }
}

function fakeRes() {
  const out = { status: 0, body: null };
  return {
    out,
    setHeader() {},
    writeHead(code) { out.status = code; return this; },
    write() { return true; },
    end(chunk) {
      if (chunk) { try { out.body = JSON.parse(String(chunk)); } catch (e) { out.body = String(chunk); } }
      return this;
    },
    get headersSent() { return out.status !== 0; },
    writableEnded: false, destroyed: false,
  };
}

function route(method, p) {
  const hit = rateRoutes.find((r) => r.method === method && r.path === p);
  assert.ok(hit, `找不到路由 ${method} ${p}`);
  return hit;
}

async function call(method, p, { body, user } = {}) {
  const hit = route(method, p);
  const res = fakeRes();
  await hit.handler({
    req: { method, url: '/api/admin/dumate-rate-monitor' + p, headers: {} },
    res, body: body || null, params: [], user: user || { username: 'verify', role: 'admin' },
  });
  return res.out;
}

/** 上游链路模块（web-pool / chatlab）出现在**新增** require 里就说明真打了请求 */
function newlyLoadedUpstream(baseline) {
  return Object.keys(require.cache).filter((f) => !baseline.includes(f))
    .filter((f) => f.endsWith(path.join('src', 'web-pool.js')) || f.endsWith(path.join('routes', 'chatlab.js')));
}

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 24, 4, 0, 0);

(async () => {
  await check('出厂态 enabled=false，且没有任何自动打开的路径', () => {
    assert.strictEqual(probe.state.enabled, false);
    assert.strictEqual(probe.loadConfig().enabled, false);
    assert.strictEqual(fs.existsSync(path.join(TMP, probe.CONFIG_FILE)), false,
      '只读（loadConfig）不该把配置文件写出来');
  });

  await check('关闭态：schedule() 不排定时器、runScheduled 零外呼', async () => {
    const base = Object.keys(require.cache);
    probe.schedule();
    assert.strictEqual(probe.status().schedule_active, false);
    assert.strictEqual(probe.status().next_run_at, null);
    const seen = [];
    const deps = {
      snapshotBalances: async () => { seen.push('balances'); return new Map(); },
      costOf: () => { seen.push('costOf'); return null; },
      call: async () => { seen.push('call'); return { ok: true, json: {}, account: null }; },
      mapModel: () => { seen.push('mapModel'); return 'x'; },
      pickUsage: () => ({ total: 0 }),
      saveRateEntry: () => { seen.push('saveRateEntry'); return true; },
      rateSnapshot: () => null,
      listAccounts: () => { seen.push('listAccounts'); return [{ id: 1 }]; },
      now: () => NOW,
    };
    const r = await probe.runScheduled({ deps, config: { ...probe.state, models: ['qwen38-flash'] } });
    assert.strictEqual(r.gate, 'disabled');
    assert.deepStrictEqual(seen, [], '关闭态一个外呼都不许有');
    assert.deepStrictEqual(newlyLoadedUpstream(base), [], '关闭态不该把 web-pool/chatlab 拉进进程');
  });

  await check('只重测过期模型（新鲜跳过 / stale 与从未测要测）', async () => {
    const tried = [];
    const deps = {
      snapshotBalances: async () => new Map([[7, 10]]),
      costOf: () => 0.2,
      call: async (p, m, body) => { tried.push(body.model); return { ok: true, json: { usage: { total_tokens: 100 } }, account: { id: 7, nickname: 'n' } }; },
      mapModel: (n) => n,
      pickUsage: (u) => ({ total: (u && u.total_tokens) || 0 }),
      saveRateEntry: () => true,
      rateSnapshot: (m) => (m === 'fresh-model' ? { stale: false, fresh: true, ageDays: 1 } : null),
      listAccounts: () => [{ id: 7 }],
      now: () => NOW,
    };
    const r = await probe.runScheduled({
      force: true, now: NOW, sleep: async () => {}, deps,
      config: { ...probe.state, models: ['fresh-model', 'old-model'], intervalDays: 7, dailyPerAccountCap: 5, maxModelsPerRound: 4 },
    });
    assert.strictEqual(r.skipped, 1, '新鲜的那个跳过');
    assert.strictEqual(r.attempted, 1);
    assert.deepStrictEqual(tried, ['old-model']);
    assert.strictEqual(r.results[0].skipped, 'fresh');
  });

  await check('GET 响应含前端要的全部字段', async () => {
    const out = await call('GET', '');
    assert.strictEqual(out.status, 200);
    for (const k of ['ok', 'enabled', 'running', 'interval_days', 'hour', 'minute', 'last_run_at',
      'last_run_day', 'next_run_at', 'next_due_at', 'last_result', 'schedule_active', 'models',
      'max_models_per_round', 'daily_per_account_cap', 'caps', 'due', 'drift_alert', 'alert_pipeline', 'note', 'rationale']) {
      assert.ok(k in out.body, `GET 缺字段 ${k}`);
    }
    assert.strictEqual(out.body.enabled, false);
    assert.match(out.body.note, /计费请求/);
    assert.deepStrictEqual(out.body.models, ['qwen38-flash'], '默认只盯最省的一个模型');
  });

  await check('PUT config：非法值 400，未知键忽略，写盘落 snake_case', async () => {
    const bad = await call('PUT', '/config', { body: { intervalDays: 0 } });
    assert.strictEqual(bad.status, 400);
    const ok = await call('PUT', '/config', { body: { intervalDays: 10, dailyPerAccountCap: 3, models: ['qwen38-flash'] } });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.ok, true);
    assert.strictEqual(ok.body.interval_days, 10);
    assert.strictEqual(ok.body.enabled, false, '改其它字段不得顺手打开开关');
    const raw = JSON.parse(fs.readFileSync(path.join(TMP, probe.CONFIG_FILE), 'utf8'));
    assert.strictEqual(raw.interval_days, 10);
    assert.strictEqual(raw.enabled, false);
  });

  await check('PUT config enabled=true 才打开，但保存不会立刻跑（不补跑）', async () => {
    const out = await call('PUT', '/config', { body: { enabled: true } });
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.body.enabled, true);
    assert.strictEqual(out.body.schedule_active, true);
    assert.ok(out.body.next_run_at > Date.now(), '下次在未来（保存配置 ≠ 授权现在就花积分）');
    assert.strictEqual(probe.state.lastRunTs, 0, '没跑过就是没跑过');
    probe.configure({ enabled: false });
    assert.strictEqual(probe.status().schedule_active, false);
  });

  await check('POST /run 空清单也零外呼（gate=no_models），不写探针计数', async () => {
    const base = Object.keys(require.cache);
    const before = fs.existsSync(path.join(TMP, probe.CAPS_FILE))
      ? fs.readFileSync(path.join(TMP, probe.CAPS_FILE), 'utf8') : null;
    const out = await call('POST', '/run', { body: { models: [] } });
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.body.ok, true);
    assert.strictEqual(out.body.attempted, 0);
    assert.strictEqual(newlyLoadedUpstream(base).length, 0, '空清单不该把上游链路 require 进来');
    const after = fs.existsSync(path.join(TMP, probe.CAPS_FILE))
      ? fs.readFileSync(path.join(TMP, probe.CAPS_FILE), 'utf8') : null;
    assert.strictEqual(after, before, '没发探针就不该动每日计数');
  });

  await check('PUT config 一次请求里「开监控 + 非法值」必须整体拒绝（否则失败保存=偷偷开始花钱）', async () => {
    const before = probe.loadConfig();
    const out = await call('PUT', '/config', { body: { enabled: true, intervalDays: 999 } });
    assert.strictEqual(out.status, 400);
    assert.strictEqual(out.body.ok, false);
    const after = probe.loadConfig();
    assert.strictEqual(after.enabled, false, 'enabled 不许被半写入');
    assert.strictEqual(after.intervalDays, before.intervalDays);
    assert.strictEqual(probe.status().schedule_active, false, '失败保存后仍是关闭态：不排定时器');
    // 落盘文件同样不该出现 enabled:true
    const raw = JSON.parse(fs.readFileSync(path.join(TMP, probe.CONFIG_FILE), 'utf8'));
    assert.strictEqual(raw.enabled, false);
  });

  await check('billing-check 路由仍走同一探针核心（口径文案单一来源）', () => {
    const dumateRoutes = require('../src/admin/routes/dumate').routes;
    const hit = dumateRoutes.find((r) => r.path === '/billing-check');
    assert.ok(hit, '/billing-check 必须还在');
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'admin', 'routes', 'dumate.js'), 'utf8');
    assert.match(src, /measureOnce/, '路由应调用探针核心而不是自己再写一遍');
    // 口径文案只在探针核心存一份；路由再抄一遍就会漂（且界面读的是 note 字段）
    assert.ok(!src.includes('与其他通道的倍率数字不可互比'), '路由里不该残留第二份 BILLING_NOTE 文案');
    assert.ok(!/callWithFailover/.test(src), '路由里不该再残留上游调用（避免两份实现漂移）');
    assert.ok(!/snapshotBalances/.test(src), '路由里不该再残留余额快照');
    assert.match(probe.BILLING_NOTE, /不可互比/);
  });

  await check('探针成功响应的 note 就是 BILLING_NOTE（前端读这个字段）', async () => {
    const base = Object.keys(require.cache);
    const deps = {
      snapshotBalances: async () => new Map([[7, 10]]),
      costOf: () => 0.2,
      call: async () => ({ ok: true, json: { usage: { total_tokens: 100 } }, account: { id: 7, nickname: 'n' } }),
      mapModel: (n) => n,
      pickUsage: (u) => ({ total: (u && u.total_tokens) || 0 }),
      saveRateEntry: () => true,
      rateSnapshot: () => null, listAccounts: () => [{ id: 7 }], now: () => NOW,
    };
    const r = await probe.measureOnce({ model: 'model-text', deps });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.note, probe.BILLING_NOTE);
    assert.strictEqual(newlyLoadedUpstream(base).length, 0);
  });

  await check('路由响应键集与搬移前逐字一致（accountId 不外泄）', async () => {
    // 替换探针核心的返回，只验 HTTP 包装层的形状——不发任何真请求
    const dumateRoutes = require('../src/admin/routes/dumate').routes;
    const hit = dumateRoutes.find((r) => r.path === '/billing-check');
    const original = probe.measureOnce;
    try {
      probe.measureOnce = async () => ({
        ok: true, model: 'model-text', mapped: 'model-text', account: '主号', accountId: 7,
        expected: null, cost: 0.2, costState: 'ok', tokens: 120, billed: 1.6667,
        elapsedMs: 5, note: probe.BILLING_NOTE,
      });
      const res = fakeRes();
      await hit.handler({
        req: { method: 'GET', url: '/api/admin/dumate/billing-check?model=model-text', headers: {} },
        res, body: null, params: [], user: null,
      });
      assert.strictEqual(res.out.status, 200);
      assert.deepEqual(Object.keys(res.out.body).sort(), [
        'account', 'billed', 'cost', 'costState', 'elapsedMs', 'expected', 'mapped', 'model', 'note', 'ok', 'tokens',
      ].sort());
      assert.strictEqual(res.out.body.accountId, undefined, '内部字段不外泄给前端');
    } finally {
      probe.measureOnce = original;
    }
  });

  await check('告警面接线：rules 含 rate_drift、GET /alerts 的 config 有阈值、PUT 白名单放行', async () => {
    const alertsRoutes = require('../src/admin/routes/alerts').routes;
    const g = alertsRoutes.find((r) => r.method === 'GET' && r.path === '');
    const res = fakeRes();
    await g.handler({ req: { method: 'GET', url: '/api/admin/alerts', headers: {} }, res, body: null, params: [], user: null });
    assert.ok(res.out.body.rules.includes('rate_drift'));
    assert.strictEqual(res.out.body.config.rateDriftPct, 15);
    // 键白名单 = defaults() 的键，新阈值必须能被 PUT 写进去
    const put = alertsRoutes.find((r) => r.method === 'PUT' && r.path === '/config');
    const res2 = fakeRes();
    await put.handler({ req: { method: 'PUT', url: '', headers: {} }, res: res2, body: { rateDriftPct: 25, rateDriftLookbackDays: 30 }, params: [], user: { username: 'verify' } });
    assert.strictEqual(res2.out.status, 200);
    assert.strictEqual(res2.out.body.config.rateDriftPct, 25);
    assert.strictEqual(res2.out.body.config.rateDriftLookbackDays, 30);
  });

  await check('facts() 只读本地缓存：rateSnapshot 是数组，零上游调用', async () => {
    const alertsRoutes = require('../src/admin/routes/alerts');
    fs.writeFileSync(path.join(TMP, 'rate-cache.json'), JSON.stringify({
      'qwen3.8-flash': { pointsPerKOut: 0.106, pointsPerKOutAt: NOW, history: [{ at: NOW - 20 * DAY, unit: 'pts/1k_out', value: 0.0909 }, { at: NOW, unit: 'pts/1k_out', value: 0.106 }] },
    }));
    const base = Object.keys(require.cache);
    const cfg = require('../src/admin/alerts').defaults();
    const f = await alertsRoutes.facts(cfg, NOW);
    assert.ok(Array.isArray(f.rateSnapshot));
    assert.strictEqual(f.rateSnapshot[0].drift.deltaPct, 16.61);
    const hits = require('../src/admin/alerts').evaluate(f, cfg, NOW).filter((a) => a.rule === 'rate_drift');
    assert.strictEqual(hits.length, 1, '#32 那一次涨价在告警面命中');
    assert.strictEqual(newlyLoadedUpstream(base).length, 0, '评估一轮不该 require 计费探针的上游链路（web-pool/chatlab）');
  });

  probe.stop();
  // 收尾自检：本脚本全程没把真数据目录写脏
  assert.ok(billing.rateDriftFacts(NOW).length <= 2);
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
