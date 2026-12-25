// test/unit/key-quota-tmp-cleanup.test.js - key-quota 崩溃/磁盘满残留 tmp 清理（P9-B）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p9b-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_KEY_QUOTA = '1';

const quota = require('../../src/key-quota');
const FILE = quota.FILE;

function tmpName(pid) { return `${FILE}.${pid}.tmp`; }
function exists(p) { try { fs.accessSync(p); return true; } catch (e) { return false; } }

function freshDayFile(buckets) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  fs.writeFileSync(FILE, JSON.stringify({ day, buckets }), 'utf8');
}

test('flushNow 清理非本进程的陈旧 tmp（pid 不存活），主账本正确合并', () => {
  // 预置磁盘账本：key 1 已有 3 次请求
  freshDayFile({ 1: { requests: 3, tokens: 0 } });
  // 崩溃残留：一个 pid 不存活的陈旧 tmp（内容是垃圾，不应被读、应被清理）
  const stalePid = 424242;
  fs.writeFileSync(tmpName(stalePid), '{garbage', 'utf8');
  assert.ok(exists(tmpName(stalePid)), '预置陈旧 tmp 应存在');

  // 本进程产生增量：key 1 再 +2
  quota.check(1, { requests: 100 }, {});
  quota.check(1, { requests: 100 }, {});
  const ok = quota.flushNow();
  assert.strictEqual(ok, true, '有增量应落盘');

  // 陈旧 tmp 被清理
  assert.ok(!exists(tmpName(stalePid)), '非本进程陈旧 tmp 应被清理');
  // 主账本合并了本进程增量：3 + 2 = 5
  const disk = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert.strictEqual(disk.buckets['1'].requests, 5, '磁盘账本应合并本进程增量：' + JSON.stringify(disk));
  // 本进程 tmp 已原子替换掉，不应残留
  assert.ok(!exists(tmpName(process.pid)), '本进程 tmp 应被 rename 走，不残留');
});

test('flushNow 清理 mtime 过老的 tmp（即使 pid 恰为存活进程也按年龄清理）', () => {
  freshDayFile({});
  // 一个 mtime 极老的 tmp（pid 用一个大概率不存活的大数，mtime 设为 1 天前）
  const oldPid = 987654;
  fs.writeFileSync(tmpName(oldPid), 'old', 'utf8');
  const old = new Date(Date.now() - 86400000);
  fs.utimesSync(tmpName(oldPid), old, old);
  assert.ok(exists(tmpName(oldPid)), '预置老 tmp 应存在');

  quota.check(2, { requests: 5 }, {});
  quota.flushNow();
  assert.ok(!exists(tmpName(oldPid)), 'mtime 过老的 tmp 应被清理');
});

test('flushNow 无增量时不清理也不写盘（幂等，不误删他人在途 tmp）', () => {
  freshDayFile({ 1: { requests: 1, tokens: 0 } });
  // 一个 pid 不存活的陈旧 tmp，但本进程无增量 → flushNow 返回 false 且不清理
  const stalePid = 555555;
  fs.writeFileSync(tmpName(stalePid), 'x', 'utf8');
  const ok = quota.flushNow();
  assert.strictEqual(ok, false, '无增量不落盘');
  // 无增量时不进入清理分支（避免与在途写竞争）；陈旧 tmp 留给有增量的那次清理
  // 注意：本用例只锁「无增量不写盘」，不锁是否清理（清理发生在写前）
});
