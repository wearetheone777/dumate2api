// test/unit/expiring-update-isolation.test.js - 临期快照 update 缓存隔离与跨进程 RMW（P13-3）
//
// 缺陷（src/expiring.js update）：
//   1. loadSnap() 返回模块级 cache.data 同一对象引用，update() 原地修改后才写盘；
//      writeFileSync/rename 失败时 update 返回 false，但缓存已被改脏——同进程
//      accountIds()/info()/view() 会读到从未落盘的临期条目（FEFO 按假数据选号）。
//   2. 读盘→改→写固定名 .tmp→rename 全程无 filelock：两个进程同时刷新不同
//      通道时后写者用旧快照整份覆盖先写者，跨通道丢更新。
//
// 本测试离线：① 写盘失败不污染缓存；② 两子进程并发更新不同通道都保留；
// ③ 成功后缓存与磁盘一致、无残留 tmp。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const ROOT = path.resolve(__dirname, '../..');

const TMP = tmpDir('p13-expiring-1');
process.env.DUMATE_ADMIN_DATA = TMP;
const expiring = require(path.join(ROOT, 'src/expiring'));

const NOW = Date.now();
const DAY = 86400000;

test('expiring.update：写盘失败不得污染进程内缓存（读视图必须与磁盘一致）', () => {
  const ok = expiring.update('dumate', [{ accountId: 'a1', nearest: NOW + DAY }], { now: NOW });
  assert.strictEqual(ok, true, '首写应成功');
  const before = expiring.accountIds('dumate', NOW);
  assert.ok(before && before.has('a1'), '落盘条目应可读');

  const orig = fs.writeFileSync;
  fs.writeFileSync = function (p, ...rest) {
    if (String(p).endsWith('.tmp')) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
    return orig.call(fs, p, ...rest);
  };
  let ok2;
  try {
    ok2 = expiring.update('dumate', [{ accountId: 'a2', nearest: NOW + 2 * DAY }], { now: NOW });
  } finally {
    fs.writeFileSync = orig;
  }
  assert.strictEqual(ok2, false, '写盘失败应返回 false');
  const after = expiring.accountIds('dumate', NOW);
  assert.ok(after && after.has('a1'), '磁盘旧条目仍应可见');
  assert.ok(!after.has('a2'), '未落盘的 a2 绝不能出现在读视图（缓存被写失败污染）');
  assert.strictEqual(expiring.info('dumate', NOW).accounts, 1, 'info 计数也必须与磁盘一致');
  const onDisk = JSON.parse(fs.readFileSync(expiring.filePath(), 'utf8'));
  assert.deepStrictEqual(Object.keys(onDisk.channels.dumate.accounts), ['a1']);
});

function runChild(env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [env.P13_CHILD], { env: Object.assign({}, process.env, env), stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ code, err }));
  });
}
async function waitFor(file, ms = 3000) {
  for (let i = 0; i < ms / 10; i++) {
    if (fs.existsSync(file)) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test('expiring.update：两进程并发更新不同通道，快照不丢通道', async () => {
  const D = tmpDir('p13-expiring-2');
  const SNAP = path.join(D, 'expiring-snapshot.json');
  const CHILD = path.join(D, 'child.js');
  fs.writeFileSync(CHILD, `
const fs = require('fs');
const expiring = require(${JSON.stringify(path.join(ROOT, 'src/expiring'))});
const go = process.env.P13_GO;
const ready = process.env.P13_READY;
if (ready) fs.writeFileSync(ready, '1');
if (go) while (!fs.existsSync(go)) {}
const realRead = fs.readFileSync;
fs.readFileSync = function (...a) {
  const r = realRead.apply(fs, a);
  const t = Date.now();
  while (Date.now() - t < 150) {}
  return r;
};
const ok = expiring.update(process.env.P13_CHANNEL, [{ accountId: process.env.P13_ACC, nearest: Number(process.env.P13_NEAREST) }], { now: Date.now() });
if (!ok) process.exit(3);
`);
  const GO = path.join(D, 'go');
  const baseEnv = { DUMATE_ADMIN_DATA: D, DUMATE_EXPIRING_SNAPSHOT_FILE: SNAP, P13_CHILD: CHILD, P13_GO: GO };
  const r1 = path.join(D, 'ready1');
  const r2 = path.join(D, 'ready2');
  const p1 = runChild(Object.assign({}, baseEnv, { P13_READY: r1, P13_CHANNEL: 'dumate', P13_ACC: 'a1', P13_NEAREST: String(NOW + DAY) }));
  const p2 = runChild(Object.assign({}, baseEnv, { P13_READY: r2, P13_CHANNEL: 'traework', P13_ACC: 't1', P13_NEAREST: String(NOW + 2 * DAY) }));
  assert.ok(await waitFor(r1) && await waitFor(r2), '两子进程应就绪');
  fs.writeFileSync(GO, '1');
  const [e1, e2] = await Promise.all([p1, p2]);
  assert.strictEqual(e1.code, 0, 'dumate 子进程失败：' + e1.err);
  assert.strictEqual(e2.code, 0, 'traework 子进程失败：' + e2.err);
  const snap = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  assert.ok(snap.channels.dumate && snap.channels.dumate.accounts.a1, 'dumate 通道更新丢失：' + JSON.stringify(snap));
  assert.ok(snap.channels.traework && snap.channels.traework.accounts.t1, 'traework 通道更新丢失：' + JSON.stringify(snap));
  const leftovers = fs.readdirSync(D).filter((n) => n.endsWith('.tmp'));
  assert.deepStrictEqual(leftovers, [], '不应残留 tmp 文件');
});

test('expiring.update：成功后缓存与磁盘一致（真实 stat）', () => {
  const D = tmpDir('p13-expiring-3');
  process.env.DUMATE_ADMIN_DATA = D;
  const old = process.env.DUMATE_EXPIRING_SNAPSHOT_FILE;
  process.env.DUMATE_EXPIRING_SNAPSHOT_FILE = path.join(D, 'snap.json');
  try {
    const ok = expiring.update('qwenwork', [{ accountId: 'q9', nearest: NOW + DAY }], { now: NOW });
    assert.strictEqual(ok, true);
    const info = expiring.info('qwenwork', NOW);
    assert.strictEqual(info.at, NOW);
    assert.strictEqual(info.accounts, 1);
    const ids = expiring.accountIds('qwenwork', NOW);
    assert.ok(ids && ids.has('q9'));
    const disk = JSON.parse(fs.readFileSync(process.env.DUMATE_EXPIRING_SNAPSHOT_FILE, 'utf8'));
    assert.strictEqual(disk.channels.qwenwork.at, NOW);
    const leftovers = fs.readdirSync(D).filter((n) => n.endsWith('.tmp'));
    assert.deepStrictEqual(leftovers, []);
  } finally {
    if (old == null) delete process.env.DUMATE_EXPIRING_SNAPSHOT_FILE; else process.env.DUMATE_EXPIRING_SNAPSHOT_FILE = old;
  }
});
