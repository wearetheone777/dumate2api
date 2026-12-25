// test/unit/expiring-atomic-write.test.js - expiring 快照原子写 EPERM 重试（P12-B）
//
// 缺陷：src/expiring.js update() 声明「读写都走 tmp+rename 原子替换（与 store.js
// 同纪律）」，但实际用裸 fs.renameSync，缺 filelock.renameAtomic 的
// EPERM/EBUSY/EACCES 退避重试。Windows 上杀软短暂持有句柄会让 renameSync 随机
// 抛 EPERM，update 的 catch 吞掉返回 false，快照写盘失败且不重试，FEFO 静默
// 退回普通轮询。修复：tmp→target 替换改用 filelock.renameAtomic。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const ROOT = path.resolve(__dirname, '../..');
const expiring = require(path.join(ROOT, 'src/expiring'));

const TMP = tmpDir('p12b-exp');
const SNAP = path.join(TMP, 'expiring-snapshot.json');
process.env.DUMATE_EXPIRING_SNAPSHOT_FILE = SNAP;

test('update 经 renameAtomic：瞬时 EPERM 重试后成功写盘（旧实现裸 renameSync 直接失败）', () => {
  if (fs.existsSync(SNAP)) fs.unlinkSync(SNAP);
  const realRename = fs.renameSync;
  let calls = 0;
  fs.renameSync = function (...a) {
    calls++;
    if (calls === 1) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
    return realRename.apply(fs, a);
  };
  try {
    const ok = expiring.update('dumate', [{ accountId: 1, nearest: Date.now() + 86400000 }]);
    assert.strictEqual(ok, true, '应经重试后成功写盘（旧实现裸 renameSync 首次 EPERM 即返回 false）');
    assert.ok(fs.existsSync(SNAP), '快照应已落盘');
    const snap = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
    assert.ok(snap.channels.dumate, '通道条目应写入');
    assert.ok(calls >= 2, '应至少重试一次（calls=' + calls + '）');
  } finally {
    fs.renameSync = realRename;
  }
});

test('update 正常路径：无 EPERM 时一次 rename 成功', () => {
  if (fs.existsSync(SNAP)) fs.unlinkSync(SNAP);
  const ok = expiring.update('dumate', [{ accountId: 2, nearest: Date.now() + 86400000 }]);
  assert.strictEqual(ok, true);
  const snap = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  assert.ok(snap.channels.dumate.accounts['2'], '账号 2 应写入快照');
});
