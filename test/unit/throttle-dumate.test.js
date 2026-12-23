// test/unit/throttle-dumate.test.js - 搭子进统一风控闸门（P1-1）的解析层断言
//
// 与 throttle-config.test.js 的分工：那份锁「四直连通道 + 面板接线」的整体契约，
// 本份只锁 **dumate 这条新通道自身的声明**——它最容易出问题的不是解析优先级
// （那条已被 qoder 覆盖），而是三件事：
//   1. 通道 id 顺序三处一致（channels.def.json / throttle / livecfg）——
//      不一致时管理端表格里搭子会跑到别的位置，而 deepStrictEqual 的清单断言红；
//   2. 环境变量名是 `DUMATE_DUMATE_*`（双前缀）。这是 envNameOf 的既有规则
//      （`DUMATE_<通道大写>_<旋钮>`）套在 id=dumate 上的**必然结果**，不是笔误。
//      自创一个 `DUMATE_INFLIGHT_MAX` 会让 docs/ENV-VARS.md 的命名表失效，
//      也让「加一条通道改一处」的纪律破例；
//   3. retryMax 对搭子不可用（链路里没有播报修复），且「不可用」必须是
//      source='unsupported' 而不是 0。
//
// 运行：node --test test/unit/throttle-dumate.test.js
const assert = require('assert');
const { test } = require('node:test');
const os = require('os');
const path = require('path');
const fs = require('fs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-th-dumate-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
for (const k of Object.keys(process.env)) {
  if (/^DUMATE_.*(INFLIGHT_MAX|MIN_INTERVAL_MS|REPAIR_RETRY|THROTTLE_MAX_MS)$/.test(k)) delete process.env[k];
}

const livecfg = require('../../src/livecfg');
const throttle = require('../../src/throttle');
const channels = require('../../src/channels');

function reset() {
  for (const k of Object.keys(process.env)) {
    if (/^DUMATE_.*(INFLIGHT_MAX|MIN_INTERVAL_MS|REPAIR_RETRY|THROTTLE_MAX_MS)$/.test(k)) delete process.env[k];
  }
  try { fs.rmSync(path.join(TMP, livecfg.FILE), { force: true }); } catch (e) { /* 不存在即目的达成 */ }
  livecfg._resetForTest();
}

test('CHANNELS 含 dumate 且顺序与 channels.def.json 一致', () => {
  assert.deepStrictEqual(throttle.CHANNELS, ['dumate', 'qwenwork', 'traework', 'qoder', 'workbuddy']);
  // 顺序的**事实来源**是通道声明文件；throttle 只是它的一个消费者
  assert.deepStrictEqual(throttle.CHANNELS, channels.CHANNELS,
    '风控清单顺序必须与 channels.def.json 同序');
  assert.deepStrictEqual(livecfg.THROTTLE_CHANNELS, throttle.CHANNELS);
});

test('KNOBS_BY_CHANNEL：dumate 两个旋钮、无 retryMax', () => {
  assert.deepStrictEqual(throttle.knobNamesOf('dumate'), ['inflightMax', 'minIntervalMs']);
  assert.ok(!throttle.knobNamesOf('dumate').includes('retryMax'),
    '搭子链路（web-pool / fallback-web）没有 repair 环节，露出 retryMax 就是假旋钮');
  for (const ch of ['qwenwork', 'traework', 'qoder', 'workbuddy']) {
    assert.deepStrictEqual(throttle.knobNamesOf(ch), throttle.KNOBS, `${ch} 三条全允许`);
  }
  assert.deepStrictEqual(throttle.knobNamesOf('nope'), [], '未知通道 = 空，不猜');
  assert.strictEqual(throttle.isSupported('dumate', 'inflightMax'), true);
  assert.strictEqual(throttle.isSupported('dumate', 'retryMax'), false);
  assert.strictEqual(throttle.isSupported('nope', 'inflightMax'), false);
});

test('KNOBS_BY_CHANNEL 与 livecfg 的存储清单逐项一致', () => {
  // 两份声明是因为依赖方向 throttle → livecfg（反向会成环），所以只能靠断言锁
  assert.deepStrictEqual(livecfg.THROTTLE_KNOBS_BY_CHANNEL, throttle.KNOBS_BY_CHANNEL);
  for (const ch of throttle.CHANNELS) {
    assert.deepStrictEqual(livecfg.throttleKnobNames(ch), throttle.knobNamesOf(ch), ch);
  }
});

test('env 名沿用双前缀规则：DUMATE_DUMATE_INFLIGHT_MAX / _MIN_INTERVAL_MS', () => {
  assert.strictEqual(throttle.envNameOf('inflightMax', 'dumate'), 'DUMATE_DUMATE_INFLIGHT_MAX');
  assert.strictEqual(throttle.envNameOf('minIntervalMs', 'dumate'), 'DUMATE_DUMATE_MIN_INTERVAL_MS');
  assert.strictEqual(throttle.envNameOf('retryMax', 'dumate'), 'DUMATE_DUMATE_REPAIR_RETRY');
  // env 名照规则**存在**，但它不被消费（unsupported 时 resolve 不读值）——
  // 见下面那条断言。别为了「看起来干净」去特殊化 dumate 的命名。
  reset();
  process.env.DUMATE_DUMATE_INFLIGHT_MAX = '1';
  const r = throttle.resolve('dumate', 'inflightMax');
  assert.strictEqual(r.value, 1, '并发帽走 env 生效');
  assert.strictEqual(r.source, 'env');
  assert.strictEqual(r.env, 'DUMATE_DUMATE_INFLIGHT_MAX');

  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '5000';
  assert.strictEqual(throttle.knob('dumate', 'minIntervalMs'), 5000);

  process.env.DUMATE_DUMATE_REPAIR_RETRY = '3';
  const bad = throttle.resolve('dumate', 'retryMax');
  assert.strictEqual(bad.supported, false);
  assert.strictEqual(bad.source, 'unsupported');
  assert.strictEqual(bad.value, null, '不支持 → 不读 env：填了也不生效，不能报 3 骗人');
  assert.strictEqual(bad.envValue, null, 'envValue 也必须 null，否则界面显示「env=3」');
  assert.strictEqual(bad.env, 'DUMATE_DUMATE_REPAIR_RETRY', '仍告知变量名（排查时能对上）');
  assert.strictEqual(throttle.knob('dumate', 'retryMax'), null);
  reset();
});

test('面板值优先 env（dumate 与其余通道同一份解析实现）', () => {
  reset();
  process.env.DUMATE_DUMATE_INFLIGHT_MAX = '2';
  livecfg.Store({ throttle: { dumate: { inflightMax: 1, minIntervalMs: 3000 } } });
  const r = throttle.resolve('dumate', 'inflightMax');
  assert.strictEqual(r.value, 1, '面板优先');
  assert.strictEqual(r.source, 'panel');
  assert.strictEqual(r.envValue, 2, 'env 值仍要报出来（解释「为什么不是 2」）');
  assert.strictEqual(throttle.knob('dumate', 'minIntervalMs'), 3000);
  reset();
});

test('0 的语义在 dumate 上同样成立：并发帽 0=未设、间隔 0=显式关断', () => {
  reset();
  process.env.DUMATE_DUMATE_INFLIGHT_MAX = '3';
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '9000';
  livecfg.Store({ throttle: { dumate: { inflightMax: 0, minIntervalMs: 0 } } });
  assert.strictEqual(throttle.resolve('dumate', 'inflightMax').value, 3,
    '并发帽 0 = 没填，回落到 env（0 个在途名额是死锁）');
  assert.strictEqual(throttle.resolve('dumate', 'minIntervalMs').value, 0,
    '间隔 0 = 显式关断，穿透 env');
  assert.strictEqual(throttle.resolve('dumate', 'minIntervalMs').source, 'panel');
  reset();
});

test('channelRow / all 形状：每个旋钮带 supported，顺序稳定', () => {
  reset();
  const row = throttle.channelRow('dumate');
  assert.strictEqual(row.channel, 'dumate');
  assert.deepStrictEqual(row.supported, ['inflightMax', 'minIntervalMs']);
  assert.deepStrictEqual(Object.keys(row.knobs), throttle.KNOBS, '旋钮键顺序 = 全局 KNOBS（界面照它排列）');
  for (const k of throttle.KNOBS) {
    const v = row.knobs[k];
    assert.strictEqual(typeof v.supported, 'boolean', `${k}.supported 必须是布尔`);
    assert.ok('value' in v && 'source' in v && 'panel' in v && 'envValue' in v && 'env' in v);
  }
  assert.strictEqual(row.knobs.retryMax.supported, false);
  const all = throttle.all();
  assert.deepStrictEqual(all.map((r) => r.channel), throttle.CHANNELS);
  assert.strictEqual(all.length, 5);
});

test('materializeThrottle：不支持的旋钮也补 null（形状完整，渲染看 supported）', () => {
  reset();
  const t = livecfg.Load().throttle;
  assert.deepStrictEqual(t.dumate, { inflightMax: null, minIntervalMs: null, retryMax: null });
  livecfg.Store({ throttle: { dumate: { minIntervalMs: 1200 } } });
  const t2 = livecfg.Load().throttle;
  assert.strictEqual(t2.dumate.minIntervalMs, 1200);
  assert.strictEqual(t2.dumate.inflightMax, null, '未设 = null，不是 0');
  assert.strictEqual(t2.dumate.retryMax, null, '存储形状对全通道一致，界面按 supported 决定渲染');
});

test('throttleMaxMs 仍是全局单值（没被 P1-1 顺手改成按通道）', () => {
  reset();
  assert.strictEqual(throttle.throttleMaxMs().value, 600000);
  livecfg.Store({ throttle: { dumate: { inflightMax: 1 } } });
  assert.strictEqual(throttle.throttleMaxMs().value, 600000,
    '通道旋钮不该影响全局封顶（分类器不知道通道是谁）');
  process.env.DUMATE_THROTTLE_MAX_MS = '80000';
  assert.strictEqual(throttle.throttleMaxMs().value, 80000);
  reset();
});
