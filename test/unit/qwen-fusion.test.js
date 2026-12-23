// test/unit/qwen-fusion.test.js - 千问融合批次 2026-11-06（node:test）
//
// 来源：GitHub 检索 Buddy2api v2.2.17 / tang-bugu/dsh-connect-qwenwork 后的
// 融合清单。本文件覆盖四件改动的离线断言：
//   1. buildBody 的 is_vl 白名单补 qwen3.8-max-preview（cosy-sign/chat）
//   2. 签名头补全：x-request-id / cosy-machinetype / x-internal-model-key
//   3. exchange 失败文案分层 + 官方登录态收编兜底（auth.js）
//   4. ACP 建会话响应的 extra_data.mode 解析（acp.js）
const { test } = require('node:test');
const assert = require('assert');

const chat = require('../../src/qwenwork/chat');
const cosySign = require('../../src/qwenwork/cosy-sign');
const auth = require('../../src/qwenwork/auth');
const acp = require('../../src/qwenwork/acp');

// ---- 1. is_vl 白名单 ----

test('buildBody: is_vl 覆盖 pro / flash / qwen3.8-max-preview', () => {
  for (const key of ['pro', 'flash', 'qwen3.8-max-preview']) {
    const body = JSON.parse(chat.buildBody(key, { messages: [{ role: 'user', content: 'hi' }] }));
    assert.strictEqual(body.model_config.is_vl, true, `${key} 应为 is_vl=true`);
    assert.strictEqual(body.chat_context.extra.modelConfig.key, key);
  }
});

// ---- 2. 签名头补全 ----

test('prepareInfer: 补发 x-request-id / cosy-machinetype / cosy-machineos / traceparent / x-internal-model-key', () => {
  const { headers } = cosySign.prepareInfer({
    uid: 'u1', token: 't1', bodyJson: '{}', modelKey: 'pro', machineId: 'm1',
  });
  assert.strictEqual(headers['cosy-machinetype'], '5');
  // cosy-machineos 按本机平台生成（macOS / Linux 不再伪装 Windows）
  const expectedMachineOs = process.platform === 'win32' ? 'x86_64_win32'
    : process.platform === 'darwin' ? 'x86_64_darwin'
    : 'x86_64_linux';
  assert.strictEqual(headers['cosy-machineos'], expectedMachineOs);
  assert.ok(/^[0-9a-f-]{36}$/.test(headers['x-request-id']), 'x-request-id 应是 UUID');
  assert.strictEqual(headers['x-internal-model-key'], 'pro');
  assert.strictEqual(headers['x-model-key'], 'pro');
  // W3C traceparent：00-<32hex>-<16hex>-01
  assert.ok(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(headers.traceparent),
    `traceparent 形状: ${headers.traceparent}`);
});

test('prepareInfer: x-request-id 每次请求都是新的（请求级标识）', () => {
  const a = cosySign.prepareInfer({ uid: 'u', token: 't', bodyJson: '{}', modelKey: 'pro', machineId: 'm' });
  const b = cosySign.prepareInfer({ uid: 'u', token: 't', bodyJson: '{}', modelKey: 'pro', machineId: 'm' });
  assert.notStrictEqual(a.headers['x-request-id'], b.headers['x-request-id']);
});

// ---- 3. exchange 兜底 ----

const FUTURE_EXP = Date.now() + 3600 * 1000; // access 还有一个小时

function failingOnce(status, errorCode) {
  return async () => ({
    ok: false, error: `换票失败（${errorCode || `HTTP ${status}`}）`,
    expired: true, status, errorCode: errorCode || '',
  });
}

test('exchange: refresh 失效但 access 仍在有效期时，错误文案带「仍可用到」', async () => {
  const r = await auth.exchange(
    { refreshToken: 'old', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: failingOnce(401, 'INVALID_REFRESH_TOKEN'),
        // 必须注入 credentials：不注就走真模块 → decryptAuth 真读
        // %APPDATA%\QwenWorkCN\auth-v2.dat，而 credentials.aesKey() 会起 PowerShell
        // 子进程 —— 在装有千问客户端的机器上让 npm test 变慢且结果机器相关。
        // 本仓纪律见 docs/TEST-INDEX.md 开头（测试必须钉住环境）。
        credentials: {
          decryptAuth: () => { throw new Error('不应读取官方文件'); },
          encryptAuth: () => { throw new Error('不应写回'); },
        },
      },
    },
  );
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes('仍可用到'), `文案应有剩余时间: ${r.error}`);
  assert.ok(r.error.includes('网关请求暂不受影响'));
});

// 收编写回守卫的桩：让 decryptAuth 按调用次序返回不同 doc。
// 第 1 次 = 收编时读，第 2 次 = 换票成功后的写前重读。
// 数组耗尽后重复最后一个（多数用例只关心前两次）。
function credStub(docs, over = {}) {
  let i = 0;
  const reads = [];
  const writes = [];
  const next = typeof docs === 'function' ? docs : () => docs[Math.min(i, docs.length - 1)];
  return Object.assign({
    reads,
    writes,
    decryptAuth: () => {
      const d = next(i);
      reads.push(d);
      i++;
      if (d instanceof Error) throw d;
      return d;
    },
    encryptAuth: (doc) => writes.push(doc),
  }, over);
}

test('exchange: 401 且官方 refreshToken 已轮换 → 收编成功并写回官方文件', async () => {
  let calls = 0;
  // 两次读返回同一份：写前重读守卫通过 → 允许写回
  const cred = credStub([{ token: 'official-at', refreshToken: 'official-new-rt', user: { id: 'u1' } }]);
  const r = await auth.exchange(
    { id: 1, refreshToken: 'old-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async (a) => {
          calls++;
          if (calls === 1) return failingOnce(401)(a);
          assert.strictEqual(a.refreshToken, 'official-new-rt', '第二次刷新应使用官方 refreshToken');
          return { ok: true, patch: { accessToken: 'new-at', refreshToken: 'rotated-rt', expiresAt: Date.now() + 60000 } };
        },
        credentials: cred,
      },
    },
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.patch.adoptedFrom, 'official-desktop');
  assert.strictEqual(r.patch.accessToken, 'new-at');
  assert.strictEqual(cred.reads.length, 2, '收编读一次 + 写前重读一次');
  assert.strictEqual(cred.writes.length, 1, '收编后应写回官方 auth-v2.dat');
  assert.strictEqual(cred.writes[0].refreshToken, 'rotated-rt', '写回的是轮换后的新 refreshToken');
  assert.strictEqual(cred.writes[0].user.id, 'u1', '官方文件的其它字段保留');
});

// 写前重读守卫（2026-12-24 P1-3）：换票是 30s 量级的网络往返，官方客户端若在这
// 个窗口里自己刷新过，我们的 rename 会把它的更新整份打回旧值。
test('exchange: 换票期间官方文件被客户端改写（RT 变了）→ 放弃写回，收编结果不变', async () => {
  let calls = 0;
  const logs = [];
  const cred = credStub([
    { token: 'official-at', refreshToken: 'official-new-rt', user: { id: 'u1' } },
    // 重读：官方自己刷新过了，RT 已是第三方新值
    { token: 'client-new-at', refreshToken: 'client-rotated-rt', user: { id: 'u1' } },
  ]);
  const r = await auth.exchange(
    { id: 1, refreshToken: 'old-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => {
          calls++;
          if (calls === 1) return failingOnce(401)();
          return { ok: true, patch: { accessToken: 'new-at', refreshToken: 'rotated-rt', expiresAt: Date.now() + 60000 } };
        },
        credentials: cred,
        log: (m) => logs.push(m),
      },
    },
  );
  assert.strictEqual(calls, 2, '守卫只拦写回，不拦换票本身');
  assert.strictEqual(r.ok, true, '放弃写回不影响收编本身（自持存档照样落盘）');
  assert.strictEqual(r.patch.adoptedFrom, 'official-desktop');
  assert.strictEqual(r.patch.refreshToken, 'rotated-rt', '返回的 patch 形状不变（chat.js 依赖）');
  assert.strictEqual(cred.writes.length, 0, '官方已有新值时绝不能覆盖回去');
  assert.strictEqual(logs.length, 1, `放弃写回要有可见日志: ${JSON.stringify(logs)}`);
  assert.ok(/未写回/.test(logs[0]), `日志应说明未写回: ${logs[0]}`);
});

test('exchange: 写前重读失败（文件被删/改坏）→ 放弃写回并记日志，收编结果不变', async () => {
  let calls = 0;
  const logs = [];
  // 第 1 次读到好 doc，第 2 次重读抛错
  const cred = credStub([
    { token: 'official-at', refreshToken: 'official-new-rt', user: { id: 'u1' } },
    new Error('auth-v2.dat 不存在'),
  ]);
  const r = await auth.exchange(
    { id: 1, refreshToken: 'old-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => {
          calls++;
          if (calls === 1) return failingOnce(401)();
          return { ok: true, patch: { accessToken: 'new-at', refreshToken: 'rotated-rt' } };
        },
        credentials: cred,
        log: (m) => logs.push(m),
      },
    },
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(cred.writes.length, 0, '不知道官方那份现在是什么状态 → 宁可不写');
  assert.ok(logs.some((m) => /重读失败/.test(m)), `日志应带重读失败原因: ${JSON.stringify(logs)}`);
});

test('exchange: 写回抛异常（模拟 EPERM）→ 收编仍返回 ok，但产生可见日志', async () => {
  const logs = [];
  let calls = 0;
  const cred = credStub([{ token: 'official-at', refreshToken: 'official-new-rt', user: { id: 'u1' } }]);
  cred.encryptAuth = () => { throw new Error('EPERM: operation not permitted'); };
  const r = await auth.exchange(
    { id: 1, refreshToken: 'old-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => {
          calls++;
          if (calls === 1) return failingOnce(401)();
          return { ok: true, patch: { accessToken: 'new-at', refreshToken: 'rotated-rt' } };
        },
        credentials: cred,
        log: (m) => logs.push(m),
      },
    },
  );
  assert.strictEqual(r.ok, true, '写回失败不能把收编判成失败（行为与改动前一致）');
  assert.strictEqual(r.patch.adoptedFrom, 'official-desktop');
  assert.strictEqual(logs.length, 1, `写回失败不能再静默吞掉: ${JSON.stringify(logs)}`);
  assert.ok(logs[0].includes('EPERM'), `日志要带原始 e.message: ${logs[0]}`);
});

// 上游拒绝的另一种原文措辞（invalid_grant）。此前只有 INVALID_REFRESH_TOKEN + 401
// 那条路径被测过，而那条不注 credentials。判据层守卫在 credential-retired.test.js，
// 这里补的是「措辞 → adopt 全链路走通」。
test('exchange: 400 + invalid_grant 措辞 → 同样触发收编全链路并写回', async () => {
  let calls = 0;
  const cred = credStub([{ token: 'official-at', refreshToken: 'official-new-rt' }]);
  const r = await auth.exchange(
    { id: 1, refreshToken: 'old-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => {
          calls++;
          if (calls === 1) {
            return { ok: false, error: '换票失败（invalid_grant:refresh token 已失效）', expired: true, status: 400, errorCode: 'invalid_grant' };
          }
          return { ok: true, patch: { accessToken: 'new-at', refreshToken: 'rotated-rt' } };
        },
        credentials: cred,
      },
    },
  );
  assert.strictEqual(r.ok, true, 'invalid_grant 也是明确拒绝，应走收编');
  assert.strictEqual(r.patch.adoptedFrom, 'official-desktop');
  assert.strictEqual(cred.writes.length, 1);
});

test('exchange: 官方 refreshToken 与存档相同（没重新登录）→ 不收编', async () => {
  let refreshCalls = 0;
  const r = await auth.exchange(
    { refreshToken: 'same-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => { refreshCalls++; return failingOnce(401)(); },
        credentials: {
          decryptAuth: () => ({ token: 'at', refreshToken: 'same-rt' }),
          encryptAuth: () => { throw new Error('不应写回'); },
        },
      },
    },
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(refreshCalls, 1, '只刷一次，不收编');
  assert.strictEqual(r.patch, undefined);
});

test('exchange: uid 双侧都有且不一致 → 不收编（官方登录的是另一个账号）', async () => {
  let refreshCalls = 0;
  const r = await auth.exchange(
    { id: 1, uid: 'me', refreshToken: 'old-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => { refreshCalls++; return failingOnce(401)(); },
        credentials: {
          decryptAuth: () => ({ token: 'at', refreshToken: 'other-rt', user: { id: 'someone-else' } }),
          encryptAuth: () => { throw new Error('不应写回'); },
        },
      },
    },
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(refreshCalls, 1);
});

test('exchange: 非 401/403 的失败（网络/5xx）不触发收编', async () => {
  let refreshCalls = 0;
  const r = await auth.exchange(
    { refreshToken: 'old-rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => { refreshCalls++; return failingOnce(0)(); },
        credentials: {
          decryptAuth: () => { throw new Error('不应读取官方文件'); },
          encryptAuth: () => { throw new Error('不应写回'); },
        },
      },
    },
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(refreshCalls, 1);
});

test('exchange: 成功路径不做任何兜底', async () => {
  const r = await auth.exchange(
    { refreshToken: 'rt', expiresAt: FUTURE_EXP },
    {
      deps: {
        exchangeOnce: async () => ({ ok: true, patch: { accessToken: 'at', refreshToken: 'rt2' } }),
        credentials: {
          decryptAuth: () => { throw new Error('不应读取官方文件'); },
          encryptAuth: () => { throw new Error('不应写回'); },
        },
      },
    },
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.patch.adoptedFrom, undefined);
});

// ---- 4. ACP extra_data.mode ----

test('sessionModeOf: 顶层与 data 包裹两种形状都认', () => {
  assert.strictEqual(acp.sessionModeOf({ extra_data: { mode: 'flash' } }), 'flash');
  assert.strictEqual(acp.sessionModeOf({ data: { extra_data: { mode: 'pro' } } }), 'pro');
  assert.strictEqual(acp.sessionModeOf({ id: 's1' }), '');
  assert.strictEqual(acp.sessionModeOf(null), '');
});
