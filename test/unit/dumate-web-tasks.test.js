// test/unit/dumate-web-tasks.test.js - 任务/抽奖协议加固（2026-12-17，P1-6）
// 全离线：纯函数 + 劫持 https.request 看请求形状与业务码解析。
const test = require('node:test');
const assert = require('node:assert');
const https = require('https');
const { EventEmitter } = require('events');

delete process.env.DUMATE_WEB_BASE;
const web = require('../../src/dumate-web');

const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const spec = script.shift() || { status: 599, headers: {}, body: '' };
  const entry = { method: opts.method, path: opts.path, headers: opts.headers || {}, body: '' };
  reqlog.push(entry);
  const req = new EventEmitter();
  req.write = (c) => { entry.body += String(c || ''); };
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

function reset() { script.length = 0; reqlog.length = 0; }
const json = (obj, status = 200) => ({ status, headers: {}, body: JSON.stringify(obj) });

test('strictCount：null/布尔/对象/空白串 → null；数字与数字串 → 数字', () => {
  assert.strictEqual(web.strictCount(null), null);
  assert.strictEqual(web.strictCount(undefined), null);
  assert.strictEqual(web.strictCount(true), null);
  assert.strictEqual(web.strictCount({}), null);
  assert.strictEqual(web.strictCount('  '), null);
  assert.strictEqual(web.strictCount(0), 0);
  assert.strictEqual(web.strictCount('2'), 2);
});

test('pageOpen：显式 enabled/growth_plan_enable=false 判关闭，缺字段按开放，失败返回 null', () => {
  assert.strictEqual(web.pageOpen({ ok: true, data: { enabled: false } }), false);
  assert.strictEqual(web.pageOpen({ ok: true, data: { growth_plan_enable: false } }), false);
  assert.strictEqual(web.pageOpen({ ok: true, data: { growthPlanEnable: false } }), false);
  assert.strictEqual(web.pageOpen({ ok: true, data: { enabled: true, growth_plan_enable: true } }), true);
  assert.strictEqual(web.pageOpen({ ok: true, data: {} }), true);
  assert.strictEqual(web.pageOpen({ ok: false, error: 'x' }), null);
  assert.strictEqual(web.pageOpen(null), null);
});

test('bizOutcome：成功码形态与严格失败判定（code:null + 文案不当成功）', () => {
  assert.strictEqual(web.bizOutcome({ data: { code: 0, result: { a: 1 } } }).ok, true);
  assert.strictEqual(web.bizOutcome({ data: { code: '0', result: {} } }).ok, true);
  assert.strictEqual(web.bizOutcome({ data: { code: 200, result: {} } }).ok, true);
  assert.strictEqual(web.bizOutcome({ data: { success: true, result: {} } }).ok, true);
  const nullCode = web.bizOutcome({ data: { code: null, message: '系统繁忙' } });
  assert.strictEqual(nullCode.ok, false);
  assert.ok(/系统繁忙/.test(nullCode.message));
  const boolCode = web.bizOutcome({ data: { code: true } });
  assert.strictEqual(boolCode.ok, false);
  const strCode = web.bizOutcome({ data: { code: '410121', message: '已发放' } });
  assert.strictEqual(strCode.ok, false);
  assert.strictEqual(strCode.code, 410121, '字符串数字码转成数字给调用方比对');
  assert.strictEqual(web.bizOutcome({ data: { success: false, code: 0 } }).ok, false);
});

test('drawStatus：remaining_draws:null 保持 null（不读成 0）', async () => {
  reset();
  script.push(json({ code: 0, result: { remaining_draws: null, my_prizes: [] } }));
  const r = await web.api.drawStatus('BDUSS=stub-', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.remaining_draws, null);
  reset();
  script.push(json({ code: 0, result: { remaining_draws: 0 } }));
  const r2 = await web.api.drawStatus('BDUSS=stub-', {});
  assert.strictEqual(r2.remaining_draws, 0);
});

test('draw：body 带 x-bce-request-id/request_id/source=pc，头带 X-Bce-Request-Id 同值', async () => {
  reset();
  const rid = '00000000-0000-4000-8000-000000000001';
  script.push(json({ code: 0, result: { remaining_draws: '1', prize_name: '10积分' } }));
  const r = await web.api.draw('BDUSS=stub-', rid, {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.remaining_draws, 1);
  assert.strictEqual(reqlog.length, 1);
  const sent = reqlog[0];
  assert.strictEqual(sent.headers['X-Bce-Request-Id'], rid);
  const body = JSON.parse(sent.body);
  assert.strictEqual(body['x-bce-request-id'], rid);
  assert.strictEqual(body.request_id, rid);
  assert.strictEqual(body.source, 'pc');
});

test('completeTask：source=pc；code 1000 + NotInCurrentWindow → notInWindow；410121 数字码带出', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: { reward_points: 100 } }));
  const ok = await web.api.completeTask('BDUSS=stub-', 't1', {});
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(JSON.parse(reqlog[0].body).source, 'pc');

  reset();
  script.push(json({ code: '1000', message: 'GrowthPlanTask/NotInCurrentWindow' }));
  const win = await web.api.completeTask('BDUSS=stub-', 't2', {});
  assert.strictEqual(win.ok, false);
  assert.strictEqual(win.code, 1000);
  assert.strictEqual(win.notInWindow, true);

  reset();
  script.push(json({ code: 410121, message: '该任务次数已发放' }));
  const dup = await web.api.completeTask('BDUSS=stub-', 't3', {});
  assert.strictEqual(dup.ok, false);
  assert.strictEqual(dup.code, 410121);
  assert.strictEqual(dup.notInWindow, false);

  reset();
  script.push(json({ code: null, message: '系统繁忙' }));
  const busy = await web.api.completeTask('BDUSS=stub-', 't4', {});
  assert.strictEqual(busy.ok, false);
  assert.ok(/系统繁忙/.test(busy.error));
});
