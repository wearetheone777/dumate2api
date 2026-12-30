// test/unit/qwen-upstream-status.test.js - 千问应用链路的 HTTP 状态码归一（P64，2026-12-31）
//
// P63 §3.4 实测：`index.runOnce` 只经 `upstream-errors.envelopeStatus(raw)` 判错，
// 从不看 `chat.post` / `chat.postStream` 返回的 `res.status`。上游回 4xx/5xx 但
// 响应体是空串 / HTML 拦截页 / 非信封 JSON（`{"success":false}`）时，信封判据
// 一个字都认不出 → 聚合出空回答并**当成功返回**（`ok:true`、空正文、无账单行）。
//
// 本文件先红后绿（修前前三种形态全红）：
//   1. 非流式：401+空体 / 401+{"success":false} / 500+HTML → 必须按上游错误抛；
//   2. 非流式：401+{"code":401} 的既有判错行为逐字不变（回归）；
//   3. 流式：同样三格——postStream 对非 2xx 不吐帧、只回原文（否则补出的
//      [DONE] 会让客户端看到一个「成功的空流」）；
//   4. 成功路径不变：200 流式/非流式照常出内容。
//
// 打桩方式：`https.request`（真实 post / postStream 的唯一出口）按用例伪造响应，
// 状态码与响应体都是真的走到了生产代码；chat.ensureAccount /
// bridge.prepareInferAsync / credits.capture 打桩，避免真凭证与 wasm 签名。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const https = require('https');

// env 必须先于任何 src 模块加载（数据目录在 require 时固化）
const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-qwen-upstream-status');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;           // 宿主 env 里若配了代理不得影响用例

const authStore = require('../../src/qwenwork/auth');
const bridge = require('../../src/qwenwork/bridge');
const chat = require('../../src/qwenwork/chat');
const credits = require('../../src/qwenwork/credits');
const { pool } = require('../../src/pool');
const channelPool = require('../../src/channel-pool');

const ACCOUNT = {
  id: 7101,
  uid: 'uid-qw-status',
  nickname: '千问状态码用例',
  accessToken: 'at',
  refreshToken: 'rt',
  machineId: 'mid',
  // 未来过期：跳过换票（needsRefresh=false），本用例不碰真凭证
  expiresAt: Date.now() + 3600 * 1000,
};
fs.writeFileSync(authStore.filePath(), JSON.stringify({ accounts: [ACCOUNT] }), 'utf8');

// ---- 打桩（只替掉出网与签名，判定链全走真代码）----
chat.ensureAccount = async () => ACCOUNT;
bridge.prepareInferAsync = async ({ bodyJson }) => ({
  url: 'https://chat.invalid/infer', body: bodyJson, headers: {},
});
credits.capture = () => Promise.resolve();

const qwen = require('../../src/qwenwork');

const realRequest = https.request;

/**
 * 伪造一次上游响应。按小片切 chunk 回放——跨 chunk 的多字节字符会落到真实的
 * StringDecoder 路径上（与真机一致）。
 */
function fakeResponse(statusCode, body, { chunk = 3 } = {}) {
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.headers = {};
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        for (let i = 0; i < body.length; i += chunk) {
          res.emit('data', Buffer.from(body.slice(i, i + chunk)));
        }
        res.emit('end');
      });
    };
    // 先交响应对象、再回放数据（真实网络也是这个顺序）
    setImmediate(() => cb(res));
    return req;
  };
  return { restore: () => { https.request = realRequest; } };
}

/** 每次失败都会喂池（401 → session_dead 计数、5xx → 熔断），用例之间必须复活 */
function resetPool() {
  pool.revive(channelPool.uidOf('qwenwork', ACCOUNT.id));
  channelPool._stickyClear();
}

async function expectError(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  assert.fail('预期抛出上游错误，实际成功返回（P63 §3.4 的「空回答成功」）');
}

const payload = (extra = {}) => ({
  model: 'qwen/pro',
  messages: [{ role: 'user', content: '你好' }],
  ...extra,
});

// ---------------------------------------------------------------------------
// 1. 非流式：非 2xx 且信封认不出来 → 必须按上游错误抛
// ---------------------------------------------------------------------------
for (const [name, status, body] of [
  ['401 + 空体', 401, ''],
  ['401 + {"success":false}', 401, '{"success":false,"message":"auth failed"}'],
  ['500 + HTML 拦截页', 500, '<html><body><h1>502 Bad Gateway</h1></body></html>'],
]) {
  test(`非流式：${name} → 抛 statusCode=${status}，不再空回答成功`, async () => {
    resetPool();
    const f = fakeResponse(status, body);
    try {
      const err = await expectError(() => qwen.chatCompletion(payload()));
      assert.strictEqual(Number(err.statusCode), status, `期望 ${status}，实际 ${err && err.statusCode}`);
    } finally { f.restore(); }
  });
}

test('非流式：401 + {"code":401} 的既有信封判错行为不变（状态码 + 原因透传）', async () => {
  resetPool();
  const f = fakeResponse(401, '{"code":401,"message":"token expired"}');
  try {
    const err = await expectError(() => qwen.chatCompletion(payload()));
    assert.strictEqual(Number(err.statusCode), 401);
    assert.ok(/token expired/.test(err.message), `原因应透传：${err.message}`);
  } finally { f.restore(); }
});

// ---------------------------------------------------------------------------
// 2. 流式：同一批形态（postStream 不能把非 2xx 体当流，也不许补 [DONE]）
// ---------------------------------------------------------------------------
for (const [name, status, body] of [
  ['401 + 空体', 401, ''],
  ['401 + {"success":false}', 401, '{"success":false}'],
  ['500 + HTML 拦截页', 500, '<html><body>denied</body></html>'],
]) {
  test(`流式：${name} → 抛 statusCode=${status}，且一帧都不下发`, async () => {
    resetPool();
    const f = fakeResponse(status, body);
    const chunks = [];
    try {
      const err = await expectError(() => qwen.chatCompletionStream(
        payload({ stream: true }), (c) => chunks.push(c),
      ));
      assert.strictEqual(Number(err.statusCode), status, `期望 ${status}，实际 ${err && err.statusCode}`);
      assert.deepStrictEqual(chunks, [], '非 2xx 体绝不进 onChunk（尤其不许补 [DONE]）');
    } finally { f.restore(); }
  });
}

// ---------------------------------------------------------------------------
// 3. 成功路径不变（200 照常工作；账单/修复接线在别的用例里锁）
// ---------------------------------------------------------------------------
test('成功路径不变：非流式 200 + SSE 帧照常聚合', async () => {
  resetPool();
  const frame = JSON.stringify({
    choices: [{ index: 0, delta: { content: '你好呀' }, finish_reason: 'stop' }],
  });
  const f = fakeResponse(200, `data: ${frame}\n\n`);
  try {
    const out = await qwen.chatCompletion(payload());
    assert.strictEqual(out.choices[0].message.content, '你好呀');
  } finally { f.restore(); }
});

test('成功路径不变：流式 200 + SSE 帧逐块下发并以 [DONE] 收尾', async () => {
  resetPool();
  const frame = JSON.stringify({
    choices: [{ index: 0, delta: { content: '流式正文' }, finish_reason: 'stop' }],
  });
  const f = fakeResponse(200, `data: ${frame}\n\n`);
  const chunks = [];
  try {
    await qwen.chatCompletionStream(payload({ stream: true }), (c) => chunks.push(c));
    assert.ok(chunks.includes('[DONE]'), '必须补 [DONE] 收尾');
    assert.ok(chunks.some((c) => c !== '[DONE]' && /流式正文/.test(c)), '正文帧已下发');
  } finally { f.restore(); }
});
