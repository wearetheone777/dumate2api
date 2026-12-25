'use strict';
// test/p18-google-stream.test.js - 直连 Google :streamGenerateContent 不许回 200 空体（P18 条目②）
//
// 背景（P17 遗留②）：直连通道请求 Google 流式时，同一条失败在非流式与 OpenAI 流式上都是
// 503，只有 Google 流式回 **200 + 0 字节**——客户端看到「模型什么都没说」，埋点记成功。
//
// 根因：translateStreamToGoogle 一进来就 safeWriteHead(200)，provider 在首帧前失败时
// 头已发出、Google 翻译器的错误路径只能 safeEnd()（Google SSE 没有 event:error 的等价物），
// 于是 200 + 空体。修法：**延迟发头到第一帧**，零帧收尾回 502 Google 封套。
//
// 三条覆盖：
//   1) 翻译器零帧 → 502 + Google 封套（单元，进程内）
//   2) 翻译器有帧 → 200 + 非空 SSE（单元，防「修空体把正常流也打死」）
//   3) 直连全软冷却 + 真实 HTTP → 429 + Retry-After + Google 封套（不再 200）
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const http = require('http');
const google = require('../src/google');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const NL = String.fromCharCode(10);

function mockRes() {
  const out = { status: null, headers: {}, body: '' };
  return {
    out,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    _cors: {},
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; this.headersSent = true; },
    write(chunk) { out.body += String(chunk); this.headersSent = true; return true; },
    end(chunk) { if (chunk !== undefined) out.body += String(chunk); this.writableEnded = true; },
  };
}

test('P18-2a 翻译器：上游一帧都没给 → 502 Google 封套，不是 200 空体', () => {
  const res = mockRes();
  let doneStatus = null;
  const up = new EventEmitter();
  google.translateStreamToGoogle(up, res, 'model-text', (usage, status) => { doneStatus = status; });
  up.emit('end');
  assert.strictEqual(res.out.status, 502, '零帧收尾必须是 502，实际 ' + res.out.status);
  const body = JSON.parse(res.out.body);
  assert.ok(body.error && typeof body.error.code === 'number', '必须是 Google 封套：' + res.out.body);
  assert.strictEqual(body.error.code, 502);
  assert.strictEqual(body.error.status, 'UNAVAILABLE');
  assert.strictEqual(doneStatus, 502, '埋点状态也要是 502（否则日志记一条成功）');
});

test('P18-2b 翻译器：有帧时仍是 200 + 非空 SSE（不误伤正常流）', () => {
  const res = mockRes();
  const up = new EventEmitter();
  let doneStatus = null;
  google.translateStreamToGoogle(up, res, 'model-text', (usage, status) => { doneStatus = status; });
  up.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}' + NL + NL));
  up.emit('end');
  assert.strictEqual(res.out.status, 200, '有帧时必须 200，实际 ' + res.out.status);
  const frames = res.out.body.split(NL).filter((l) => l.startsWith('data: '));
  assert.ok(frames.some((f) => f.includes('"content"') && f.includes('hi')),
    '正文帧必须发出去：' + res.out.body.slice(0, 200));
  assert.strictEqual(doneStatus, 200);
});

// ---------- 真实 HTTP：直连全软冷却 ----------

const TOKEN = 'p18-gstream-0001';
const MODEL = 'traework/glm-5.2';

function request(port, pathname, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + TOKEN },
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: t }));
    });
    r.setTimeout(15000, () => { r.destroy(); resolve({ status: -1, headers: {}, text: 'client_timeout' }); });
    r.on('error', (e) => resolve({ status: -2, headers: {}, text: e.message }));
    r.write(data);
    r.end();
  });
}

function makeData() {
  const dir = path.join(tmpDir('p18-gstream'), 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'traework-accounts.json'), JSON.stringify({
    accounts: [{
      id: 1, uid: 'p18-gs-u1', name: 'p18', enabled: true, modelEnabled: true,
      accessToken: 'p18-access', refreshToken: 'p18-refresh',
      region: 'cn', updated_at: Date.now(),
    }],
  }));
  fs.writeFileSync(path.join(dir, 'pool-state.json'), JSON.stringify({
    saved_at: Date.now(),
    accounts: {
      'traework:1': {
        disabled: false, paused: false,
        cooldown: { kind: 'soft', until: Date.now() + 45000, reason: 'p18: all cooling' },
        updated_at: Date.now(), rev: 1,
      },
    },
  }));
  return dir;
}

test('P18-2c 直连全软冷却 + :streamGenerateContent → 429 + Retry-After（不再 200 空体）', async (t) => {
  const data = makeData();
  const gw = await startGateway({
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
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await request(gw.port, '/v1beta/models/' + encodeURIComponent(MODEL) + ':streamGenerateContent',
      { contents: [{ parts: [{ text: 'hi' }] }] });
    assert.strictEqual(r.status, 429,
      '首帧前失败必须是 429，绝不能 200：' + r.status + '，body=' + r.text.slice(0, 200));
    assert.ok(r.text.length > 0, '不许回空体');
    const body = JSON.parse(r.text);
    assert.ok(body.error && body.error.code === 429, '必须是 Google 封套（数字 code）：' + r.text.slice(0, 200));
    assert.strictEqual(body.error.status, 'RESOURCE_EXHAUSTED');
    assert.match(String(r.headers['retry-after']), /^[1-9]\d*$/, 'Retry-After 必须带上：' + r.headers['retry-after']);
  } finally {
    gw.child.kill();
  }
});
