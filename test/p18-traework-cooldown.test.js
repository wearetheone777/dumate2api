'use strict';
// test/p18-traework-cooldown.test.js - traework 选号失败必须分「软冷却」与「硬失效」（P18 条目①）
//
// 背景（P17 遗留①）：traework 的选号收场把「上游限流让我等 30 秒」和「账号被禁用/熔断/
// 在途满」压成同一句 503。二者对客户端的意义完全不同：前者客户端退避后能过（429 + Retry-After），
// 后者要么人去管理端处置、要么等到更久（503）。qoder / workbuddy 在 P17 已按这个口径拆开，
// traework 是最后一个混档的通道。
//
// 两条都是**真实分支**（不设 DUMATE_DIRECT_FAIL_INJECT）：
//   - 软冷却：pool-state 里账号 cooldown.kind='soft'，pickCandidate 选不出 → availability.softOnly
//   - 硬失效：pool-state 里账号 cooldown.kind='hard' → 只有「要人介入」这一类
// 全程离线：账号是本地伪造记录，选号阶段就失败，不会有任何出站连接。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p18-traework-0001';
const MODEL = 'traework/glm-5.2';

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

function protocolCases() {
  return [
    {
      protocol: 'openai',
      path: '/v1/chat/completions',
      body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
      code: (j) => j && j.error && j.error.code,
      typeOf: (j) => j && j.error && j.error.type,
    },
    {
      protocol: 'anthropic',
      path: '/v1/messages',
      body: { model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
      code: (j) => j && j.error && j.error.code,
      typeOf: (j) => j && j.error && j.error.type,
    },
    {
      protocol: 'google',
      path: '/v1beta/models/' + encodeURIComponent(MODEL) + ':generateContent',
      body: { contents: [{ parts: [{ text: 'hi' }] }] },
      code: (j) => j && j.error && j.error.code,
      typeOf: (j) => j && j.error && j.error.status,
    },
  ];
}

/** 造一份「账号在、但池状态把它挡住」的数据目录 */
function makeData(tag, coolKind) {
  const dir = path.join(tmpDir('p18-traework-' + tag), 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'traework-accounts.json'), JSON.stringify({
    accounts: [{
      id: 1, uid: 'p18-tw-u1', name: 'p18', enabled: true, modelEnabled: true,
      accessToken: 'p18-access', refreshToken: 'p18-refresh',
      region: 'cn', updated_at: Date.now(),
    }],
  }));
  const accounts = {
    'traework:1': {
      disabled: false, paused: false,
      cooldown: { kind: coolKind, until: Date.now() + 45000, reason: 'p18: pool blocked' },
      updated_at: Date.now(), rev: 1,
    },
  };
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
      DUMATE_DIRECT_FAIL_INJECT: '',
    }),
  });
}

const auth = (protocol) => (protocol === 'anthropic'
  ? { Authorization: 'Bearer ' + TOKEN, 'anthropic-version': '2023-06-01' }
  : { Authorization: 'Bearer ' + TOKEN });

test('P18-1a traework 全软冷却：429 + Retry-After（客户端可退避重试），三协议同判', async (t) => {
  const gw = await start9080(makeData('soft', 'soft'));
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    for (const c of protocolCases()) {
      const r = await request(gw.port, c.path, auth(c.protocol), c.body);
      const label = 'traework/' + c.protocol;
      assert.strictEqual(r.status, 429,
        label + ' 软冷却应为 429，实际 ' + r.status + '：' + r.text.slice(0, 200));
      assert.ok(r.json && r.json.error, label + ' 必须有协议封套：' + r.text.slice(0, 200));
      assert.ok(/冷却|限流|排队|可重试/.test(String(r.json.error.message)),
        label + ' 文案要说清是冷却：' + r.text.slice(0, 200));
      const ra = r.headers['retry-after'];
      assert.match(String(ra), /^[1-9]\d*$/, label + ' 429 必须带正整数 Retry-After，实际 ' + ra);
      assert.ok(Number(ra) <= 120, label + ' Retry-After 不应超过冷却窗口：' + ra);
      if (c.protocol !== 'google') {
        assert.strictEqual(c.code(r.json), 'rate_limit_exceeded', label + ' 稳定 code');
      } else {
        assert.strictEqual(c.code(r.json), 429, label + ' Google error.code 必须是数字 429');
        assert.strictEqual(c.typeOf(r.json), 'RESOURCE_EXHAUSTED', label + ' Google error.status');
      }
    }
  } finally {
    gw.child.kill();
  }
});

test('P18-1b traework 硬失效（熔断）：503 且不编 Retry-After，三协议同判', async (t) => {
  const gw = await start9080(makeData('hard', 'hard'));
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    for (const c of protocolCases()) {
      const r = await request(gw.port, c.path, auth(c.protocol), c.body);
      const label = 'traework/' + c.protocol;
      assert.strictEqual(r.status, 503,
        label + ' 硬失效应为 503，实际 ' + r.status + '：' + r.text.slice(0, 200));
      assert.strictEqual(r.headers['retry-after'], undefined,
        label + ' 硬失效不许编 Retry-After（会让客户端白等）');
      assert.ok(/冷却|禁用|在途满/.test(String(r.json && r.json.error && r.json.error.message)),
        label + ' 文案要能指向池状态：' + r.text.slice(0, 200));
      if (c.protocol !== 'google') {
        assert.strictEqual(c.code(r.json), 'upstream_error', label + ' 稳定 code');
      } else {
        assert.strictEqual(c.code(r.json), 503, label + ' Google error.code 必须是数字 503');
      }
    }
  } finally {
    gw.child.kill();
  }
});
