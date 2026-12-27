'use strict';
// test/unit/expiring-snapshot-cache.test.js - 临期快照的读取缓存（P14-3）
//
// 锁两条不变量：
//   1. **换 inode 就是换快照**：写方是 tmp+rename，缓存键只认 (mtime, size) 时，
//      「同大小 + mtime 被对齐」的新快照会一直读到旧值（备份还原、cp -p、镜像层
//      都会造成这种同大小同 mtime 的替换）。旧快照的 at 还在 TTL 内，FEFO 就会
//      把流量导向早已不临期的账号。
//   2. **外部改写必须可见**：网关进程不调用 update() 也要能看到管理端/别的进程
//      落盘的新内容。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir } = require('../helpers/tmpdir');

const dir = tmpDir('expiring-cache');
const FILE = path.join(dir, 'expiring-snapshot.json');
process.env.DUMATE_EXPIRING_SNAPSHOT_FILE = FILE;

// 必须在设好 env 之后再 require：模块读 env 是在调用时，但保持顺序更稳
const expiring = require('../../src/expiring');

// 同字节长度的两份快照（账户 id 与 nearest 都是定宽，长度必然相等）
const A = '{"channels":{"dumate":{"at":1000,"accounts":{"1":2000}}}}';
const B = '{"channels":{"dumate":{"at":1000,"accounts":{"2":3000}}}}';
const NOW = 1000; // 快照 at 与读取时刻对齐：TTL / 临期窗口都按 now 判定
const FIXED_SEC = 1700000000; // 固定 mtime：让「同毫秒」这个前提确定成立

function writeSnapshot(text) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(FILE, text, 'utf8');
  fs.utimesSync(FILE, FIXED_SEC, FIXED_SEC);
}

test('同大小 + 同 mtime、但换了 inode：必须返回新快照，不许命中旧缓存', () => {
  assert.strictEqual(Buffer.byteLength(A), Buffer.byteLength(B), '前提：两份快照同字节长度');
  writeSnapshot(A);
  const first = expiring.accountIds('dumate', NOW);
  assert.deepStrictEqual([...first], ['1'], '基线：读到 A');

  // 写方口径：tmp + rename（新 inode），且 mtime 被对齐到同一时刻
  const tmp = FILE + '.writer.tmp';
  fs.writeFileSync(tmp, B, 'utf8');
  fs.utimesSync(tmp, FIXED_SEC, FIXED_SEC);
  fs.renameSync(tmp, FILE);
  const st = fs.statSync(FILE);
  assert.strictEqual(st.size, Buffer.byteLength(A), '前提：替换后大小一致');
  assert.strictEqual(Math.floor(st.mtimeMs), FIXED_SEC * 1000, '前提：替换后 mtime 一致');

  const second = expiring.accountIds('dumate', NOW);
  assert.deepStrictEqual([...second], ['2'], '必须看到 B（旧实现在这里返回 A：撞键）');
});

test('外部改写（mtime 自然推进）：不调 update() 也必须可见', () => {
  writeSnapshot(A);
  assert.deepStrictEqual([...expiring.accountIds('dumate', NOW)], ['1']);
  fs.writeFileSync(FILE, B, 'utf8'); // 原地重写，mtime 自然变化
  assert.deepStrictEqual([...expiring.accountIds('dumate', NOW)], ['2']);
});

test('文件被删后再重建：不许返回删除前的旧快照', () => {
  writeSnapshot(A);
  assert.deepStrictEqual([...expiring.accountIds('dumate', NOW)], ['1']);
  fs.unlinkSync(FILE);
  assert.strictEqual(expiring.accountIds('dumate', NOW), null, '文件没了就是没有快照');
  writeSnapshot(B);
  assert.deepStrictEqual([...expiring.accountIds('dumate', NOW)], ['2'], '重建后读到新内容');
});

test('update() 落盘后，读路径与磁盘内容一致（缓存不吃自己写的幻影）', () => {
  fs.mkdirSync(dir, { recursive: true });
  try { fs.unlinkSync(FILE); } catch (e) { /* 首次 */ }
  const ok = expiring.update('dumate', [{ accountId: 9, nearest: NOW + 3 * 86400000 }], { now: NOW });
  assert.strictEqual(ok, true);
  const onDisk = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert.deepStrictEqual(Object.keys(onDisk.channels.dumate.accounts), ['9']);
  assert.deepStrictEqual([...expiring.accountIds('dumate', NOW)], ['9']);
  assert.strictEqual(expiring.info('dumate', NOW).accounts, 1);
});
