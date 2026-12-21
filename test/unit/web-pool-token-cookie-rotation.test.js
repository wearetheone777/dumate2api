// test/unit/web-pool-token-cookie-rotation.test.js - token/get 302 + Set-Cookie 轮换（2026-12-17，P1-2）
// 全离线：劫持 https.request，账号落临时 DUMATE_ADMIN_DATA。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('token-cookie-rot');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;
delete process.env.DUMATE_WEB_BASE;

const https = require('https');
const { EventEmitter } = require('events');
const accounts = require('../../src/accounts');
const webPool = require('../../src/web-pool');

const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const spec = script.shift() || { status: 599, headers: {}, body: '' };
  reqlog.push({ path: opts.path, cookie: (opts.headers && opts.headers.Cookie) || '' });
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
process.on('exit', () => { https.request = realRequest; require('../../src/pool').pool.close(); });

const FUTURE = () => new Date(Date.now() + 3600e3).toISOString();

test('token/get 302 + Set-Cookie：合并新 cookie 同域重试一次并写回账号记录', async () => {
  const created = accounts.create({ cookie: 'BDUSS=old_pp_111111; STOKEN=st-1', name: '轮换号' });
  const acc = accounts.getRaw(created.id);
  script.length = 0; reqlog.length = 0;
  script.push(
    { status: 302, headers: { 'set-cookie': ['BDUSS=rot_pp_222222; Max-Age=3600; Path=/'] }, body: '' },
    { status: 200, headers: {}, body: JSON.stringify({ result: { token: 'tok-rot-1', expired_at: FUTURE() } }) },
  );
  const r = await webPool.getToken(acc, true);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.token, 'tok-rot-1');
  assert.strictEqual(reqlog.length, 2, '302 后同域重试一次');
  assert.ok(reqlog[0].path.includes('/api/dumate/app/token/get'));
  assert.ok(reqlog[1].cookie.includes('BDUSS=rot_pp_222222'), '重试带轮换后的 cookie');
  assert.ok(reqlog[1].cookie.includes('STOKEN=st-1'), '其余 cookie 保留');
  const stored = accounts.getRaw(acc.id);
  assert.ok(stored.cookie.includes('BDUSS=rot_pp_222222'), '轮换结果写回账号记录');
});

test('token/get 302 无 Set-Cookie：不重试，失败如实报', async () => {
  const created = accounts.create({ cookie: 'BDUSS=old_qq_333333; STOKEN=st-2', name: '不轮换号' });
  const acc = accounts.getRaw(created.id);
  script.length = 0; reqlog.length = 0;
  script.push({ status: 302, headers: { location: 'https://passport.baidu.com/' }, body: '' });
  const r = await webPool.getToken(acc, true);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(reqlog.length, 1);
});
