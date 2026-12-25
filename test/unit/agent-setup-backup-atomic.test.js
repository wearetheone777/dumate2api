'use strict';
// test/unit/agent-setup-backup-atomic.test.js - 备份落盘的原子性（P14-1）
//
// 锁一条不变量：**目录里永远不会出现「名字合法、内容半截」的备份**。
// restore() 的回退源就是 index.json 第一条指向的文件；半截备份被索引指到，
// 回退会把残缺内容写回用户的 ~/.claude/settings.json —— 比没有备份更坏。
//
// 做法：mock fs.writeFileSync / fs.renameSync 模拟「写一半就崩」，断言
//   1) 崩溃后目录里没有新增的非 tmp 文件；
//   2) 旧备份仍可 restore，内容逐字节是崩溃前的那份；
//   3) 别的进程（死 pid）留下的 tmp 下次被清掉，自己进程的 tmp 不动。
const { test, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir } = require('../helpers/tmpdir');
const setup = require('../../src/agent-setup');

// 一个不可能存在的 pid：Linux pid_max 默认 4194304，取值顶到它之上即 ESRCH
const DEAD_PID = 4194304;

function fixture() {
  const root = tmpDir('agent-setup-atomic');
  const cfg = path.join(root, 'fake-settings.json');
  fs.writeFileSync(cfg, '{"old":1}');
  const first = setup.backupConfig('claude-code', cfg, root);
  assert.ok(first && first.file, '基线：第一次备份必须成功');
  return { root, cfg, first, dir: path.join(root, 'claude-code') };
}

const isBackupWrite = (file, dir) => String(file).startsWith(dir + path.sep);

test('写入中途失败：不留半截备份文件，旧备份仍可还原', () => {
  const { root, cfg, first, dir } = fixture();
  const orig = fs.writeFileSync;
  const spy = mock.method(fs, 'writeFileSync', (file, data, enc) => {
    if (!isBackupWrite(file, dir)) return orig(file, data, enc);
    orig(file, String(data).slice(0, 3), enc); // 先落半截，再崩
    const err = new Error('EIO: simulated partial write');
    err.code = 'EIO';
    throw err;
  });
  try {
    assert.throws(() => setup.backupConfig('claude-code', cfg, root), /EIO/,
      '写盘失败必须向上抛（apply 要能如实报错）');
  } finally {
    spy.mock.restore();
  }

  const files = fs.readdirSync(dir).sort();
  assert.deepStrictEqual(files, [path.basename(first.file)],
    '崩溃后目录里只应剩第一份完整备份：半截文件与半截 tmp 都不许留');

  const latest = setup.latestBackup('claude-code', root);
  assert.strictEqual(latest.file, first.file, '索引仍指向崩溃前的旧备份');
  assert.strictEqual(fs.readFileSync(latest.file, 'utf8'), '{"old":1}', '旧备份内容逐字节完好');

  // 还原路径必须仍然可用（回退正是读 latestBackup 指向的文件）
  const written = [];
  const rr = setup.restore({
    client: 'claude-code', root,
    io: { exists: () => true, read: () => '{}', write: (f, c) => written.push(c) },
  });
  assert.strictEqual(rr.ok, true, '崩溃后 restore 仍必须可用');
  assert.strictEqual(written[written.length - 1], '{"old":1}', '回退写出的是完好备份');
});

test('rename 阶段失败：tmp 被清掉，不留下第二份备份', () => {
  const { root, cfg, first, dir } = fixture();
  const orig = fs.renameSync;
  const spy = mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).includes(path.sep + 'claude-code' + path.sep)) {
      const err = new Error('EPERM: simulated rename failure');
      err.code = 'EPERM';
      throw err;
    }
    return orig(from, to);
  });
  try {
    assert.throws(() => setup.backupConfig('claude-code', cfg, root), /EPERM/);
  } finally {
    spy.mock.restore();
  }
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), [path.basename(first.file)],
    'rename 失败后 tmp 必须被清掉，目录里只剩旧备份');
});

test('清理别的进程留下的半截 tmp，不动自己进程的 tmp', () => {
  const { root, cfg, dir } = fixture();
  const dead = path.join(dir, '2000-01-01T00-00-00-000Z-fake-settings.json.' + DEAD_PID + '.tmp');
  const mine = path.join(dir, '2000-01-01T00-00-00-000Z-fake-settings.json.' + process.pid + '.tmp');
  fs.writeFileSync(dead, '{"half');
  fs.writeFileSync(mine, '{"half');

  fs.writeFileSync(cfg, '{"old":2}');
  const next = setup.backupConfig('claude-code', cfg, root);
  assert.ok(next && next.file, '清理残留 tmp 不影响本次备份');

  assert.ok(!fs.existsSync(dead), '死进程残留的 tmp 必须被清掉（否则崩溃残留无界增长）');
  assert.ok(fs.existsSync(mine), '自己进程的 tmp 不该被清掉（可能在写）');
  fs.unlinkSync(mine);
});

test('正常路径：备份内容等于源文件，entry.size 等于最终文件大小', () => {
  const { root, cfg } = fixture();
  fs.writeFileSync(cfg, '{"old":3,"pad":"' + 'x'.repeat(2000) + '"}');
  const entry = setup.backupConfig('claude-code', cfg, root);
  assert.strictEqual(fs.readFileSync(entry.file, 'utf8'), fs.readFileSync(cfg, 'utf8'));
  assert.strictEqual(entry.size, fs.statSync(entry.file).size, 'size 必须来自最终文件（rename 之后）');
});
