// test/unit/qwen-pat-login.test.js - 千问 PAT（个人访问令牌）登录（P66 ①）
//
// 背景（2026-12-30 调研 #14，**已核实源码**）：VVVVVVVILK/QwenWork2API 的
// `internal/protocol/auth.go` → `ExchangePersonalAccessToken`：
//   POST {gateway}/api/v1/jobToken/exchange
//   body {"personal_token": "<PAT>"}（Content-Type: application/json）
//   响应 { token|access_token, refresh_token, user_id, expires_in[, expires_at,
//          refresh_token_expires_at] }，可能包在 `data` 信封里
// 千问官方客户端也支持这条（管理端「个人访问令牌」），价值是**免浏览器**：
// device flow 要求本机能开浏览器完成授权，PAT 只要一段字符串。
//
// 本文件先红后绿，全部走注入的假 HTTP（零网络、零落盘）：
//   成功 / 字段别名 / 信封 / 缺 refresh_token（不能落一个续不了期的废号）/
//   上游拒绝 / 网络失败 / 坏 JSON / PAT 绝不进错误文案。
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-qwen-pat');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');

const login = require('../../src/qwenwork/login');

const PAT = 'pat_SECRET_value_123';

/** 假 HTTP：记录请求，按用例给响应 */
function fakeHttp(resp) {
  const calls = [];
  const request = async (pathname, method, body, headers) => {
    calls.push({ pathname, method, body, headers });
    return typeof resp === 'function' ? resp({ pathname, method, body, headers }) : resp;
  };
  return { calls, request };
}

/** finish 桩：记录落盘入参（真实现会调 authStore.upsert / 拉用户信息） */
function fakeFinish(result = { status: 'ok', account: { id: 1 } }) {
  const calls = [];
  const finish = async (rec) => { calls.push(rec); return result; };
  return { calls, finish };
}

const okBody = (extra = {}) => ({
  status: 200,
  data: { token: 'at-1', refresh_token: 'rt-1', user_id: 'uid-1', expires_in: 3600, ...extra },
  raw: '',
});

// ---------------------------------------------------------------------------
// 请求形状（核实自参考实现）
// ---------------------------------------------------------------------------
test('请求形状：POST /api/v1/jobToken/exchange，body 只有 personal_token', async () => {
  const http = fakeHttp(okBody());
  const fin = fakeFinish();
  await login.exchangePat(PAT, { request: http.request, finish: fin.finish });
  assert.strictEqual(http.calls.length, 1);
  const c = http.calls[0];
  assert.strictEqual(c.pathname, '/api/v1/jobToken/exchange');
  assert.strictEqual(c.method, 'POST');
  assert.deepStrictEqual(c.body, { personal_token: PAT });
  assert.ok(c.headers && /application\/json/i.test(c.headers['Content-Type'] || c.headers['content-type'] || ''),
    '必须是 JSON 请求');
});

test('成功：换来的 token/refresh/到期时间与机器码交给 finish，登录方式标 pat', async () => {
  const http = fakeHttp(okBody());
  const fin = fakeFinish();
  const r = await login.exchangePat(PAT, {
    request: http.request,
    finish: fin.finish,
    genMachineId: () => 'mid-pat',
    now: () => 1_700_000_000_000,
  });
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(fin.calls.length, 1);
  const rec = fin.calls[0];
  assert.strictEqual(rec.accessToken, 'at-1');
  assert.strictEqual(rec.refreshToken, 'rt-1');
  assert.strictEqual(rec.machineId, 'mid-pat');
  assert.strictEqual(rec.loginMethod, 'pat');
  assert.strictEqual(rec.expiresAt, 1_700_000_000_000 + 3600 * 1000, 'expires_in 是秒');
});

test('字段别名：access_token 与 data 信封都认（社区实现两种形态都出现过）', async () => {
  const http = fakeHttp({
    status: 200,
    data: { data: { access_token: 'at-2', refresh_token: 'rt-2' } },
    raw: '',
  });
  const fin = fakeFinish();
  await login.exchangePat(PAT, { request: http.request, finish: fin.finish, genMachineId: () => 'm' });
  assert.strictEqual(fin.calls[0].accessToken, 'at-2');
  assert.strictEqual(fin.calls[0].refreshToken, 'rt-2');
});

test('到期时间：没有 expires_in 时用 JWT exp', async () => {
  const http = fakeHttp({ status: 200, data: { token: 'jwt', refresh_token: 'rt' }, raw: '' });
  const fin = fakeFinish();
  await login.exchangePat(PAT, {
    request: http.request, finish: fin.finish, genMachineId: () => 'm',
    jwtExp: () => 1_800_000_000_000,
  });
  assert.strictEqual(fin.calls[0].expiresAt, 1_800_000_000_000);
});

// ---------------------------------------------------------------------------
// 失败：不能落一个「看起来成功、实际续不了期」的账号
// ---------------------------------------------------------------------------
test('空 PAT：直接拒绝，一个请求都不发', async () => {
  const http = fakeHttp(okBody());
  const fin = fakeFinish();
  for (const v of ['', '   ', null, undefined]) {
    const r = await login.exchangePat(v, { request: http.request, finish: fin.finish });
    assert.strictEqual(r.status, 'error');
    assert.ok(/不能为空/.test(r.error), r.error);
  }
  assert.strictEqual(http.calls.length, 0);
  assert.strictEqual(fin.calls.length, 0);
});

test('缺 refresh_token：报错且不落盘（findUsable 要求 access+refresh 双全）', async () => {
  const http = fakeHttp({ status: 200, data: { token: 'at-only' }, raw: '' });
  const fin = fakeFinish();
  const r = await login.exchangePat(PAT, { request: http.request, finish: fin.finish });
  assert.strictEqual(r.status, 'error');
  assert.ok(/refresh_token/.test(r.error), r.error);
  assert.strictEqual(fin.calls.length, 0, '半份凭证等于一个永远不可用的账号');
});

test('缺访问令牌：报错且不落盘', async () => {
  const http = fakeHttp({ status: 200, data: { refresh_token: 'rt' }, raw: '' });
  const fin = fakeFinish();
  const r = await login.exchangePat(PAT, { request: http.request, finish: fin.finish });
  assert.strictEqual(r.status, 'error');
  assert.strictEqual(fin.calls.length, 0);
});

test('上游拒绝（401）：错误里带状态码与上游原因，但绝不回显 PAT', async () => {
  const http = fakeHttp({
    status: 401,
    data: { code: 401, message: 'invalid personal token' },
    raw: '{"code":401,"message":"invalid personal token"}',
  });
  const fin = fakeFinish();
  const r = await login.exchangePat(PAT, { request: http.request, finish: fin.finish });
  assert.strictEqual(r.status, 'error');
  assert.ok(/401/.test(r.error), r.error);
  assert.ok(/invalid personal token/.test(r.error), '上游原因要透传（否则分不清是 PAT 错还是端点错）');
  assert.ok(!r.error.includes(PAT), 'PAT 等同密码，不能进错误文案（会被打日志）');
});

test('网络失败（status 0）与坏 JSON：都报可读错误，不落盘', async () => {
  const fin = fakeFinish();
  const net = await login.exchangePat(PAT, {
    request: async () => ({ status: 0, data: null, raw: 'ECONNRESET' }),
    finish: fin.finish,
  });
  assert.strictEqual(net.status, 'error');
  assert.ok(/网络|ECONNRESET|失败/.test(net.error), net.error);

  const bad = await login.exchangePat(PAT, {
    request: async () => ({ status: 200, data: null, raw: '<html>gateway</html>' }),
    finish: fin.finish,
  });
  assert.strictEqual(bad.status, 'error');
  assert.ok(/JSON/.test(bad.error), bad.error);

  assert.strictEqual(fin.calls.length, 0);
});

test('状态码按 2xx 判成功；3xx/4xx/5xx 一律失败（201 容忍，与参考实现同口径）', async () => {
  const fin = fakeFinish();
  const ok201 = await login.exchangePat(PAT, {
    request: async () => ({
      status: 201, data: { token: 'at', refresh_token: 'rt' }, raw: '',
    }),
    finish: fin.finish, genMachineId: () => 'm',
  });
  assert.strictEqual(ok201.status, 'ok');
  assert.strictEqual(fin.calls.length, 1);

  for (const status of [302, 404, 500]) {
    const r = await login.exchangePat(PAT, {
      request: async () => ({ status, data: { token: 'at', refresh_token: 'rt' }, raw: '' }),
      finish: fin.finish,
    });
    assert.strictEqual(r.status, 'error', `HTTP ${status} 不能当成功`);
    assert.ok(new RegExp(String(status)).test(r.error), r.error);
  }
  assert.strictEqual(fin.calls.length, 1, '失败的用例一个都不许落盘');
});
