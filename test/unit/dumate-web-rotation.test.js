// test/unit/dumate-web-rotation.test.js - 3xx 会话失效 + 302 Set-Cookie 轮换重试（2026-12-17，P1-2）
// 全离线：劫持 https.request 按剧本回包，不触真实上游。
const test = require('node:test');
const assert = require('node:assert');
const https = require('https');
const { EventEmitter } = require('events');

delete process.env.DUMATE_WEB_BASE; // 用生产默认 base（www.dumate.cn）
const web = require('../../src/dumate-web');

const OLD = 'BDUSS=old_aaaa_ui; bce-long-term-sessionid=s-old';
const ROT = 'BDUSS=rot_bbbb_ui; Max-Age=3600; Path=/';

const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const spec = script.shift() || { status: 599, headers: {}, body: '' };
  reqlog.push({
    hostname: opts.hostname, path: opts.path, method: opts.method,
    cookie: (opts.headers && opts.headers.Cookie) || '',
  });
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

test('normalizeResult：3xx 标记 expired/redirect，不算换域', () => {
  const r = web.normalizeResult(302, '', 'GET');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.redirect, true);
  assert.strictEqual(r.expired, true);
  assert.strictEqual(web.shouldFailover(r, 'GET'), false);
  const ok200 = web.normalizeResult(200, '{"code":0,"result":{}}', 'GET');
  assert.strictEqual(ok200.expired, false);
  assert.strictEqual(ok200.redirect, false);
});

test('GET 302 + Set-Cookie：合并新 cookie 同域重试一次，返回轮换后的 cookie', async () => {
  reset();
  script.push(
    { status: 302, headers: { 'set-cookie': [ROT], location: 'https://passport.baidu.com/login' }, body: '' },
    { status: 200, headers: {}, body: JSON.stringify({ code: 0, result: { bceAccountId: 'uid-bce-1', displayName: '张三' } }) },
  );
  const r = await web.api.userInfo(OLD, {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.uid, 'uid-bce-1', 'uid 优先取 bceAccountId');
  assert.strictEqual(r.nickname, '张三');
  assert.ok(r.cookie && r.cookie.includes('BDUSS=rot_bbbb_ui'), '返回轮换后的 cookie 供写回账号记录');
  assert.strictEqual(reqlog.length, 2, '302 后重试一次');
  assert.strictEqual(reqlog[0].hostname, reqlog[1].hostname, '同域重试，不换域');
  assert.ok(reqlog[1].cookie.includes('BDUSS=rot_bbbb_ui'));
  assert.ok(reqlog[1].cookie.includes('bce-long-term-sessionid=s-old'), '未轮换的 cookie 保留');
  assert.ok(!reqlog[1].cookie.includes('BDUSS=old_aaaa_ui'), '旧值被替换');
});

test('GET 302 无 Set-Cookie：不重试，按登录态失效返回', async () => {
  reset();
  script.push({ status: 302, headers: { location: 'https://passport.baidu.com/login' }, body: '' });
  const r = await web.api.userInfo(OLD, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.expired, true);
  assert.ok(/登录态已失效/.test(r.error), `沿用 expired 文案 → ${r.error}`);
  assert.strictEqual(reqlog.length, 1);
});

test('GET 302 + Set-Cookie 重试仍 302：只重试一次即止，标 expired', async () => {
  reset();
  script.push(
    { status: 302, headers: { 'set-cookie': [ROT] }, body: '' },
    { status: 302, headers: {}, body: '' },
  );
  const r = await web.api.userInfo(OLD, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.expired, true);
  assert.strictEqual(reqlog.length, 2);
});

test('POST 302 + Set-Cookie：只读语义外不重放副作用请求', async () => {
  reset();
  script.push({ status: 302, headers: { 'set-cookie': [ROT] }, body: '' });
  const r = await web.api.claimLoginBonus(OLD, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.expired, true);
  assert.strictEqual(reqlog.length, 1, 'POST 不重试');
  assert.strictEqual(reqlog[0].method, 'POST');
});

test('Set-Cookie 与现有 cookie 等价（无变化）：不触发额外重试', async () => {
  reset();
  const same = 'bce-long-term-sessionid=s-old; Max-Age=3600';
  script.push({ status: 302, headers: { 'set-cookie': [same] }, body: '' });
  const r = await web.api.userInfo(OLD, {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.expired, true);
  assert.strictEqual(reqlog.length, 1, 'cookie 未变化不重试');
});
