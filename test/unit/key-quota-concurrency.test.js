// test/unit/key-quota-concurrency.test.js - key-quota 跨进程落盘不丢计数（P8-B）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p8-quota-'));
const CHILD = path.join(TMP, 'child.js');
fs.writeFileSync(CHILD, `
const q = require(${JSON.stringify(path.join(ROOT, 'src', 'key-quota'))});
const n = Number(process.env.P8_N || 10);
const tokens = Number(process.env.P8_TOKENS || 5);
const doubleFlush = process.env.P8_DOUBLE === '1';
for (let i = 0; i < n; i++) q.check(1, { requests: 100 });
if (tokens > 0) q.addTokens(1, tokens);
if (typeof q.flushNow !== 'function') {
  console.error('flushNow missing');
  process.exit(3);
}
q.flushNow();
if (doubleFlush) q.flushNow();
`);

function runChild(env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CHILD], {
      env: Object.assign({}, process.env, {
        DUMATE_ADMIN_DATA: TMP,
        DUMATE_KEY_QUOTA: '1',
      }, env || {}),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ code, err }));
  });
}

function readDisk() {
  return JSON.parse(fs.readFileSync(path.join(TMP, 'key-quota.json'), 'utf8'));
}

test('两个进程并发写入：落盘是两边增量之和（旧实现后写者覆盖先写者）', async () => {
  const [a, b] = await Promise.all([
    runChild({ P8_N: '10', P8_TOKENS: '5' }),
    runChild({ P8_N: '10', P8_TOKENS: '5' }),
  ]);
  assert.strictEqual(a.code, 0, 'child A 失败: ' + a.err);
  assert.strictEqual(b.code, 0, 'child B 失败: ' + b.err);
  const j = readDisk();
  const day = Object.keys(j.buckets || {})[0];
  assert.ok(day, '应有当日桶：' + JSON.stringify(j));
  assert.deepStrictEqual(j.buckets['1'], { requests: 20, tokens: 10 },
    '两进程各 10 次 check + 5 tokens 应合计 20/10，实际 ' + JSON.stringify(j.buckets['1']));
});

test('重复 flushNow 不重复累加；无增量时是幂等 no-op', async () => {
  const before = readDisk().buckets['1'];
  const r = await runChild({ P8_N: '3', P8_TOKENS: '2', P8_DOUBLE: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const after = readDisk().buckets['1'];
  assert.deepStrictEqual(after, {
    requests: before.requests + 3,
    tokens: before.tokens + 2,
  }, 'double flush 不能翻倍计数');
});

test('跨天：旧日桶丢弃，只写当日增量（不把昨日 99 带进来）', async () => {
  fs.writeFileSync(path.join(TMP, 'key-quota.json'), JSON.stringify({
    day: '2000-01-01',
    buckets: { 1: { requests: 99, tokens: 99 } },
  }), 'utf8');
  const r = await runChild({ P8_N: '1', P8_TOKENS: '0' });
  assert.strictEqual(r.code, 0, r.err);
  const j = readDisk();
  assert.notStrictEqual(j.day, '2000-01-01');
  assert.deepStrictEqual(j.buckets['1'], { requests: 1, tokens: 0 },
    '跨天应重置为今日桶 + 本次增量');
});
