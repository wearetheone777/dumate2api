// test/unit/qwen-model-degrade.test.js - 千问「模型降级链」（P66 ③，默认关）
//
// 背景（2026-12-30 调研 #11，核实自 thelazylancer/cpa-qwenwork 的
// fallback_models 与 finaldemo/qwenworktoapi 的 lib/fallback.mjs）：
// 当请求模型对**所有候选账号**都不可用（403 `Model is not available for this user`
// 一类）时，按配置链换到下一个模型。上游本身没有跨档降级，这纯粹是本地的
// 容错能力，所以**默认关**——打开后客户端拿到的回答可能来自另一个模型，
// 这是必须由使用者显式选择的取舍。
//
// 本文件先红后绿：
//   1. 归一：字符串 `a:b,b:c` 与对象两种写法；脏值/自环/重复边；
//   2. 链展开：传递闭包、防环、长度上限；
//   3. chainFor：别名解析、跳过被禁用模型、请求模型排第一；
//   4. eligible：只有「所有账号都对该模型不可用」且「一帧都没下发」才降级；
//   5. 端到端：403 模型不可用 → 第二个模型 200（非流式 + 流式），失败轮一帧都不下发；
//      开关关闭时行为与改动前逐字一致（只打一次上游、原错误原样抛出）。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const https = require('https');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-qwen-degrade');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;
delete process.env.DUMATE_QWENWORK_MODEL_DEGRADE;
delete process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN;

const degrade = require('../../src/qwenwork/degrade');

// ---------------------------------------------------------------------------
// 1. 配置归一
// ---------------------------------------------------------------------------
test('normalize：字符串 `a:b,b:c` 解析成边表；空白/重复边丢弃', () => {
  const t = degrade.normalize(' pro : flash , flash:lite ,, pro:flash ');
  assert.deepStrictEqual(t, { pro: ['flash'], flash: ['lite'] });
});

test('normalize：对象写法接受字符串与数组，脏值丢弃，空链连 key 一起丢', () => {
  const t = degrade.normalize({
    pro: ['flash', 'lite', '', 42],
    flash: '',
    '': ['x'],
    'bad key': ['x'],
    'with:colon': ['x'],
  });
  assert.deepStrictEqual(t, { pro: ['flash', 'lite'] });
});

test('normalize：非对象/非字符串输入一律回空表（坏配置 = 不生效，不抛）', () => {
  for (const v of [null, undefined, 42, [], {}, '   ', '::', 'a:', ':b']) {
    assert.deepStrictEqual(degrade.normalize(v), {}, `输入 ${JSON.stringify(v)}`);
  }
});

// ---------------------------------------------------------------------------
// 2. 链展开
// ---------------------------------------------------------------------------
test('resolveChain：传递闭包按书写顺序展开，自身排第一', () => {
  const table = degrade.normalize('pro:flash,flash:lite');
  assert.deepStrictEqual(degrade.resolveChain('pro', table), ['pro', 'flash', 'lite']);
  assert.deepStrictEqual(degrade.resolveChain('flash', table), ['flash', 'lite']);
  assert.deepStrictEqual(degrade.resolveChain('lite', table), ['lite']);
});

test('resolveChain：环只保留第一次出现（a→b→a 不会死循环）', () => {
  const table = degrade.normalize('a:b,b:a');
  assert.deepStrictEqual(degrade.resolveChain('a', table), ['a', 'b']);
});

test('resolveChain：深度上限（默认 5）截断超长链', () => {
  const table = degrade.normalize('m0:m1,m1:m2,m2:m3,m3:m4,m4:m5,m5:m6');
  const chain = degrade.resolveChain('m0', table);
  assert.strictEqual(chain.length, degrade.MAX_CHAIN);
  assert.deepStrictEqual(chain, ['m0', 'm1', 'm2', 'm3', 'm4']);
});

test('resolveChain：未知模型/空模型回空数组', () => {
  assert.deepStrictEqual(degrade.resolveChain('', degrade.normalize('a:b')), []);
  assert.deepStrictEqual(degrade.resolveChain(null, degrade.normalize('a:b')), []);
});

// ---------------------------------------------------------------------------
// 3. chainFor（别名解析 + 跳过禁用模型）
// ---------------------------------------------------------------------------
test('chainFor：链成员过别名解析，解析后去重；请求模型排第一', () => {
  const table = degrade.normalize('alias-pro:alias-flash,alias-flash:lite');
  const aliases = { 'alias-pro': 'pro', 'alias-flash': 'flash' };
  const chain = degrade.chainFor('alias-pro', {
    table, resolve: (m) => aliases[m] || m,
  });
  assert.deepStrictEqual(chain, ['pro', 'flash', 'lite']);
});

test('chainFor：被禁用的成员跳过（不把流量导向管理端已禁用的模型）', () => {
  const table = degrade.normalize('pro:flash,flash:lite');
  const chain = degrade.chainFor('pro', {
    table, isDisabled: (m) => m === 'flash',
  });
  // flash 被跳过，但它的下游 lite 仍可达——链是「可达集合」，不是单条路径
  assert.deepStrictEqual(chain, ['pro', 'lite']);
});

test('chainFor：请求模型自己即使被禁用也在链首（由 send 的既有 403 拦，不在这里改语义）', () => {
  const table = degrade.normalize('pro:flash');
  const chain = degrade.chainFor('pro', { table, isDisabled: () => true });
  assert.deepStrictEqual(chain, ['pro']);
});

test('chainFor：没有边表 / 单模型链时返回空（调用方据此不做降级）', () => {
  assert.deepStrictEqual(degrade.chainFor('pro', { table: null }), []);
  assert.deepStrictEqual(degrade.chainFor('pro', { table: {} }), ['pro']);
});

// ---------------------------------------------------------------------------
// 4. 降级资格（判据单一来源）
// ---------------------------------------------------------------------------
test('eligible：只有 modelUnavailable 且未向下游发过帧才降级', () => {
  assert.strictEqual(degrade.eligible({ modelUnavailable: true }), true);
  // 已经吐过内容：客户端收到了半段输出，再降级会让它看到两个模型的两段话
  assert.strictEqual(degrade.eligible({ modelUnavailable: true, sent: true }), false);
  // 额度类（402）不是「模型不可用」：换模型不该绕过额度语义
  assert.strictEqual(degrade.eligible({ modelUnavailable: false }), false);
  assert.strictEqual(degrade.eligible(new Error('boom')), false);
  assert.strictEqual(degrade.eligible(null), false);
});

// ---------------------------------------------------------------------------
// 5. 开关与 env（现读：改开关不必重启网关）
// ---------------------------------------------------------------------------
test('table()：开关关/链为空/链不合法时回 null（默认行为逐字不变）', () => {
  const save = { ...process.env };
  try {
    delete process.env.DUMATE_QWENWORK_MODEL_DEGRADE;
    delete process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN;
    assert.strictEqual(degrade.table(), null, '默认关');

    process.env.DUMATE_QWENWORK_MODEL_DEGRADE = '1';
    assert.strictEqual(degrade.table(), null, '开了开关但没配链 → 不生效');

    process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN = 'pro:flash';
    assert.deepStrictEqual(degrade.table(), { pro: ['flash'] });

    process.env.DUMATE_QWENWORK_MODEL_DEGRADE = '0';
    assert.strictEqual(degrade.table(), null, '显式关');

    process.env.DUMATE_QWENWORK_MODEL_DEGRADE = '1';
    process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN = 'not-a-chain';
    assert.strictEqual(degrade.table(), null, '坏配置按不生效处理，不抛');
  } finally {
    process.env = save;
  }
});

// ---------------------------------------------------------------------------
// 6. 端到端：假上游（真实的 post/postStream/判错链，只替掉出网与签名）
// ---------------------------------------------------------------------------
const authStore = require('../../src/qwenwork/auth');
const bridge = require('../../src/qwenwork/bridge');
const chat = require('../../src/qwenwork/chat');
const credits = require('../../src/qwenwork/credits');
const { pool } = require('../../src/pool');
const channelPool = require('../../src/channel-pool');

const ACCOUNT = {
  id: 7301,
  uid: 'uid-qw-degrade',
  nickname: '千问降级用例',
  accessToken: 'at',
  refreshToken: 'rt',
  machineId: 'mid',
  expiresAt: Date.now() + 3600 * 1000,
};
fs.writeFileSync(authStore.filePath(), JSON.stringify({ accounts: [ACCOUNT] }), 'utf8');

chat.ensureAccount = async () => ACCOUNT;
// 签名只有 body 进上游：回原样，便于假上游按 body 里的模型键分流
bridge.prepareInferAsync = async ({ bodyJson }) => ({
  url: 'https://chat.invalid/infer', body: bodyJson, headers: {},
});
credits.capture = () => Promise.resolve();

const qwen = require('../../src/qwenwork');
const realRequest = https.request;

const SSE_OK = (text) => `data: ${JSON.stringify({
  choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
})}\n\n`;
const ERR_403 = JSON.stringify({ code: 403, message: 'Model is not available for this user' });

/**
 * 按**请求体里的模型键**分流：pro → 403 模型不可用；flash → 200。
 * 返回 logger 供断言「打了哪些模型」。
 */
function fakeUpstream({ ok = 'flash', chunk = 4 } = {}) {
  const seen = [];
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    res.headers = {};
    req.body = '';
    req.write = (b) => { req.body += String(b); };
    req.destroy = () => {};
    // 先交响应对象（把 cb 排进本轮的 setImmediate 队列），再在 req.end 里回放数据
    // ——真实网络也是这个顺序。**顺序不能反**：先发数据后交响应对象时，
    // EventEmitter 上的 data/end 会在没人监听时丢掉，用例会永久挂起。
    setImmediate(() => cb(res));
    req.end = () => {
      const body = req.body || '';
      const model = (/"key":"([^"]+)"/.exec(body) || [])[1] || '';
      seen.push(model);
      res.statusCode = (ok && model === ok) ? 200 : 403;
      const payload = res.statusCode === 200 ? SSE_OK(`来自 ${model}`) : ERR_403;
      setImmediate(() => {
        for (let i = 0; i < payload.length; i += chunk) {
          res.emit('data', Buffer.from(payload.slice(i, i + chunk)));
        }
        res.emit('end');
      });
    };
    return req;
  };
  return { seen, restore: () => { https.request = realRequest; } };
}

function resetPool() {
  pool.revive(channelPool.uidOf('qwenwork', ACCOUNT.id));
  channelPool._stickyClear();
}

// 网关分发层交给 provider 的 model 是**去掉通道前缀**的上游键（server.js 的
// `reqBody.model = route.model`）——用例按真实形状写，别用 `qwen/pro`
const payload = (extra = {}) => ({
  model: 'pro',
  messages: [{ role: 'user', content: '你好' }],
  ...extra,
});

async function expectError(fn) {
  try { await fn(); } catch (e) { return e; }
  assert.fail('预期抛出错误，实际成功返回');
}

test('端到端（非流式）：pro 全账号不可用 → 按链换到 flash，事实可见', async () => {
  const save = { ...process.env };
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE = '1';
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN = 'pro:flash';
  resetPool();
  const up = fakeUpstream({ ok: 'flash' });
  const models = [];
  const degrades = [];
  try {
    const out = await qwen.chatCompletion(payload(), {
      onModel: (m) => models.push(m),
      onModelDegraded: (text) => degrades.push(text),
    });
    assert.strictEqual(out.choices[0].message.content, '来自 flash');
    assert.deepStrictEqual(up.seen, ['pro', 'flash'], '先打请求模型，再打链上下一个');
    assert.deepStrictEqual(models, ['pro', 'flash'], 'mapped_model 埋点如实反映最终模型');
    assert.strictEqual(degrades.length, 1, '降级事实必须上报（由网关写成响应头/日志）');
    assert.ok(/pro/.test(degrades[0]) && /flash/.test(degrades[0]), degrades[0]);
  } finally {
    up.restore();
    process.env = save;
  }
});

test('端到端（流式）：失败轮一帧都不下发，只有降级轮的内容与 [DONE]', async () => {
  const save = { ...process.env };
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE = '1';
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN = 'pro:flash';
  resetPool();
  const up = fakeUpstream({ ok: 'flash' });
  const chunks = [];
  try {
    await qwen.chatCompletionStream(payload({ stream: true }), (c) => chunks.push(c),
      { onModelDegraded: () => {} });
    assert.deepStrictEqual(up.seen, ['pro', 'flash']);
    assert.ok(chunks.includes('[DONE]'), '必须以 [DONE] 收尾');
    assert.ok(chunks.some((c) => c !== '[DONE]' && /来自 flash/.test(c)), '转发的是降级轮内容');
    assert.ok(!chunks.some((c) => /403|not available/i.test(c)), '错误帧不得进下游');
  } finally {
    up.restore();
    process.env = save;
  }
});

test('端到端：开关关闭时行为与改动前逐字一致（只打一次上游、原错误原样抛出）', async () => {
  const save = { ...process.env };
  delete process.env.DUMATE_QWENWORK_MODEL_DEGRADE;
  delete process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN;
  resetPool();
  const up = fakeUpstream({ ok: 'flash' });
  try {
    const err = await expectError(() => qwen.chatCompletion(payload()));
    assert.deepStrictEqual(up.seen, ['pro'], '不得因为链存在而多打一次');
    // 全部账号都只栽在「模型不可用」→ 既有口径把它翻成 429（可重试语义，
    // 见 summarizeAccountErrors 的 quotaOrModel 分支）——这里锁的是**不变**
    assert.strictEqual(Number(err.statusCode), 429);
  } finally {
    up.restore();
    process.env = save;
  }
});

test('端到端：进程内直调带 `qwen/` 前缀也能按上游键找到链', async () => {
  const save = { ...process.env };
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE = '1';
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN = 'pro:flash';
  resetPool();
  const up = fakeUpstream({ ok: 'flash' });
  try {
    const out = await qwen.chatCompletion(payload({ model: 'qwen/pro' }), { onModelDegraded: () => {} });
    // 第 1 环按调用方原样发（前缀照旧），第 2 环是上游键
    assert.deepStrictEqual(up.seen, ['qwen/pro', 'flash']);
    assert.strictEqual(out.choices[0].message.content, '来自 flash');
  } finally {
    up.restore();
    process.env = save;
  }
});

test('端到端：链上所有模型都不可用 → 抛最后一个错误（不无限重试）', async () => {
  const save = { ...process.env };
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE = '1';
  process.env.DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN = 'pro:flash,flash:lite';
  resetPool();
  const up = fakeUpstream({ ok: '' });
  try {
    const err = await expectError(() => qwen.chatCompletion(payload()));
    assert.deepStrictEqual(up.seen, ['pro', 'flash', 'lite'], '每个模型各试一次，不重复');
    // 抛的是**最后一个模型**的错误封套（429，见上一条注释），不是第一个
    assert.strictEqual(Number(err.statusCode), 429);
    assert.ok(/lite/.test(err.message) || /Model is not available/.test(err.message), err.message);
  } finally {
    up.restore();
    process.env = save;
  }
});
