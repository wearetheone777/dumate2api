// test/unit/draw-all-hardening.test.js - draw-all 动作面加固离线测试（2026-12-17，P1-6）
// 全离线：直接调路由 handler + 打桩 web.api / records，不触上游。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('draw-all-hard');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;

const accounts = require('../../src/accounts');
const web = require('../../src/dumate-web');
const records = require('../../src/records');
const taskCaps = require('../../src/task-caps');
const accountRoutes = require('../../src/admin/routes/accounts');

let seq = 0;
function newAccount() {
  // draw-all 会遍历全部启用账号：每个用例只留自己新建的这个账号启用
  for (const a of accounts.load().accounts) {
    if (a.enabled !== false) accounts.update(a.id, { enabled: false });
  }
  seq += 1;
  const tail = String(720000 + seq);
  return accounts.getRaw(accounts.create({
    cookie: `BDUSS=bd-${tail}; STOKEN=st-${seq}`,
    name: `抽奖号${seq}`,
  }).id);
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
    writableEnded: false,
    destroyed: false,
  };
}

async function callDrawAll(body) {
  const route = accountRoutes.routes.find((r) => r.method === 'POST' && r.path === '/draw-all');
  assert.ok(route);
  const res = fakeRes();
  await route.handler({ res, body });
  return res.out;
}

const ORIG = {
  agentFor: web.agentFor,
  pageStatus: web.api.pageStatus,
  drawStatus: web.api.drawStatus,
  draw: web.api.draw,
  claimPrize: web.api.claimPrize,
  pointsSnapshot: records.pointsSnapshot,
};
function restore() {
  web.agentFor = ORIG.agentFor;
  web.api.pageStatus = ORIG.pageStatus;
  web.api.drawStatus = ORIG.drawStatus;
  web.api.draw = ORIG.draw;
  web.api.claimPrize = ORIG.claimPrize;
  records.pointsSnapshot = ORIG.pointsSnapshot;
}
function baseStubs() {
  web.agentFor = () => null;
  web.api.pageStatus = async () => ({ ok: true, data: { enabled: true, growth_plan_enable: true } });
  records.pointsSnapshot = async () => null;
}

test('活动关闭时跳过；状态查询失败如实报错', async () => {
  try {
    baseStubs();
    const acc = newAccount();
    web.api.pageStatus = async () => ({ ok: true, data: { growth_plan_enable: false } });
    web.api.drawStatus = async () => { throw new Error('不应调用 drawStatus'); };
    const out1 = await callDrawAll({ claim: false });
    const row1 = out1.body.results.find((r) => r.id === acc.id);
    assert.strictEqual(row1.ok, true);
    assert.strictEqual(row1.skipped, true);
    assert.strictEqual(row1.activity_closed, true);

    web.api.pageStatus = async () => ({ ok: false, error: 'temporary', expired: false });
    const out2 = await callDrawAll({ claim: false });
    const row2 = out2.body.results.find((r) => r.id === acc.id);
    assert.strictEqual(row2.ok, false);
    assert.ok(/查询活动状态失败/.test(row2.error));
  } finally { restore(); }
});

test('每日抽奖上限 3 次 + remaining_draws:null 不提前停抽 + 次日复位', async () => {
  try {
    baseStubs();
    const acc = newAccount();
    let drawCalls = 0;
    web.api.drawStatus = async () => ({ ok: true, remaining_draws: null, my_prizes: [] });
    web.api.draw = async () => {
      drawCalls += 1;
      return { ok: true, remaining_draws: null, result: {} };
    };
    web.api.claimPrize = async () => ({ ok: true });

    const out1 = await callDrawAll({ claim: false });
    const row1 = out1.body.results.find((r) => r.id === acc.id);
    assert.strictEqual(drawCalls, 3, 'remaining_draws:null 时按本地日上限抽 3 次');
    assert.strictEqual(row1.drawn, 3);
    assert.strictEqual(row1.before, null);
    assert.strictEqual(taskCaps.remaining(acc.id, 'draw'), 0);

    const out2 = await callDrawAll({ claim: false });
    const row2 = out2.body.results.find((r) => r.id === acc.id);
    assert.strictEqual(drawCalls, 3, '同日二次调用不再发起抽奖');
    assert.strictEqual(row2.drawn, 0);
    assert.strictEqual(row2.cap_limited, true);
  } finally { restore(); }
});

test('服务端 remaining_draws 更小（1 次）时只抽 1 次即停', async () => {
  try {
    baseStubs();
    const acc = newAccount();
    let n = 0;
    web.api.drawStatus = async () => ({ ok: true, remaining_draws: 1, my_prizes: [] });
    web.api.draw = async () => {
      n += 1;
      return { ok: true, remaining_draws: 0, result: {} };
    };
    web.api.claimPrize = async () => ({ ok: true });
    const out = await callDrawAll({ claim: false });
    const row = out.body.results.find((r) => r.id === acc.id);
    assert.strictEqual(n, 1);
    assert.strictEqual(row.drawn, 1);
    assert.strictEqual(taskCaps.remaining(acc.id, 'draw'), 2);
  } finally { restore(); }
});

test('领奖：实物/权益奖无 contact 跳过（不伪造）；显式传 contact 才调用 claimPrize', async () => {
  try {
    baseStubs();
    const acc = newAccount();
    const myPrizes = [
      { status: 'PENDING', draw_record_id: 'p1', prize_name: 'MacBook Air', prize_type: 'PHYSICAL', need_contact: true },
      { status: 'PENDING', draw_record_id: 'p2', prize_name: '会员月卡', prize_type: 'MONTHLY_CARD' },
      { status: 'PENDING', draw_record_id: 'p3', prize_name: '10积分', prize_type: 'POINTS' },
    ];
    web.api.drawStatus = async () => ({ ok: true, remaining_draws: 0, my_prizes: myPrizes });
    web.api.draw = async () => { throw new Error('不应抽奖（remaining 0）'); };
    const claimCalls = [];
    web.api.claimPrize = async (cookie, id, contact, opts) => {
      claimCalls.push({ id, contact, hasOpts: !!opts });
      return { ok: true };
    };

    const out1 = await callDrawAll({ claim: true });
    const row1 = out1.body.results.find((r) => r.id === acc.id);
    assert.deepStrictEqual(claimCalls.map((c) => c.id), ['p3'], '无 contact 时实物/权益奖不自动 claim');
    const skipped = row1.claimed.filter((c) => c.skipped);
    assert.strictEqual(skipped.length, 2);
    assert.ok(skipped.every((c) => /contact/.test(c.error)));

    claimCalls.length = 0;
    const out2 = await callDrawAll({ claim: true, contact: '13800000000' });
    const row2 = out2.body.results.find((r) => r.id === acc.id);
    assert.strictEqual(claimCalls.length, 3);
    assert.strictEqual(claimCalls.find((c) => c.id === 'p1').contact, '13800000000');
    assert.strictEqual(claimCalls.find((c) => c.id === 'p2').contact, '13800000000');
    assert.strictEqual(claimCalls.find((c) => c.id === 'p3').contact, undefined, '积分奖不带 contact');
    assert.ok(row2.claimed.every((c) => c.ok));
  } finally { restore(); }
});
