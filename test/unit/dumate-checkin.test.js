// test/unit/dumate-checkin.test.js - 搭子签到严格回读 + 并发单飞（2026-12-17，P0-5）
// 全离线：打桩 dumate-web.api，不触真实上游。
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
  quotaOverview: web.api.quotaOverview,
  pointsSnapshot: records.pointsSnapshot,
  agentFor: web.agentFor,
};
function restoreStubs() {
  web.api.loginBonusInfo = ORIG.loginBonusInfo;
  web.api.claimLoginBonus = ORIG.claimLoginBonus;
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
function ledgerRows(id) {
  return ledger.readAll().filter((r) => Number(r.account_id) === Number(id));
}
function checkinRecords(id) {
  return records.read({ limit: 0, type: 'checkin' }).rows.filter((r) => Number(r.account_id) === Number(id));
}
const infoOf = (o) => ({
  ok: true, has_issued: false, total_points: 100, total_times: 2,
  sign_in_days: [1], month_points: 10, ...o,
});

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
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.points_delta, 30);
    assert.strictEqual(r.points_before, 100);
    assert.strictEqual(r.points_after, 130);
    assert.strictEqual(r.info.total_times, 3, '返回体用回读的最新状态');
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.last_result, 'claimed');
    assert.strictEqual(raw.checkin.total_times, 3);
    assert.strictEqual(raw.last_error, '');
    const rows = ledgerRows(acc.id);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].source, 'claim');
    assert.strictEqual(rows[0].credits, 30);
    const recs = checkinRecords(acc.id);
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].ok, true);
    assert.strictEqual(recs[0].result, 'claimed');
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
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.ok(/签到未生效/.test(r.error) && /hasIssued=false/.test(r.error), `原因保留 → ${r.error}`);
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.last_result, 'failed');
    assert.ok(/签到未生效/.test(raw.last_error));
    assert.strictEqual(ledgerRows(acc.id).length, 0, '未确认到账不写签到账本');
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
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.ok(/积分变化未确认/.test(r.error), `原因保留 → ${r.error}`);
    assert.strictEqual(ledgerRows(acc.id).length, 0);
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
    web.api.claimLoginBonus = async () => ({ ok: true, result: true });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.ok(/签到回读失败/.test(r.error) && r.error.includes('readback boom'), `原因保留 → ${r.error}`);
    assert.strictEqual(ledgerRows(acc.id).length, 0);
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
    web.api.claimLoginBonus = async () => { claims += 1; return { ok: true }; };
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.already, true);
    assert.strictEqual(r.points_delta, null);
    assert.strictEqual(claims, 0, '已签不打发放接口');
    assert.strictEqual(accounts.getRaw(acc.id).checkin.last_result, 'already');
    const rows = ledgerRows(acc.id);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].source, 'already');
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
    web.api.claimLoginBonus = async () => {
      claims += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, result: true };
    };
    const [r1, r2] = await Promise.all([doCheckin(acc), doCheckin(acc)]);
    assert.strictEqual(claims, 1, '两次并发只发一次 POST loginBonus');
    assert.strictEqual(logins, 2, '一次首查 + 一次回读');
    assert.strictEqual(r1, r2, '两次调用拿到同一个结果');
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.points_delta, 50);
    assert.strictEqual(ledgerRows(acc.id).length, 1);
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
    web.api.claimLoginBonus = async () => {
      claims += 1;
      return {
        ok: false,
        error: '您当前版本无法参加此活动，请更新成最新版本',
        code: 410105,
        hint: '上游按客户端版本拒绝了签到请求：请把本网关升级到 v2.4.0+',
      };
    };
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(claims, 1);
    assert.strictEqual(r.error_code, 410105, '业务码要能按码筛选/告警');
    assert.ok(r.error.includes('410105'), `错误文案带码 → ${r.error}`);
    assert.ok(r.error.includes('v2.4.0'), `错误文案带可操作提示 → ${r.error}`);
    const raw = accounts.getRaw(acc.id);
    assert.strictEqual(raw.checkin.last_result, 'failed');
    assert.ok(raw.last_error.includes('410105'));
    assert.strictEqual(ledgerRows(acc.id).length, 0, '未确认到账不写签到账本');
    const recs = checkinRecords(acc.id);
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].ok, false);
    assert.strictEqual(recs[0].error_code, 410105);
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
    web.api.claimLoginBonus = async () => ({ ok: false, error: 'timeout', code: null, hint: '' });
    const r = await doCheckin(acc);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'timeout');
    assert.strictEqual(r.error_code, null);
    assert.strictEqual(accounts.getRaw(acc.id).last_error, 'timeout');
  } finally { restoreStubs(); }
});
