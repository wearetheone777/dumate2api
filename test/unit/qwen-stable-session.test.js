// test/unit/qwen-stable-session.test.js - 千问「确定性会话 UUID」（P66 ②，默认关）
//
// 背景（2026-12-30 调研 #12，核实自 VVVVVVVILK/QwenWork2API 的
// `NormalizeDesktopSessionUUID` 与 thelazylancer/cpa-qwenwork 的
// `normalizeAccountSessionUUID`）：无状态客户端每轮重发全历史，而
// `index.runOnce` 在客户端没给 `session_id` 时**每次随机一个新 uuid**——
// 同一个对话在协议眼里永远是「新会话」，上游 Prompt Cache 一次也吃不到。
// 两边社区实现同一套做法：由**轮次间不变的部分**推导一个 v4 形状 UUID。
//
// 三条不变量（本文件锁住）：
//   1. 同一个对话两轮同一个 id（第 1 轮没有 assistant、第 2 轮有——必须一致，
//      否则「第 2 轮起才有缓存」正是最该省的那一轮）；
//   2. 不同对话、不同账号 → 不同 id（账号混进去：切号后不该复用别人的会话）；
//   3. 客户端显式给了 `session_id` 时永远优先；开关关闭时不产生任何 id
//      （调用方回落到原来的 `crypto.randomUUID()`，行为逐字不变）。
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-qwen-session');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_QWENWORK_STABLE_SESSION;

const sessionUuid = require('../../src/qwenwork/session-uuid');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ENV = 'DUMATE_QWENWORK_STABLE_SESSION';

const conversation = (extra = []) => ({
  model: 'qwen/pro',
  messages: [{ role: 'user', content: '帮我写一个排序函数' }, ...extra],
});
const round2 = {
  model: 'qwen/pro',
  messages: [
    { role: 'user', content: '帮我写一个排序函数' },
    { role: 'assistant', content: '好的，这是实现……' },
    { role: 'user', content: '改成降序' },
  ],
};

/**
 * 在指定开关状态下跑一个用例，结束后恢复原值。
 *
 * **异步用例必须等 promise 落定再恢复**：`env` 是在 await 之后才被读的
 * （session-uuid 每次现读），同步 finally 会在第一个 await 处就把 env 改回去，
 * 用例于是静默跑在错误状态下。
 */
function withSwitch(on, fn) {
  const save = process.env[ENV];
  if (on) process.env[ENV] = '1';
  else delete process.env[ENV];
  const restore = () => {
    if (save === undefined) delete process.env[ENV];
    else process.env[ENV] = save;
  };
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(restore);
  restore();
  return out;
}

// ---------------------------------------------------------------------------
// 1. 形状与确定性
// ---------------------------------------------------------------------------
test('id 是 v4 形状 UUID（上游认的形态，不是随便一段 hash）', () => {
  const id = sessionUuid.fromSeed('m:abc123', 42);
  assert.match(id, UUID_V4);
  assert.strictEqual(id, sessionUuid.fromSeed('m:abc123', 42), '同一输入必须同一 id');
});

test('不同账号、不同对话 → 不同 id（账号混入种子：切号不复用别人的会话）', () => {
  const base = sessionUuid.fromSeed('m:abc123', 42);
  assert.notStrictEqual(base, sessionUuid.fromSeed('m:abc123', 43));
  assert.notStrictEqual(base, sessionUuid.fromSeed('m:abc124', 42));
  assert.strictEqual(sessionUuid.fromSeed('', 42), '', '空种子不产生 id');
});

// ---------------------------------------------------------------------------
// 2. 轮次不变性（Prompt Cache 复用的前提）
// ---------------------------------------------------------------------------
test('同对话两轮同一个 id：第 2 轮多了 assistant 与新的 user，id 不变', () => withSwitch(true, () => {
  const a = sessionUuid.sessionIdFor(conversation(), 42);
  const b = sessionUuid.sessionIdFor(round2, 42);
  assert.match(a, UUID_V4);
  assert.strictEqual(a, b);
}));

test('首条 user 或 system 变了 → 不同 id（不同会话必须分开）', () => withSwitch(true, () => {
  const a = sessionUuid.sessionIdFor(conversation(), 42);
  const other = sessionUuid.sessionIdFor({
    model: 'qwen/pro',
    messages: [{ role: 'user', content: '帮我写一个排序函数（另一个项目）' }],
  }, 42);
  assert.notStrictEqual(a, other);

  const withSystem = sessionUuid.sessionIdFor({
    ...conversation(),
    system: '你是一个严谨的代码审查员',
  }, 42);
  assert.notStrictEqual(a, withSystem);
}));

test('没有首条 user（形状不认识）→ 不产生 id，由调用方回落随机', () => withSwitch(true, () => {
  assert.strictEqual(sessionUuid.sessionIdFor({ messages: [] }, 42), '');
  assert.strictEqual(sessionUuid.sessionIdFor({ messages: [{ role: 'assistant', content: 'hi' }] }, 42), '');
  assert.strictEqual(sessionUuid.sessionIdFor(null, 42), '');
}));

// ---------------------------------------------------------------------------
// 3. 显式 session_id 永远优先；开关关闭时什么都不给
// ---------------------------------------------------------------------------
test('客户端显式给了 session_id → 原样使用（开关开着也一样）', () => withSwitch(true, () => {
  const payload = { ...conversation(), session_id: 'client-owned-session' };
  assert.strictEqual(sessionUuid.sessionIdFor(payload, 42), 'client-owned-session');
}));

test('开关关闭（默认）→ 返回空串，调用方走原随机 UUID', () => withSwitch(false, () => {
  assert.strictEqual(sessionUuid.enabled(), false);
  assert.strictEqual(sessionUuid.sessionIdFor(conversation(), 42), '');
  // 显式 session_id 与开关无关：关闭时也照用（现状语义不变）
  assert.strictEqual(
    sessionUuid.sessionIdFor({ ...conversation(), session_id: 'explicit' }, 42),
    'explicit',
  );
}));

test('开关打开 → 产生稳定 id', () => withSwitch(true, () => {
  assert.strictEqual(sessionUuid.enabled(), true);
  const id = sessionUuid.sessionIdFor(conversation(), 42);
  assert.match(id, UUID_V4);
  assert.strictEqual(id, sessionUuid.sessionIdFor(conversation(), 42));
}));

// ---------------------------------------------------------------------------
// 4. 接线（index.runOnce → chat.buildBody）：真实请求体里的 session_id
//
// 模块本身正确不等于接上了：P64 的教训是「函数写对、调用点没接」。这里用
// 假上游（只替掉出网与签名）跑两轮真实请求，直接从请求体里读 session_id。
// ---------------------------------------------------------------------------
const fs = require('fs');
const { EventEmitter } = require('events');
const https = require('https');

const authStore = require('../../src/qwenwork/auth');
const bridge = require('../../src/qwenwork/bridge');
const chat = require('../../src/qwenwork/chat');
const credits = require('../../src/qwenwork/credits');
const { pool } = require('../../src/pool');
const channelPool = require('../../src/channel-pool');

const ACCOUNT = {
  id: 7401,
  uid: 'uid-qw-session',
  nickname: '千问会话用例',
  accessToken: 'at',
  refreshToken: 'rt',
  machineId: 'mid',
  expiresAt: Date.now() + 3600 * 1000,
};
fs.writeFileSync(authStore.filePath(), JSON.stringify({ accounts: [ACCOUNT] }), 'utf8');

chat.ensureAccount = async () => ACCOUNT;
bridge.prepareInferAsync = async ({ bodyJson }) => ({
  url: 'https://chat.invalid/infer', body: bodyJson, headers: {},
});
credits.capture = () => Promise.resolve();

const qwen = require('../../src/qwenwork');
const realRequest = https.request;

/** 假上游：记录每个请求体里的 session_id，回一帧正文 */
function fakeUpstream() {
  const bodies = [];
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    res.headers = {};
    res.statusCode = 200;
    req.body = '';
    req.write = (b) => { req.body += String(b); };
    req.destroy = () => {};
    setImmediate(() => cb(res));
    req.end = () => {
      bodies.push(JSON.parse(req.body || '{}'));
      const payload = `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: '好' }, finish_reason: 'stop' }],
      })}\n\n`;
      setImmediate(() => {
        res.emit('data', Buffer.from(payload));
        res.emit('end');
      });
    };
    return req;
  };
  return { bodies, restore: () => { https.request = realRequest; } };
}

function resetPool() {
  pool.revive(channelPool.uidOf('qwenwork', ACCOUNT.id));
  channelPool._stickyClear();
}

test('接线：开关打开时两轮真实请求的 session_id 相同（第 2 轮带 assistant）', () => withSwitch(true, async () => {
  resetPool();
  const up = fakeUpstream();
  try {
    await qwen.chatCompletion(conversation());
    await qwen.chatCompletion(round2);
    assert.strictEqual(up.bodies.length, 2);
    const [a, b] = up.bodies.map((x) => x.session_id);
    assert.match(a, UUID_V4);
    assert.strictEqual(a, b, '两轮必须是同一个会话（否则 Prompt Cache 复用不成立）');
    // request_id 仍每轮新生成（它是单次请求的标识，不是会话）
    assert.notStrictEqual(up.bodies[0].request_id, up.bodies[1].request_id);
  } finally { up.restore(); }
}));

test('接线：开关关闭时两轮仍是两个随机 session_id（行为与改动前一致）', () => withSwitch(false, async () => {
  resetPool();
  const up = fakeUpstream();
  try {
    await qwen.chatCompletion(conversation());
    await qwen.chatCompletion(conversation());
    const [a, b] = up.bodies.map((x) => x.session_id);
    assert.match(a, UUID_V4);
    assert.notStrictEqual(a, b, '关闭时必须每个请求一个新 uuid');
  } finally { up.restore(); }
}));
