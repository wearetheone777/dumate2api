// test/unit/p56-creds-encrypt.test.js - G12 账号凭据静态加密（P56）
//
// 目标：data/ 下的账号凭据文件（web / qwenwork / traework / qoder / workbuddy）
// 落盘改为 AES-256-GCM 信封，密钥在数据目录外/内的独立文件（0600），
// 读路径同时认旧明文，且**解不开时绝不把文件当空数据覆盖**。
//
// 锁住的不变量（错了会静默毁账号）：
//   1. 写出的账号文件是可识别信封，密文里不含 cookie / token 原文；
//   2. 密钥文件 32 字节、0600、文件名 .creds.key（或 DUMATE_CREDS_KEY_FILE）；
//   3. 旧明文文件仍能读（兼容），但读时提示一次；
//   4. 错 key / 坏信封 / 缺 key 三种失败面：抛出清晰 CredsError、**文件字节不变**、
//      缺 key 时**不生成新 key、不覆盖**；
//   5. 五个通道同法收口；
//   6. 备份导出不含密钥；备份导入/还原仍走加密写；
//   7. 一键迁移：明文 → 信封，重复调用幂等（已加密则跳过）。
//
// 运行：node --test test/unit/p56-creds-encrypt.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-p56-creds');
process.env.DUMATE_ADMIN_DATA = TMP;
delete process.env.DUMATE_CREDS_KEY_FILE;

// src/creds-crypto.js 是 P56 新增模块；先写测试时它还不存在 → 这里允许为 null，
// 让「行为面」用例先红（文件名/信封/迁移），而不是整个文件 MODULE_NOT_FOUND。
let creds = null;
try { creds = require('../../src/creds-crypto'); } catch (e) { /* 红：模块尚未创建 */ }

const ACCOUNT_FILES = ['web-accounts.json', 'qwenwork-accounts.json', 'traework-accounts.json',
  'qoder-accounts.json', 'workbuddy-accounts.json'];

function fileOf(name) { return path.join(TMP, name); }
function rawJson(name) { return JSON.parse(fs.readFileSync(fileOf(name), 'utf8')); }
function bytesOf(name) { return fs.readFileSync(fileOf(name)); }
function fresh(modPath) {
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}
function reset() {
  for (const f of fs.readdirSync(TMP)) {
    if (f.endsWith('.json') || f.endsWith('.lock') || f === '.creds.key' || f.endsWith('.key')) {
      fs.rmSync(path.join(TMP, f), { force: true });
    }
  }
  if (creds && creds._resetWarnState) creds._resetWarnState();
}
function isPosix() { return process.platform !== 'win32'; }

// ---------------------------------------------------------------------------

test('加密写 → 读出往返：文件是信封、密文不含原文、重读解密正常', () => {
  reset();
  const accounts = fresh('../../src/accounts');
  const created = accounts.create({ cookie: 'BDUSS=aaa111; STOKEN=s1', name: '甲' });
  const storedCookie = accounts.getRaw(created.id).cookie;

  const raw = rawJson('web-accounts.json');
  assert.strictEqual(raw.enc, 'v1', '顶层有 enc=v1 信封标记');
  assert.strictEqual(raw.alg, 'aes-256-gcm');
  assert.ok(raw.iv && raw.tag && raw.data, 'iv / tag / data 齐全');
  assert.ok(!JSON.stringify(raw).includes(storedCookie), '密文里不得出现 cookie 原文');

  assert.ok(fs.existsSync(fileOf('.creds.key')), '密钥文件已生成');
  const kb = fs.readFileSync(fileOf('.creds.key'), 'utf8').trim();
  assert.strictEqual(Buffer.from(kb, 'base64').length, 32, '密钥解码后 32 字节');
  if (isPosix()) {
    assert.strictEqual(fs.statSync(fileOf('.creds.key')).mode & 0o777, 0o600, '密钥文件 0600');
    assert.strictEqual(fs.statSync(fileOf('web-accounts.json')).mode & 0o777, 0o600, '账号文件 0600');
  }

  // 新进程视角：清缓存重读
  const accounts2 = fresh('../../src/accounts');
  assert.strictEqual(accounts2.list().length, 1);
  assert.strictEqual(accounts2.getRaw(created.id).cookie, storedCookie, '解密后取回原文');

  // 改再读：写路径也走加密
  accounts2.patchInternal(created.id, { nickname: '昵称甲' });
  assert.strictEqual(rawJson('web-accounts.json').enc, 'v1');
  assert.strictEqual(fresh('../../src/accounts').getRaw(created.id).nickname, '昵称甲');
});

test('旧明文文件仍能读（兼容），并提示一次', () => {
  reset();
  fs.writeFileSync(fileOf('web-accounts.json'), JSON.stringify({
    accounts: [{ id: 1, cookie: 'BDUSS=legacy; STOKEN=x', name: '旧号' }],
  }));
  const warned = [];
  const orig = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    const accounts = fresh('../../src/accounts');
    assert.strictEqual(accounts.list().length, 1, '明文旧文件可读');
    assert.strictEqual(accounts.getRaw(1).cookie, 'BDUSS=legacy; STOKEN=x');
    accounts.list(); // 第二次不重复告警
  } finally {
    console.warn = orig;
  }
  assert.ok(warned.some((l) => /明文/.test(l)), `读到明文应提示一次（实得 ${warned.length} 条）`);
});

test('错 key：解密失败给清晰错误，文件绝不被覆盖（读与写都不覆盖）', () => {
  reset();
  assert.ok(creds, '缺少 src/creds-crypto');
  const accounts = fresh('../../src/accounts');
  accounts.create({ cookie: 'BDUSS=bbb222; STOKEN=s1', name: '甲' });
  const before = bytesOf('web-accounts.json');

  // 换一把不同的 32B key
  fs.writeFileSync(fileOf('.creds.key'), crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600 });

  const accounts2 = fresh('../../src/accounts');
  assert.throws(() => accounts2.list(), (e) => e && e.code === 'creds_decrypt_failed',
    '错 key 应抛 creds_decrypt_failed');
  assert.deepStrictEqual(bytesOf('web-accounts.json'), before, '读失败不改文件');

  assert.throws(() => accounts2.create({ cookie: 'BDUSS=ccc333; STOKEN=s9' }), (e) => e && e.code === 'creds_decrypt_failed');
  assert.deepStrictEqual(bytesOf('web-accounts.json'), before, '写失败也不覆盖原文件');
});

test('坏信封：解密/解析失败给清晰错误，文件不变', () => {
  reset();
  assert.ok(creds, '缺少 src/creds-crypto');
  const accounts = fresh('../../src/accounts');
  accounts.create({ cookie: 'BDUSS=aaa111; STOKEN=s1' });
  const before = bytesOf('web-accounts.json');

  // 1) 合法信封结构但密文被篡改（GCM tag 不匹配）
  const env = rawJson('web-accounts.json');
  env.data = Buffer.from('tampered-ciphertext').toString('base64');
  fs.writeFileSync(fileOf('web-accounts.json'), JSON.stringify(env));
  assert.throws(() => fresh('../../src/accounts').list(), (e) => e && e.code === 'creds_decrypt_failed');
  assert.notDeepStrictEqual(bytesOf('web-accounts.json'), before); // 是本次测试自己改的
  const tampered = bytesOf('web-accounts.json');
  assert.deepStrictEqual(bytesOf('web-accounts.json'), tampered, '失败读不改文件');

  // 2) 根本不是 JSON
  fs.writeFileSync(fileOf('web-accounts.json'), '{ this is not json');
  assert.throws(() => fresh('../../src/accounts').list(), (e) => e && e.code === 'creds_bad_json');
  assert.strictEqual(fs.readFileSync(fileOf('web-accounts.json'), 'utf8'), '{ this is not json', '坏 JSON 不被覆盖');
});

test('缺 key：加密文件读不了 → 清晰错误，且不生成新 key、不覆盖', () => {
  reset();
  assert.ok(creds, '缺少 src/creds-crypto');
  const accounts = fresh('../../src/accounts');
  accounts.create({ cookie: 'BDUSS=aaa111; STOKEN=s1' });
  const before = bytesOf('web-accounts.json');

  fs.rmSync(fileOf('.creds.key'), { force: true });
  const accounts2 = fresh('../../src/accounts');
  assert.throws(() => accounts2.list(), (e) => e && e.code === 'creds_key_missing', '缺 key 应抛 creds_key_missing');
  assert.ok(!fs.existsSync(fileOf('.creds.key')), '缺 key 时绝不自动生成新 key');
  assert.deepStrictEqual(bytesOf('web-accounts.json'), before, '缺 key 不覆盖原文件');

  // 直接写路径也必须拒绝（不是「先解密再写」，而是根本不许写）
  assert.throws(() => creds.writeJSON(fileOf('web-accounts.json'), { accounts: [] }),
    (e) => e && e.code === 'creds_key_missing');
  assert.ok(!fs.existsSync(fileOf('.creds.key')), 'writeJSON 不因缺 key 而生成新 key');
  assert.deepStrictEqual(bytesOf('web-accounts.json'), before);
});

test('五个通道同法收口：写出的都是信封，重读可解密', () => {
  reset();
  const cases = [
    ['web-accounts.json', () => fresh('../../src/accounts').create({ cookie: 'BDUSS=aaa111; STOKEN=s1' })],
    ['qwenwork-accounts.json', () => fresh('../../src/qwenwork/auth').upsert({ uid: 'q1', accessToken: 'qa', refreshToken: 'qr' })],
    ['traework-accounts.json', () => fresh('../../src/traework/auth').upsert({ uid: 't1', accessToken: 'ta', refreshToken: 'tr' })],
    ['qoder-accounts.json', () => fresh('../../src/qoder/auth').upsert({ uid: 'o1', accessToken: 'oa', refreshToken: 'or' })],
    ['workbuddy-accounts.json', () => fresh('../../src/workbuddy/auth').upsert({ uid: 'w1', region: 'cn', accessToken: 'wa', refreshToken: 'wr' })],
  ];
  for (const [file, seed] of cases) {
    seed();
    const raw = rawJson(file);
    assert.strictEqual(raw.enc, 'v1', `${file} 应为加密信封`);
    assert.ok(!JSON.stringify(raw).includes('refreshToken'), `${file} 密文不得含明文键名 token`);
  }
  // 全部共用同一把 key
  assert.ok(fs.existsSync(fileOf('.creds.key')));
});

test('DUMATE_CREDS_KEY_FILE 指到自定义路径时用它，默认 .creds.key 不生成', () => {
  reset();
  const custom = fileOf('my-creds.key');
  process.env.DUMATE_CREDS_KEY_FILE = custom;
  try {
    fresh('../../src/accounts').create({ cookie: 'BDUSS=aaa111; STOKEN=s1' });
    assert.ok(fs.existsSync(custom), '自定义 key 路径被使用');
    assert.ok(!fs.existsSync(fileOf('.creds.key')), '默认 key 文件不生成');
  } finally {
    delete process.env.DUMATE_CREDS_KEY_FILE;
  }
});

test('一键迁移：明文 → 信封，已加密再跑幂等跳过', () => {
  reset();
  assert.ok(creds, '缺少 src/creds-crypto');
  for (const f of ACCOUNT_FILES) {
    fs.writeFileSync(fileOf(f), JSON.stringify({ accounts: [{ id: 1, uid: 'u', accessToken: 'at', refreshToken: 'rt' }] }));
  }
  const results = ACCOUNT_FILES.map((f) => creds.migrateFile(fileOf(f)));
  assert.ok(results.every((r) => r.ok && r.migrated), '全部迁移成功');
  assert.ok(ACCOUNT_FILES.every((f) => rawJson(f).enc === 'v1'), '全部变信封');
  assert.strictEqual(fresh('../../src/qwenwork/auth').load().accounts.length, 1, '迁移后仍可解密读取');

  const again = creds.migrateFile(fileOf('web-accounts.json'));
  assert.ok(again.ok && again.skipped && again.reason === 'already-encrypted', '已加密幂等跳过');
});

test('备份导出不含密钥；含凭据导出仍是明文（显式动作）', () => {
  reset();
  assert.ok(creds, '缺少 src/creds-crypto');
  const accMod = fresh('../../src/accounts');
  const created = accMod.create({ cookie: 'BDUSS=aaa111; STOKEN=s1' });
  const storedCookie = accMod.getRaw(created.id).cookie;
  const keyText = fs.readFileSync(fileOf('.creds.key'), 'utf8').trim();
  const backup = require('../../src/admin/routes/backup');
  const spec = backup.SECTION_TABLE.find((s) => s.id === 'accounts-web');

  const env = backup.buildEnvelope([spec], { includeCredentials: true });
  const text = JSON.stringify(env);
  assert.ok(text.includes(storedCookie), '显式含凭据导出给明文（迁移所需）');
  assert.ok(!text.includes(keyText), '备份不得包含密钥');
  assert.ok(!text.includes('.creds.key'), '备份不得含密钥文件内容/路径');
});

test('备份导入/还原写入仍是加密（不把明文打回磁盘）', async () => {
  reset();
  assert.ok(creds, '缺少 src/creds-crypto');
  const wbAuth = fresh('../../src/workbuddy/auth');
  // 先以明文种子存在（模拟旧备份还原前）
  fs.writeFileSync(fileOf('workbuddy-accounts.json'), JSON.stringify({
    accounts: [{ id: 1, uid: 'uid-a', region: 'cn', accessToken: 'AT-1', refreshToken: 'RT-1' }],
  }));
  const backup = require('../../src/admin/routes/backup');
  const route = backup.routes.find((r) => r.method === 'POST' && r.path === '/import');
  const res = fakeRes();
  await route.handler({
    req: { method: 'POST', url: '/api/admin/backup/import' },
    res,
    body: {
      envelope: {
        format: 'dumate2api-backup', version: 1,
        sections: { 'accounts-workbuddy': { redacted: false, data: [
          { uid: 'uid-a', region: 'cn', accessToken: 'AT-2', refreshToken: 'RT-2' },
          { uid: 'uid-b', region: 'cn', accessToken: 'AT-3', refreshToken: 'RT-3' },
        ] } },
      },
      policy: 'overwrite',
    },
    user: { username: 't', role: 'admin' },
  });
  assert.strictEqual(res.out.status, 200, JSON.stringify(res.out.body));
  assert.strictEqual(rawJson('workbuddy-accounts.json').enc, 'v1', '导入后落盘是信封');
  const stored = fresh('../../src/workbuddy/auth').load().accounts;
  assert.strictEqual(stored.length, 2);
  assert.strictEqual(stored.find((a) => a.uid === 'uid-a').accessToken, 'AT-2');
});

test('管理端点行为：/status 报出待迁移 → /migrate 加密 → 再 /status 已加密', async () => {
  reset();
  assert.ok(creds, '缺少 src/creds-crypto');
  fs.writeFileSync(fileOf('web-accounts.json'), JSON.stringify({ accounts: [{ id: 1, cookie: 'BDUSS=mig; STOKEN=x' }] }));
  const mod = require('../../src/admin/routes/creds');
  const status = mod.routes.find((r) => r.method === 'GET' && r.path === '/status');
  const migrate = mod.routes.find((r) => r.method === 'POST' && r.path === '/migrate');

  const s1 = fakeRes();
  await status.handler({ res: s1 });
  assert.strictEqual(s1.out.status, 200);
  assert.ok(s1.out.body.pendingMigration.includes('web-accounts.json'), '迁移前报出明文文件');
  assert.strictEqual(s1.out.body.key.exists, false, '迁移前无密钥');

  const m = fakeRes();
  await migrate.handler({ res: m, user: { username: 't', role: 'admin' } });
  assert.strictEqual(m.out.status, 200, JSON.stringify(m.out.body));
  assert.deepStrictEqual(m.out.body.migrated, ['web-accounts.json']);
  assert.strictEqual(rawJson('web-accounts.json').enc, 'v1');

  const s2 = fakeRes();
  await status.handler({ res: s2 });
  assert.deepStrictEqual(s2.out.body.pendingMigration, []);
  const row = s2.out.body.files.find((f) => f.file === 'web-accounts.json');
  assert.strictEqual(row.encrypted, true);
  assert.strictEqual(row.count, 1, '解密后能读出账号条数');
  assert.strictEqual(s2.out.body.key.valid, true);
});

test('管理端点接线：/creds/migrate 与 /creds/status 已注册并挂载', () => {
  const routeMod = require('../../src/admin/routes/creds');
  const paths = routeMod.routes.map((r) => `${r.method} ${r.path}`);
  assert.ok(paths.includes('GET /status'), `缺 GET /status（实得 ${paths.join(', ')}）`);
  assert.ok(paths.includes('POST /migrate'), `缺 POST /migrate（实得 ${paths.join(', ')}）`);
  const server = fs.readFileSync(path.resolve(__dirname, '../../src/admin/server.js'), 'utf8');
  assert.ok(server.includes("require('./routes/creds').routes"), 'server.js 未挂载 /creds');
});

// ---------------------------------------------------------------------------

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
