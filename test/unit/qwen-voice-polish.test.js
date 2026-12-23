// test/unit/qwen-voice-polish.test.js - 语音润色（2026-11-01；P2 收口 2026-12-24）
//
// 候选序逐字对照解包 extractVoicePolishText（客户端 1.4.0 main.js）；
// 请求形状断言钉死 transcription XML 包裹（协议一部分）。
//
// P2 收口新增：401 换票重试**必须把轮换出的新 refreshToken 落盘**。以前这里只
// get() 不 patch()，新 RT 直接丢——上游目前容忍旧 RT 所以不炸，但那不是设计保证
// （`auth.js:318`），容忍一收这个号就「刚刷成功过却再也刷不动」。
// 与 `chat.js` 的 ensureAccount 同口径，这里锁住同一条不变量。
const { test } = require('node:test');
const assert = require('node:assert');
const voice = require('../../src/qwenwork/voice');

test('extractPolishedText：候选序与解包一致（messages 优先，result.content 居中）', () => {
  assert.equal(voice.extractPolishedText({ messages: '直接串' }), '直接串');
  assert.equal(voice.extractPolishedText({ message: 'msg' }), 'msg');
  assert.equal(voice.extractPolishedText({ text: 't' }), 't');
  assert.equal(voice.extractPolishedText({ result: { content: 'rc' } }), 'rc');
  assert.equal(voice.extractPolishedText({ result: { message: 'rm' } }), 'rm');
  assert.equal(voice.extractPolishedText({ data: { text: 'dt' } }), 'dt');
  // 高位候选空串时落到低位
  assert.equal(voice.extractPolishedText({ messages: '', text: 'fallback' }), 'fallback');
  // 全空如实 null（不编 0/空串）
  assert.equal(voice.extractPolishedText({}), null);
  assert.equal(voice.extractPolishedText(null), null);
  // 非字符串形状跳过
  assert.equal(voice.extractPolishedText({ messages: { deep: 'obj' } }), null);
});

test('extractPolishedText：前后空白裁剪', () => {
  assert.equal(voice.extractPolishedText({ text: '  你好  ' }), '你好');
});

// ==================== 401 换票重试的凭证落盘（P2 收口） ====================

/** 假 authStore + 假 postPolish：记录调用序列，不碰真实网络与存档 */
function harness({ firstStatus = 401, exOk = true, patchThrows = false } = {}) {
  const calls = [];
  const account = { id: 77, accessToken: 'old-at', refreshToken: 'old-rt' };
  const store = {
    get: (id) => (id === account.id ? { ...account, accessToken: 'new-at', refreshToken: 'new-rt' } : null),
    preferred: () => ({ ...account }),
    exchange: async (a) => {
      calls.push(['exchange', a.refreshToken]);
      return exOk
        ? { ok: true, patch: { accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: Date.now() + 3600000 } }
        : { ok: false, error: 'INVALID_REFRESH_TOKEN', status: 401, errorCode: 'INVALID_REFRESH_TOKEN' };
    },
    patch: (id, fields) => {
      calls.push(['patch', id, fields]);
      if (patchThrows) throw new Error('存档被占用');
      return { id };
    },
    isRefreshRejected: (r) => !!r && (r.status === 401 || r.errorCode === 'INVALID_REFRESH_TOKEN'),
  };
  const postPolish = async (token, body) => {
    calls.push(['post', token, body]);
    const n = calls.filter((c) => c[0] === 'post').length;
    if (n === 1 && firstStatus === 401) return { status: 401, json: null, raw: 'unauthorized' };
    return { status: 200, json: { messages: '润色后' }, raw: '{}' };
  };
  return { calls, store, postPolish };
}

test('401 换票成功后必须落盘轮换出的新 refreshToken（静默凭证泄漏的守卫）', async () => {
  const h = harness();
  const r = await voice.polishVoiceText('转写原文', { deps: { authStore: h.store, postPolish: h.postPolish } });
  assert.equal(r.ok, true, '重试应成功');
  assert.equal(r.text, '润色后');
  const patch = h.calls.find((c) => c[0] === 'patch');
  assert.ok(patch, '换票成功必须调 patch()，否则新 refreshToken 丢失');
  assert.equal(patch[1], 77, '按账号 id 写回');
  assert.equal(patch[2].refreshToken, 'new-rt', '轮换出的新 RT 必须落盘');
  assert.equal(patch[2].accessToken, 'new-at');
  assert.equal(patch[2].refreshRetiredAt, null, '刚换票成功说明凭证活着，退场标记要一并清掉（与 chat.js 同口径）');
  // 第二次请求用的是新 access token
  const posts = h.calls.filter((c) => c[0] === 'post');
  assert.equal(posts.length, 2, '401 只重试一次');
  assert.equal(posts[1][1], 'new-at', '重试必须用换出来的新 token');
});

test('请求形状：<transcription> XML 包裹是协议一部分', async () => {
  const h = harness({ firstStatus: 200 });
  await voice.polishVoiceText('  原始转写  ', { deps: { authStore: h.store, postPolish: h.postPolish } });
  const body = h.calls.find((c) => c[0] === 'post')[2];
  assert.equal(body.messages[0].role, 'user');
  assert.equal(body.messages[0].content, '<transcription>原始转写</transcription>');
  assert.ok(body.session_id && body.request_id, 'session_id / request_id 必填');
  assert.equal(h.calls.filter((c) => c[0] === 'exchange').length, 0, '非 401 不该换票');
});

test('换票失败：不写存档、不换 token 重试，如实回原错误', async () => {
  const h = harness({ exOk: false });
  const r = await voice.polishVoiceText('转写', { deps: { authStore: h.store, postPolish: h.postPolish } });
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
  assert.equal(h.calls.some((c) => c[0] === 'patch'), false, '换票失败绝不能写存档（会污染凭证）');
  assert.equal(h.calls.filter((c) => c[0] === 'post').length, 1, '换票失败不再重试');
});

test('落盘故障不影响本次重试（凭证已在内存里，软失败）', async () => {
  const h = harness({ patchThrows: true });
  const r = await voice.polishVoiceText('转写', { deps: { authStore: h.store, postPolish: h.postPolish } });
  assert.equal(r.ok, true, 'patch 抛错不能把用户这次润色请求打掉');
  assert.equal(r.text, '润色后');
});

test('无可用账号：503 且不发网络请求（不猜凭证）', async () => {
  const h = harness();
  const emptyStore = { ...h.store, preferred: () => null, get: () => null };
  const r = await voice.polishVoiceText('转写', { deps: { authStore: emptyStore, postPolish: h.postPolish } });
  assert.equal(r.ok, false);
  assert.equal(r.status, 503);
  assert.equal(h.calls.length, 0, '没账号就不该有任何外呼');
});

test('空文本 400（不调任何凭证路径）', async () => {
  const h = harness();
  const r = await voice.polishVoiceText('   ', { deps: { authStore: h.store, postPolish: h.postPolish } });
  assert.equal(r.status, 400);
  assert.equal(h.calls.length, 0);
});
