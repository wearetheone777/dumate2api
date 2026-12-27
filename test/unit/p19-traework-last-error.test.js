'use strict';
// test/unit/p19-traework-last-error.test.js - traework「已选中账号后失败」的归因（P19 条目②）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { tmpDir } = require('../helpers/tmpdir');

const tmp = tmpDir('p19-traework-last-err');
process.env.DUMATE_ADMIN_DATA = tmp;
process.env.DUMATE_POOL_STATE = path.join(tmp, 'pool-state.json');
delete process.env.DUMATE_DIRECT_FAIL_INJECT;

const trae = require('../../src/traework');
const auth = require('../../src/traework/auth');
const chat = require('../../src/traework/chat');
const poolMod = require('../../src/pool');
const channelPool = require('../../src/channel-pool');

const realExchange = auth.exchange;
const realPostStream = chat.postStream;

test.after(() => {
  auth.exchange = realExchange;
  chat.postStream = realPostStream;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响结果 */ }
});

function seed(accounts) {
  fs.writeFileSync(auth.filePath(), JSON.stringify({ accounts }, null, 2));
  if (auth._resetCacheForTest) auth._resetCacheForTest();
  for (const id of [1, 2, 3]) {
    try { poolMod.pool.revive(channelPool.uidOf('traework', id)); } catch (e) { /* uid 不存在 */ }
  }
}

const PAYLOAD = { model: 'traework/glm-5.2', messages: [{ role: 'user', content: 'hi' }] };

test('P19-2a 账号凭证失效（换票被拒）→ 401 + code=auth_error', async () => {
  seed([{
    id: 1, uid: 'p19-u1', nickname: 'p19', enabled: true, modelEnabled: true,
    accessToken: 'expired-access', refreshToken: 'r', expiresAt: Date.now() - 86400000,
  }]);
  auth.exchange = async () => ({
    ok: false,
    error: 'HTTP 400 {"ResponseMetadata":{"Error":{"Code":"10101","Data":{"__Message.error":"refresh token is not matched to the account"}}}}',
  });
  let err = null;
  try { await trae.send(PAYLOAD, null, {}); } catch (e) { err = e; }
  assert.ok(err, '必须抛错（不能静默成功）');
  assert.strictEqual(err.statusCode, 401, '凭证失效是鉴权错误，不是 502/503：' + (err && err.message));
  assert.strictEqual(err.code, 'auth_error', '必须给明确的鉴权错误码：' + (err && err.code));
  assert.match(String(err.message), /凭证|重新登录/, '文案要能照做：' + (err && err.message));
});

test('P19-2b 上游真 5xx → 保留上游状态码与可重试语义', async () => {
  seed([{
    id: 1, uid: 'p19-u2', nickname: 'p19b', enabled: true, modelEnabled: true,
    // 7 天：needsRefresh 有 24 小时提前量，只给 1 天会触发真换票（= 出网）
    accessToken: 'live-access', refreshToken: 'r', expiresAt: Date.now() + 7 * 86400000,
  }]);
  auth.exchange = realExchange;
  chat.postStream = async () => ({
    stream: Readable.from(['{"error":"upstream exploded"}']),
    status: 503,
    error: '',
  });
  let err = null;
  try { await trae.send(PAYLOAD, null, {}); } catch (e) { err = e; }
  assert.ok(err, '必须抛错');
  assert.strictEqual(err.statusCode, 503, '真 5xx 保留上游状态码：' + (err && err.message));
  assert.notStrictEqual(err.code, 'auth_error', '真 5xx 不许被改成鉴权错误：' + (err && err.code));
});

test('P19-2c 归因判据是纯函数：refreshRejected / 401 / 403+凭证文案 才算鉴权', () => {
  const fn = trae.internals.isAuthFailure;
  assert.strictEqual(typeof fn, 'function', '需要可单测的归因判据');
  assert.strictEqual(fn(Object.assign(new Error('x'), { refreshRejected: true })), true);
  assert.strictEqual(fn(Object.assign(new Error('unauthorized'), { statusCode: 401 })), true);
  assert.strictEqual(fn(Object.assign(new Error('invalid token'), { statusCode: 403 })), true);
  assert.strictEqual(fn(Object.assign(new Error('boom'), { statusCode: 500 })), false, '5xx 不是鉴权失败');
  assert.strictEqual(fn(Object.assign(new Error('timeout'), { statusCode: 0 })), false, '超时不是鉴权失败');
  assert.strictEqual(fn(Object.assign(new Error('rate limited'), { statusCode: 429 })), false, '限流不是鉴权失败');
  assert.strictEqual(fn(null), false);
});
