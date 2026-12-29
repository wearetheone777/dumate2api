// test/unit/dumate-web-checkin-shape.test.js - 签到桌面形状头（issue #30，2026-12-22）
//
// 真机定案：web 头 POST loginBonus → 410105「您当前版本无法参加此活动」；
// 整套 desktop 头（version + 桌面 UA + Client-Type + X-Requested-With +
// csrftoken + X-Dumate-Device-Id）→ 签到成功。单变量任一都不行。
// 本测试锁：① claimLoginBonus 出站带齐 6 个头；② 只读端点仍走 web 头；
// ③ 调用方传 account 时带持久 device id，不传时省略该头但仍发其余 5 个。
const test = require('node:test');
const assert = require('node:assert');
const https = require('https');
const { EventEmitter } = require('events');

delete process.env.DUMATE_WEB_BASE;
// 真实设备来源默认关闭（P51）；下面的用例显式打开
delete process.env.DUMATE_DEVICE_ID;
delete process.env.DUMATE_DEVICE_ID_FILE;
const web = require('../../src/dumate-web');
const audio = require('../../src/dumate-audio');

const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const spec = script.shift() || { status: 599, headers: {}, body: '' };
  reqlog.push({ method: opts.method, path: opts.path, hostname: opts.hostname, headers: opts.headers || {} });
  const req = new EventEmitter();
  req.write = () => {};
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

const COOKIE = 'BDUSS=bduss_local; bce-user-info=csrf-local';

test('claimLoginBonus：出站带齐桌面 6 件套（domain 换域重试也保持）', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: true }));
  const r = await web.api.claimLoginBonus(COOKIE, {
    account: { id: 999001, uid: 'u1', cookie: COOKIE, deviceId: '1|windows.' + 'a'.repeat(64) },
  });
  assert.strictEqual(r.ok, true);
  const h = reqlog[0].headers;
  assert.strictEqual(reqlog[0].method, 'POST');
  assert.strictEqual(h['X-Dumate-Client-Type'], 'desktop');
  assert.strictEqual(h['dumate-version'], audio.DUMATE_VERSION);
  assert.strictEqual(h['User-Agent'], audio.DESKTOP_UA);
  assert.strictEqual(h['X-Requested-With'], 'XMLHttpRequest');
  assert.strictEqual(h.csrftoken, 'csrf-local');
  assert.strictEqual(h['X-Dumate-Device-Id'], '1|windows.' + 'a'.repeat(64));
});

test('claimLoginBonus：真实设备 ID（DUMATE_DEVICE_ID）覆盖账号虚拟值——签到头同一来源', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: true }));
  const real = '1|windows.' + 'f'.repeat(64);
  process.env.DUMATE_DEVICE_ID = real;
  try {
    const r = await web.api.claimLoginBonus(COOKIE, {
      account: { id: 999002, uid: 'u1', cookie: COOKIE, deviceId: '1|windows.' + 'a'.repeat(64) },
    });
    assert.strictEqual(r.ok, true);
    const h = reqlog[0].headers;
    assert.strictEqual(h['X-Dumate-Device-Id'], real);
    // 其余桌面头不受影响
    assert.strictEqual(h['X-Dumate-Client-Type'], 'desktop');
    assert.strictEqual(h['dumate-version'], audio.DUMATE_VERSION);
    assert.strictEqual(h['User-Agent'], audio.DESKTOP_UA);
    assert.strictEqual(h['X-Requested-With'], 'XMLHttpRequest');
    assert.strictEqual(h.csrftoken, 'csrf-local');
  } finally { delete process.env.DUMATE_DEVICE_ID; }
});

test('claimLoginBonus：不传 account 时省略 device 头，其余 5 个头照发', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: true }));
  const r = await web.api.claimLoginBonus(COOKIE, {});
  assert.strictEqual(r.ok, true);
  const h = reqlog[0].headers;
  assert.strictEqual(h['X-Dumate-Client-Type'], 'desktop');
  assert.strictEqual(h['dumate-version'], audio.DUMATE_VERSION);
  assert.strictEqual(h['User-Agent'], audio.DESKTOP_UA);
  assert.strictEqual(h['X-Requested-With'], 'XMLHttpRequest');
  assert.strictEqual(h.csrftoken, 'csrf-local');
  assert.strictEqual(h['X-Dumate-Device-Id'], undefined);
});

test('只读端点（loginBonusInfo）仍走 web 头，未被签到修复波及', async () => {
  reset();
  script.push(json({ code: 0, result: { hasIssued: false, totalPoints: 100, totalTimes: 1 } }));
  const r = await web.api.loginBonusInfo(COOKIE, {});
  assert.strictEqual(r.ok, true);
  const h = reqlog[0].headers;
  assert.strictEqual(h['X-Dumate-Client-Type'], 'web');
  assert.strictEqual(h['dumate-version'], undefined);
  assert.ok(/Chrome\/120/.test(h['User-Agent']));
});

test('claimLoginBonus：410105 业务码原样浮出为失败原因（不静默当成功）', async () => {
  reset();
  script.push(json({ logId: 'x', code: 410105, message: '您当前版本无法参加此活动，请更新成最新版本', success: false, result: false }));
  const r = await web.api.claimLoginBonus(COOKIE, {});
  assert.strictEqual(r.ok, false);
  assert.ok(/无法参加此活动/.test(r.error || ''), `原因保留 → ${r.error}`);
  // issue #34：码与「该升级的是本网关」提示都要浮出来，不能只剩一句上游文案。
  // 410105 是实测的客户端版本闸门（web 头拒绝、桌面头通过，见 probe-dumate-checkin-30）。
  assert.strictEqual(r.code, 410105);
  assert.ok(/v2\.4\.0|DUMATE_DESKTOP_VERSION/.test(r.hint || ''), `提示 → ${r.hint}`);
});

test('claimLoginBonus：未登记的失败码只带 code，不编提示', async () => {
  reset();
  script.push(json({ code: 12345, message: 'some biz error', success: false }));
  const r = await web.api.claimLoginBonus(COOKIE, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 12345);
  assert.strictEqual(r.hint, '', '没实测过的码不替上游编解释');
});

test('claimLoginBonus：transport 失败没有信封 → code 为 null（不写成 0）', async () => {
  reset();
  script.push({ status: 599, headers: {}, body: '' });
  const r = await web.api.claimLoginBonus(COOKIE, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, null);
  assert.strictEqual(r.hint, '');
});

// 2026-12-29 P45 双端签到：PC 端（console.bce.baidu.com）与网页端同一套
// 桌面形状头（410105 版本闸门同口径），csrftoken 头名必须恰好是 `csrftoken`、
// 值取自 bce-user-info（去引号），Origin/Referer 必须指向 console 域。
test('pcClaimLoginBonus：出站到 console 域，带齐桌面 6 件套 + csrftoken + console Origin', async () => {
  reset();
  script.push(json({ code: 0, success: true, result: true }));
  const r = await web.api.pcClaimLoginBonus(COOKIE, {
    account: { id: 999001, uid: 'u1', cookie: COOKIE, deviceId: '1|windows.' + 'a'.repeat(64) },
  });
  assert.strictEqual(r.ok, true);
  const h = reqlog[0].headers;
  assert.strictEqual(reqlog[0].method, 'POST');
  assert.strictEqual(reqlog[0].hostname, 'console.bce.baidu.com');
  assert.strictEqual(reqlog[0].path, '/api/dumate/points/loginBonus');
  assert.strictEqual(h['X-Dumate-Client-Type'], 'desktop');
  assert.strictEqual(h['dumate-version'], audio.DUMATE_VERSION);
  assert.strictEqual(h['User-Agent'], audio.DESKTOP_UA);
  assert.strictEqual(h['X-Requested-With'], 'XMLHttpRequest');
  assert.strictEqual(h.csrftoken, 'csrf-local', '头名恰好是 csrftoken，值取自 bce-user-info');
  assert.strictEqual(h['X-Dumate-Device-Id'], '1|windows.' + 'a'.repeat(64));
  assert.strictEqual(h.Origin, 'https://console.bce.baidu.com');
  assert.strictEqual(h.Referer, 'https://console.bce.baidu.com/app');
});

test('pcLoginBonusInfo：只读端点同样走客户端形状头 + console Origin（不沿用网页头）', async () => {
  reset();
  script.push(json({ code: 0, result: { hasIssued: false, totalPoints: 100, totalTimes: 1 } }));
  const r = await web.api.pcLoginBonusInfo(COOKIE, {});
  assert.strictEqual(r.ok, true);
  const h = reqlog[0].headers;
  assert.strictEqual(reqlog[0].method, 'GET');
  assert.strictEqual(reqlog[0].hostname, 'console.bce.baidu.com');
  assert.strictEqual(reqlog[0].path, '/api/dumate/points/loginBonusInfo');
  assert.strictEqual(h['X-Dumate-Client-Type'], 'desktop');
  assert.strictEqual(h['dumate-version'], audio.DUMATE_VERSION);
  assert.strictEqual(h.csrftoken, 'csrf-local');
  assert.strictEqual(h.Origin, 'https://console.bce.baidu.com');
});

test('pcClaimLoginBonus：410105 业务码与提示同网页端口径浮出', async () => {
  reset();
  script.push(json({ logId: 'x', code: 410105, message: '您当前版本无法参加此活动，请更新成最新版本', success: false, result: false }));
  const r = await web.api.pcClaimLoginBonus(COOKIE, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 410105);
  assert.ok(/v2\.4\.0|DUMATE_DESKTOP_VERSION/.test(r.hint || ''), `提示 → ${r.hint}`);
});
