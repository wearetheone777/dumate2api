// test/unit/qwen-catalog-dynamic.test.js - 动态桌面模型目录（2026-12-30，P60 P1-⑤）
//
// 锁四件事：解析/合并的字段口径；成功→目录更新；失败/超时→回落静态表；
// TTL 与 stale-while-revalidate 不阻塞。全部离线（注入 deps.get）。
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

const modPath = require.resolve('../../src/qwenwork/chat-modes');

function fresh(env = {}) {
  delete require.cache[modPath];
  const prev = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const mod = require('../../src/qwenwork/chat-modes');
  return { mod, restore: () => { process.env = prev; delete require.cache[modPath]; } };
}

const ACCOUNT = { id: 1, accessToken: 'at' };
const CATALOG = {
  schema_version: 2,
  catalog: [
    {
      key: 'qwen4-max',
      is_vl: true,
      is_reasoning: true,
      max_input_tokens: 1000000,
      max_output_tokens: 65536,
      price_factor: 1.4,
      format: 'anthropic/messages',
      i18n: { display_name: { en: 'Qwen4-Max' } },
    },
    // 同 key 重复（standard + frontier）：取第一条
    { key: 'qwen4-max', is_vl: false, max_input_tokens: 500000, format: 'openai/chat-completions' },
    { key: 'glm-5.3', is_vl: false, format: 'openai/chat-completions', enable: true },
    { key: 'hidden', enable: false },
  ],
};

let ctx;
beforeEach(() => { ctx = fresh({ DUMATE_QWENWORK_DYNAMIC_CATALOG: undefined }); });
afterEach(() => { ctx.restore(); });

test('默认开（已核实路径/请求头/响应字段）', () => {
  assert.strictEqual(ctx.mod.enabled(), true);
});

test('env 0/off 关闭', () => {
  const off = fresh({ DUMATE_QWENWORK_DYNAMIC_CATALOG: '0' });
  try { assert.strictEqual(off.mod.enabled(), false); } finally { off.restore(); }
});

test('parseCatalog：去重取第一条、跳过 enable:false、字段归一', () => {
  const map = ctx.mod.parseCatalog(CATALOG);
  assert.strictEqual(map.size, 2);
  const q = map.get('qwen4-max');
  assert.strictEqual(q.isVl, true);
  assert.strictEqual(q.contextWindow, 1000000);
  assert.strictEqual(q.maxOutputTokens, 65536);
  assert.strictEqual(q.rate, 1.4);
  assert.strictEqual(q.protocol, 'messages');
  assert.strictEqual(map.get('glm-5.3').protocol, 'chat');
  assert.ok(!map.has('hidden'));
});

test('refresh 成功：缓存生效，maxOutputOf / isVlOf 可同步读', async () => {
  const r = await ctx.mod.refresh(ACCOUNT, {
    deps: { get: async () => ({ status: 200, raw: JSON.stringify(CATALOG) }) },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.count, 2);
  assert.strictEqual(ctx.mod.status().fresh, true);
  assert.strictEqual(ctx.mod.maxOutputOf('qwen4-max'), 65536);
  assert.strictEqual(ctx.mod.isVlOf('qwen4-max'), true);
  assert.strictEqual(ctx.mod.isVlOf('unknown'), null);
});

test('applyTo：能力位覆盖静态行，未知字段保持原值', () => {
  ctx.mod.parseCatalog(CATALOG); // 纯解析不写缓存 → 先 refresh
  return ctx.mod.refresh(ACCOUNT, {
    deps: { get: async () => ({ status: 200, raw: JSON.stringify(CATALOG) }) },
  }).then(() => {
    const rows = ctx.mod.applyTo([
      { key: 'qwen4-max', multimodal: false, contextWindow: 200000, protocol: 'chat', name: 'old' },
      { key: 'not-in-catalog', multimodal: true, contextWindow: 32768, name: 'keep' },
    ]);
    assert.strictEqual(rows[0].multimodal, true);
    assert.strictEqual(rows[0].contextWindow, 1000000);
    assert.strictEqual(rows[0].protocol, 'messages');
    assert.strictEqual(rows[0].name, 'Qwen4-Max');
    assert.strictEqual(rows[1].multimodal, true);
    assert.strictEqual(rows[1].contextWindow, 32768);
  });
});

test('refresh 失败（非 200 / 抛错 / 空目录）：静态表不受影响，记 lastError', async () => {
  let r = await ctx.mod.refresh(ACCOUNT, { deps: { get: async () => ({ status: 503, raw: '' }) } });
  assert.strictEqual(r.ok, false);
  assert.match(ctx.mod.status().lastError, /HTTP 503/);
  assert.strictEqual(ctx.mod.status().fresh, false);

  ctx.mod._reset();
  r = await ctx.mod.refresh(ACCOUNT, { deps: { get: async () => { throw new Error('boom'); } } });
  assert.strictEqual(r.ok, false);
  assert.match(ctx.mod.status().lastError, /boom/);

  ctx.mod._reset();
  r = await ctx.mod.refresh(ACCOUNT, { deps: { get: async () => ({ status: 200, raw: '{"catalog":[]}' }) } });
  assert.strictEqual(r.ok, false);
  assert.match(ctx.mod.status().lastError, /无可用条目/);
});

test('TTL 10 分钟：未过期不重复拉；过期后 maybeRefresh 才发', async () => {
  let calls = 0;
  const get = async () => {
    calls++;
    return { status: 200, raw: JSON.stringify(CATALOG) };
  };
  const t0 = 1_000_000;
  await ctx.mod.refresh(ACCOUNT, { deps: { get, now: () => t0 } });
  assert.strictEqual(calls, 1);
  ctx.mod.maybeRefresh(ACCOUNT, { now: () => t0 + 60_000 });
  assert.strictEqual(calls, 1, 'TTL 内不发');
  const p = ctx.mod.maybeRefresh(ACCOUNT, { now: () => t0 + 11 * 60_000, deps: { get } });
  assert.ok(p && typeof p.then === 'function', '过期后返回后台 Promise');
  await p;
  assert.strictEqual(calls, 2);
});

test('没有账号 / 已关闭：refresh 跳过、不发请求', async () => {
  let calls = 0;
  const get = async () => { calls++; return { status: 200, raw: '{}' }; };
  const r1 = await ctx.mod.refresh(null, { deps: { get } });
  assert.strictEqual(r1.skipped, 'no_account');
  const off = fresh({ DUMATE_QWENWORK_DYNAMIC_CATALOG: '0' });
  try {
    const r2 = await off.mod.refresh(ACCOUNT, { deps: { get } });
    assert.strictEqual(r2.skipped, 'disabled');
  } finally { off.restore(); }
  assert.strictEqual(calls, 0);
});

test('请求头：Bearer 账号 token + 桌面 X-QwenWork-* 头（不带 cosy-* 签名）', async () => {
  let seen = null;
  await ctx.mod.refresh(ACCOUNT, {
    deps: {
      get: async (url, headers) => {
        seen = { url, headers };
        return { status: 200, raw: JSON.stringify(CATALOG) };
      },
    },
  });
  assert.strictEqual(seen.headers.Authorization, 'Bearer at');
  assert.ok(seen.headers['X-QwenWork-Version'], '缺桌面版本头');
  assert.ok(!Object.keys(seen.headers).some((k) => k.toLowerCase().startsWith('cosy-')));
});
