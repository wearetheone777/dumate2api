// test/unit/dumate-web-rewards-shape.test.js - 每日奖励出站形状（2026-12-29 P47）
//
// 锁的是端点契约（来自 L0NE-6/DuMate-Daily 源码 + 本仓真机只读取证）：
//   - 全部走 console.bce.baidu.com（与 PC 端签到同一个 base）；
//   - 出站带桌面形状头 + csrftoken（写动作与 P45 签到同口径）；
//   - 四个 user_tasks 路径与 share 两条路径逐字正确（写错会静默 404/403）；
//   - progress / action 的 body 形状；
//   - 410105 业务码与提示浮出。
const test = require('node:test');
const assert = require('node:assert');
const https = require('https');
const { EventEmitter } = require('events');

delete process.env.DUMATE_WEB_BASE;
// 真实设备来源默认关闭（P51）；本文件只锁桌面头集合
delete process.env.DUMATE_DEVICE_ID;
delete process.env.DUMATE_DEVICE_ID_FILE;
const web = require('../../src/dumate-web');
const audio = require('../../src/dumate-audio');

const script = [];
const reqlog = [];
let bodies = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const spec = script.shift() || { status: 599, headers: {}, body: '' };
  const rec = { method: opts.method, path: opts.path, hostname: opts.hostname, headers: opts.headers || {}, body: '' };
  reqlog.push(rec);
  const req = new EventEmitter();
  req.write = (d) => { rec.body += d; };
  req.destroy = () => {};
  req.end = () => {
    const res = new EventEmitter();
    res.statusCode = spec.status;
    res.headers = spec.headers || {};
    res.setEncoding = () => {};
    res.resume = () => {};
    process.nextTick(() => {
      cb(res);
      if (spec.body) res.emit('data', spec.body);
      res.emit('end');
    });
  };
  return req;
};
process.on('exit', () => { https.request = realRequest; });

function reset() { script.length = 0; reqlog.length = 0; bodies = []; }
const json = (obj, status = 200) => ({ status, headers: {}, body: JSON.stringify(obj) });
const COOKIE = 'BDUSS=bduss_local; bce-user-info=csrf-local';
const ACCOUNT = { id: 999001, uid: 'u1', cookie: COOKIE, deviceId: '1|windows.' + 'a'.repeat(64) };

test('newbieTaskStatus：console 域 + 桌面头 + 正确路径与 query', async () => {
  reset();
  script.push(json({ code: 0, result: { stage: 'start_task', popup_closed: false, personas: [], styles: [], titles: [], skill_packs: [] } }));
  const r = await web.api.newbieTaskStatus(COOKIE, { account: ACCOUNT });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stage, 'start_task');
  const q = reqlog[0];
  assert.strictEqual(q.method, 'GET');
  assert.strictEqual(q.hostname, 'console.bce.baidu.com');
  assert.strictEqual(q.path, '/api/ai_apaas/console/dumate/user_tasks/status?task_type=newbie_task');
  assert.strictEqual(q.headers['X-Dumate-Client-Type'], 'desktop');
  assert.strictEqual(q.headers['dumate-version'], audio.DUMATE_VERSION);
  assert.strictEqual(q.headers.csrftoken, 'csrf-local');
  assert.strictEqual(q.headers.Origin, 'https://console.bce.baidu.com');
});

test('newbieTaskOptions：解析五类选项与 skillPacks 别名', async () => {
  reset();
  script.push(json({ code: 0, result: { personas: [{ option_key: 'p' }], styles: [], titles: [], skillPacks: [{ option_key: 's' }] } }));
  const r = await web.api.newbieTaskOptions(COOKIE, {});
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.skill_packs, [{ option_key: 's' }]);
  assert.strictEqual(reqlog[0].path, '/api/ai_apaas/console/dumate/user_tasks/options?task_type=newbie_task');
});

test('newbieTaskProgress：POST 到 progress，body 带 stage 与选中项数组', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: true }));
  const body = { task_type: 'newbie_task', stage: 2, personas: ['p'], styles: [], titles: ['t'], skills: [] };
  const r = await web.api.newbieTaskProgress(COOKIE, body, { account: ACCOUNT });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(reqlog[0].method, 'POST');
  assert.strictEqual(reqlog[0].path, '/api/ai_apaas/console/dumate/user_tasks/progress');
  assert.deepStrictEqual(JSON.parse(reqlog[0].body), body);
  assert.strictEqual(reqlog[0].headers['Content-Type'], 'application/json');
  assert.strictEqual(reqlog[0].headers.csrftoken, 'csrf-local');
});

test('newbieTaskAction：task_complete 形状与路径', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: true }));
  const r = await web.api.newbieTaskAction(COOKIE, { task_type: 'newbie_task', action: 'task_complete' }, { account: ACCOUNT });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(reqlog[0].path, '/api/ai_apaas/console/dumate/user_tasks/action');
  assert.deepStrictEqual(JSON.parse(reqlog[0].body), { task_type: 'newbie_task', action: 'task_complete' });
});

test('shareProfile / shareRewardClaim：console 域、正确路径、claim body 为 {}', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: { role: 'creator', dailyReward: 10, firstReward: 100 } }));
  script.push(json({ code: 0, success: true, result: { rewardCount: 10, totalPoints: 110 } }));
  const p = await web.api.shareProfile(COOKIE, {});
  assert.strictEqual(p.ok, true);
  assert.strictEqual(p.daily_reward, 10);
  assert.strictEqual(reqlog[0].path, '/api/dumate/share/square/user/profile');

  const c = await web.api.shareRewardClaim(COOKIE, { account: ACCOUNT });
  assert.strictEqual(c.ok, true);
  assert.strictEqual(c.reward_count, 10);
  assert.strictEqual(c.total_points, 110);
  assert.strictEqual(reqlog[1].method, 'POST');
  assert.strictEqual(reqlog[1].hostname, 'console.bce.baidu.com');
  assert.strictEqual(reqlog[1].path, '/api/dumate/share/square/reward/claim');
  assert.deepStrictEqual(JSON.parse(reqlog[1].body), {});
  assert.strictEqual(reqlog[1].headers.csrftoken, 'csrf-local');
});

test('newbieTaskAction：410105 业务码与提示浮出（不静默当成功）', async () => {
  reset();
  script.push(json({ logId: 'x', code: 410105, message: '您当前版本无法参加此活动，请更新成最新版本', success: false, result: false }));
  const r = await web.api.newbieTaskAction(COOKIE, { task_type: 'newbie_task', action: 'task_complete' }, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 410105);
  assert.ok(/v2\.4\.0|DUMATE_DESKTOP_VERSION/.test(r.hint || ''), `提示 → ${r.hint}`);
});

test('shareRewardClaim：未登记的失败码只带 code，不编提示', async () => {
  reset();
  script.push(json({ code: 12345, message: 'some biz error', success: false }));
  const r = await web.api.shareRewardClaim(COOKIE, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 12345);
  assert.strictEqual(r.hint, '');
});
