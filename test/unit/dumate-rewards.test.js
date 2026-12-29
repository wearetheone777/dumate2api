// test/unit/dumate-rewards.test.js - 搭子每日奖励（分享广场 + 新手引导）
// 全离线：打桩 dumate-web.api，不触真实上游。
//
// 锁定的是「契约 + 分类 + 记账」三件事：
//   - 新手引导不是任务列表：stage 表解析与「哪些阶段可自动」的诚实分类；
//   - 偏好阶段（not_started/get_to_know/install_skill）**一帧写接口都不打**
//     （不替用户选人设/风格/技能包）；
//   - 分享广场与新手引导领取的严格回读：totalPoints 正差额才入账；
//   - 同日重复领取按账本幂等，不重复入账、也不吞掉第一次记录；
//   - 410105 等业务码原样带出并附可操作提示；
//   - 成长计划任务的 auto / never / manual 三分类（单一来源）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-rewards-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;

const accounts = require('../../src/accounts');
const web = require('../../src/dumate-web');
const records = require('../../src/records');
const ledger = require('../../src/reward-ledger');
const rewards = require('../../src/dumate-rewards');
const types = require('../../src/dumate-task-types');

const ORIG = {
  loginBonusInfo: web.api.loginBonusInfo,
  shareRewardClaim: web.api.shareRewardClaim,
  shareProfile: web.api.shareProfile,
  newbieTaskStatus: web.api.newbieTaskStatus,
  newbieTaskOptions: web.api.newbieTaskOptions,
  newbieTaskProgress: web.api.newbieTaskProgress,
  newbieTaskAction: web.api.newbieTaskAction,
  agentFor: web.agentFor,
};
function restore() {
  Object.assign(web.api, {
    loginBonusInfo: ORIG.loginBonusInfo,
    shareRewardClaim: ORIG.shareRewardClaim,
    shareProfile: ORIG.shareProfile,
    newbieTaskStatus: ORIG.newbieTaskStatus,
    newbieTaskOptions: ORIG.newbieTaskOptions,
    newbieTaskProgress: ORIG.newbieTaskProgress,
    newbieTaskAction: ORIG.newbieTaskAction,
  });
  web.agentFor = ORIG.agentFor;
}

let seq = 0;
function newAccount() {
  seq += 1;
  const tail = String(seq).padStart(6, '0');
  return accounts.getRaw(accounts.create({
    cookie: `BDUSS=bduss${tail}; STOKEN=s`,
    name: `奖励号${seq}`,
  }).id);
}
function rows(kind) {
  return ledger.readAll().filter((r) => r.kind === kind);
}
function activity(kind) {
  return records.read({ limit: 0, type: 'reward' }).rows.filter((r) => r.kind === kind);
}
const info = (total) => ({ ok: true, has_issued: true, total_points: total });
const stage = (s) => ({ ok: true, stage: s, popup_closed: false, personas: [], styles: [], titles: [], skill_packs: [] });

// ---- 纯函数：阶段 / 选项 / 响应解析 ----

test('parseNewbieStatus：认出 stage 表并诚实分类（completed/done、start_task 可领、其余需手动）', () => {
  const done = rewards.parseNewbieStatus({ code: 0, result: { stage: 'done' } });
  assert.strictEqual(done.stage, 'completed');
  assert.strictEqual(done.completed, true);
  assert.strictEqual(done.claimable, false);

  const ready = rewards.parseNewbieStatus({ stage: 'start_task' });
  assert.strictEqual(ready.claimable, true);
  assert.strictEqual(ready.manual, false);

  for (const s of ['not_started', 'get_to_know', 'install_skill']) {
    const r = rewards.parseNewbieStatus({ stage: s });
    assert.strictEqual(r.manual, true, `${s} 必须先选偏好，不能自动`);
    assert.ok(/偏好/.test(r.manual_reason), r.manual_reason);
  }

  const unknown = rewards.parseNewbieStatus({ result: { stage: 'something_new' } });
  assert.strictEqual(unknown.stage, 'unknown');
  assert.strictEqual(unknown.manual, true, '未识别阶段不猜、不自动');
  assert.ok(/未识别/.test(unknown.manual_reason));
});

test('parseNewbieOptions：取每类第一个 option_key，缺失/空列表给空串', () => {
  const o = rewards.parseNewbieOptions({ result: {
    personas: [{ option_key: 'coding_buddy' }, { option_key: 'universal_buddy' }],
    styles: [{ option_name: '无 key' }, { key: 'minimalist_efficient' }],
    titles: [{ option_key: 'bos' }],
    skillPacks: [{ option_key: 'product_manager' }],
  } });
  assert.deepStrictEqual(o.picks, {
    persona: 'coding_buddy', style: 'minimalist_efficient', title: 'bos', skill: 'product_manager',
  });
  const empty = rewards.parseNewbieOptions({ personas: [], styles: null, titles: 'x', skill_packs: [] });
  assert.deepStrictEqual(empty.picks, { persona: '', style: '', title: '', skill: '' });
});

test('buildProgressBody：stage 数值 + 只带已选中的那几类（形状与开源实现一致）', () => {
  const body = rewards.buildProgressBody(2, { persona: 'p', title: 't' });
  assert.deepStrictEqual(body, {
    task_type: 'newbie_task', stage: 2,
    personas: ['p'], styles: [], titles: ['t'], skills: [],
  });
});

test('parseShareClaim：rewardCount/totalPoints 缺失记 null 而不是 0；0 是真实的「没有奖励」', () => {
  assert.deepStrictEqual(
    { rc: rewards.parseShareClaim({ result: { rewardCount: 10, totalPoints: 110 } }).reward_count,
      tp: rewards.parseShareClaim({ result: { rewardCount: 10, totalPoints: 110 } }).total_points },
    { rc: 10, tp: 110 },
  );
  const missing = rewards.parseShareClaim({ result: {} });
  assert.strictEqual(missing.reward_count, null);
  assert.strictEqual(missing.total_points, null);
  const zero = rewards.parseShareClaim({ result: { rewardCount: 0, totalPoints: 0 } });
  assert.strictEqual(zero.reward_count, 0);
  assert.strictEqual(zero.total_points, 0);
});

test('parseShareProfile：role / dailyReward / firstReward 对齐', () => {
  const p = rewards.parseShareProfile({ code: 0, result: { role: 'creator', dailyReward: 10, firstReward: 100 } });
  assert.deepStrictEqual({ role: p.role, daily: p.daily_reward, first: p.first_reward }, { role: 'creator', daily: 10, first: 100 });
});

test('成长计划任务分类（单一来源）：QUERY_INPUT/USE_SKILL 可自动、行为型永不自动、其余需手动', () => {
  assert.strictEqual(types.classifyTaskKind({ task_type: 'QUERY_INPUT' }).kind, 'auto');
  assert.strictEqual(types.classifyTaskKind({ task_type: 'USE_SKILL' }).kind, 'auto');
  for (const t of ['INVITATION', 'MOBILE_PUSH', 'DUAL_LOGIN', 'PRO_AUTO_RENEW', 'COFFEE2026']) {
    assert.strictEqual(types.classifyTaskKind({ task_type: t }).kind, 'never', t);
  }
  assert.strictEqual(types.classifyTaskKind({ task_type: 'PC_PUSH' }).kind, 'manual');
  assert.strictEqual(types.classifyTaskKind({}).kind, 'manual');
  // 大小写与空白不影响判据
  assert.strictEqual(types.classifyTaskKind({ task_type: ' query_input ' }).kind, 'auto');
});

// ---- 分享广场 ----

test('分享广场：rewardCount>0 且 totalPoints 正差额 → claimed，入账本与活动记录', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    const infos = [info(100), info(110)];
    web.api.loginBonusInfo = async () => infos.shift();
    web.api.shareRewardClaim = async () => ({ ok: true, reward_count: 10, total_points: 110 });
    const r = await rewards.runShareReward(acc);
    assert.strictEqual(r.state, 'claimed');
    assert.strictEqual(r.points, 10);
    assert.strictEqual(r.points_confirmed, true);
    assert.strictEqual(r.points_before, 100);
    assert.strictEqual(r.points_after, 110);
    const rows1 = rows('share');
    assert.strictEqual(rows1.length, 1);
    assert.strictEqual(rows1[0].credits, 10);
    assert.strictEqual(activity('share').length, 1);
    assert.strictEqual(activity('share')[0].type, 'reward');
  } finally { restore(); }
});

test('分享广场：rewardCount=0（今日无奖励）→ done，不写账本、不记分', async () => {
  const acc = newAccount();
  let claims = 0;
  try {
    web.agentFor = () => null;
    web.api.loginBonusInfo = async () => info(100);
    web.api.shareRewardClaim = async () => { claims += 1; return { ok: true, reward_count: 0, total_points: 0 }; };
    const r = await rewards.runShareReward(acc);
    assert.strictEqual(r.state, 'done');
    assert.strictEqual(r.points, null);
    assert.strictEqual(claims, 1);
    assert.strictEqual(rows('share').filter((x) => Number(x.account_id) === Number(acc.id)).length, 0);
    assert.strictEqual(activity('share').filter((x) => Number(x.account_id) === Number(acc.id)).length, 0);
  } finally { restore(); }
});

test('分享广场：返回有奖励但 totalPoints 没增加 → failed，不记账', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    const infos = [info(100), info(100)];
    web.api.loginBonusInfo = async () => infos.shift();
    web.api.shareRewardClaim = async () => ({ ok: true, reward_count: 10, total_points: 0 });
    const r = await rewards.runShareReward(acc);
    assert.strictEqual(r.state, 'failed');
    assert.ok(/未增加/.test(r.error), r.error);
    assert.strictEqual(rows('share').filter((x) => Number(x.account_id) === Number(acc.id)).length, 0);
  } finally { restore(); }
});

test('分享广场 410105：业务码与可操作提示进错误文案', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    web.api.loginBonusInfo = async () => info(100);
    web.api.shareRewardClaim = async () => ({ ok: false, error: '您当前版本无法参加此活动', code: 410105, hint: '请升级网关' });
    const r = await rewards.runShareReward(acc);
    assert.strictEqual(r.state, 'failed');
    assert.strictEqual(r.error_code, 410105);
    assert.ok(/410105/.test(r.error) && /请升级网关/.test(r.error), r.error);
  } finally { restore(); }
});

test('分享广场：积分总额不可测时不发领取（不能制造无法核对的记录）', async () => {
  const acc = newAccount();
  let claims = 0;
  try {
    web.agentFor = () => null;
    web.api.loginBonusInfo = async () => ({ ok: true, has_issued: true, total_points: null });
    web.api.shareRewardClaim = async () => { claims += 1; return { ok: true, reward_count: 10 }; };
    const r = await rewards.runShareReward(acc);
    assert.strictEqual(r.state, 'failed');
    assert.strictEqual(claims, 0);
    assert.ok(/不可测/.test(r.error), r.error);
  } finally { restore(); }
});

test('分享广场同日重复领：第二次直接按账本 done，不再打上游、不重复入账', async () => {
  const acc = newAccount();
  let claims = 0;
  try {
    web.agentFor = () => null;
    const infos = [info(100), info(110)];
    web.api.loginBonusInfo = async () => infos.shift();
    web.api.shareRewardClaim = async () => { claims += 1; return { ok: true, reward_count: 10, total_points: 110 }; };
    const first = await rewards.runShareReward(acc);
    const second = await rewards.runShareReward(acc);
    assert.strictEqual(first.state, 'claimed');
    assert.strictEqual(second.state, 'done');
    assert.strictEqual(second.already, true);
    assert.strictEqual(second.points, 10, '第二次展示第一次的真实入账值');
    assert.strictEqual(claims, 1, '重复点击不打第二次领取');
    assert.strictEqual(rows('share').filter((x) => Number(x.account_id) === Number(acc.id)).length, 1);
  } finally { restore(); }
});

// ---- 新手引导 ----

test('新手引导：偏好阶段（not_started）→ manual，options/progress/action 一帧都不打', async () => {
  const acc = newAccount();
  let writes = 0;
  try {
    web.agentFor = () => null;
    web.api.newbieTaskStatus = async () => stage('not_started');
    web.api.newbieTaskOptions = async () => { writes += 1; return { ok: true }; };
    web.api.newbieTaskProgress = async () => { writes += 1; return { ok: true }; };
    web.api.newbieTaskAction = async () => { writes += 1; return { ok: true }; };
    const r = await rewards.runNewbieReward(acc);
    assert.strictEqual(r.state, 'manual');
    assert.ok(/偏好/.test(r.error), r.error);
    assert.strictEqual(writes, 0, '不替用户选偏好，也不伪造行为');
    assert.strictEqual(rows('newbie').filter((x) => Number(x.account_id) === Number(acc.id)).length, 0);
  } finally { restore(); }
});

test('新手引导：start_task → 提交 task_complete + 回读 completed + 正差额 → claimed', async () => {
  const acc = newAccount();
  let actions = 0;
  try {
    web.agentFor = () => null;
    const statuses = [stage('start_task'), stage('completed')];
    web.api.newbieTaskStatus = async () => statuses.shift();
    web.api.newbieTaskOptions = async () => { throw new Error('不应调用 options'); };
    web.api.newbieTaskProgress = async () => { throw new Error('不应调用 progress'); };
    web.api.newbieTaskAction = async () => { actions += 1; return { ok: true, result: true }; };
    const infos = [info(200), info(300)];
    web.api.loginBonusInfo = async () => infos.shift();
    const r = await rewards.runNewbieReward(acc);
    assert.strictEqual(r.state, 'claimed');
    assert.strictEqual(r.points, 100);
    assert.strictEqual(r.points_confirmed, true);
    assert.strictEqual(r.stage_before, 'start_task');
    assert.strictEqual(r.stage_after, 'completed');
    assert.strictEqual(actions, 1);
    const led = rows('newbie').filter((x) => Number(x.account_id) === Number(acc.id));
    assert.strictEqual(led.length, 1);
    assert.strictEqual(led[0].credits, 100);
    assert.strictEqual(activity('newbie').filter((x) => Number(x.account_id) === Number(acc.id)).length, 1);
  } finally { restore(); }
});

test('新手引导：stage 已完成但 totalPoints 未变化 → claimed + points 未知（不编 0）', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    const statuses = [stage('start_task'), stage('completed')];
    web.api.newbieTaskStatus = async () => statuses.shift();
    web.api.newbieTaskAction = async () => ({ ok: true });
    const infos = [info(200), info(200)];
    web.api.loginBonusInfo = async () => infos.shift();
    const r = await rewards.runNewbieReward(acc);
    assert.strictEqual(r.state, 'claimed');
    assert.strictEqual(r.points, null, '0 会被读成「没给分」，未知必须 null');
    assert.strictEqual(r.points_confirmed, false);
    const led = rows('newbie').filter((x) => Number(x.account_id) === Number(acc.id));
    assert.strictEqual(led.length, 1);
    assert.strictEqual(led[0].credits, null);
    assert.strictEqual(led[0].source, 'completed-unconfirmed');
  } finally { restore(); }
});

test('新手引导：task_complete 返回成功但 stage 仍未 completed → failed，不记账', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    web.api.newbieTaskStatus = async () => stage('start_task');
    web.api.newbieTaskAction = async () => ({ ok: true });
    web.api.loginBonusInfo = async () => info(200);
    const r = await rewards.runNewbieReward(acc);
    assert.strictEqual(r.state, 'failed');
    assert.ok(/仍为 start_task/.test(r.error), r.error);
    assert.strictEqual(rows('newbie').filter((x) => Number(x.account_id) === Number(acc.id)).length, 0);
  } finally { restore(); }
});

test('新手引导 410105：业务码与提示进错误文案，不记账', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    web.api.newbieTaskStatus = async () => stage('start_task');
    web.api.loginBonusInfo = async () => info(200);
    web.api.newbieTaskAction = async () => ({ ok: false, error: '版本无法参加活动', code: 410105, hint: '请升级网关' });
    const r = await rewards.runNewbieReward(acc);
    assert.strictEqual(r.state, 'failed');
    assert.strictEqual(r.error_code, 410105);
    assert.ok(/410105/.test(r.error) && /请升级网关/.test(r.error), r.error);
  } finally { restore(); }
});

test('新手引导：积分前置读取失败时不发领取动作', async () => {
  const acc = newAccount();
  let actions = 0;
  try {
    web.agentFor = () => null;
    web.api.newbieTaskStatus = async () => stage('start_task');
    web.api.loginBonusInfo = async () => ({ ok: false, error: 'timeout' });
    web.api.newbieTaskAction = async () => { actions += 1; return { ok: true }; };
    const r = await rewards.runNewbieReward(acc);
    assert.strictEqual(r.state, 'failed');
    assert.strictEqual(actions, 0);
  } finally { restore(); }
});

// ---- 账号级编排 ----

test('账号级：分享失败与新手引导互不连累，整体只按 failed 判失败', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    web.api.loginBonusInfo = async () => info(100);
    web.api.shareRewardClaim = async () => ({ ok: false, error: 'boom', code: 500 });
    web.api.newbieTaskStatus = async () => stage('not_started');
    const r = await rewards.runForAccount(acc);
    assert.strictEqual(r.share.state, 'failed');
    assert.strictEqual(r.newbie.state, 'manual');
    assert.strictEqual(r.ok, false);
    assert.ok(/boom/.test(r.error));
  } finally { restore(); }
});

test('账号级：两种都正常（分享 done + 新手 manual）→ ok（manual 不是失败）', async () => {
  const acc = newAccount();
  try {
    web.agentFor = () => null;
    web.api.loginBonusInfo = async () => info(100);
    web.api.shareRewardClaim = async () => ({ ok: true, reward_count: 0 });
    web.api.newbieTaskStatus = async () => stage('install_skill');
    const r = await rewards.runForAccount(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.share.state, 'done');
    assert.strictEqual(r.newbie.state, 'manual');
  } finally { restore(); }
});
