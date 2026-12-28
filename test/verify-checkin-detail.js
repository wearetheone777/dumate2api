// test/verify-checkin-detail.js - 签到详情（按月/按年）的合并口径与覆盖范围
//
// 离线：打桩账号 / 操作流水 / 上游 sign_in_days / Qoder 领取账本，
// 账本目录用临时目录，不碰真实数据、不联网。
//
// **日期全部相对「现在」生成**：/detail 的搭子上游分支只在查询月 === 当前月时
// 触发（上游只给当月），硬编码 2026-10 的旧版在月份翻页后集体失效——
// 时间炸弹测试（2026-11-04 修复）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const { tmpDir } = require('./helpers/tmpdir');
process.env.DUMATE_ADMIN_DATA = tmpDir('dumate-checkin');

function stub(rel, exports) {
  const p = require.resolve(path.join(ROOT, rel));
  const m = new Module(p, null);
  m.filename = p;
  m.loaded = true;
  m.exports = exports;
  require.cache[p] = m;
}

const at = (y, mo, d, h = 9) => new Date(y, mo - 1, d, h, 0, 0).getTime();

// ---- 相对日期：搭子段的「当月」必须是真的当前月 ----
const NOW = new Date();
const Y = NOW.getFullYear();
const M = NOW.getMonth() + 1;              // 1..12
const PM = M === 1 ? 12 : M - 1;           // 上月
const PY = M === 1 ? Y - 1 : Y;            // 上月所在年
const pad2 = (n) => String(n).padStart(2, '0');
const D = (d) => `${Y}-${pad2(M)}-${pad2(d)}`;         // 当月第 d 天
const PD = (d) => `${PY}-${pad2(PM)}-${pad2(d)}`;      // 上月第 d 天

// ---- 搭子：两个账号，一个上游可用、一个查询失败 ----
const ACCOUNTS = [
  { id: 1, name: '张三', enabled: true, cookie: 'c1', checkin: { last_at: at(Y, M, 20) } },
  { id: 2, name: '账号 2', enabled: true, cookie: 'c2', nickname: '李四', checkin: {} },
  // 双端签到（2026-12-29 P45）：独立账号，避免扰动账号 1 的天数/汇总断言
  { id: 3, name: '双端号', enabled: true, cookie: 'c3', nickname: '王五', checkin: {} },
];
stub('src/accounts', {
  load: () => ({ accounts: ACCOUNTS }),
  displayName: (a) => {
    const n = String(a.name || '').trim();
    if (n && !/^账号\s*\d+$/.test(n)) return n;
    return String(a.nickname || '').trim() || n || `账号 ${a.id}`;
  },
  getRaw: (id) => ACCOUNTS.find((a) => a.id === Number(id)) || null,
});
stub('src/records', {
  read: ({ type }) => ({
    rows: type === 'checkin' ? [
      { ts: at(PY, PM, 22), type: 'checkin', account_id: 1, ok: true, points_delta: 500 },
      { ts: at(PY, PM, 23), type: 'checkin', account_id: 1, ok: false },
      // 双端签到（P45）：账号 3 的两类同日流水——
      //   D(5) 老流水（无 web/pc，按网页端）与账本同端 → 不应重复计；
      //   D(6) 新流水带 web/pc 两行 → 两端差额应累加。
      { ts: at(Y, M, 5), type: 'checkin', account_id: 3, ok: true, points_delta: 10 },
      { ts: at(Y, M, 6), type: 'checkin', account_id: 3, ok: true, points_delta: 200,
        web: { result: 'claimed', points: 200, error: '' },
        pc: { result: 'claimed', points: 300, error: '' } },
    ] : [],
  }),
});
stub('src/dumate-web', {
  // agentFor：路由取出站代理用（E 包收口），打桩给 null=直连
  agentFor: () => null,
  api: {
    loginBonusInfo: async (cookie) => (cookie === 'c1'
      ? { ok: true, sign_in_days: [D(1), D(2)], has_issued: true, total_times: 5 }
      : { ok: false, error: 'cookie expired' }),
  },
});
// ---- TRAE / Qoder 账号与领取账本（不依赖当前时间，固定日期即可）----
stub('src/traework/auth', {
  load: () => ({ accounts: [{ id: 7, uid: 'tw', nickname: 'TRAE 号', enabled: true, lastCheckin: at(2026, 10, 21) }] }),
});
stub('src/qoder/auth', {
  load: () => ({ accounts: [{ id: 9, uid: 'qd', nickname: 'Qoder 号', enabled: true, lastCheckin: at(2026, 10, 22) }] }),
});
stub('src/qoder/grants', {
  readAll: () => [
    { grantId: 'g1', accountId: 9, amount: 100, grantedAt: at(2026, 10, 2, 10) },
    { grantId: 'g2', accountId: 9, amount: 50, grantedAt: at(2025, 12, 31, 10) },
  ],
});

const ledger = require('../src/checkin-ledger');
const { routes } = require('../src/admin/routes/checkin');
const route = routes[0];

function call(url) {
  return new Promise((resolve) => {
    let status = 0;
    const res = {
      writeHead(s) { status = s; },
      end(t) { resolve({ status, body: JSON.parse(t || '{}') }); },
    };
    Promise.resolve(route.handler({ res, req: { url } }))
      .catch((e) => resolve({ status: -1, body: { error: e.message } }));
  });
}

let failures = 0;
function check(label, fn) {
  try { fn(); console.log(`[PASS] ${label}`); }
  catch (e) { failures += 1; console.log(`[FAIL] ${label} — ${e.message}`); }
}

(async () => {
  console.log('== 账本：按天幂等 ==');
  check('同一天重复写只留一条', () => {
    assert.strictEqual(ledger.append({ channel: 'dumate', account_id: 1, day: D(3), source: 'claim', credits: 10 }), true);
    assert.strictEqual(ledger.append({ channel: 'dumate', account_id: 1, day: D(3), source: 'claim', credits: 10 }), false);
    assert.strictEqual(ledger.rowsInRange({ channel: 'dumate', fromDay: D(1), toDay: `${Y}-${pad2(M)}-31` }).length, 1);
  });
  check('不同通道/账号互不影响', () => {
    assert.strictEqual(ledger.append({ channel: 'qoder', account_id: 1, day: '2026-10-03', source: 'claim' }), true);
    assert.strictEqual(ledger.append({ channel: 'dumate', account_id: 2, day: D(3), source: 'claim' }), true);
  });
  check('双端：网页端与 PC 端同一天各记一行（end 维度）', () => {
    assert.strictEqual(ledger.append({ channel: 'dumate', account_id: 3, day: D(5), source: 'claim', credits: 10 }), true);
    assert.strictEqual(ledger.append({ channel: 'dumate', account_id: 3, day: D(5), source: 'claim', credits: 10 }), false, '同端同日幂等');
    assert.strictEqual(ledger.append({ channel: 'dumate', account_id: 3, day: D(6), end: 'web', source: 'claim', credits: 200 }), true);
    assert.strictEqual(ledger.append({ channel: 'dumate', account_id: 3, day: D(6), end: 'pc', source: 'claim', credits: 300 }), true, 'PC 端不被网页端挡掉');
  });
  check('appendMany 批量去重', () => {
    const n = ledger.appendMany([
      { channel: 'traework', account_id: 7, day: '2026-10-04' },
      { channel: 'traework', account_id: 7, day: '2026-10-04' },
      { channel: 'traework', account_id: 7, day: '2026-10-05' },
    ]);
    assert.strictEqual(n, 2);
  });
  check('coverage 给出最早一天', () => {
    const c = ledger.coverage({ channel: 'traework' });
    assert.strictEqual(c.since, '2026-10-04');
  });
  check('dayOf 用本地日期（不是 UTC）', () => {
    // 本地 00:30 在 UTC 下可能是前一天；这里必须仍是本地当天
    assert.strictEqual(ledger.dayOf(new Date(2026, 9, 22, 0, 30).getTime()), '2026-10-22');
  });

  console.log('');
  console.log('== 搭子：上游当月 + 操作流水 + 账本 + lastCheckin 合并 ==');
  const d = await call(`/detail?channel=dumate&year=${Y}&month=${M}`);
  check('HTTP 200', () => assert.strictEqual(d.status, 200, JSON.stringify(d.body)));
  const a1 = d.body.accounts.find((a) => a.id === 1);
  check('上游当月已签日进账（source=upstream）', () => {
    assert.strictEqual(a1.days[D(1)].source, 'upstream');
    assert.strictEqual(a1.days[D(2)].source, 'upstream');
  });
  check('本地账本与操作流水也合并', () => {
    assert.ok(a1.days[D(3)], `缺账本 ${D(3)}`);
    assert.ok(a1.days[PD(22)], `缺流水 ${PD(22)}`);
  });
  check('失败的签到不算「签过」', () => assert.ok(!a1.days[PD(23)]));
  check('lastCheckin 兜底补一天', () => assert.strictEqual(a1.days[D(20)].source, 'account'));
  // D1/D2 上游、D3 账本、D20 lastCheckin——全在当月
  check('本月天数只数当月', () => assert.strictEqual(a1.daysInMonth, 4));
  check('上游查询失败如实报出', () => {
    assert.strictEqual(d.body.upstream.failed, 2, '账号 2 / 3 都是非 c1 cookie');
    assert.strictEqual(d.body.upstream.ok, 1);
  });
  // P45 双端：同日「账本 + 老流水」同端不重复计；「web + pc」跨端差额累加
  const a3 = d.body.accounts.find((a) => a.id === 3);
  check('双端：老账本与老流水同端同日不重复计（10 而非 20）', () => {
    assert.strictEqual(a3.days[D(5)].credits, 10, JSON.stringify(a3.days[D(5)]));
  });
  check('双端：同日两端差额累加入日历（200+300=500）', () => {
    assert.strictEqual(a3.days[D(6)].credits, 500, JSON.stringify(a3.days[D(6)]));
  });
  check('按年汇总：上月 1 天、本月 6 天', () => {
    // 上月在跨年时（M===1）落在去年，不在今年 12 个月的汇总里
    const mPrev = d.body.months.find((m) => m.month === PM);
    const mCur = d.body.months.find((m) => m.month === M);
    if (PY === Y) assert.strictEqual(mPrev.days, 1, '上月应只有流水那 1 天');
    // 账号 1：D1/D2/D3/D20；账号 3（P45 双端）：D5/D6
    assert.strictEqual(mCur.days, 6, '本月 D1/D2/D3/D20 + 双端号的 D5/D6');
  });
  check('覆盖范围取最早数据点（含操作流水）', () => assert.strictEqual(d.body.coverage.since, PD(22)));

  console.log('');
  console.log('== Qoder：领取账本 + lastCheckin ==');
  const q = await call('/detail?channel=qoder&year=2026&month=10');
  check('HTTP 200', () => assert.strictEqual(q.status, 200, JSON.stringify(q.body)));
  const q1 = q.body.accounts[0];
  check('领取批次按领取时刻归日', () => assert.strictEqual(q1.days['2026-10-02'].source, 'grant'));
  check('领取额带出来（不是剩余额）', () => assert.strictEqual(q1.days['2026-10-02'].credits, 100));
  check('跨年批次不计入今年', () => {
    const m12 = q.body.months.find((m) => m.month === 12);
    assert.strictEqual(m12.accountDays, 0);
  });
  check('覆盖范围含 2025 年的批次', () => assert.strictEqual(q.body.coverage.since, '2025-12-31'));

  console.log('');
  console.log('== TRAE：只有本地数据 ==');
  const t = await call('/detail?channel=traework&year=2026&month=10');
  check('HTTP 200', () => assert.strictEqual(t.status, 200, JSON.stringify(t.body)));
  check('lastCheckin 补进当月，且覆盖范围取账本最早一天', () => {
    assert.ok(t.body.accounts[0].days['2026-10-21'], '缺 lastCheckin 那天');
    assert.strictEqual(t.body.coverage.since, '2026-10-04');
  });

  console.log('');
  console.log('== 千问办公：没有签到体系 ==');
  const w = await call('/detail?channel=qwenwork&year=2026&month=10');
  check('返回 400 并说明原因', () => {
    assert.strictEqual(w.status, 400);
    assert.ok(/签到/.test(w.body.error), w.body.error);
  });

  console.log('');
  if (failures) { console.log(`${failures} 项失败`); process.exit(1); }
  console.log('全部通过');
  process.exit(0);
})();
