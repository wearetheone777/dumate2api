// test/unit/auth-import-profiles.test.js - 桌面多 profile 导入 + 账号身份判重/防串号（2026-12-17，P1-2）
// 全离线：临时 auth.json/.cookie-key 是现造现加密的假凭证，不触任何上游。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('auth-import');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;

const authImport = require('../../src/auth-import');
const accounts = require('../../src/accounts');
const accountRoutes = require('../../src/admin/routes/accounts');

/** 按真实排布 [12B iv][16B tag][ciphertext] 加密 cookies 数组 */
function encryptCookies(cookies, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(cookies), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

function writeDesktop(dir, auth, key) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(auth), 'utf8');
  fs.writeFileSync(path.join(dir, '.cookie-key'), key);
  return dir;
}

const C1 = [
  { name: 'BDUSS', value: 'BDUSS-ONE-111111', domain: '.baidu.com' },
  { name: 'bce-long-term-sessionid', value: 'sess-1', domain: '.bce.baidu.com' },
  { name: 'track', value: 'x', domain: '.hm.baidu.com' },
  { name: 'stale', value: 'old', domain: '.baidu.com', expirationDate: 1000 },
];
const C2 = [
  { name: 'BDUSS', value: 'BDUSS-TWO-222222', domain: '.baidu.com' },
  { name: 'STOKEN', value: 'st-2', domain: '.baidu.com' },
];

test('importDesktopAuthProfiles：逐 profile 解密、跳过非 bce/坏密文、过滤过期与统计域', () => {
  const key = crypto.randomBytes(32);
  const dir = writeDesktop(tmpDir('desk-multi'), {
    activeProfileId: 'p1',
    accountProfiles: [
      { profileId: 'p1', loginType: 'bce', bceAccountId: 'uid-1', displayName: '一号', encryptedCookies: encryptCookies(C1, key), lastLogin: 2000 },
      { profileId: 'p2', loginType: 'bce', bceAccountId: 'uid-2', bceUserId: 'u2', displayName: '二号', encryptedCookies: encryptCookies(C2, key), lastLogin: 1000 },
      { profileId: 'p3', loginType: 'web', bceAccountId: 'uid-3', encryptedCookies: encryptCookies(C2, key) },
      { profileId: 'p4', loginType: 'bce', bceAccountId: 'uid-4', encryptedCookies: 'AAAA' },
    ],
  }, key);
  const r = authImport.importDesktopAuthProfiles({ dir });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.profiles.length, 2, '只有两个可解密个人版 profile');
  const p1 = r.profiles.find((p) => p.profileId === 'p1');
  assert.strictEqual(p1.active, true);
  assert.strictEqual(p1.uid, 'uid-1');
  assert.strictEqual(p1.cookie_count, 2, 'BDUSS + 会话 cookie（统计域/过期被过滤）');
  assert.ok(p1.cookie.includes('BDUSS=BDUSS-ONE-111111'));
  assert.ok(p1.cookie.includes('bce-long-term-sessionid=sess-1'));
  assert.ok(!p1.cookie.includes('track='), '统计域不进 cookie 头');
  assert.ok(!p1.cookie.includes('stale='), '过期 cookie 被过滤');
  assert.strictEqual(p1.skipped_domains, 1);
  assert.strictEqual(p1.expired_skipped, 1);
  const p2 = r.profiles.find((p) => p.profileId === 'p2');
  assert.strictEqual(p2.active, false);
  assert.strictEqual(p2.uid, 'uid-2');
  assert.strictEqual(p2.cookie, 'BDUSS=BDUSS-TWO-222222; STOKEN=st-2');
  const failedIds = r.failed.map((f) => f.profileId).sort();
  assert.deepEqual(failedIds, ['p3', 'p4']);
  assert.ok(r.failed.find((f) => f.profileId === 'p3').error.includes('loginType'));
  assert.ok(r.failed.find((f) => f.profileId === 'p4').error.includes('解密失败'));

  // 旧接口兼容：默认激活 profile，可按 profileId 选
  const one = authImport.importDesktopAuth({ dir });
  assert.strictEqual(one.ok, true);
  assert.strictEqual(one.profile_id, 'p1');
  assert.strictEqual(one.uid, 'uid-1');
  assert.strictEqual(one.name_hint, '一号');
  assert.strictEqual(one.cookie_count, 2);
  assert.strictEqual(one.profiles_count, 2);
  const two = authImport.importDesktopAuth({ dir, profileId: 'p2' });
  assert.strictEqual(two.ok, true);
  assert.strictEqual(two.profile_id, 'p2');
  assert.strictEqual(two.uid, 'uid-2');
  assert.strictEqual(two.bce_user_id, 'u2');
  assert.strictEqual(authImport.importDesktopAuth({ dir, profileId: 'nope' }).ok, false);
});

test('激活 profile 缺 encryptedCookies 时回退顶层 cookies；无 accountProfiles 的旧版也可读', () => {
  const key = crypto.randomBytes(32);
  const dirA = writeDesktop(tmpDir('desk-fallback'), {
    activeProfileId: 'pa',
    cookies: encryptCookies(C2, key),
    accountProfiles: [{ profileId: 'pa', loginType: 'bce', bceAccountId: 'uid-a', displayName: '甲' }],
  }, key);
  const ra = authImport.importDesktopAuthProfiles({ dir: dirA });
  assert.strictEqual(ra.ok, true);
  assert.strictEqual(ra.profiles.length, 1);
  assert.strictEqual(ra.profiles[0].uid, 'uid-a');
  assert.ok(ra.profiles[0].cookie.includes('BDUSS=BDUSS-TWO-222222'));

  const dirB = writeDesktop(tmpDir('desk-legacy'), { cookies: encryptCookies(C2, key) }, key);
  const rb = authImport.importDesktopAuthProfiles({ dir: dirB });
  assert.strictEqual(rb.ok, true);
  assert.strictEqual(rb.profiles.length, 1);
  assert.strictEqual(rb.profiles[0].active, true);
  assert.strictEqual(rb.profiles[0].cookie_count, 2);
});

test('auth-import 错误面：目录缺失、密钥长度不对如实拒绝', () => {
  const missing = authImport.importDesktopAuthProfiles({ dir: path.join(TMP, 'no-such-dir') });
  assert.strictEqual(missing.ok, false);
  assert.ok(/读不到桌面端登录态文件/.test(missing.error));
  const badKey = writeDesktop(tmpDir('desk-badkey'), { cookies: 'x' }, Buffer.alloc(16));
  const r = authImport.importDesktopAuthProfiles({ dir: badKey });
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes('32 字节'));
});

test('accounts 身份：cookie 解析引号感知；create 落 uid；按 uid 优先判重、回退 BDUSS 尾', () => {
  const sum = accounts.cookieSummary('BDUSS=bduss-abc; bce-user-info="u;tok"; bce-login-accountid=uid-9');
  assert.strictEqual(sum.account_id, 'uid-9');
  assert.strictEqual(sum.has_user_info, true);
  assert.strictEqual(sum.has_session, false);
  assert.strictEqual(accounts.parseCookie('bce-user-info="u;tok"')['bce-user-info'], 'u;tok');
  assert.strictEqual(accounts.normalizeCookie('Cookie: a=1;\n b="x;y";'), 'a=1; b="x;y"');

  const a = accounts.getRaw(accounts.create({
    cookie: 'BDUSS=first-770001; bce-login-accountid=uid-id-1',
  }).id);
  assert.strictEqual(a.uid, 'uid-id-1', 'create 从 cookie 的 bce-login-accountid 落 uid');

  // 同一个 uid、BDUSS 换了也判重（重登轮换 BDUSS 的场景）
  assert.throws(() => accounts.create({
    cookie: 'BDUSS=first-770002; bce-login-accountid=uid-id-1',
  }), /该账号已存在/);

  // 没有 account_id 时退回 BDUSS 尾
  accounts.create({ cookie: 'BDUSS=legacy-770003' });
  assert.throws(() => accounts.create({ cookie: 'BDUSS=other-770003' }), /该账号已存在/);
});

test('accounts 防串号：update 换 cookie 时 uid 冲突拒绝、同 uid 轮换放行、撞他人 cookie 拒绝', () => {
  const a = accounts.getRaw(accounts.create({
    cookie: 'BDUSS=acct-881001; bce-login-accountid=uid-id-2',
  }).id);
  const b = accounts.getRaw(accounts.create({
    cookie: 'BDUSS=bbbb-881002; bce-login-accountid=uid-id-3',
  }).id);

  // 把 A 的 cookie 写进 B：uid 冲突 → 拒绝
  assert.throws(() => accounts.update(b.id, { cookie: a.cookie }), /另一个账号/);
  assert.strictEqual(accounts.getRaw(b.id).cookie, b.cookie, '被拒时原 cookie 不变');

  // 同 uid 的重新登录（BDUSS 轮换）放行
  const rotated = accounts.update(b.id, {
    cookie: 'BDUSS=rotated-881003; bce-login-accountid=uid-id-3',
  });
  assert.strictEqual(rotated.cookie, undefined, '对外形状不吐 cookie');
  assert.strictEqual(accounts.getRaw(b.id).cookie, 'BDUSS=rotated-881003; bce-login-accountid=uid-id-3');

  // 带着他人的 cookie 但没写 uid：BDUSS 尾撞 A → 判重拒绝
  assert.throws(() => accounts.update(b.id, { cookie: 'BDUSS=x-881001' }), /已存在|另一个账号/);
});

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

async function callImport(res, body) {
  const route = accountRoutes.routes.find((r) => r.method === 'POST' && r.path === '/import-desktop');
  assert.ok(route, 'import-desktop 路由存在');
  await route.handler({ res, body });
  return res.out;
}

test('/import-desktop：all 导入全部 profile + 二次导入按 uid 判重跳过 + profileId 选择 + 默认单账号兼容', async () => {
  const key = crypto.randomBytes(32);
  const dir = writeDesktop(tmpDir('desk-route'), {
    activeProfileId: 'r1',
    accountProfiles: [
      { profileId: 'r1', loginType: 'bce', bceAccountId: 'uid-r1', displayName: '路由一号', encryptedCookies: encryptCookies([
        { name: 'BDUSS', value: 'BDUSS-R1-991001', domain: '.baidu.com' },
      ], key), lastLogin: 9 },
      { profileId: 'r2', loginType: 'bce', bceAccountId: 'uid-r2', displayName: '路由二号', encryptedCookies: encryptCookies([
        { name: 'BDUSS', value: 'BDUSS-R2-991002', domain: '.baidu.com' },
      ], key), lastLogin: 8 },
    ],
  }, key);

  const res1 = fakeRes();
  const out1 = await callImport(res1, { dir, all: true });
  assert.strictEqual(out1.status, 200);
  assert.strictEqual(out1.body.ok, true);
  assert.strictEqual(out1.body.created_count, 2);
  assert.strictEqual(out1.body.exists_count, 0);
  const stored = accounts.load().accounts.filter((a) => ['uid-r1', 'uid-r2'].includes(a.uid));
  assert.strictEqual(stored.length, 2);
  assert.strictEqual(stored.find((a) => a.uid === 'uid-r1').nickname, '路由一号', '恰好昵称落库');
  assert.strictEqual(stored.find((a) => a.uid === 'uid-r2').nickname, '路由二号');

  // 二次导入同一目录：都按 uid 判重 skip，不报错
  const res2 = fakeRes();
  const out2 = await callImport(res2, { dir, all: true });
  assert.strictEqual(out2.status, 200);
  assert.strictEqual(out2.body.created_count, 0);
  assert.strictEqual(out2.body.exists_count, 2);
  assert.strictEqual(out2.body.failed_count, 0);

  // 默认（不带 all）：只导激活 profile，返回旧形状
  const dirSingle = writeDesktop(tmpDir('desk-route-single'), {
    activeProfileId: 's1',
    accountProfiles: [
      { profileId: 's1', loginType: 'bce', bceAccountId: 'uid-s1', displayName: '单号', encryptedCookies: encryptCookies([
        { name: 'BDUSS', value: 'BDUSS-S1-991003', domain: '.baidu.com' },
      ], key) },
    ],
  }, key);
  const res3 = fakeRes();
  const out3 = await callImport(res3, { dir: dirSingle, name: '自定义名' });
  assert.strictEqual(out3.status, 200);
  assert.strictEqual(out3.body.ok, true);
  assert.strictEqual(out3.body.profile_id, 's1');
  assert.strictEqual(out3.body.cookie_count, 1);
  assert.strictEqual(out3.body.account.name, '自定义名');
  assert.strictEqual(out3.body.account.uid, 'uid-s1');
  assert.strictEqual(accounts.load().accounts.find((a) => a.uid === 'uid-s1').nickname, '单号');

  // 同目录再导 → 409
  const res4 = fakeRes();
  const out4 = await callImport(res4, { dir: dirSingle });
  assert.strictEqual(out4.status, 409);

  // 指定 profileId：只导 r2，不导 r1（用未导过的目录验证）
  const dirPick = writeDesktop(tmpDir('desk-route-pick'), {
    activeProfileId: 'pk1',
    accountProfiles: [
      { profileId: 'pk1', loginType: 'bce', bceAccountId: 'uid-pk1', displayName: '甲', encryptedCookies: encryptCookies([
        { name: 'BDUSS', value: 'BDUSS-PK1-991004', domain: '.baidu.com' },
      ], key) },
      { profileId: 'pk2', loginType: 'bce', bceAccountId: 'uid-pk2', displayName: '乙', encryptedCookies: encryptCookies([
        { name: 'BDUSS', value: 'BDUSS-PK2-991005', domain: '.baidu.com' },
      ], key) },
    ],
  }, key);
  const res5 = fakeRes();
  const out5 = await callImport(res5, { dir: dirPick, profileId: 'pk2' });
  assert.strictEqual(out5.status, 200);
  assert.strictEqual(out5.body.profile_id, 'pk2');
  assert.strictEqual(out5.body.account.uid, 'uid-pk2');
  assert.ok(!accounts.load().accounts.some((a) => a.uid === 'uid-pk1'), '未选中的 profile 不导入');
  const res6 = fakeRes();
  const out6 = await callImport(res6, { dir: dirPick, profileId: 'nope' });
  assert.strictEqual(out6.status, 404);
});
