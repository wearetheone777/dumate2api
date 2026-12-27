'use strict';
// test/unit/p32-null-timestamp-guard.test.js - 非请求面的时间戳空值守卫（P32）
//
// 背景（P26 登记的「已知缺口」，见 docs/BACKLOG.md）：
// 两处管理端端点把**账号库 / 保活状态里的时间字段**直接交给
// `new Date(x).toISOString()`——坏串（手改过账号文件、磁盘上写了
// `"expiresAt": "not-a-date"`）会抛 `RangeError: Invalid time value`：
//
//   - GET /api/admin/qwenwork/status：异常被 handler 自己的 try/catch 收成
//     `{error:'Invalid time value'}`，整段账号信息丢失（不是 500，但语义错：
//     「凭证坏了」被报成「通道不可用」）；
//   - GET /api/admin/keepalive/health：异常冒到路由层 → 500 internal_error。
//
// 判据与 src/admin/routes/system.js 的既有写法同源：`Number.isFinite(ts)`
// 才转 ISO，否则按端点原有语义回落 `null`（两处原本对 falsy 都回 null）。
//
// 本文件锁三条：坏值不抛错；回落形状与「没有时间戳」的正常分支逐字一致；
// 正常数值时间戳仍逐字产出同一个 ISO 串。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 隔离数据目录：路由模块加载时读到的是临时目录，绝不碰仓库 data/。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p32-timestamp-'));
process.env.DUMATE_ADMIN_DATA = TMP;
delete process.env.DUMATE_QWENWORK_ACCOUNT;

const ACCOUNTS_FILE = path.join(TMP, 'qwenwork-accounts.json');
// auth.js 按 mtime 失效重读，同一毫秒内两次写盘会命中旧缓存——每次写盘把
// mtime 往后推，保证每次读到的都是刚写的这一份。
let mtimeTick = Date.now();
function writeAccounts(accounts) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify({ accounts }, null, 2));
  mtimeTick += 1000;
  fs.utimesSync(ACCOUNTS_FILE, new Date(mtimeTick), new Date(mtimeTick));
}

function fakeRes() {
  return {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
    json() { return JSON.parse(this.body); },
  };
}

function routeOf(mod, method, p) {
  const r = mod.routes.find((x) => x.method === method && x.path === p);
  assert.ok(r, `路由 ${method} ${p} 必须存在`);
  return r;
}

const baseAccount = {
  id: 1,
  uid: 'p32-uid',
  nickname: '千问甲',
  enabled: true,
  preferred: true,
  accessToken: 'at',
  refreshToken: 'rt',
};

test('qwenwork /status：坏时间串回 null，账号信息照常返回且 error 为空', async () => {
  writeAccounts([{ ...baseAccount, expiresAt: 'not-a-date', refreshExpiresAt: 'not-a-date' }]);
  const qw = require('../../src/admin/routes/qwenwork');
  const res = fakeRes();
  // 改前这里抛 RangeError 被 handler 的 catch 吞成 error 文案，res 仍是 200，
  // 但账号字段整体丢失——所以断言落在「字段形状」而不是状态码上。
  await routeOf(qw, 'GET', '/status').handler({ req: { url: '/api/admin/qwenwork/status', headers: {} }, res });
  const body = res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.error, '', '坏时间串不应把整个通道报成错误');
  assert.strictEqual(body.account, '千问甲', '账号名必须照常带出');
  assert.strictEqual(body.tokenExpiresAt, null, '非法时间戳 → null（与「没有时间戳」同形状）');
  assert.strictEqual(body.refreshExpiresAt, null, '非法 refresh 时间戳 → null');
});

test('qwenwork /status：正常时间戳逐字不变，坏的那一个单独回落 null', async () => {
  const good = Date.UTC(2030, 0, 2, 3, 4, 5);
  writeAccounts([{ ...baseAccount, expiresAt: good, refreshExpiresAt: 'oops' }]);
  const qw = require('../../src/admin/routes/qwenwork');
  const res = fakeRes();
  await routeOf(qw, 'GET', '/status').handler({ req: { url: '/api/admin/qwenwork/status', headers: {} }, res });
  const body = res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.error, '');
  assert.strictEqual(body.tokenExpiresAt, new Date(good).toISOString(), '合法数值必须逐字转成同一 ISO 串');
  assert.strictEqual(body.refreshExpiresAt, null);
});

test('keepalive /health：坏 next_run_at/last_run_at 不抛错，回落 null', async () => {
  const keepalive = require('../../src/keepalive');
  const origNext = keepalive.state.next_run_at;
  const origLast = keepalive.state.last_run_at;
  keepalive.state.next_run_at = 'not-a-date';
  keepalive.state.last_run_at = 'not-a-date';
  try {
    const ka = require('../../src/admin/routes/keepalive');
    const res = fakeRes();
    await routeOf(ka, 'GET', '/health').handler({ res });
    const body = res.json();
    assert.strictEqual(res.status, 200, '坏串不能让健康检查 500');
    assert.strictEqual(body.keepalive.next_run_at, null);
    assert.strictEqual(body.keepalive.last_run_at, null);
  } finally {
    keepalive.state.next_run_at = origNext;
    keepalive.state.last_run_at = origLast;
  }
});

test('keepalive /health：正常数值时间戳逐字不变', async () => {
  const keepalive = require('../../src/keepalive');
  const next = Date.UTC(2030, 5, 6, 7, 8, 9);
  const last = Date.UTC(2030, 5, 5, 7, 8, 9);
  const origNext = keepalive.state.next_run_at;
  const origLast = keepalive.state.last_run_at;
  keepalive.state.next_run_at = next;
  keepalive.state.last_run_at = last;
  try {
    const ka = require('../../src/admin/routes/keepalive');
    const res = fakeRes();
    await routeOf(ka, 'GET', '/health').handler({ res });
    const body = res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.keepalive.next_run_at, new Date(next).toISOString());
    assert.strictEqual(body.keepalive.last_run_at, new Date(last).toISOString());
  } finally {
    keepalive.state.next_run_at = origNext;
    keepalive.state.last_run_at = origLast;
  }
});

test('两处都保留原有「0 → null」语义（守卫只挡坏值，不改 falsy 口径）', async () => {
  writeAccounts([{ ...baseAccount, expiresAt: 0, refreshExpiresAt: 0 }]);
  const qw = require('../../src/admin/routes/qwenwork');
  const qwRes = fakeRes();
  await routeOf(qw, 'GET', '/status').handler({ req: { url: '/api/admin/qwenwork/status', headers: {} }, res: qwRes });
  assert.strictEqual(qwRes.json().tokenExpiresAt, null, '0 在旧实现里是 falsy → null，守卫不得把它变成 1970');
  assert.strictEqual(qwRes.json().refreshExpiresAt, null);

  const keepalive = require('../../src/keepalive');
  const origNext = keepalive.state.next_run_at;
  const origLast = keepalive.state.last_run_at;
  keepalive.state.next_run_at = 0;
  keepalive.state.last_run_at = 0;
  try {
    const ka = require('../../src/admin/routes/keepalive');
    const res = fakeRes();
    await routeOf(ka, 'GET', '/health').handler({ res });
    assert.strictEqual(res.json().keepalive.next_run_at, null);
    assert.strictEqual(res.json().keepalive.last_run_at, null);
  } finally {
    keepalive.state.next_run_at = origNext;
    keepalive.state.last_run_at = origLast;
  }
});
