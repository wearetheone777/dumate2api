// test/unit/rate-limit-check.test.js - 只读限流诊断（2026-12-17，P2-4）
// 全离线：劫持 https.request 看请求形状；路由直接调 handler，不触上游。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('rate-limit-check');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;
delete process.env.DUMATE_WEB_BASE;

const accounts = require('../../src/accounts');
const web = require('../../src/dumate-web');
const accountRoutes = require('../../src/admin/routes/accounts');

const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const spec = script.shift() || { status: 599, headers: {}, body: '' };
  reqlog.push({ method: opts.method, path: opts.path, headers: opts.headers || {} });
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

let seq = 0;
function newAccount() {
  seq += 1;
  return accounts.getRaw(accounts.create({
    cookie: 'BDUSS=rl-900' + seq,
    name: `限流号${seq}`,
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

async function callRoute(method, p, params) {
  const route = accountRoutes.routes.find((r) => r.method === method && r.path === p);
  assert.ok(route, `${method} ${p} 路由存在`);
  const res = fakeRes();
  await route.handler({ res, params, req: { url: p } });
  return res.out;
}

const json = (obj, status = 200) => ({ status, headers: {}, body: JSON.stringify(obj) });

test('web.api.rateLimitCheck：只读 GET + clientType=desktop&enableTimer=true，解析 modelThrottleInfo', async () => {
  script.length = 0; reqlog.length = 0;
  script.push(json({
    code: 0,
    result: {
      modelThrottleInfo: { throttled: true, model: 'glm-5', retryAfter: 30 },
    },
  }));
  const r = await web.api.rateLimitCheck('BDUSS=stub-', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.throttled, true);
  assert.strictEqual(r.model_throttle_info.model, 'glm-5');
  assert.strictEqual(reqlog.length, 1);
  assert.strictEqual(reqlog[0].method, 'GET');
  assert.ok(reqlog[0].path.startsWith('/api/dumate/user/rate_limit/check?'));
  assert.ok(reqlog[0].path.includes('clientType=desktop'));
  assert.ok(reqlog[0].path.includes('enableTimer=true'));

  script.length = 0;
  script.push(json({ code: 0, result: {} }));
  const r2 = await web.api.rateLimitCheck('c', {});
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.throttled, false, '缺 modelThrottleInfo → false（不用 0 冒充）');
  assert.strictEqual(r2.model_throttle_info, null);
});

test('GET /:id/rate-limit：返回上游降级状态 + 本仓池冷却 + 语义说明，不喂池不改账号', async () => {
  const acc = newAccount();
  script.length = 0; reqlog.length = 0;
  script.push(json({ code: 0, result: { modelThrottleInfo: { throttled: false } } }));
  const out = await callRoute('GET', '/:id/rate-limit', [String(acc.id)]);
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.ok, true);
  assert.strictEqual(out.body.throttled, false);
  assert.strictEqual(out.body.cooling, false);
  assert.strictEqual(out.body.cool_kind, '');
  assert.ok(/不是用户级/.test(out.body.note), '语义边界写明');
  // 不写账号状态：last_error/updated_at 不变
  const after = accounts.getRaw(acc.id);
  assert.strictEqual(after.last_error, '');
  assert.strictEqual(reqlog.length, 1);
});

test('GET /:id/rate-limit：上游失败如实 502；账号不存在 404', async () => {
  const acc = newAccount();
  script.length = 0;
  script.push(json({ code: 500, message: 'upstream boom' }, 500));
  const out = await callRoute('GET', '/:id/rate-limit', [String(acc.id)]);
  assert.strictEqual(out.status, 502);
  assert.strictEqual(out.body.ok, false);
  const missing = await callRoute('GET', '/:id/rate-limit', ['999999']);
  assert.strictEqual(missing.status, 404);
});
