// test/unit/p25-usage-merged.test.js - 额度视图的跨进程合并读数（P25 条目②）
//
// 事实：key-quota 的内存桶是**每进程一份**。9080 与 9084 各跑一份，\`/v1/usage\`
// 原先只读本进程内存（evaluate 缺省 todayOf），于是没跑过流量的那个端口报 0——
// 同一把 key、同一时刻，两个端口给出两个数。
//
// 修法（优先复用已有落盘文件，不新造存储）：key-quota.json 早在 P8-B 就是
// 「锁内增量合并」的跨进程账本，新增 readTodayMerged = 磁盘当日桶 + 本进程 pending，
// 再与 todayOf 逐维取 max 兜底（文件被运行期删掉时不倒退）。
//
// 本测试锁四件事：
//   A. 另一进程落盘后，合并读数看得见（跨进程正确）；
//   B. 两个断言互为反证：todayOf 仍是 0 —— 原口径偏低的原因被钉住；
//   C. 本进程未落盘的 pending 也算进合并读数（不丢计数）；
//   D. 单进程下 evaluate 用合并读数与用内存读数 **逐字相同**（落盘前/后各一次）。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p25-merged-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.DUMATE_ADMIN_DATA = DATA;
delete process.env.DUMATE_KEY_QUOTA;

const quota = require('../../src/key-quota');

const KEY_CP = 7;       // 跨进程用
const KEY_LOCAL = 100;  // 单进程不变用
const KEY_DELETED = 200; // 文件被删兜底用

function cleanEnv(extra) {
  const env = Object.assign({}, process.env, extra);
  for (const k of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) delete env[k];
  return env;
}

function childConsume(keyId, n, tokens) {
  const script = [
    `const q = require(${JSON.stringify(path.resolve(__dirname, '../../src/key-quota'))});`,
    `for (let i = 0; i < ${n}; i++) q.check(${keyId}, { requests: 1000 });`,
    `q.addTokens(${keyId}, ${tokens});`,
    'q.flushNow();',
  ].join('\n');
  const r = spawnSync(process.execPath, ['-e', script], { env: cleanEnv({ DUMATE_ADMIN_DATA: DATA }), encoding: 'utf8' });
  assert.strictEqual(r.status, 0, '子进程应成功：' + (r.stderr || ''));
}

test('另一进程写桶后合并读数看得见；本进程内存桶仍是空的（偏低的原因）', () => {
  childConsume(KEY_CP, 2, 30);
  assert.deepStrictEqual(quota.readTodayFromDisk(KEY_CP), { requests: 2, tokens: 30 }, '磁盘应已有子进程的计数');
  assert.strictEqual(typeof quota.readTodayMerged, 'function', '必须导出 readTodayMerged（复用 key-quota.json）');
  assert.deepStrictEqual(quota.readTodayMerged(KEY_CP), { requests: 2, tokens: 30 },
    '本进程内存空，合并读数必须看得见另一进程的落盘计数');
  assert.deepStrictEqual(quota.todayOf(KEY_CP), { requests: 0, tokens: 0 },
    '反证：本进程内存桶确实是空的——这就是 9084 报偏低的原因');
});

test('本进程未落盘的 pending 也进合并读数（不丢计数）', () => {
  quota.check(KEY_CP, { requests: 1000 });
  assert.strictEqual(quota.readTodayMerged(KEY_CP).requests, 3, '磁盘 2 + 本进程 pending 1 = 3');
  assert.strictEqual(quota.todayOf(KEY_CP).requests, 1, '本进程内存只记自己那一发');
});

test('单进程不变：evaluate 用合并读数与用内存读数逐字相同（落盘前/后）', () => {
  quota.check(KEY_LOCAL, { requests: 10 });
  quota.check(KEY_LOCAL, { requests: 10 });
  const before = quota.evaluate(KEY_LOCAL, { requests: 10 }, { used: quota.todayOf(KEY_LOCAL) });
  const beforeMerged = quota.evaluate(KEY_LOCAL, { requests: 10 }, { used: quota.readTodayMerged(KEY_LOCAL) });
  assert.strictEqual(JSON.stringify(beforeMerged), JSON.stringify(before), '落盘前必须逐字相同');
  quota.flushNow();
  const after = quota.evaluate(KEY_LOCAL, { requests: 10 }, { used: quota.todayOf(KEY_LOCAL) });
  const afterMerged = quota.evaluate(KEY_LOCAL, { requests: 10 }, { used: quota.readTodayMerged(KEY_LOCAL) });
  assert.strictEqual(JSON.stringify(afterMerged), JSON.stringify(after), '落盘后必须逐字相同');
  assert.strictEqual(after.requests.used, 2);
  assert.strictEqual(after.requests.remaining, 8);
});

test('key-quota.json 被运行期删掉也不倒退（逐维 max 兜底）', () => {
  quota.check(KEY_DELETED, { requests: 10 });
  quota.check(KEY_DELETED, { requests: 10 });
  quota.flushNow();
  fs.rmSync(path.join(DATA, 'key-quota.json'), { force: true });
  assert.deepStrictEqual(quota.readTodayFromDisk(KEY_DELETED), { requests: 0, tokens: 0 }, '前提取证：磁盘读数确实归零');
  const merged = quota.readTodayMerged(KEY_DELETED);
  assert.deepStrictEqual(merged, quota.todayOf(KEY_DELETED), '合并读数不得低于内存真值');
  assert.strictEqual(merged.requests, 2);
});
