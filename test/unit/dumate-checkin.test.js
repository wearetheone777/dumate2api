// test/unit/dumate-checkin.test.js - 搭子双端签到：严格回读 + 并发单飞 + 两端互不连累
// 全离线：打桩 dumate-web.api 的网页端与 PC 端两组函数，不触真实上游。
//
// 2026-12-29 P45：搭子签到改为双端（网页端 dumate.baidu.com + PC 端
// console.bce.baidu.com），两端各自 GET → POST → GET、失败互不连累、
// 积分按 totalPoints 差额记。本文件锁：
//   - 网页端原有严格回读口径不变（claim 成功必须回读 hasIssued + 正差额）；
//   - 每端各自出结果（web/pc 的 claimed/done/failed 与 points）；
//   - 两端都失败才整体失败；一端失败不连累另一端的账本与状态；
//   - 410105 版本闸门在两端同口径（业务码 + 提示进错误文案与活动记录）；
//   - 签到账本按端 + 天幂等，claimed 记积分差额、already 不记金额。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-checkin-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;

const accounts = require('../../src/accounts');
const web = require('../../src/dumate-web');
const records = require('../../src/records');
const ledger = require('../../src/checkin-ledger');
const { doCheckin } = require('../../src/admin/routes/accounts');

const ORIG = {
  loginBonusInfo: web.api.loginBonusInfo,
  claimLoginBonus: web.api.claimLoginBonus,
  pcLoginBonusInfo: web.api.pcLoginBonusInfo,
  pcClaimLoginBonus: web.api.pcClaimLoginBonus,
  quotaOverview: web.api.quotaOverview,
  pointsSnapshot: records.pointsSnapshot,
  agentFor: web.agentFor,
};
function restoreStubs() {
  web.api.loginBonusInfo = ORIG.loginBonusInfo;
  web.api.claimLoginBonus = ORIG.claimLoginBonus;
  web.api.pcLoginBonusInfo = ORIG.pcLoginBonusInfo;
  web.api.pcClaimLoginBonus = ORIG.pcClaimLoginBonus;
  web.api.quotaOverview = ORIG.quotaOverview;
  records.pointsSnapshot = ORIG.pointsSnapshot;
  web.agentFor = ORIG.agentFor;
}

let seq = 0;
function newAccount() {
  seq += 1;
  const tail = String(seq).padStart(6, '0');
  return accounts.getRaw(accounts.create({
    cookie: `BDUSS=bduss${tail}; STOKEN=s`,
    name: `签到号${seq}`,
  }).id);
}
function ledgerRows(id, end) {
  return ledger.readAll().filter((r) => Number(r.account_id) === Number(id) && (!end || r.end === end));
}
function checkinRecords(id) {
  return records.read({ limit: 0, type: 'checkin' }).rows.filter((r) => Number(r.account_id) === Number(id));
}
const infoOf = (o) => ({
  ok: true, has_issued: false, total_points: 100, total_times: 2,
  sign_in_days: [1], month_points: 10, ...o,
});
/** PC 端默认桩：已领（done），不打发放、不产生积分差额 */
const pcDone = () => infoOf({ has_issued: true, total_points: 900, total_times: 9, month_points: 300 });

test('claim 成功 + 回读 has_issued=true 且积分正差额 → ok:true，写账本与 claimed', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 130, total: 130, at: Date.now() }];
  const infos = [
    infoOf({ has_issued: false, total_points: 100, total_times: 2 }),
    infoOf({ has_issued: true, total_points: 130, total_times: 3, sign_in_days: [1, 2], month_points: 40 }),
  ];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infos.shift();
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.points_delta, 30);
    assert.strictEqual(r.points_before, 100);
    assert.strictEqual(r.points_after, 130);
    assert.strictEqual(r.info.total_times, 3, '返回体用回读的最新状态');
    assert.strictEqual(r.web.state, 'claimed');
    assert.strictEqual(r.web.points, 30, '网页端积分按 totalPoints 差额记');
    assert.strictEqual(r.pc.state, 'done');
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.last_result, 'claimed');
    assert.strictEqual(raw.checkin.total_times, 3);
    assert.strictEqual(raw.checkin.ends.web.last_result, 'claimed');
    assert.strictEqual(raw.checkin.ends.pc.last_result, 'already');
    assert.strictEqual(raw.last_error, '');
    const rows = ledgerRows(acc.id, 'web');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].source, 'claim');
    assert.strictEqual(rows[0].credits, 30);
    const recs = checkinRecords(acc.id);
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].ok, true);
    assert.strictEqual(recs[0].result, 'claimed');
    assert.strictEqual(recs[0].web.result, 'claimed');
    assert.strictEqual(recs[0].web.points, 30);
    assert.strictEqual(recs[0].pc.result, 'done');
  } finally { restoreStubs(); }
});

test('claim 成功但回读 has_issued=false → ok:false，不写账本', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 100, total: 100, at: Date.now() }];
  const infos = [
    infoOf({ has_issued: false }),
    infoOf({ has_issued: false }),
  ];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infos.shift();
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.ok(/签到未生效/.test(r.error) && /hasIssued=false/.test(r.error), `原因保留 → ${r.error}`);
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.last_result, 'failed');
    assert.ok(/签到未生效/.test(raw.last_error));
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 0, '未确认到账不写签到账本');
    const recs = checkinRecords(acc.id);
    assert.strictEqual(recs[0].ok, false);
    assert.strictEqual(recs[0].result, 'failed');
  } finally { restoreStubs(); }
});

test('回读已签但积分变化未确认（0 差额）→ ok:false，不写账本', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 100, total: 100, at: Date.now() }];
  const infos = [
    infoOf({ has_issued: false, total_points: 100 }),
    infoOf({ has_issued: true, total_points: 100 }),
  ];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infos.shift();
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.ok(/积分变化未确认/.test(r.error), `原因保留 → ${r.error}`);
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 0);
    assert.strictEqual(accounts.getRaw(acc.id).checkin.last_result, 'failed');
  } finally { restoreStubs(); }
});

test('回读接口本身失败 → ok:false 且原因是回读失败', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 130, total: 130, at: Date.now() }];
  const infos = [
    infoOf({ has_issued: false }),
    { ok: false, error: 'readback boom' },
  ];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infos.shift();
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.ok(/签到回读失败/.test(r.error) && r.error.includes('readback boom'), `原因保留 → ${r.error}`);
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 0);
  } finally { restoreStubs(); }
});

test('首查已签（has_issued=true）：不打 claim，按已签分支记录', async () => {
  const acc = newAccount();
  const snaps = [{ left: 120, total: 120, at: Date.now() }];
  let claims = 0;
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: true, packages: [] });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infoOf({ has_issued: true, total_points: 120 });
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => { claims += 1; return { ok: true }; };
    web.api.pcClaimLoginBonus = async () => { claims += 1; return { ok: true }; };
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.already, true, '两端都已领才算「今日已签」');
    assert.strictEqual(r.points_delta, null);
    assert.strictEqual(claims, 0, '已签不打发放接口');
    assert.strictEqual(accounts.getRaw(acc.id).checkin.last_result, 'already');
    const rows = ledgerRows(acc.id, 'web');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].source, 'already');
    const pRows = ledgerRows(acc.id, 'pc');
    assert.strictEqual(pRows.length, 1, 'PC 端已领同样记一条 already');
    assert.strictEqual(pRows[0].source, 'already');
    assert.strictEqual(pRows[0].credits, null, 'already 不记金额');
  } finally { restoreStubs(); }
});

test('并发单飞：同一账号两次同时签到共享一次领取，claim 只打一次', async () => {
  const acc = newAccount();
  const snaps = [
    { left: 100, total: 100, at: Date.now() },
    { left: 150, total: 150, at: Date.now() },
  ];
  const infos = [
    infoOf({ has_issued: false, total_points: 100 }),
    infoOf({ has_issued: true, total_points: 150 }),
  ];
  let logins = 0;
  let claims = 0;
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return snaps.shift();
    };
    web.api.loginBonusInfo = async () => { logins += 1; return infos.shift(); };
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => {
      claims += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, result: true };
    };
    web.api.pcClaimLoginBonus = async () => { claims += 1; return { ok: true }; };
    const [r1, r2] = await Promise.all([doCheckin(acc), doCheckin(acc)]);
    assert.strictEqual(claims, 1, '两次并发只发一次 POST loginBonus（两端合计）');
    assert.strictEqual(logins, 2, '一次首查 + 一次回读');
    assert.strictEqual(r1, r2, '两次调用拿到同一个结果');
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.points_delta, 50);
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 1);
  } finally { restoreStubs(); }
});

// issue #34（2026-12-27）：上游用 410105（客户端版本闸门）拒了签到，而活动记录与
// 账号卡只留一句上游文案时，用户和我们分不清「该升级本网关」还是「网络抖动」。
// 本用例锁：业务码进 error_code、已知码提示进 error 文案与 last_error，且不写账本。
test('上游版本闸门失败（410105）：业务码与提示进错误文案与活动记录', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }];
  let claims = 0;
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infoOf({ has_issued: false });
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => {
      claims += 1;
      return {
        ok: false,
        error: '您当前版本无法参加此活动，请更新成最新版本',
        code: 410105,
        hint: '上游按客户端版本拒绝了签到请求：请把本网关升级到 v2.4.0+',
      };
    };
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(claims, 1);
    assert.strictEqual(r.web.state, 'failed');
    assert.strictEqual(r.pc.state, 'done', '网页端失败不连累 PC 端');
    assert.strictEqual(r.error_code, 410105, '业务码要能按码筛选/告警');
    assert.ok(r.error.includes('410105'), `错误文案带码 → ${r.error}`);
    assert.ok(r.error.includes('v2.4.0'), `错误文案带可操作提示 → ${r.error}`);
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.ends.web.last_result, 'failed');
    assert.strictEqual(raw.checkin.ends.pc.last_result, 'already');
    assert.ok(raw.last_error.includes('410105'));
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 0, '未确认到账不写签到账本');
    const recs = checkinRecords(acc.id);
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].ok, false);
    assert.strictEqual(recs[0].error_code, 410105);
    assert.strictEqual(recs[0].web.result, 'failed');
  } finally { restoreStubs(); }
});

// 没拿到上游信封（超时/断连）时不许编业务码：error 逐字保留，error_code 为 null。
test('非业务码失败（超时）：错误文案逐字保留、error_code 为 null', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infoOf({ has_issued: false });
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => ({ ok: false, error: 'timeout', code: null, hint: '' });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'timeout');
    assert.strictEqual(r.error_code, null);
    assert.strictEqual(accounts.getRaw(acc.id).last_error, 'timeout');
  } finally { restoreStubs(); }
});

// ---- 2026-12-29 P45 双端矩阵 ----

test('两端都成功：各记各的账，积分差额各入账本', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 300, total: 300, at: Date.now() }];
  const webInfos = [infoOf({ has_issued: false, total_points: 100 }), infoOf({ has_issued: true, total_points: 300 })];
  const pcInfos = [infoOf({ has_issued: false, total_points: 100 }), infoOf({ has_issued: true, total_points: 400 })];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => webInfos.shift();
    web.api.pcLoginBonusInfo = async () => pcInfos.shift();
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.web.state, 'claimed');
    assert.strictEqual(r.web.points, 200);
    assert.strictEqual(r.pc.state, 'claimed');
    assert.strictEqual(r.pc.points, 300, 'PC 端积分按 totalPoints 差额记');
    const wRows = ledgerRows(acc.id, 'web');
    const pRows = ledgerRows(acc.id, 'pc');
    assert.strictEqual(wRows.length, 1);
    assert.strictEqual(wRows[0].credits, 200);
    assert.strictEqual(pRows.length, 1);
    assert.strictEqual(pRows[0].credits, 300);
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.ends.web.last_result, 'claimed');
    assert.strictEqual(raw.checkin.ends.pc.last_result, 'claimed');
  } finally { restoreStubs(); }
});

test('只有 Web 成功、PC 失败：整体失败但 Web 端账照记', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 300, total: 300, at: Date.now() }];
  const webInfos = [infoOf({ has_issued: false, total_points: 100 }), infoOf({ has_issued: true, total_points: 300 })];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => webInfos.shift();
    web.api.pcLoginBonusInfo = async () => infoOf({ has_issued: false, total_points: 100 });
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: false, error: 'pc boom', code: null, hint: '' });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false, '一端失败整体按失败报（错误原因可见）');
    assert.strictEqual(r.web.state, 'claimed');
    assert.strictEqual(r.pc.state, 'failed');
    assert.strictEqual(r.error, 'pc boom');
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 1);
    assert.strictEqual(ledgerRows(acc.id, 'web')[0].credits, 200, 'Web 端成功不连累，账照记');
    assert.strictEqual(ledgerRows(acc.id, 'pc').length, 0, 'PC 端失败不写账本');
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.ends.web.last_result, 'claimed');
    assert.strictEqual(raw.checkin.ends.pc.last_result, 'failed');
  } finally { restoreStubs(); }
});

test('只有 PC 成功、Web 失败：PC 端账照记、错误保留 Web 原因', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infoOf({ has_issued: false, total_points: 100 });
    web.api.pcLoginBonusInfo = pcClaimThenRead(100, 400);
    web.api.claimLoginBonus = async () => ({ ok: false, error: 'web boom', code: null, hint: '' });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.web.state, 'failed');
    assert.strictEqual(r.pc.state, 'claimed');
    assert.strictEqual(r.pc.points, 300);
    assert.strictEqual(r.error, 'web boom', '错误原因报失败的那一端');
    assert.strictEqual(ledgerRows(acc.id, 'pc').length, 1);
    assert.strictEqual(ledgerRows(acc.id, 'pc')[0].credits, 300);
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 0);
  } finally { restoreStubs(); }
});

/** PC 端桩：第一次 GET 未领、回读已领（totalPoints 100→400）——供「只有 PC 成功」用 */
function pcClaimThenRead(before, after) {
  const calls = { n: 0 };
  const fn = async () => {
    calls.n += 1;
    return calls.n === 1 ? infoOf({ has_issued: false, total_points: before })
      : infoOf({ has_issued: true, total_points: after });
  };
  return fn;
}

test('两端都已是 done：不打任何发放接口，两端各记 already', async () => {
  const acc = newAccount();
  const snaps = [{ left: 120, total: 120, at: Date.now() }];
  let claims = 0;
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: true, packages: [] });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infoOf({ has_issued: true, total_points: 120 });
    web.api.pcLoginBonusInfo = async () => pcDone();
    web.api.claimLoginBonus = async () => { claims += 1; return { ok: true }; };
    web.api.pcClaimLoginBonus = async () => { claims += 1; return { ok: true }; };
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.already, true);
    assert.strictEqual(claims, 0, '两端都已领，一个发放接口都不打');
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 1);
    assert.strictEqual(ledgerRows(acc.id, 'pc').length, 1);
  } finally { restoreStubs(); }
});

test('PC 端 410105 版本闸门：业务码与提示同口径进错误文案', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => pcDone();
    web.api.pcLoginBonusInfo = async () => infoOf({ has_issued: false, total_points: 100 });
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({
      ok: false,
      error: '您当前版本无法参加此活动，请更新成最新版本',
      code: 410105,
      hint: '上游按客户端版本拒绝了签到请求：请把本网关升级到 v2.4.0+',
    });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.pc.state, 'failed');
    assert.strictEqual(r.error_code, 410105);
    assert.ok(r.error.includes('410105'));
    assert.ok(r.error.includes('v2.4.0'));
    assert.strictEqual(ledgerRows(acc.id, 'pc').length, 0);
    const recs = checkinRecords(acc.id);
    assert.strictEqual(recs[0].error_code, 410105);
    assert.strictEqual(recs[0].pc.result, 'failed');
  } finally { restoreStubs(); }
});

test('回读 totalPoints 缺失 → 差额不可测即失败，不写账本', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 130, total: 130, at: Date.now() }];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => infoOf({ has_issued: false, total_points: 100 });
    let pcCalls = 0;
    web.api.pcLoginBonusInfo = async () => {
      pcCalls += 1;
      // 首查未领（totalPoints 100）→ 回读已领但没有 totalPoints → 差额不可测
      return pcCalls === 1
        ? infoOf({ has_issued: false, total_points: 100 })
        : { ok: true, has_issued: true, total_points: null, total_times: 3, sign_in_days: [1], month_points: null };
    };
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.pc.state, 'failed');
    assert.ok(/积分变化未确认/.test(r.pc.error), `原因保留 → ${r.pc.error}`);
    assert.strictEqual(ledgerRows(acc.id, 'pc').length, 0);
  } finally { restoreStubs(); }
});

test('日账本幂等：同日重跑，已领端不重复记账、积分不重复入账', async () => {
  const acc = newAccount();
  const snaps = [{ left: 100, total: 100, at: Date.now() }, { left: 300, total: 300, at: Date.now() }];
  // 第一次：两端都未领 → 都 claim 成功
  const webInfos1 = [infoOf({ has_issued: false, total_points: 100 }), infoOf({ has_issued: true, total_points: 300 })];
  const pcInfos1 = [infoOf({ has_issued: false, total_points: 100 }), infoOf({ has_issued: true, total_points: 400 })];
  try {
    web.agentFor = () => null;
    web.api.quotaOverview = async () => ({ ok: false, error: 'unused' });
    records.pointsSnapshot = async () => snaps.shift();
    web.api.loginBonusInfo = async () => webInfos1.shift();
    web.api.pcLoginBonusInfo = async () => pcInfos1.shift();
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    web.api.pcClaimLoginBonus = async () => ({ ok: true, result: true });
    const r1 = await doCheckin(acc);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(ledgerRows(acc.id, 'web').length, 1);
    assert.strictEqual(ledgerRows(acc.id, 'pc').length, 1);
    // 第二次（同日重跑）：两端都已是 done → 只记 already，不重复 claim、不重复记积分
    web.api.loginBonusInfo = async () => infoOf({ has_issued: true, total_points: 300 });
    web.api.pcLoginBonusInfo = async () => pcDone();
    const r2 = await doCheckin(acc);
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.already, true);
    const wRows = ledgerRows(acc.id, 'web');
    const pRows = ledgerRows(acc.id, 'pc');
    assert.strictEqual(wRows.length, 1, '同端同日幂等：不重复写行');
    assert.strictEqual(wRows[0].credits, 200, '已领端不重复记积分');
    assert.strictEqual(pRows.length, 1);
    assert.strictEqual(pRows[0].credits, 300);
  } finally { restoreStubs(); }
});
