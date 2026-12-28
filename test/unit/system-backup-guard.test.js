// test/unit/system-backup-guard.test.js - /system/backup 安全口径（审计 2026-12-28）
//
// 锁住 admin-verified #82：改 POST、admin-only、输出默认脱敏、includeSecrets 才给明文。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('system-backup-guard');
process.env.DUMATE_ADMIN_DATA = TMP;
// 准备一份含明文的 keys.json 与含口令哈希的 admin-users.json
fs.writeFileSync(path.join(TMP, 'keys.json'), JSON.stringify({ keys: [{ id: 1, name: 'k', hash: 'abc', plain: 'SECRET-PLAIN' }] }));
fs.writeFileSync(path.join(TMP, 'admin-users.json'), JSON.stringify({ admin: { username: 'admin', role: 'admin', hash: 'scrypt$1$x$y' } }));

const { routes } = require('../../src/admin/routes/system');
const route = routes.find((r) => r.path === '/backup');

function run(body, user) {
  let status = 0;
  let out = '';
  const res = { writeHead(s) { status = s; }, setHeader() {}, end(s) { out += (s || ''); } };
  return Promise.resolve(route.handler({ res, body, user })).then(() => ({
    status, text: out, json: out ? JSON.parse(out) : null,
  }));
}

test('/system/backup 是 POST', () => {
  assert.strictEqual(route.method, 'POST');
});

test('viewer 调用被拒（403 admin_only）', async () => {
  const r = await run({}, { username: 'v', role: 'viewer' });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.json.error, 'admin_only');
});

test('默认脱敏：明文 key 与口令哈希被替换为占位符', async () => {
  const r = await run({}, { username: 'admin', role: 'admin' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.redacted, true);
  assert.strictEqual(r.json.config['keys.json'].keys[0].plain, '(已脱敏)');
  assert.strictEqual(r.json.config['admin-users.json'].admin.hash, '(已脱敏)');
  // sha256 校验哈希（非 plain）保留
  assert.strictEqual(r.json.config['keys.json'].keys[0].hash, 'abc');
});

test('includeSecrets=true 才返回明文（迁移备份用）', async () => {
  const r = await run({ includeSecrets: true }, { username: 'admin', role: 'admin' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.redacted, false);
  assert.strictEqual(r.json.config['keys.json'].keys[0].plain, 'SECRET-PLAIN');
  assert.strictEqual(r.json.config['admin-users.json'].admin.hash, 'scrypt$1$x$y');
});
