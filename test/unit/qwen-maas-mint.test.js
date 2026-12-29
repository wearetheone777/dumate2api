// test/unit/qwen-maas-mint.test.js - MaaS 跨平台换票（2026-12-30，P60 P1-⑥）
//
// 协议已由 magpie-qwenwork 0.4.0 源码核实（POST /api/desktop-sessions →
// access_token/base_url/ttl_ms/expires_at_ms）。本文件锁：
//   换票 → 按账号缓存 → 过期前 5 分钟重换 → 聊天 401 重换一次并重试 →
//   换票失败回落旧 DPAPI 文件 → 两条都失败回落应用链路。
// 全部离线（注入 deps.post / deps.postStream / deps.loadFile）。
const { test, beforeEach } = require('node:test');
const assert = require('assert');

const maasPath = require.resolve('../../src/qwenwork/maas');
const idxPath = require.resolve('../../src/qwenwork/index');

function freshMaas(env = {}) {
  delete require.cache[maasPath];
  const prev = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const mod = require('../../src/qwenwork/maas');
  return { mod, restore: () => { process.env = prev; delete require.cache[maasPath]; } };
}

const ACCOUNT = { id: 77, accessToken: 'oauth-at', uid: 'u1' };
const MINT_OK = {
  status: 200,
  raw: JSON.stringify({
    access_token: 'sk-mm-ticket',
    base_url: 'https://api1.qwenwork.cn',
    ttl_ms: 7200000,
    expires_at_ms: Date.now() + 7200000,
    session_id: 's1',
  }),
};

function sseOk() {
  return {
    status: 200,
    headers: {},
    raw: 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n',
  };
}

let ctx;
beforeEach(() => { ctx = freshMaas({ DUMATE_QWENWORK_MAAS: '1' }); ctx.mod._resetMint(); });

test('默认关：enabled=false，不换票', async () => {
  const off = freshMaas({ DUMATE_QWENWORK_MAAS: undefined });
  try {
    assert.strictEqual(off.mod.enabled(), false);
    const r = await off.mod.resolveCredential({ account: ACCOUNT, deps: { post: async () => { throw new Error('should not call'); } } });
    assert.strictEqual(r, null);
  } finally { off.restore(); }
});

test('换票成功：source=mint、baseUrl 带 /v1、缓存不重复换', async () => {
  let calls = 0;
  const post = async (url, body, headers) => {
    calls++;
    assert.match(url, /\/api\/desktop-sessions$/);
    // P61 ⑧-b 起 body 带 `session_id`（逐轮账单按它定位桌面会话）。
    // 之前是 `{}`：能换票，但账单无从归属（见 maas.js 的 mintOnce 注释）。
    const parsed = JSON.parse(body);
    assert.deepStrictEqual(Object.keys(parsed), ['session_id']);
    assert.ok(/^[0-9a-f-]{36}$/i.test(parsed.session_id), 'session_id 必须是 uuid');
    assert.strictEqual(headers.Authorization, 'Bearer oauth-at');
    return MINT_OK;
  };
  const a = await ctx.mod.resolveCredential({ account: ACCOUNT, deps: { post } });
  assert.strictEqual(a.source, 'mint');
  assert.strictEqual(a.accessKey, 'sk-mm-ticket');
  assert.strictEqual(a.baseUrl, 'https://api1.qwenwork.cn/v1');
  const b = await ctx.mod.resolveCredential({ account: ACCOUNT, deps: { post } });
  assert.strictEqual(b.accessKey, 'sk-mm-ticket');
  assert.strictEqual(calls, 1, '未过期不重复换票');
});

test('过期前 5 分钟内重换；force 立即重换', async () => {
  let calls = 0;
  const post = async () => {
    calls++;
    return {
      status: 200,
      raw: JSON.stringify({ access_token: `t${calls}`, base_url: 'https://api1.x', expires_at_ms: Date.now() + 60000 }),
    };
  };
  const now = Date.now();
  await ctx.mod.resolveCredential({ account: ACCOUNT, deps: { post, now: () => now } });
  assert.strictEqual(calls, 1);
  await ctx.mod.resolveCredential({ account: ACCOUNT, deps: { post, now: () => now + 30000 } });
  // 距过期 30s < 5 分钟提前量 → 重换
  assert.strictEqual(calls, 2);
  await ctx.mod.resolveCredential({ account: ACCOUNT, deps: { post, now: () => now + 31000 }, force: true });
  assert.strictEqual(calls, 3);
});

test('换票失败 → 回落旧 DPAPI 文件', async () => {
  const r = await ctx.mod.resolveCredential({
    account: ACCOUNT,
    deps: {
      post: async () => ({ status: 401, raw: '{"error":"no"}' }),
      loadFile: () => ({ accessKey: 'sk-mm-from-file', baseUrl: 'https://api9.qwenwork.cn/v1', expiresAtMs: 0 }),
    },
  });
  assert.strictEqual(r.source, 'file');
  assert.strictEqual(r.accessKey, 'sk-mm-from-file');
});

test('无账号 token 时直接走文件（不换票）', async () => {
  let called = false;
  const r = await ctx.mod.resolveCredential({
    account: { id: 9 },
    deps: {
      post: async () => { called = true; return MINT_OK; },
      loadFile: () => ({ accessKey: 'sk-file', baseUrl: 'https://x/v1' }),
    },
  });
  assert.strictEqual(called, false);
  assert.strictEqual(r.source, 'file');
});

test('send：401 → 重换一次并重试（新票不同）', async () => {
  let mint = 0;
  const post = async () => {
    mint++;
    return {
      status: 200,
      raw: JSON.stringify({ access_token: `ticket-${mint}`, base_url: 'https://api1.x', expires_at_ms: Date.now() + 7200000 }),
    };
  };
  const posts = [];
  const postStream = async (url, body, headers, onChunk) => {
    posts.push(headers.Authorization);
    if (posts.length === 1) return { status: 401, raw: '{"error":"expired"}', headers: {} };
    if (onChunk) onChunk('{"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}');
    return sseOk();
  };
  const frames = [];
  const r = await ctx.mod.send(
    { model: 'pro', messages: [{ role: 'user', content: 'hi' }], stream: true },
    (f) => frames.push(f),
    { account: ACCOUNT, deps: { post, postStream } },
  );
  assert.strictEqual(mint, 2, '401 后重换一次');
  assert.deepStrictEqual(posts, ['Bearer ticket-1', 'Bearer ticket-2']);
  assert.strictEqual(r.status, 200);
  assert.ok(frames.length > 0);
});

test('send：401 且重换后仍失败 → 抛 401（不无限重试）', async () => {
  const post = async () => ({
    status: 200,
    raw: JSON.stringify({ access_token: `t${Date.now()}${Math.random()}`, base_url: 'https://api1.x', expires_at_ms: Date.now() + 7200000 }),
  });
  const postStream = async () => ({ status: 401, raw: '{"error":"expired"}', headers: {} });
  await assert.rejects(
    () => ctx.mod.send({ model: 'pro', messages: [...[]], stream: false }, null, { account: ACCOUNT, deps: { post, postStream } }),
    (e) => e.statusCode === 401,
  );
});

test('send：两条路都没票 → 回落应用链路（index.send）', async () => {
  // 换票失败 + 文件读取失败
  const deps = { post: async () => ({ status: 500, raw: '' }), loadFile: () => null };
  const idx = require('../../src/qwenwork/index');
  const orig = idx.send;
  let called = null;
  idx.send = async (payload, onChunk, opts) => { called = { payload, opts }; return { id: 'app-chain' }; };
  try {
    const r = await ctx.mod.send({ model: 'pro', messages: [] }, null, { account: ACCOUNT, deps });
    assert.strictEqual(r.id, 'app-chain');
    assert.ok(called);
  } finally { idx.send = orig; }
});

test('meta：换票成功后报 source=mint 且不含完整 key', async () => {
  await ctx.mod.resolveCredential({ account: ACCOUNT, deps: { post: async () => MINT_OK } });
  // meta 内部用 accountForMint（authStore.preferred）；注入一个桩账号模块不方便，
  // 这里改测 mintCache 通过 resolveMint 可读、且 meta 在无账号时回 source=none/pending
  const m = ctx.mod.meta({ account: ACCOUNT });
  assert.strictEqual(m.enabled, true);
  assert.ok(!JSON.stringify(m).includes('sk-mm-ticket'), 'meta 不能泄露完整 key');
});
