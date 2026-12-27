'use strict';
// test/p17-direct-real-failures.test.js - 直连通道**真实**失败分支（P17 条目①）
//
// 与 P16 的 test/p16-direct-inject.test.js 的区别：那里靠 env 注入钩子在
// handleDirectChannel 的 try 内抛一次错，只证明「收尾封套对不对」；本文件
// **完全不设 DUMATE_DIRECT_FAIL_INJECT**，走 provider / 路由层自己的失败分支。
//
// 两条真实路径（离线、确定性）：
//   A. 没有账号        → 路由层通道就绪判定（runtime.status().ready=false）→ 503
//   B. 账号齐全但全冷却 → provider 选号失败（pickCandidate → null）→ 429/503 + Retry-After
//
// 全程离线：账号是本地伪造记录，A 类根本不会发请求，B 类在选号阶段就失败，
// 不会有任何出站连接。网关用 test/helpers/start-gateway.js 起（随机试绑 +
// exitCode 检测 + /health role 校验）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p17-direct-0001';
// 前缀口径：千问是 `qwen/`（不是 `qwenwork/`，写错回 400 unknown_channel）
const MODELS = {
  qwenwork: 'qwen/pro',
  traework: 'traework/glm-5.2',
  qoder: 'qoder/gfmodel',
  workbuddy: 'workbuddy/glm-5.3',
};
const STORES = Object.keys(MODELS);

function request(port, pathname, headers, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const h = Object.assign({}, headers || {}, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
    });
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: h, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: t });
      });
    });
    r.setTimeout(15000, () => { r.destroy(); resolve({ status: -1, headers: {}, json: null, text: 'client_timeout' }); });
    r.on('error', (e) => resolve({ status: -2, headers: {}, json: null, text: e.message }));
    r.write(data);
    r.end();
  });
}

/** 三协议入口：同一条语义失败，各自该看到的封套形状 */
function protocolCases(model) {
  return [
    {
      protocol: 'openai',
      path: '/v1/chat/completions',
      body: { model, messages: [{ role: 'user', content: 'hi' }] },
      envelope: (j) => j && j.error, // OpenAI: {error:{message,type,code?}}
      typeOf: (j) => j.error.type,
    },
    {
      protocol: 'anthropic',
      path: '/v1/messages',
      body: { model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
      envelope: (j) => j && j.type === 'error' && j.error, // Anthropic: {type:'error',error:{type,message,code?}}
      typeOf: (j) => j.error.type,
    },
    {
      protocol: 'google',
      path: '/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
      body: { contents: [{ parts: [{ text: 'hi' }] }] },
      envelope: (j) => j && j.error && typeof j.error.code === 'number', // Google: 数值 code + status
      typeOf: (j) => j.error.status,
    },
  ];
}

function makeData(tag, opts = {}) {
  const dir = path.join(tmpDir('p17-direct-' + tag), 'data');
  fs.mkdirSync(dir, { recursive: true });
  if (!opts.accounts) return dir;
  const until = Date.now() + 45000;
  for (const s of STORES) {
    fs.writeFileSync(path.join(dir, s + '-accounts.json'), JSON.stringify({
      accounts: [{
        id: 1, uid: 'p17-u1', name: 'p17', enabled: true, modelEnabled: true,
        accessToken: 'p17-access', refreshToken: 'p17-refresh',
        region: 'cn', updated_at: Date.now(),
      }],
    }));
  }
  const accounts = {};
  for (const s of STORES) {
    accounts[s + ':1'] = {
      disabled: false, paused: false,
      cooldown: { kind: 'soft', until, reason: 'p17 test: all cooling' },
      updated_at: Date.now(), rev: 1,
    };
  }
  fs.writeFileSync(path.join(dir, 'pool-state.json'), JSON.stringify({ saved_at: Date.now(), accounts }));
  return dir;
}

function start9080(data) {
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 12000,
    makeEnv: (port) => Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
      DUMATE_WORKBUDDY_AUTOSTART: 'off',
      DUMATE_DUMATE_SOURCE: 'auto',
      // 关键：本文件测的是真实失败分支，绝不设 DUMATE_DIRECT_FAIL_INJECT
      DUMATE_DIRECT_FAIL_INJECT: '',
    }),
  });
}

const auth = (protocol) => (protocol === 'anthropic'
  ? { Authorization: 'Bearer ' + TOKEN, 'anthropic-version': '2023-06-01' }
  : { Authorization: 'Bearer ' + TOKEN });

test('P17-1a 没有账号：四通道 × 三协议都是 503 的协议封套，不编 Retry-After', async (t) => {
  const data = makeData('empty');
  const gw = await start9080(data);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    for (const channel of STORES) {
      for (const c of protocolCases(MODELS[channel])) {
        const r = await request(gw.port, c.path, auth(c.protocol), c.body);
        assert.strictEqual(r.status, 503,
          channel + '/' + c.protocol + ' 应为 503，实际 ' + r.status + '：' + r.text.slice(0, 160));
        assert.ok(c.envelope(r.json),
          channel + '/' + c.protocol + ' 封套形状不对：' + r.text.slice(0, 200));
        assert.match(String(c.typeOf(r.json)),
          /api_error|UNAVAILABLE/,
          channel + '/' + c.protocol + ' error.type：' + c.typeOf(r.json));
        assert.strictEqual(r.headers['retry-after'], undefined,
          channel + '/' + c.protocol + ' 上游没给时长就不许编 Retry-After');
        assert.ok(!/opts is not defined/.test(r.text),
          channel + '/' + c.protocol + ' 泄漏了内部 ReferenceError');
      }
    }
  } finally {
    gw.child.kill();
  }
});

test('P17-1b 账号齐全但全部软冷却：逐通道的真实选号失败状态码 + 冷却可读原因', async (t) => {
  const data = makeData('cooling', { accounts: true });
  const gw = await start9080(data);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  // 期望：软冷却（限流/模型级）→ 429 + Retry-After；硬状态（禁用/在途满/发不出去）→ 503
  const EXPECT = {
    qwenwork: { status: 429, retryAfter: true, message: /冷却/ },
    // P18-1：traework 与千问/Qoder/WorkBuddy 同口径——软冷却 429 + Retry-After（本批有意的口径变更）
    traework: { status: 429, retryAfter: true, message: /冷却|限流|可重试/ },
    qoder: { status: 429, retryAfter: true, message: /冷却|排队|限流/ },
    // workbuddy 与千问/Qoder 同口径：软冷却 429 + Retry-After（P17 修）
    workbuddy: { status: 429, retryAfter: true, message: /冷却|排队|限流/ },
  };
  try {
    for (const channel of STORES) {
      const want = EXPECT[channel];
      for (const c of protocolCases(MODELS[channel])) {
        const r = await request(gw.port, c.path, auth(c.protocol), c.body);
        const label = channel + '/' + c.protocol;
        assert.strictEqual(r.status, want.status,
          label + ' 应为 ' + want.status + '，实际 ' + r.status + '：' + r.text.slice(0, 200));
        assert.ok(c.envelope(r.json), label + ' 封套形状不对：' + r.text.slice(0, 200));
        assert.match(String(JSON.stringify(r.json)), want.message,
          label + ' 文案应说明冷却/禁用/在途满：' + r.text.slice(0, 200));
        assert.ok(!/opts is not defined/.test(r.text), label + ' 泄漏了内部 ReferenceError');
        const ra = r.headers['retry-after'];
        if (want.retryAfter) {
          assert.match(String(ra), /^[1-9]\d*$/, label + ' 429 必须带正整数 Retry-After（冷却剩余秒）');
          assert.ok(Number(ra) <= 120, label + ' Retry-After 不应超过冷却窗口：' + ra);
        } else {
          assert.strictEqual(ra, undefined, label + ' 非软冷却不编 Retry-After');
        }
        // 稳定 code：429 统一 rate_limit_exceeded，5xx 统一 upstream_error
        if (c.protocol !== 'google') {
          assert.strictEqual(r.json.error.code,
            want.status === 429 ? 'rate_limit_exceeded' : 'upstream_error',
            label + ' 稳定 code');
        }
      }
    }
  } finally {
    gw.child.kill();
  }
});
