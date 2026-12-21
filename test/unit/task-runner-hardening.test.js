// test/unit/task-runner-hardening.test.js - 任务执行加固离线测试（2026-12-17，P1-6）
// 全离线：打桩 web.api / web-pool，不触上游、不花积分。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('task-runner-hard');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;

const accounts = require('../../src/accounts');
const web = require('../../src/dumate-web');
const pool = require('../../src/web-pool');
const records = require('../../src/records');
const taskRunner = require('../../src/task-runner');
const taskCaps = require('../../src/task-caps');

let seq = 0;
function newAccount() {
  seq += 1;
  const tail = String(710000 + seq);
  return accounts.getRaw(accounts.create({
    cookie: `BDUSS=bd-${tail}; STOKEN=st-${seq}`,
    name: `任务号${seq}`,
  }).id);
}

const ORIG = {
  agentFor: web.agentFor,
  pageStatus: web.api.pageStatus,
  tasks: web.api.tasks,
  completeTask: web.api.completeTask,
  callModel: pool.callModel,
  markFailure: pool.markFailure,
  markSuccess: pool.markSuccess,
  pointsSnapshot: records.pointsSnapshot,
};
function restore() {
  web.agentFor = ORIG.agentFor;
  web.api.pageStatus = ORIG.pageStatus;
  web.api.tasks = ORIG.tasks;
  web.api.completeTask = ORIG.completeTask;
  pool.callModel = ORIG.callModel;
  pool.markFailure = ORIG.markFailure;
  pool.markSuccess = ORIG.markSuccess;
  records.pointsSnapshot = ORIG.pointsSnapshot;
}

const task = (id, type, extra = {}) => ({
  task_id: id, task_type: type, title: `任务${id}`, query: type === 'QUERY_INPUT' ? '你好' : '',
  done: false, repeat_count: 1, completed_count: 0, reward_points: 10, ...extra,
});

test('活动页关闭（enabled/growth_plan_enable=false）直接跳过，不查任务也不动作', async () => {
  try {
    web.agentFor = () => null;
    records.pointsSnapshot = async () => null;
    let taskCalls = 0;
    web.api.tasks = async () => { taskCalls += 1; return { ok: true, tasks: [task('a', 'USE_SKILL')] }; };
    web.api.completeTask = async () => { throw new Error('不应调用'); };
    for (const data of [{ enabled: false }, { growth_plan_enable: false }, { growthPlanEnable: false }]) {
      const acc = newAccount();
      web.api.pageStatus = async () => ({ ok: true, data });
      const r = await taskRunner.runForAccount(acc);
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.skipped, true);
      assert.strictEqual(r.activity_closed, true);
      assert.strictEqual(r.done_count, 0);
      assert.strictEqual(r.fail_count, 0);
    }
    assert.strictEqual(taskCalls, 0, '活动关闭时不查任务列表');
  } finally { restore(); }
});

test('活动状态查询失败 → 如实报错不盲跑任务', async () => {
  try {
    web.agentFor = () => null;
    const acc = newAccount();
    web.api.pageStatus = async () => ({ ok: false, error: '登录态已失效', expired: true });
    web.api.tasks = async () => { throw new Error('不应调用'); };
    const r = await taskRunner.runForAccount(acc);
    assert.strictEqual(r.ok, false);
    assert.ok(/查询活动状态失败/.test(r.error));
    assert.strictEqual(r.expired, true);
  } finally { restore(); }
});

test('每日上限：complete 9/10 时只能再做一个任务，其余标 skipped 不计失败', async () => {
  try {
    web.agentFor = () => null;
    records.pointsSnapshot = async () => null;
    const acc = newAccount();
    for (let i = 0; i < 9; i++) taskCaps.consume(acc.id, 'complete');
    let modelCalls = 0;
    let completeCalls = 0;
    let modelBody = null;
    pool.callModel = async (_acc, _p, _m, body) => {
      modelCalls += 1; modelBody = body;
      return { ok: true, json: {} };
    };
    pool.markFailure = () => {};
    pool.markSuccess = () => {};
    web.api.pageStatus = async () => ({ ok: true, data: { enabled: true } });
    web.api.tasks = async () => ({
      ok: true,
      tasks: [task('t1', 'QUERY_INPUT'), task('t2', 'QUERY_INPUT'), task('t3', 'USE_SKILL')],
    });
    web.api.completeTask = async () => { completeCalls += 1; return { ok: true }; };
    const r = await taskRunner.runForAccount(acc);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(completeCalls, 1, '只剩 1 次 complete 额度');
    assert.strictEqual(modelCalls, 1, '只为一个 QUERY_INPUT 代答');
    assert.strictEqual(modelBody.model, 'model-text');
    assert.strictEqual(modelBody.max_tokens, 64);
    assert.strictEqual(r.done_count, 1);
    assert.strictEqual(r.fail_count, 0);
    assert.strictEqual(r.skipped_count, 2);
    assert.ok(r.skipped.every((x) => x.cap === 'complete'));
    assert.strictEqual(taskCaps.remaining(acc.id, 'complete'), 0);
    assert.strictEqual(taskCaps.get(acc.id).complete, 10);
  } finally { restore(); }
});

test('每日上限：QUERY_INPUT 提问 3 次用尽时只跳过 QUERY_INPUT，不占 complete 额度', async () => {
  try {
    web.agentFor = () => null;
    records.pointsSnapshot = async () => null;
    const acc = newAccount();
    taskCaps.consume(acc.id, 'query', Date.now(), 3);
    let modelCalls = 0;
    let completeCalls = 0;
    pool.callModel = async () => { modelCalls += 1; return { ok: true }; };
    pool.markFailure = () => {};
    pool.markSuccess = () => {};
    web.api.pageStatus = async () => ({ ok: true, data: {} });
    web.api.tasks = async () => ({
      ok: true,
      tasks: [task('q1', 'QUERY_INPUT'), task('s1', 'USE_SKILL')],
    });
    web.api.completeTask = async () => { completeCalls += 1; return { ok: true }; };
    const r = await taskRunner.runForAccount(acc);
    assert.strictEqual(modelCalls, 0, '提问额度为 0 不再发消息');
    assert.strictEqual(completeCalls, 1, 'USE_SKILL 仍可做');
    assert.strictEqual(r.done_count, 1);
    assert.strictEqual(r.skipped_count, 1);
    assert.strictEqual(r.skipped[0].cap, 'query');
    assert.strictEqual(r.fail_count, 0);
    assert.strictEqual(taskCaps.get(acc.id).complete, 1, '被跳过的 QUERY_INPUT 不消耗 complete');
  } finally { restore(); }
});

test('completeTask 不在时间窗：skipped 不计失败；410121 已发放按幂等已完成', async () => {
  try {
    web.agentFor = () => null;
    records.pointsSnapshot = async () => null;
    web.api.pageStatus = async () => ({ ok: true, data: {} });
    pool.markFailure = () => {};
    pool.markSuccess = () => {};
    pool.callModel = async () => ({ ok: true });

    const acc1 = newAccount();
    web.api.tasks = async () => ({ ok: true, tasks: [task('w1', 'USE_SKILL')] });
    web.api.completeTask = async () => ({
      ok: false, code: 1000, notInWindow: true, error: 'GrowthPlanTask/NotInCurrentWindow',
    });
    const r1 = await taskRunner.runForAccount(acc1);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.done_count, 0);
    assert.strictEqual(r1.fail_count, 0, '不在时间窗不计失败');
    assert.strictEqual(r1.skipped_count, 1);
    assert.strictEqual(r1.skipped[0].not_in_window, true);
    assert.strictEqual(r1.results[0].not_in_window, true);

    const acc2 = newAccount();
    web.api.completeTask = async () => ({ ok: false, code: 410121, error: '该任务次数已发放' });
    const r2 = await taskRunner.runForAccount(acc2);
    assert.strictEqual(r2.done_count, 0);
    assert.strictEqual(r2.already_count, 1);
    assert.strictEqual(r2.fail_count, 0);
    assert.strictEqual(r2.results[0].ok, true);
    assert.strictEqual(r2.results[0].already, true);
  } finally { restore(); }
});
