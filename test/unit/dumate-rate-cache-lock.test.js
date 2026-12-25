// test/unit/dumate-rate-cache-lock.test.js - 速率缓存跨进程 RMW 加锁（P12-A）
//
// 缺陷：src/dumate-billing.js saveRateEntry 做「读盘 → 改 → 写 tmp → renameSync
// 替换」的读-改-写，未加 filelock，且用固定 tmp 名。9080/9084 两个网关进程
// 并发写同一速率缓存时后写者整份覆盖先写者，跨进程丢更新（P8-B 在 key-quota
// 已修、此处遗漏的同一类）。修复：整段包 filelock.withLock，tmp 用 pid 唯一名，
// renameSync → filelock.renameAtomic，写前清理陈旧 tmp。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const ROOT = path.resolve(__dirname, '../..');
const modelmap = require(path.join(ROOT, 'src/modelmap'));

const TMP = tmpDir('p12a-rate');
const RATE_FILE = path.join(TMP, 'dumate-rate-cache.json');
const CHILD = path.join(TMP, 'child.js');
fs.writeFileSync(CHILD, `
const fs = require('fs');
const billing = require(${JSON.stringify(path.join(ROOT, 'src/dumate-billing'))});
const go = process.env.P12A_GO;
const ready = process.env.P12A_READY;
if (ready) fs.writeFileSync(ready, '1');
if (go) while (!fs.existsSync(go)) {}
const realRead = fs.readFileSync;
fs.readFileSync = function (...a) { const r = realRead.apply(fs, a); const t = Date.now(); while (Date.now() - t < 150) {} return r; };
billing.saveRateEntry(process.env.P12A_MODEL, { measuredAt: Date.now(), billed: 1.5, tokens: 't' });
`);

function runChild(env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CHILD], {
      env: Object.assign({}, process.env, {
        DUMATE_DUMATE_RATE_FILE: RATE_FILE,
        DUMATE_ADMIN_DATA: TMP,
      }, env || {}),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ code, err }));
  });
}

function readCache() {
  return JSON.parse(fs.readFileSync(RATE_FILE, 'utf8'));
}

async function waitFor(file, ms = 2000) {
  for (let i = 0; i < ms / 10; i++) {
    if (fs.existsSync(file)) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test('两个进程并发 saveRateEntry 不同模型：落盘两条目都在（旧实现后写者覆盖丢一个）', async () => {
  const go = path.join(TMP, 'go');
  const readyA = path.join(TMP, 'ready-a');
  const readyB = path.join(TMP, 'ready-b');
  for (const f of [go, readyA, readyB]) { try { fs.unlinkSync(f); } catch (e) {} }
  const aP = runChild({ P12A_MODEL: 'model-text', P12A_GO: go, P12A_READY: readyA });
  const bP = runChild({ P12A_MODEL: 'glm-53', P12A_GO: go, P12A_READY: readyB });
  assert.ok(await waitFor(readyA) && await waitFor(readyB), '两子进程应就绪');
  fs.writeFileSync(go, 'go'); // 两进程都到屏障后再同时放行
  const [a, b] = await Promise.all([aP, bP]);
  assert.strictEqual(a.code, 0, 'child A 失败: ' + a.err);
  assert.strictEqual(b.code, 0, 'child B 失败: ' + b.err);
  const cache = readCache();
  const kA = modelmap.backendOf('model-text');
  const kB = modelmap.backendOf('glm-53');
  assert.ok(cache[kA], '应保留 model-text 的条目（key=' + kA + '），实际 ' + JSON.stringify(cache));
  assert.ok(cache[kB], '应保留 glm-53 的条目（key=' + kB + '），实际 ' + JSON.stringify(cache));
});

test('陈旧 tmp（非本进程、pid 不存活）在写前被清理', async () => {
  fs.writeFileSync(RATE_FILE, JSON.stringify({}), 'utf8');
  const stale = RATE_FILE + '.999999.tmp';
  fs.writeFileSync(stale, '{stale', 'utf8');
  assert.ok(fs.existsSync(stale), '前置：陈旧 tmp 应存在');
  const r = await runChild({ P12A_MODEL: 'model-text' });
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(!fs.existsSync(stale), '陈旧 tmp 应被清理');
  const cache = readCache();
  assert.ok(cache[modelmap.backendOf('model-text')], '主账本应正确写入');
});

test('同一模型重复 saveRateEntry 幂等：不产生重复条目', async () => {
  fs.writeFileSync(RATE_FILE, JSON.stringify({}), 'utf8');
  const r1 = await runChild({ P12A_MODEL: 'kimi-k31' });
  assert.strictEqual(r1.code, 0, r1.err);
  const r2 = await runChild({ P12A_MODEL: 'kimi-k31' });
  assert.strictEqual(r2.code, 0, r2.err);
  const cache = readCache();
  const keys = Object.keys(cache);
  assert.strictEqual(keys.length, 1, '同模型重复写应只留一条，实际 ' + JSON.stringify(keys));
  assert.ok(cache[modelmap.backendOf('kimi-k31')]);
});
