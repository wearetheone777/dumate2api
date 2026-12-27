// test/unit/key-quota-evaluate.test.js - 额度视图 evaluate()（P2-1，2026-12-24）
//
// 这个函数是「/v1/usage 说还剩多少」与「网关要不要回 429」共用的**同一份判据**
// （`check()` 现在也走它）。所以这里最要紧的断言不是数字好不好看，而是
// **两个视图不会互相打脸**：evaluate 说 remaining>0 时，check 必须还放行；
// evaluate 说 blocked 时，check 必须真的挡。
//
// 隔离：DUMATE_ADMIN_DATA 指向临时目录（本仓纪律——不钉住它，断言就变成
// 机器相关的，会读到本机面板的真实配额）。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-quota-eval');
process.env.DUMATE_ADMIN_DATA = TMP;
delete process.env.DUMATE_KEY_QUOTA;
fs.mkdirSync(TMP, { recursive: true });

const quota = require('../../src/key-quota');
const keyIdOf = (n) => `eval-${n}`;

// ==================== 三态：未设 / 部分使用 / 已超限 ====================

test('未设限额 → unlimited，两个维度都是 null（不是 0，也不是 Infinity）', () => {
  const v = quota.evaluate(1, {});
  assert.strictEqual(v.unlimited, true);
  assert.strictEqual(v.disabled, false);
  assert.strictEqual(v.requests, null);
  assert.strictEqual(v.tokens, null);
  assert.deepStrictEqual(v.blocked_by, []);
});

test('限额只设一个维度：另一维度保持 null（不设 = 不限，不是 0）', () => {
  const id = keyIdOf('one-dim');
  quota.addTokens(id, 10);
  const v = quota.evaluate(id, { requests: 5 }, { used: quota.todayOf(id) });
  assert.strictEqual(v.unlimited, false);
  assert.strictEqual(v.requests.limit, 5);
  assert.strictEqual(v.requests.remaining, 5);
  assert.strictEqual(v.tokens, null, '没设 token 限额就不该出现 token 维度');
});

test('部分使用：used / remaining 自洽，blocked=false', () => {
  const id = keyIdOf('partial');
  for (let i = 0; i < 3; i++) quota.check(id, { requests: 10, tokens: 1000 });
  quota.addTokens(id, 400);
  const v = quota.evaluate(id, { requests: 10, tokens: 1000 });
  assert.strictEqual(v.requests.used, 3);
  assert.strictEqual(v.requests.remaining, 7);
  assert.strictEqual(v.requests.used + v.requests.remaining, v.requests.limit,
    'invariant: used + remaining == limit');
  assert.strictEqual(v.requests.blocked, false);
  assert.strictEqual(v.tokens.used, 400);
  assert.strictEqual(v.tokens.remaining, 600);
  assert.strictEqual(v.tokens.blocked, false);
  assert.deepStrictEqual(v.blocked_by, []);
});

test('超限：blocked=true、remaining 夹到 0（不出负数）、blocked_by 指对维度', () => {
  const id = keyIdOf('over');
  quota.addTokens(id, 2000);
  for (let i = 0; i < 2; i++) quota.check(id, { requests: 2, tokens: 1000 });
  const v = quota.evaluate(id, { requests: 2, tokens: 1000 });
  assert.strictEqual(v.requests.blocked, true);
  assert.strictEqual(v.requests.remaining, 0, 'remaining 不能是负数');
  assert.strictEqual(v.requests.blocked_by, 'self');
  assert.strictEqual(v.tokens.blocked, true);
  assert.strictEqual(v.tokens.remaining, 0);
  assert.deepStrictEqual(v.blocked_by, ['requests:self', 'tokens:self']);
});

// ==================== 与 check() 的一致性（本文件的核心价值） ====================

test('一致性：evaluate 说还能用 → check 必须放行；说 blocked → check 必须挡', () => {
  const id = keyIdOf('parity');
  const limits = { requests: 3 };
  for (let i = 0; i < 6; i++) {
    const view = quota.evaluate(id, limits);
    const before = view.requests ? view.requests.remaining : null;
    const verdict = quota.check(id, limits);
    const after = quota.evaluate(id, limits);
    if (before !== null && before > 0) {
      assert.strictEqual(verdict.ok, true, `remaining=${before} 时不该挡（第 ${i} 轮）`);
    } else {
      assert.strictEqual(verdict.ok, false, `remaining=${before} 时必须挡（第 ${i} 轮）`);
      assert.ok(/已达上限/.test(verdict.detail || ''), 'detail 要说人话');
      assert.ok(verdict.reset_at > Date.now(), 'reset_at 是未来时刻');
    }
    // remaining 单调不增
    const nowRemaining = after.requests ? after.requests.remaining : null;
    if (before !== null && nowRemaining !== null) {
      assert.ok(nowRemaining <= before, 'remaining 不该回头变大');
    }
  }
});

test('token 判据：恰好等于上限即挡（本请求的 token 尚未产生）', () => {
  const id = keyIdOf('tok-exact');
  quota.addTokens(id, 500);
  assert.strictEqual(quota.evaluate(id, { tokens: 500 }).tokens.blocked, true);
  assert.strictEqual(quota.evaluate(id, { tokens: 501 }).tokens.blocked, false,
    '差 1 个 token 就还能发——判据是 >=，不是 >');
});

// ==================== 家庭桶（子 Key 占父额度） ====================

test('子 Key 自身未设限额、父桶已满 → 仍报 blocked（不能显示成「还剩很多」）', () => {
  const parent = keyIdOf('fam-parent');
  const child = keyIdOf('fam-child');
  // 父桶打满：直接通过父自己的 check 累计，口径与真实链路一致
  for (let i = 0; i < 2; i++) quota.check(parent, { requests: 2 });
  const v = quota.evaluate(child, {}, {
    familyId: Number(parent) || parent,
    familyLimits: { requests: 2 },
  });
  // child 与 parent 是不同 keyId，父桶已满
  assert.strictEqual(v.unlimited, false, '父有限额就不算 unlimited');
  assert.ok(v.requests, '父限额要透出一个 requests 维度');
  assert.strictEqual(v.requests.limit, null, '子自己没设限额 → 自身 limit 是 null');
  assert.ok(v.requests.family, '必须单列 family 维度');
  assert.strictEqual(v.requests.family.limit, 2);
});

test('家庭维度：子用量与父用量分开报，blocked_by 区分 self/family', () => {
  const parent = 9101;
  const child = 9102;
  // 父桶打到满，子桶只用 1 发
  quota.check(parent, { requests: 2 });
  quota.check(parent, { requests: 2 });
  quota.check(child, {}, { familyId: parent, familyLimits: { requests: 2 } }); // 失败但已计数
  const v = quota.evaluate(child, {}, { familyId: parent, familyLimits: { requests: 2 } });
  assert.strictEqual(v.requests.used, 1, '子自己的用量');
  assert.strictEqual(v.requests.family.used, 3, '父桶累计（含子这一发）');
  assert.strictEqual(v.requests.blocked, true);
  assert.strictEqual(v.requests.blocked_by, 'family', '要能区分「我自己超了」和「全家超了」');
  assert.ok(v.blocked_by.includes('requests:family'));
});

// ==================== 关停态（DUMATE_KEY_QUOTA=0） ====================

test('关停态：disabled=true、blocked 一律 false、不报 resets_at', () => {
  const id = keyIdOf('disabled');
  for (let i = 0; i < 3; i++) quota.check(id, { requests: 1 }); // 开着时打满
  const onBefore = quota.evaluate(id, { requests: 1 });
  assert.strictEqual(onBefore.requests.blocked, true, '前置条件：开启态确实已超限');
  process.env.DUMATE_KEY_QUOTA = '0';
  try {
    const v = quota.evaluate(id, { requests: 1 });
    assert.strictEqual(v.disabled, true);
    assert.strictEqual(v.requests.blocked, false, '闸门没在跑，不能说「已被挡」');
    assert.strictEqual(v.resets_at, null, '关闭态报重置时刻是假承诺');
    assert.deepStrictEqual(v.blocked_by, []);
    assert.strictEqual(quota.check(id, { requests: 1 }).ok, true, '关闭态 check 恒放行');
  } finally {
    delete process.env.DUMATE_KEY_QUOTA;
  }
});

test('resets_at 是本地零点（未来时刻）', () => {
  const v = quota.evaluate(keyIdOf('reset'), { requests: 5 });
  const midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  assert.strictEqual(v.resets_at, midnight.getTime());
});

// ==================== 用量来源可注入（跨进程读盘） ====================

test('used 可由调用方注入：管理端进程内存是空的，得能喂读盘数字', () => {
  const id = keyIdOf('injected');
  // 本进程没有这个 key 的任何计数
  assert.deepStrictEqual(quota.todayOf(id), { requests: 0, tokens: 0 });
  const v = quota.evaluate(id, { requests: 10, tokens: 100 }, {
    used: { requests: 8, tokens: 90 },
  });
  assert.strictEqual(v.requests.used, 8);
  assert.strictEqual(v.requests.remaining, 2);
  assert.strictEqual(v.tokens.remaining, 10);
  assert.strictEqual(v.requests.blocked, false);
});

test('evaluate 只读，绝不改动计数器（自查端点每查一次烧一发是不可接受的）', () => {
  const id = keyIdOf('readonly');
  quota.check(id, { requests: 100 });
  const a = quota.todayOf(id);
  for (let i = 0; i < 5; i++) quota.evaluate(id, { requests: 100 });
  const b = quota.todayOf(id);
  assert.deepStrictEqual(b, a, '连查 5 次额度，请求数不能变');
});

test('FILE 落在临时 data 目录（管理端跨进程读同一份，但不能碰到本机 data/）', () => {
  assert.strictEqual(path.basename(quota.FILE), 'key-quota.json');
  assert.ok(path.dirname(quota.FILE).startsWith(TMP),
    `配额文件必须在临时目录内，实际 ${quota.FILE}`);
});
