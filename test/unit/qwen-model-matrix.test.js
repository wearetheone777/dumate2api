// test/unit/qwen-model-matrix.test.js - 千问「账号 × 模型」可用矩阵（P66 ③）
//
// 背景（2026-12-30 调研 #11，核实自 finaldemo/qwenworktoapi 的 lib/affinity.mjs）：
// 403 `Model is not available for this user` 是**账号 × 模型**维度的拒绝 ——
// 这个号没有这个档位，换号/换模型可能救，账号本身完全健康。仓库里早就有这套
// 状态机（`pool.js` 的 `model_cooldowns` + `channel-pool.pickCandidate` 的
// `opts.model` 过滤），**缺的是三件小事**：
//   1. 成功一次要能自愈该格（finaldemo：「任何一次成功会清除该格的禁用记录」）；
//   2. 矩阵作为事实可被管理端读到（此前只有 `availability()` 的瞬时归因字符串）；
//   3. 区分「权限拒绝」与「该模型排队」两类占用同一张表的冷却。
//
// 本文件先红后绿（修前：modelMatrix / noteModelSuccess 不存在）。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-qwen-matrix');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;

const { pool, createPool } = require('../../src/pool');
const channelPool = require('../../src/channel-pool');
const cooldown = require('../../src/qwenwork/cooldown');
const upstreamErrors = require('../../src/upstream-errors');

const CH = 'qwenwork';
const A1 = { id: 8101, nickname: '甲' };
const A2 = { id: 8102, nickname: '乙' };
const uid = (a) => channelPool.uidOf(CH, a.id);

function reset() {
  pool.revive(uid(A1));
  pool.revive(uid(A2));
  channelPool._stickyClear();
}

const notAvailable = 'Model is not available for this user';

// ---------------------------------------------------------------------------
// 1. 403 模型不可用 → 记在该格，账号本身不罚（已有机制的回归锚）
// ---------------------------------------------------------------------------
test('403「模型不可用」只罚（账号,模型）这一格，账号状态保持 healthy', () => {
  reset();
  channelPool.noteError(CH, A1.id, { status: 403, message: notAvailable, model: 'pro' });
  const st = pool.status(uid(A1));
  assert.strictEqual(st.state, 'healthy', '账号没有被冷却/熔断，其它模型照常可用');
  const cell = st.model_cooldowns.find((m) => m.model === 'pro');
  assert.ok(cell, '必须记住 pro 这一格');
  assert.strictEqual(cell.kind, 'block', '权限类拒绝标 block（与限流 scope=model 区分）');
  assert.ok(cell.until > Date.now(), '负缓存未过期');
});

test('成功一次自愈该格，且不误伤同一个号的其它模型', () => {
  reset();
  channelPool.noteError(CH, A1.id, { status: 403, message: notAvailable, model: 'pro' });
  channelPool.noteError(CH, A1.id, { status: 403, message: notAvailable, model: 'flash' });
  assert.strictEqual(channelPool.modelMatrix(CH, [A1]).length, 2);

  const cleared = channelPool.noteModelSuccess(CH, A1.id, 'pro');
  assert.strictEqual(cleared, true, '返回是否真的清了一格（供调用方/测试观测）');
  const models = channelPool.modelMatrix(CH, [A1]).map((r) => r.model);
  assert.deepStrictEqual(models, ['flash'], '只清 pro，flash 的负缓存保留');
  // 幂等：再清一次不报错
  assert.strictEqual(channelPool.noteModelSuccess(CH, A1.id, 'pro'), false);
  assert.strictEqual(channelPool.noteModelSuccess(CH, A1.id, ''), false);
});

// ---------------------------------------------------------------------------
// 2. 矩阵可读（账号 × 模型 + 原因分类 + 剩余时长）
// ---------------------------------------------------------------------------
test('modelMatrix：逐账号逐模型给出 kind / 原因 / 剩余时长', () => {
  reset();
  channelPool.noteError(CH, A1.id, { status: 403, message: notAvailable, model: 'pro' });
  // 限流类：上游只排这个模型的队（pool 的 scope='model' 分支）
  pool.noteError(uid(A2), { kind: 'soft', scope: 'model', model: 'flash', message: 'rate limited' });

  const rows = channelPool.modelMatrix(CH, [A1, A2]);
  assert.strictEqual(rows.length, 2);
  const a1 = rows.find((r) => r.accountId === A1.id);
  const a2 = rows.find((r) => r.accountId === A2.id);
  assert.strictEqual(a1.model, 'pro');
  assert.strictEqual(a1.kind, 'permission', '文案是模型不可用 → 权限类');
  assert.ok(a1.remainingMs > 0 && a1.remainingMs <= 6 * 3600 * 1000, `剩余 ${a1.remainingMs}`);
  assert.ok(/not available/i.test(a1.reason), '原因原文保留（排障要看上游措辞）');
  assert.strictEqual(a2.model, 'flash');
  assert.strictEqual(a2.kind, 'throttle', '限流占用的格子要能与权限类区分');
  assert.strictEqual(a1.name, '甲');
});

test('modelMatrix：没有占用时回空数组（不编「一切正常」的行）', () => {
  reset();
  assert.deepStrictEqual(channelPool.modelMatrix(CH, [A1, A2]), []);
  assert.deepStrictEqual(channelPool.modelMatrix(CH, null), []);
});

test('modelMatrix：坏候选（无 id）跳过，不抛', () => {
  reset();
  assert.deepStrictEqual(channelPool.modelMatrix(CH, [null, {}, { id: 8101 }]), []);
});

// ---------------------------------------------------------------------------
// 3. 403 熔断口径（已有，未改动 / 已验）
// ---------------------------------------------------------------------------
test('403 熔断已有：模型文案进模型负缓存，裸 403 才进账号熔断', () => {
  // classify 的判据（单一来源 upstream-errors），这里锁「千问这条路上的分流」
  assert.strictEqual(upstreamErrors.isModelUnavailable(403, notAvailable), true);
  assert.strictEqual(upstreamErrors.isModelUnavailable(403, 'Model model_access_denied. 无权访问'), true);
  assert.strictEqual(upstreamErrors.isModelUnavailable(403, 'Forbidden'), false);
  assert.strictEqual(upstreamErrors.isModelUnavailable(402, notAvailable), false, '额度类不是模型不可用');

  reset();
  // 熔断是「连续 N 次才开」（breakerThreshold=3，防误杀）——单次裸 403 不该冷却账号
  channelPool.noteError(CH, A1.id, { status: 403, message: 'Forbidden', model: 'pro' });
  assert.strictEqual(pool.status(uid(A1)).state, 'healthy', '单次裸 403 不立即熔断');
  for (let i = 0; i < 3; i++) {
    channelPool.noteError(CH, A1.id, { status: 403, message: 'Forbidden', model: 'pro' });
  }
  assert.strictEqual(pool.status(uid(A1)).state, 'cooling', '语义未知的裸 403 仍按熔断兜底');
});

// ---------------------------------------------------------------------------
// 4. 「全部账号都只因这个模型被挡」→ 可降级（cooldown 归因带上事实）
// ---------------------------------------------------------------------------
test('attributeNoAccount：全部候选都只因模型级冷却被挡时标 modelUnavailable（供降级链判据）', () => {
  const av = {
    usable: false, nextInMs: 60000, softOnly: true, busy: false,
    details: [
      { id: 1, name: '甲', reason: 'model_cooling:pro' },
      { id: 2, name: '乙', reason: 'model_cooling:pro' },
    ],
    details_truncated: false,
  };
  const err = cooldown.attributeNoAccount(av, 2);
  assert.strictEqual(err.statusCode, 429, '模型排队是「稍后再来」，不是通道故障');
  assert.strictEqual(err.modelUnavailable, true);

  // 混合原因（一个有模型冷却、一个账号停用）不是「所有账号都只差模型」→ 不降级
  const mixed = cooldown.attributeNoAccount({
    ...av,
    details: [{ id: 1, name: '甲', reason: 'model_cooling:pro' }, { id: 2, name: '乙', reason: 'disabled' }],
  }, 2);
  assert.notStrictEqual(mixed.modelUnavailable, true);

  // 账号级软冷却（限流）不是模型不可用
  const soft = cooldown.attributeNoAccount({
    ...av, details: [{ id: 1, name: '甲', reason: 'cooling:soft' }],
  }, 1);
  assert.notStrictEqual(soft.modelUnavailable, true);
});

// ---------------------------------------------------------------------------
// 5. 持久化：矩阵跨进程可恢复（kind 不能丢，否则分类降级成「未知」）
// ---------------------------------------------------------------------------
test('持久化：model_cooldowns 的 kind 落盘并能恢复', () => {
  const file = path.join(TMP, 'pool-roundtrip.json');
  const p1 = createPool({ file });
  p1.noteError('qwenwork:9001', { kind: 'model', model: 'pro', message: notAvailable });
  p1.noteError('qwenwork:9001', { kind: 'soft', scope: 'model', model: 'flash', message: 'slow down' });
  p1.flush();
  p1.close();

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(raw.accounts['qwenwork:9001'].model_cooldowns.pro.kind, 'block');
  assert.strictEqual(raw.accounts['qwenwork:9001'].model_cooldowns.flash.kind, 'soft');

  const p2 = createPool({ file });
  const cells = p2.status('qwenwork:9001').model_cooldowns;
  assert.deepStrictEqual(cells.map((c) => `${c.model}:${c.kind}`).sort(), ['flash:soft', 'pro:block']);
  p2.close();

  // 坏文件（半截 JSON）不能让构造抛错，按空池处理即可
  fs.writeFileSync(file, '{"accounts": {"qwenwork:9001": {"model_cooldowns": {...', 'utf8');
  assert.doesNotThrow(() => createPool({ file }));
});
