// test/unit/p69-trash-encrypt.test.js - 账号回收站落盘加密（P69，收口 P56 §4 未做项）
//
// 目标：`*-accounts-trash.json`（凭据原样保留）与五个账号文件同走
// src/creds-crypto.js 的 AES-256-GCM 信封；旧明文回收站读兼容；
// 解不开（错 key / 缺 key / 坏信封）一律 fail-closed：写路径拒绝、列表标 corrupt，
// 文件字节不变；migrateAll 与 /creds/status、/creds/migrate 覆盖 5 账号 + 5 回收站。
//
// 运行：node --test test/unit/p69-trash-encrypt.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-p69-trash');
process.env.DUMATE_ADMIN_DATA = TMP;
delete process.env.DUMATE_CREDS_KEY_FILE;

const creds = require('../../src/creds-crypto');
const trash = require('../../src/admin/trash');
const accounts = require('../../src/accounts');

const DAY = 86400000;
const TRASH_FILES = ['web-accounts-trash.json', 'qwenwork-accounts-trash.json',
  'traework-accounts-trash.json', 'qoder-accounts-trash.json', 'workbuddy-accounts-trash.json'];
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
  creds._resetWarnState();
}
function isPosix() { return process.platform !== 'win32'; }

// ---------------------------------------------------------------------------

test('软删除写回收站是信封（密文不含 cookie/token 原文）；恢复/永久删除/清空/留存清扫读写正常', () => {
  reset();
  accounts.save({ accounts: [{ id: 101, name: '甲', cookie: 'ck-secret-101' }] });
  const r = trash.trashAccount('dumate', '101');
  assert.strictEqual(r.ok, true, '软删除成功');

  const rawText = fs.readFileSync(fileOf('web-accounts-trash.json'), 'utf8');
  const raw = JSON.parse(rawText);
  assert.strictEqual(raw.enc, 'v1', '回收站文件是 enc=v1 信封');
  assert.strictEqual(raw.alg, 'aes-256-gcm');
  assert.ok(raw.iv && raw.tag && raw.data, 'iv / tag / data 齐全');
  assert.ok(!rawText.includes('ck-secret-101'), '密文里不得出现 cookie 原文');
  if (isPosix()) {
    assert.strictEqual(fs.statSync(fileOf('web-accounts-trash.json')).mode & 0o777, 0o600, '回收站文件 0600');
  }
  const dec = creds.readJSON(fileOf('web-accounts-trash.json'));
  assert.strictEqual(dec.encrypted, true);
  assert.strictEqual(dec.data[0].account.cookie, 'ck-secret-101', '解密后凭据原样');

  // 恢复：live 与回收站两边都仍是信封
  assert.strictEqual(trash.restoreAccount('dumate', '101').ok, true);
  assert.strictEqual(accounts.load().accounts[0].cookie, 'ck-secret-101', '恢复后凭据逐字还原');
  assert.strictEqual(rawJson('web-accounts.json').enc, 'v1', '恢复回 live 后 live 文件仍是信封');
  assert.strictEqual(rawJson('web-accounts-trash.json').enc, 'v1', '恢复写回回收站仍是信封');
  assert.deepStrictEqual(creds.readJSON(fileOf('web-accounts-trash.json')).data, [], '恢复后回收站为空数组');

  // 永久删除：读写走加密
  accounts.save({ accounts: [{ id: 102, name: '乙', cookie: 'ck-secret-102' }] });
  assert.strictEqual(trash.trashAccount('dumate', '102').ok, true);
  assert.strictEqual(trash.purgeAccount('dumate', '102').ok, true);
  assert.strictEqual(rawJson('web-accounts-trash.json').enc, 'v1');
  assert.deepStrictEqual(trash.listTrash('dumate').entries, []);

  // 清空：读写走加密
  accounts.save({ accounts: [{ id: 103, name: '丙', cookie: 'c103' }, { id: 104, name: '丁', cookie: 'c104' }] });
  trash.trashAccount('dumate', '103');
  trash.trashAccount('dumate', '104');
  assert.strictEqual(trash.clearTrash('dumate').removed, 2);
  assert.strictEqual(rawJson('web-accounts-trash.json').enc, 'v1');

  // 留存清扫：过期条目被清掉并写回信封
  const now = Date.now();
  creds.writeJSON(fileOf('web-accounts-trash.json'), [
    { key: 'old', id: 1, name: '过期', deletedAt: now - 40 * DAY, expiresAt: now - DAY, account: { id: 1 } },
    { key: 'fresh', id: 2, name: '未过期', deletedAt: now - DAY, expiresAt: now + DAY, account: { id: 2 } },
  ]);
  assert.strictEqual(trash.sweepTrash('dumate'), 1, '清扫掉 1 条过期');
  assert.strictEqual(rawJson('web-accounts-trash.json').enc, 'v1', '清扫写回仍是信封');
  assert.deepStrictEqual(trash.listTrash('dumate').entries.map((e) => e.key), ['fresh']);

  // 另一条通道（workbuddy）的 token 也不得明文落盘
  const wbAuth = fresh('../../src/workbuddy/auth');
  wbAuth.save({ accounts: [{ id: 31, nickname: 'wb', accessToken: 'wb-at-secret', refreshToken: 'wb-rt-secret', region: 'cn' }] });
  assert.strictEqual(trash.trashAccount('workbuddy', '31').ok, true);
  const wbText = fs.readFileSync(fileOf('workbuddy-accounts-trash.json'), 'utf8');
  assert.strictEqual(JSON.parse(wbText).enc, 'v1', 'workbuddy 回收站是信封');
  assert.ok(!wbText.includes('wb-at-secret') && !wbText.includes('wb-rt-secret'), '密文不含 access/refresh token 原文');
});

test('旧明文回收站文件仍可读（兼容）并提示一次；恢复后写回信封', () => {
  reset();
  const qw = fresh('../../src/qwenwork/auth');
  qw.save({ accounts: [] });
  fs.writeFileSync(fileOf('qwenwork-accounts-trash.json'), JSON.stringify([{
    key: '7', id: 7, name: '旧明文', deletedAt: Date.now(), expiresAt: Date.now() + DAY,
    account: { id: 7, nickname: '旧明文', accessToken: 'at-7' },
  }]));
  const warned = [];
  const orig = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    const l = trash.listTrash('qwenwork');
    assert.strictEqual(l.corrupt, false, '明文回收站不标 corrupt');
    assert.deepStrictEqual(l.entries.map((e) => e.key), ['7'], '明文旧文件可读');
    trash.listTrash('qwenwork');
  } finally {
    console.warn = orig;
  }
  assert.ok(warned.some((line) => /明文/.test(line)), `读到明文应提示一次（实得 ${warned.length} 条）`);
  const r = trash.restoreAccount('qwenwork', '7');
  assert.strictEqual(r.ok, true, '从明文回收站恢复成功');
  assert.strictEqual(rawJson('qwenwork-accounts-trash.json').enc, 'v1', '恢复写回后回收站变信封');
  assert.strictEqual(rawJson('qwenwork-accounts.json').enc, 'v1', 'live 也是信封');
  assert.strictEqual(fresh('../../src/qwenwork/auth').load().accounts[0].accessToken, 'at-7', '凭据还原');
});

function assertWritesRefused(channel, name) {
  const file = fileOf(name);
  const before = bytesOf(name);
  const list = trash.listTrash(channel);
  assert.strictEqual(list.corrupt, true, '列表标 corrupt:true');
  assert.deepStrictEqual(list.entries, [], '列表退化为空但损坏可见');
  const t = trash.trashAccount(channel, '301');
  assert.strictEqual(t.ok, false, '软删除拒绝');
  assert.ok(/损坏/.test(t.error), '拒绝文案保留「损坏」字样');
  const res = trash.restoreAccount(channel, '301');
  assert.strictEqual(res.ok, false, '恢复拒绝');
  const p = trash.purgeAccount(channel, '301');
  assert.strictEqual(p.ok, false, '永久删除拒绝');
  const c = trash.clearTrash(channel);
  assert.strictEqual(c.ok, false, '清空拒绝');
  assert.strictEqual(c.corrupt, true, '清空如实标 corrupt');
  assert.deepStrictEqual(bytesOf(name), before, '失败路径不改文件字节（绝不覆盖）');
}

test('错 key / 缺 key / 坏信封：写路径全部拒绝且文件字节不变，列表标 corrupt', async () => {
  reset();
  accounts.save({ accounts: [{ id: 301, name: '受害人', cookie: 'c301' }] });
  assert.strictEqual(trash.trashAccount('dumate', '301').ok, true);
  const keyText = fs.readFileSync(fileOf('.creds.key'), 'utf8');
  const TRASH = 'web-accounts-trash.json';
  const file = fileOf(TRASH);
  const liveBefore = bytesOf('web-accounts.json');

  // 1) 错 key：换一把不同的 32B key
  fs.writeFileSync(fileOf('.creds.key'), crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600 });
  assertWritesRefused('dumate', TRASH);
  assert.deepStrictEqual(bytesOf('web-accounts.json'), liveBefore, '错 key 时 live 也未被改动');
  // 状态接口如实报错（沿用 row.error / errorMessage 口径）
  const credsRoute = require('../../src/admin/routes/creds');
  const status = credsRoute.routes.find((r) => r.method === 'GET' && r.path === '/status');
  const sErr = fakeRes();
  await status.handler({ res: sErr });
  const errRow = sErr.out.body.files.find((f) => f.file === 'web-accounts-trash.json');
  assert.ok(errRow.error, '解不开时 status 行带 error');
  assert.ok(errRow.errorMessage, '解不开时 status 行带 errorMessage');

  // 2) 缺 key：删掉密钥文件，不自动生成新 key
  fs.writeFileSync(fileOf('.creds.key'), keyText, { mode: 0o600 });
  fs.rmSync(fileOf('.creds.key'), { force: true });
  assertWritesRefused('dumate', TRASH);
  assert.ok(!fs.existsSync(fileOf('.creds.key')), '缺 key 时不生成新 key');

  // 3) 坏信封：恢复 key 后篡改密文（GCM 校验不通过）
  fs.writeFileSync(fileOf('.creds.key'), keyText, { mode: 0o600 });
  const env = rawJson('web-accounts-trash.json');
  env.data = Buffer.from('tampered-ciphertext').toString('base64');
  fs.writeFileSync(file, JSON.stringify(env));
  assertWritesRefused('dumate', TRASH);

  // 4) 坏 JSON
  fs.writeFileSync(file, '{broken json');
  assertWritesRefused('dumate', TRASH);
});

test('migrateAll 覆盖 10 个文件（5 账号 + 5 回收站）：明文回收站迁移后变信封，再跑幂等跳过', () => {
  reset();
  assert.strictEqual(creds.ACCOUNT_FILES.length, 5, 'ACCOUNT_FILES 仍只含五个账号文件');
  assert.strictEqual(creds.TRASH_FILES.length, 5, 'TRASH_FILES 含五个回收站文件');
  assert.strictEqual(creds.CRED_FILES.length, 10, 'CRED_FILES = 账号 5 + 回收站 5');
  assert.deepStrictEqual(creds.TRASH_FILES.map((s) => s.file).sort(), TRASH_FILES.slice().sort());
  for (const spec of creds.CRED_FILES) {
    assert.ok(spec.shape === 'accounts' || spec.shape === 'array', `${spec.file} 带形状标记`);
  }

  for (const f of ACCOUNT_FILES) {
    fs.writeFileSync(fileOf(f), JSON.stringify({ accounts: [{ id: 1, uid: 'u', accessToken: 'at', refreshToken: 'rt' }] }));
  }
  for (const f of TRASH_FILES) {
    fs.writeFileSync(fileOf(f), JSON.stringify([{
      key: '9', id: 9, name: '旧明文', deletedAt: Date.now(), expiresAt: Date.now() + DAY,
      account: { id: 9, accessToken: 'at-9', refreshToken: 'rt-9' },
    }]));
  }
  const results = creds.migrateAll(TMP);
  assert.strictEqual(results.length, 10, '覆盖 10 个文件');
  assert.ok(results.every((r) => r.ok && r.migrated), '全部迁移成功');
  for (const f of [...ACCOUNT_FILES, ...TRASH_FILES]) {
    assert.strictEqual(rawJson(f).enc, 'v1', `${f} 变信封`);
  }
  const dec = creds.readJSON(fileOf('qoder-accounts-trash.json'));
  assert.ok(Array.isArray(dec.data) && dec.data.length === 1, '回收站解密后仍是条目数组');
  assert.strictEqual(dec.data[0].account.refreshToken, 'rt-9', '凭据原样保留');

  const again = creds.migrateAll(TMP);
  assert.ok(again.every((r) => r.ok && r.skipped && r.reason === 'already-encrypted'), '再跑幂等跳过');
});

test('/creds/status 报出明文回收站待迁移 → /creds/migrate 后 pendingMigration 清空且回收站行 encrypted/count 正确', async () => {
  reset();
  fs.writeFileSync(fileOf('qoder-accounts-trash.json'), JSON.stringify([
    { key: '1', id: 1, name: '一', deletedAt: Date.now(), expiresAt: Date.now() + DAY, account: { id: 1 } },
    { key: '2', id: 2, name: '二', deletedAt: Date.now(), expiresAt: Date.now() + DAY, account: { id: 2 } },
  ]));
  const mod = require('../../src/admin/routes/creds');
  const status = mod.routes.find((r) => r.method === 'GET' && r.path === '/status');
  const migrate = mod.routes.find((r) => r.method === 'POST' && r.path === '/migrate');

  const s1 = fakeRes();
  await status.handler({ res: s1 });
  assert.strictEqual(s1.out.status, 200);
  assert.strictEqual(s1.out.body.files.length, 10, '状态列出 10 个凭据文件');
  assert.ok(s1.out.body.pendingMigration.includes('qoder-accounts-trash.json'), '明文回收站进待迁移');
  const row1 = s1.out.body.files.find((f) => f.file === 'qoder-accounts-trash.json');
  assert.strictEqual(row1.exists, true);
  assert.strictEqual(row1.encrypted, false);
  assert.strictEqual(row1.count, 2, '明文回收站条目数');

  const m = fakeRes();
  await migrate.handler({ res: m, user: { username: 't', role: 'admin' } });
  assert.strictEqual(m.out.status, 200, JSON.stringify(m.out.body));
  assert.deepStrictEqual(m.out.body.migrated, ['qoder-accounts-trash.json']);
  assert.strictEqual(rawJson('qoder-accounts-trash.json').enc, 'v1');

  const s2 = fakeRes();
  await status.handler({ res: s2 });
  assert.deepStrictEqual(s2.out.body.pendingMigration, [], '迁移后无待迁移');
  const row2 = s2.out.body.files.find((f) => f.file === 'qoder-accounts-trash.json');
  assert.strictEqual(row2.encrypted, true, '回收站行 encrypted:true');
  assert.strictEqual(row2.count, 2, '解密后条目数正确');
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
