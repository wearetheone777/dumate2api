// test/unit/qwen-app-turn-billing.test.js - 应用链路逐轮账单开关（2026-12-30，P62 ③）
//
// P61 只把逐轮账单接在 MaaS（桌面会话）；应用链路的 `session_id` 是
// `chat.buildBody` 自造 uuid，当时判「未核实、不预编」。P62 真机核实它**能**
// 被账单接口命中（qwen3.8-flash 0.0011 credits），因此补接线——但做成
// **默认关**的独立开关：它会替代余额差值口径（同一 req_id 不能两条账）。
//
// 本文件锁两件事：
//   1. 默认关（主开关默认开也不会让应用链路悄悄改口径）；
//   2. 用哪种归因来源的判据（reqId/turnId/probe/开关四者缺一即回落 capture）。
const { test, beforeEach } = require('node:test');
const assert = require('assert');

const tb = require('../../src/qwenwork/turn-billing');

beforeEach(() => {
  delete process.env.DUMATE_QWENWORK_TURN_BILLING;
  delete process.env.DUMATE_QWENWORK_TURN_BILLING_APP;
});

test('应用链路开关默认关：主开关默认开也不启用', () => {
  assert.strictEqual(tb.enabled(), true, '主开关默认开（MaaS 用）');
  assert.strictEqual(tb.enabledForApp(), false, '应用链路必须显式打开');
});

test('应用链路开关：APP=1 且主开关未关才启用', () => {
  process.env.DUMATE_QWENWORK_TURN_BILLING_APP = '1';
  assert.strictEqual(tb.enabledForApp(), true);
  // 主开关显式关掉时应用链路也不启用（一个总闸）
  process.env.DUMATE_QWENWORK_TURN_BILLING = '0';
  assert.strictEqual(tb.enabledForApp(), false);
});

test('planSource：四条件齐全才走 turn，否则一律 capture', () => {
  const base = { appEnabled: true, reqId: 'r1', turnId: 't1', probe: false };
  assert.strictEqual(tb.planSource(base), 'turn');
  assert.strictEqual(tb.planSource({ ...base, appEnabled: false }), 'capture', '开关关');
  assert.strictEqual(tb.planSource({ ...base, reqId: '' }), 'capture', '没有 req_id 无法配对');
  assert.strictEqual(tb.planSource({ ...base, turnId: '' }), 'capture', '没有 turn_id 无法查明细');
  assert.strictEqual(tb.planSource({ ...base, probe: true }), 'capture', '计费探针不写归因');
});
