'use strict';
// test/unit/p48-auth-upload.test.js - 上传 auth.json + .cookie-key 导入 / 桌面同步（P48）
//
// 全离线：临时 auth.json/.cookie-key 是现造现加密的假凭证，不触任何上游。
// 覆盖四类不变量：
//   1. 解密导入（加密 + 明文两种形态）与同 bceAccountId 更新（不重复新建）；
//   2. 错误面：缺 auth / 坏 JSON / 缺 key / key 长度不对 / key 对不上 → 400 且 code 明确；
//   3. 安全面：响应与审计文件都不含 cookie 字面量、不含 .cookie-key 的 base64；
//   4. 路由器口径：未认证 401、请求体超限 413（真 HTTP，不绕过 readBody）；
//   5. 桌面同步：默认关零动作、mtime 未变不同步、mtime 变才更新、只续不增。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('p48-auth-upload');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.APPDATA; // 默认目录置空：断言不依赖本机

const authImport = require('../../src/auth-import');
const accounts = require('../../src/accounts');
const desktopSync = require('../../src/desktop-auth-sync');
const router = require('../../src/admin/router');
const { routes: importRoutes, MAX_BODY } = require('../../src/admin/routes/accounts-import');

const KEY = crypto.randomBytes(32);
const KEY_B64 = KEY.toString('base64');
const ADMIN = { username: 'admin', role: 'admin' };
const VIEWER = { username: 'viewer', role: 'viewer' };

/** 按真实排布 [12B iv][16B tag][ciphertext] 加密 cookies 数组 */
function encryptCookies(cookies, key = KEY) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(cookies), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

const C1 = [
  { name: 'BDUSS', value: 'BDUSS-ONE-777771', domain: '.baidu.com' },
  { name: 'bce-login-accountid', value: 'uid-a1', domain: '.bce.baidu.com' },
  { name: 'bce-long-term-sessionid', value: 'sess-1', domain: '.bce.baidu.com' },
];
const C1_ROTATED = [
  { name: 'BDUSS', value: 'BDUSS-ONE-ROTATED-888881', domain: '.baidu.com' },
  { name: 'bce-login-accountid', value: 'uid-a1', domain: '.bce.baidu.com' },
];

function authJson(overrides = {}) {
  return {
    activeProfileId: 'p1',
    accountProfiles: [
      {
        profileId: 'p1', loginType: 'bce', bceAccountId: 'uid-a1', displayName: '甲账号',
        encryptedCookies: encryptCookies(C1), lastLogin: 1700000000000,
      },
    ],
    ...overrides,
  };
}

function fakeRes() {
  const out = { status: 0, body: null, raw: '' };
  return {
    out,
    setHeader() {},
    writeHead(code) { out.status = code; return this; },
    write() { return true; },
    end(chunk) {
      if (chunk) {
        out.raw = String(chunk);
        try { out.body = JSON.parse(out.raw); } catch (e) { out.body = out.raw; }
      }
      return this;
    },
    get headersSent() { return out.status !== 0; },
    writableEnded: false,
    destroyed: false,
  };
}

function findRoute(method, p) {
  const r = importRoutes.find((x) => x.method === method && x.path === p);
  assert.ok(r, `${method} ${p} 路由存在`);
  return r;
}

async function callImport(body, user = ADMIN) {
  const res = fakeRes();
  await findRoute('POST', '/import-auth').handler({ res, body, user });
  return res.out;
}

function storedAccounts() {
  return accounts.load().accounts;
}

test.before(() => {
  accounts.create({ cookie: 'BDUSS=bootstrap-000000; bce-login-accountid=uid-boot', uid: 'uid-boot' });
});

test('profilesFromAuth：加密形态按 key 解，明文数组形态免 key', () => {
  const ok = authImport.profilesFromAuth(authJson(), KEY);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.profiles.length, 1);
  assert.strictEqual(ok.profiles[0].uid, 'uid-a1');
  assert.ok(ok.profiles[0].cookie.includes('BDUSS=BDUSS-ONE-777771'));

  const plain = authImport.profilesFromAuth({
    accountProfiles: [{ profileId: 'x', loginType: 'bce', bceAccountId: 'uid-plain', encryptedCookies: C1 }],
  }, null);
  assert.strictEqual(plain.ok, true, '明文 cookies 数组不需要 .cookie-key');
  assert.strictEqual(plain.profiles[0].uid, 'uid-plain');

  // base64 与 32 字符原文两种 key 传法等价
  assert.strictEqual(authImport.profilesFromAuth(authJson(), KEY_B64).ok, true);
});

test('/import-auth：首次导入 created，响应与审计都不含 cookie / key 字面量', async () => {
  const before = storedAccounts().length;
  const out = await callImport({ auth: JSON.stringify(authJson()), cookieKey: KEY_B64 });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.ok, true);
  assert.strictEqual(out.body.created, 1);
  assert.strictEqual(out.body.failed, 0);
  assert.strictEqual(storedAccounts().length, before + 1);
  const rec = storedAccounts().find((a) => a.uid === 'uid-a1');
  assert.ok(rec, '账号已落库');
  assert.strictEqual(rec.nickname, '甲账号');
  assert.ok(rec.cookie.includes('BDUSS-ONE-777771'));

  // 安全面：回包与审计只有计数，不得出现 cookie 值 / key 的 base64
  assert.ok(!out.raw.includes('BDUSS-ONE-777771'), '响应不得回显 cookie 值');
  assert.ok(!out.raw.includes(KEY_B64), '响应不得回显 .cookie-key');
  const audit = fs.readFileSync(path.join(TMP, 'admin-audit.jsonl'), 'utf8');
  assert.ok(!audit.includes('BDUSS-ONE-777771'), '审计不得含 cookie 值');
  assert.ok(!audit.includes(KEY_B64), '审计不得含 .cookie-key');
  assert.ok(/web_account_import_auth/.test(audit), '导入落审计');
});

test('/import-auth：同 bceAccountId 再次导入 → 相同内容 unchanged、轮换后 updated，数量不变', async () => {
  const before = storedAccounts().length;
  const same = await callImport({ auth: JSON.stringify(authJson()), cookieKey: KEY_B64 });
  assert.strictEqual(same.status, 200);
  assert.strictEqual(same.body.unchanged, 1);
  assert.strictEqual(same.body.created, 0);
  assert.strictEqual(storedAccounts().length, before, '不重复新建');

  const rotated = authJson({
    accountProfiles: [{
      profileId: 'p1', loginType: 'bce', bceAccountId: 'uid-a1', displayName: '甲账号（重登）',
      encryptedCookies: encryptCookies(C1_ROTATED),
    }],
  });
  const out = await callImport({ auth: rotated, cookieKey: KEY_B64 });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.updated, 1);
  assert.strictEqual(out.body.created, 0);
  assert.strictEqual(storedAccounts().length, before, '更新不新增');
  const rec = storedAccounts().find((a) => a.uid === 'uid-a1');
  assert.ok(rec.cookie.includes('BDUSS-ONE-ROTATED-888881'), 'cookie 已换成新值');
  assert.strictEqual(rec.nickname, '甲账号', '已有昵称不被覆盖');
});

test('/import-auth：错误面逐条明确（400 + code），且不泄露输入', async () => {
  const cases = [
    [{}, 'missing_auth', 400],
    [{ auth: '{not json', cookieKey: KEY_B64 }, 'invalid_auth_json', 400],
    [{ auth: '[1,2]', cookieKey: KEY_B64 }, 'invalid_auth_json', 400],
    [{ auth: JSON.stringify(authJson()) }, 'cookie_key_required', 400],
    [{ auth: JSON.stringify(authJson()), cookieKey: Buffer.alloc(16, 1).toString('base64') }, 'invalid_cookie_key', 400],
    [{ auth: JSON.stringify(authJson()), cookieKey: crypto.randomBytes(32).toString('base64') }, 'decrypt_failed', 400],
    [{ auth: JSON.stringify({ accountProfiles: [{ profileId: 'w', loginType: 'web' }] }), cookieKey: KEY_B64 }, 'not_bce', 400],
  ];
  for (const [body, code, status] of cases) {
    const out = await callImport(body);
    assert.strictEqual(out.status, status, `${code} 状态码`);
    assert.strictEqual(out.body.ok, false);
    assert.strictEqual(out.body.code, code, `${code} 错误码`);
    assert.ok(out.body.error, `${code} 有人话说明`);
    assert.ok(!out.raw.includes(KEY_B64), '错误响应不得回显 key');
    assert.ok(!out.raw.includes('BDUSS-ONE-777771'), '错误响应不得回显 cookie');
  }
});

test('/import-auth：明文 cookies 免 key；profileId 选择与 404', async () => {
  const auth = {
    activeProfileId: 'px',
    accountProfiles: [
      { profileId: 'px', loginType: 'bce', bceAccountId: 'uid-px', displayName: '明文一', encryptedCookies: [
        { name: 'BDUSS', value: 'BDUSS-PLAIN-X-99001', domain: '.baidu.com' },
      ] },
      { profileId: 'py', loginType: 'bce', bceAccountId: 'uid-py', displayName: '明文二', encryptedCookies: [
        { name: 'BDUSS', value: 'BDUSS-PLAIN-Y-99002', domain: '.baidu.com' },
      ] },
    ],
  };
  const only = await callImport({ auth, profileId: 'py' });
  assert.strictEqual(only.status, 200);
  assert.strictEqual(only.body.created, 1);
  assert.ok(storedAccounts().some((a) => a.uid === 'uid-py'));
  assert.ok(!storedAccounts().some((a) => a.uid === 'uid-px'), '未选中的 profile 不导入');

  const missing = await callImport({ auth, profileId: 'nope' });
  assert.strictEqual(missing.status, 404);
  assert.strictEqual(missing.body.code, 'profile_not_found');
});

// ── 路由器口径：真 HTTP（401 / 413 走 router.handle，不绕过 readBody）──
function startRouterServer() {
  router.mount('/api/admin/accounts', importRoutes);
  const srv = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    router.handle(req, res, pathname).catch((e) => router.sendError(res, e));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

function req(port, method, p, { body, rawBody, headers = {} } = {}) {
  return new Promise((resolve) => {
    const data = rawBody !== undefined ? rawBody : (body ? JSON.stringify(body) : null);
    const h = { ...headers };
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false, timeout: 15000 }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(out); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, raw: out });
      });
    });
    r.on('error', (e) => resolve({ status: 0, json: null, raw: String(e) }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, json: null, raw: 'timeout' }); });
    if (data) r.write(data);
    r.end();
  });
}

test('路由器：未认证 401、管理员 200、请求体超限 413 body_too_large（P26 口径）', async () => {
  // 造一个 admin 会话（currentUser 只校验签名 + session_version，不校验口令哈希）
  const auth = require('../../src/admin/auth');
  const store = require('../../src/admin/store');
  store.writeJSON('admin-users.json', {
    admin: { username: 'admin', role: 'admin', hash: 'x', created_at: Date.now(), session_version: 0 },
  });
  const cookie = `${auth.COOKIE_NAME}=${auth.issueToken('admin', 'admin')}`;

  const { srv, port } = await startRouterServer();
  try {
    const unauth = await req(port, 'POST', '/api/admin/accounts/import-auth', { body: { auth: '{}' } });
    assert.strictEqual(unauth.status, 401);
    assert.strictEqual(unauth.json.error, 'unauthorized');

    const okBody = { auth: authJson(), cookieKey: KEY_B64, all: false };
    const authed = await req(port, 'POST', '/api/admin/accounts/import-auth', { body: okBody, headers: { cookie } });
    assert.strictEqual(authed.status, 200);
    assert.strictEqual(authed.json.ok, true);

    const huge = 'x'.repeat(MAX_BODY + 1024);
    const tooBig = await req(port, 'POST', '/api/admin/accounts/import-auth', {
      rawBody: JSON.stringify({ auth: huge, cookieKey: KEY_B64 }),
      headers: { cookie },
    });
    assert.strictEqual(tooBig.status, 413, '路由层按 maxBody 先于 handler 拒绝');
    assert.strictEqual(tooBig.json.error, 'body_too_large');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

// ── 桌面同步 ──
function writeDesktop(dir, auth, key = KEY) {
  fs.mkdirSync(dir, { recursive: true });
  const authPath = path.join(dir, 'auth.json');
  fs.writeFileSync(authPath, JSON.stringify(auth), 'utf8');
  fs.writeFileSync(path.join(dir, '.cookie-key'), key);
  return authPath;
}

test('桌面同步：默认关零动作（不读 auth.json、不写状态、不动账号）', async () => {
  const dir = path.join(TMP, 'desk-disabled');
  const authPath = writeDesktop(dir, authJson());
  // 状态文件在 before() 里没写过；先确认不存在
  assert.ok(!fs.existsSync(path.join(TMP, desktopSync.STATE_FILE)));
  accounts.create({ cookie: 'BDUSS=keep-me-00001', uid: 'uid-keep' });
  const before = accounts.load().accounts.find((a) => a.uid === 'uid-keep').cookie;

  const r = desktopSync.syncOnce({ dir });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.skipped, 'disabled');
  assert.strictEqual(accounts.load().accounts.find((a) => a.uid === 'uid-keep').cookie, before);
  assert.ok(!fs.existsSync(path.join(TMP, desktopSync.STATE_FILE)), '关闭时零写盘');
  assert.ok(fs.existsSync(authPath));
});

test('桌面同步：mtime 变了才更新同账号 cookie；未变不同步；只续不增', async () => {
  accounts.create({ cookie: 'BDUSS=sync-old-111111; bce-login-accountid=uid-sync', uid: 'uid-sync' });
  const dir = path.join(TMP, 'desk-sync');
  const authPath = writeDesktop(dir, {
    activeProfileId: 's',
    accountProfiles: [{
      profileId: 's', loginType: 'bce', bceAccountId: 'uid-sync', displayName: '同步号',
      encryptedCookies: encryptCookies([
        { name: 'BDUSS', value: 'BDUSS-sync-new-222222', domain: '.baidu.com' },
        { name: 'bce-login-accountid', value: 'uid-sync', domain: '.bce.baidu.com' },
      ]),
    }, {
      profileId: 'other', loginType: 'bce', bceAccountId: 'uid-not-local', displayName: '未导入号',
      encryptedCookies: encryptCookies([{ name: 'BDUSS', value: 'BDUSS-unknown-333333', domain: '.baidu.com' }]),
    }],
  });
  desktopSync.saveConfig({ enabled: true, dir });

  const countBefore = accounts.load().accounts.length;
  const first = desktopSync.syncOnce();
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.updated, 1, '同账号被更新');
  assert.ok(first.not_imported >= 1, '本地没有的账号只记未导入');
  assert.strictEqual(accounts.load().accounts.length, countBefore, '不新增账号');
  const rec = accounts.load().accounts.find((a) => a.uid === 'uid-sync');
  assert.strictEqual(rec.cookie, 'BDUSS=BDUSS-sync-new-222222; bce-login-accountid=uid-sync');
  assert.strictEqual(rec.nickname, '同步号', '昵称空缺时补上');
  assert.ok(!accounts.load().accounts.some((a) => a.uid === 'uid-not-local'));

  const state = desktopSync.loadState();
  assert.strictEqual(state.updated, 1);
  assert.ok(state.mtimeMs > 0);

  // 同一个 mtime：跳过且不重读凭证
  const second = desktopSync.syncOnce();
  assert.strictEqual(second.skipped, 'unchanged');

  // 改写 auth.json 并把 mtime 推后：再同步一次，更新成第二次的内容
  fs.writeFileSync(authPath, JSON.stringify({
    accountProfiles: [{
      profileId: 's', loginType: 'bce', bceAccountId: 'uid-sync', displayName: '同步号',
      encryptedCookies: encryptCookies([
        { name: 'BDUSS', value: 'BDUSS-sync-third-444444', domain: '.baidu.com' },
        { name: 'bce-login-accountid', value: 'uid-sync', domain: '.bce.baidu.com' },
      ]),
    }],
  }), 'utf8');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(authPath, later, later);
  const third = desktopSync.syncOnce();
  assert.strictEqual(third.ok, true);
  assert.strictEqual(third.updated, 1);
  assert.ok(accounts.load().accounts.find((a) => a.uid === 'uid-sync').cookie.includes('BDUSS-sync-third-444444'));
});

test('桌面同步：配置了目录但没有 auth.json → 如实报 auth_missing，不写状态', async () => {
  const stBefore = fs.readFileSync(path.join(TMP, desktopSync.STATE_FILE), 'utf8');
  desktopSync.saveConfig({ enabled: true, dir: path.join(TMP, 'no-such-desk-dir') });
  const r = desktopSync.syncOnce();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'auth_missing');
  assert.strictEqual(fs.readFileSync(path.join(TMP, desktopSync.STATE_FILE), 'utf8'), stBefore, '失败不推进 mtime');
});

test('同步配置端点：viewer 403、开启时校验目录、保存后回读一致', async () => {
  const get = findRoute('GET', '/desktop-sync');
  const post = findRoute('POST', '/desktop-sync');
  const run = findRoute('POST', '/desktop-sync/run');

  let res = fakeRes();
  get.handler({ res, user: VIEWER });
  assert.strictEqual(res.out.status, 403);
  assert.strictEqual(res.out.body.error, 'admin_only');

  res = fakeRes();
  post.handler({ res, body: { enabled: true, dir: path.join(TMP, 'no-such-desk-dir') }, user: ADMIN });
  assert.strictEqual(res.out.status, 400);
  assert.strictEqual(res.out.body.code, 'dir_invalid');

  const dir = path.join(TMP, 'desk-sync');
  res = fakeRes();
  post.handler({ res, body: { enabled: true, dir }, user: ADMIN });
  assert.strictEqual(res.out.status, 200);
  assert.strictEqual(res.out.body.enabled, true);
  assert.strictEqual(res.out.body.dir, dir);

  res = fakeRes();
  get.handler({ res, user: ADMIN });
  assert.strictEqual(res.out.status, 200);
  assert.strictEqual(res.out.body.enabled, true);
  assert.strictEqual(res.out.body.dir, dir);

  res = fakeRes();
  run.handler({ res, user: ADMIN });
  assert.strictEqual(res.out.status, 200);
  assert.ok(res.out.body.ok);
  assert.ok(!res.out.raw.includes('BDUSS-sync'), '立即同步结果不含 cookie');
});
