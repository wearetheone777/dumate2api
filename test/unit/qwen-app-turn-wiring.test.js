// test/unit/qwen-app-turn-wiring.test.js - 应用链路归因来源的**接线**（P62 ③）
//
// `qwen-app-turn-billing.test.js` 锁纯判据；这里锁 `index.runOnce` 真的按判据
// 走了：默认（开关关）仍然是余额差值 `credits.capture`；`DUMATE_QWENWORK_TURN_BILLING_APP=1`
// 时改为逐轮账单 `attributeTurn`，并且 turn_id 用 buildBody 真正生成的
// `request_id`、session_id 用钉住的会话 id。计费探针（probe）不走 turn。
//
// 用与 test/integration.test.js 同款的 require.cache 桩：chat/bridge/credits 全部
// 离线，选号/池/runOnce 走真代码。
const { test, beforeEach, after } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p62-app-turn-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_QWENWORK_ACCOUNT;
delete process.env.DUMATE_QWENWORK_DAILY_PROTECT;

const calls = { capture: [], turn: [] };
let turnSeq = 0;

const fakeChat = {
  ensureAccount: async (store, account) => ({ id: account.id, uid: 'u', accessToken: 'at', machineId: 'm' }),
  resolveModelKey: (m) => String(m || 'flash'),
  resolveModelSpec: (m) => ({ model: String(m || 'flash'), effort: '' }),
  validateImages: () => ({ count: 0, totalBytes: 0 }),
  buildBody: () => JSON.stringify({ request_id: `turn-${++turnSeq}`, session_id: 'ignored' }),
  post: async () => ({ status: 200, headers: {}, raw: 'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n' }),
  postStream: async () => { throw new Error('本用例不走流式'); },
  payloadError: () => null,
  envelopeStatus: () => null,
  unwrap: () => [],
  hasFunctionTools: () => 0,
  aggregate: (payloads, model) => ({
    object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: {},
  }),
};
const fakeBridge = {
  warmup: () => {}, signer: () => 'local', useWasm: () => false, helperPath: () => '',
  prepareInferAsync: async (o) => ({ url: 'https://chat.invalid/infer', body: o.bodyJson, headers: {} }),
};
const fakeCredits = {
  capture: async (o) => { calls.capture.push(o); return { ok: true }; },
};
for (const [mod, exp] of [
  ['../../src/qwenwork/chat.js', fakeChat],
  ['../../src/qwenwork/bridge.js', fakeBridge],
  ['../../src/qwenwork/credits.js', fakeCredits],
]) {
  const p = require.resolve(mod);
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
}

// 真实 turn-billing，只把 attributeTurn 打桩（其余判据/口径用真实现）
const turnBilling = require('../../src/qwenwork/turn-billing');
const realAttribute = turnBilling.attributeTurn;

beforeEach(() => {
  calls.capture.length = 0;
  calls.turn.length = 0;
  delete process.env.DUMATE_QWENWORK_TURN_BILLING;
  delete process.env.DUMATE_QWENWORK_TURN_BILLING_APP;
  turnBilling.attributeTurn = async (o) => { calls.turn.push(o); return { ok: true }; };
});

function writeAccount() {
  const auth = require('../../src/qwenwork/auth');
  fs.writeFileSync(auth.filePath(), JSON.stringify({
    accounts: [{ id: 1, uid: 'u', nickname: '甲', enabled: true, preferred: true, accessToken: 'at', refreshToken: 'rt' }],
  }), 'utf8');
}

function loadIndex() {
  const p = require.resolve('../../src/qwenwork/index');
  delete require.cache[p];
  return require('../../src/qwenwork/index');
}

test('默认关：应用链路仍写余额差值（capture），不查逐轮账单', async () => {
  writeAccount();
  const qw = loadIndex();
  await qw.chatCompletion({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] }, { reqId: 'req-app-off' });
  assert.strictEqual(calls.turn.length, 0, '默认关不得查逐轮账单');
  assert.strictEqual(calls.capture.length, 1, '默认关仍是余额差值口径');
  assert.strictEqual(calls.capture[0].reqId, 'req-app-off');
  assert.strictEqual(calls.capture[0].account.id, 1);
});

test('APP=1：改走逐轮账单，turn_id 来自 buildBody 的 request_id', async () => {
  process.env.DUMATE_QWENWORK_TURN_BILLING_APP = '1';
  writeAccount();
  const qw = loadIndex();
  await qw.chatCompletion({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] }, { reqId: 'req-app-on' });
  assert.strictEqual(calls.capture.length, 0, 'turn 与 capture 不能同时写（会重复计数）');
  assert.strictEqual(calls.turn.length, 1);
  const t = calls.turn[0];
  assert.strictEqual(t.reqId, 'req-app-on');
  assert.ok(/^turn-\d+$/.test(t.turnId), 'turn_id 必须是 buildBody 生成的 request_id（实际 ' + t.turnId + '）');
  assert.ok(/^[0-9a-f-]{36}$/i.test(t.sessionId), 'session_id 必须是 runOnce 钉住的会话 uuid');
  assert.strictEqual(t.model, 'flash');
  assert.strictEqual(t.account.id, 1);
  assert.ok(Number.isFinite(t.durationMs) && t.durationMs >= 0, '响应结束时的请求耗时');
});

test('probe：即使 APP=1 也不写逐轮账单（计费探针不归因）', async () => {
  process.env.DUMATE_QWENWORK_TURN_BILLING_APP = '1';
  writeAccount();
  const qw = loadIndex();
  await qw.chatCompletion(
    { model: 'flash', messages: [{ role: 'user', content: 'hi' }] },
    { reqId: 'req-probe', probe: true },
  );
  assert.strictEqual(calls.turn.length, 0);
  assert.strictEqual(calls.capture.length, 1, '探针保持既有 capture 行为');
});

// 恢复（同文件内后加载的用例若需要真实现）
after(() => { turnBilling.attributeTurn = realAttribute; });
