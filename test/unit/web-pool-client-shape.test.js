// test/unit/web-pool-client-shape.test.js - web-pool 出站头形状接线（2026-12-17，P1-1）
// 全离线：劫持 https.request 看实际发出的请求头；默认 web 保持旧行为，official 可选启用。
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('wp-shape');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
delete process.env.DUMATE_PROXY;
delete process.env.DUMATE_WEB_BASE;
delete process.env.DUMATE_CLIENT_SHAPE;
// 真实设备来源默认关闭（P51）；本文件锁形状与「同账号设备稳定」，不测真实来源
delete process.env.DUMATE_DEVICE_ID;
delete process.env.DUMATE_DEVICE_ID_FILE;
delete process.env.DUMATE_USER_DATA_DIR;

const accounts = require('../../src/accounts');
const webPool = require('../../src/web-pool');
const cs = require('../../src/client-shape');

const script = [];
const reqlog = [];
const realRequest = https.request;
https.request = function hijack(opts, cb) {
  const entry = script.shift();
  const spec = (typeof entry === 'function' ? entry() : entry) || { status: 599, headers: {}, body: '' };
  reqlog.push({
    path: opts.path, method: opts.method, headers: opts.headers || {},
  });
  const req = new EventEmitter();
  req.write = () => {};
  req.destroy = () => {};
  req.end = () => {
    const res = new EventEmitter();
    res.statusCode = spec.status;
    res.headers = spec.headers || {};
    res.setEncoding = () => {};
    res.resume = () => {};
    process.nextTick(() => {
      cb(res);
      if (spec.body) res.emit('data', spec.body);
      res.emit('end');
    });
  };
  return req;
};
process.on('exit', () => { https.request = realRequest; try { require('../../src/pool').pool.close(); } catch (e) {} });

const FUTURE = () => new Date(Date.now() + 3600e3).toISOString();
const TOKEN_OK = (t) => () => ({
  status: 200, headers: {}, body: JSON.stringify({ result: { token: t, expired_at: FUTURE() } }),
});
const GW_OK = () => () => ({ status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'hi' } }] }) });
const GW_PATH = '/gateway/apis/v1/chat/completions';
const gwCalls = () => reqlog.filter((r) => r.path === GW_PATH);

let seq = 0;
function newAccount() {
  seq += 1;
  const tail = String(740000 + seq);
  return accounts.getRaw(accounts.create({
    cookie: `BDUSS=wp-${tail}; bce-login-accountid=uid-wp-${seq}`,
    name: `池形状号${seq}`,
  }).id);
}
function reset() { script.length = 0; reqlog.length = 0; }

test('显式 web 形状：callModel 发出的头与旧行为一致，sessionKey 不外泄', async () => {
  reset();
  process.env.DUMATE_CLIENT_SHAPE = 'web';
  try {
    const acc = newAccount();
    script.push(TOKEN_OK('tk-web-1'), GW_OK());
    const r = await webPool.callModel(acc, '/chat/completions', 'POST',
      { model: 'model-text', messages: [] }, { sessionKey: 'm:aaaabbbbccccddddeeee' });
    assert.strictEqual(r.ok, true);
    const h = gwCalls()[0].headers;
    assert.strictEqual(h['X-Dumate-Client-Type'], 'web');
    assert.strictEqual(h['X-Dumate-Account-Id'], 'global');
    assert.strictEqual(h['X-Dumate-Request-Id'], undefined);
    assert.strictEqual(h['X-Dumate-Session-Id'], undefined);
    assert.strictEqual(h['User-Agent'], undefined);
    assert.strictEqual(h[cs.DEVICE_HEADER], undefined);
  } finally { delete process.env.DUMATE_CLIENT_SHAPE; }
});

test('默认（未设 env）即 official：callModel 自动带官方头', async () => {
  reset();
  const acc = newAccount();
  script.push(TOKEN_OK('tk-def-1'), GW_OK());
  const r = await webPool.callModel(acc, '/chat/completions', 'POST',
    { model: 'model-text', messages: [] }, {});
  assert.strictEqual(r.ok, true);
  const h = gwCalls()[0].headers;
  assert.strictEqual(h['User-Agent'], cs.OFFICIAL_CHAT_UA);
  assert.strictEqual(h['X-Dumate-Account-Id'], cs.accountIdOf(acc));
});

test('official 形状：callModel 带官方头/设备/会话归并（sessionKey 来自 opts）', async () => {
  reset();
  process.env.DUMATE_CLIENT_SHAPE = 'official';
  try {
    const acc = newAccount();
    const sid = 'm:faceb00c1234567890ab';
    script.push(TOKEN_OK('tk-off-1'), GW_OK());
    const r = await webPool.callModel(acc, '/chat/completions', 'POST',
      { model: 'model-text', messages: [] }, { sessionKey: sid });
    assert.strictEqual(r.ok, true);
    const h = gwCalls()[0].headers;
    assert.strictEqual(h['User-Agent'], cs.OFFICIAL_CHAT_UA);
    assert.strictEqual(h['X-Dumate-Account-Id'], cs.accountIdOf(acc));
    assert.strictEqual(h['X-Appbuilder-Dumate-Account-Id'], cs.accountIdOf(acc));
    assert.strictEqual(h['X-Dumate-Prd-Source'], 'personal');
    assert.match(h['X-Dumate-Request-Id'], /^[0-9a-f-]{36}$/);
    assert.match(h.Traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.ok(cs.DEVICE_ID_RE.test(h[cs.DEVICE_HEADER]));
    assert.strictEqual(h['X-Dumate-Session-Id'], sid);
    assert.ok(h.Baggage.includes(`dumate.session_id=${sid}`));
    assert.ok(h.Baggage.includes(`dumate.request_id=${h['X-Dumate-Request-Id']}`));
    assert.ok(h.Baggage.includes(`dumate.uid=${cs.accountIdOf(acc)}`));
    assert.strictEqual(h['X-Dumate-Client-Type'], undefined);
  } finally { delete process.env.DUMATE_CLIENT_SHAPE; }
});

test('official 形状：401 强刷重试会生成新的 request-id / traceparent，设备与会话不变', async () => {
  reset();
  process.env.DUMATE_CLIENT_SHAPE = 'official';
  try {
    const acc = newAccount();
    const sid = 'm:retryretryretry00000';
    script.push(
      TOKEN_OK('tk-off-2a'),
      () => ({ status: 401, headers: {}, body: '{"error":{"message":"token invalid"}}' }),
      TOKEN_OK('tk-off-2b'),
      GW_OK(),
    );
    const r = await webPool.callModel(acc, '/chat/completions', 'POST',
      { model: 'model-text', messages: [] }, { sessionKey: sid });
    assert.strictEqual(r.ok, true);
    const calls = gwCalls();
    assert.strictEqual(calls.length, 2, '401 后同账号强刷重试一次');
    const [h1, h2] = calls.map((c) => c.headers);
    assert.notStrictEqual(h1['X-Dumate-Request-Id'], h2['X-Dumate-Request-Id'], '重试不复用 request-id');
    assert.notStrictEqual(h1.Traceparent, h2.Traceparent, '重试不复用 traceparent');
    assert.strictEqual(h1[cs.DEVICE_HEADER], h2[cs.DEVICE_HEADER], '同账号设备稳定');
    assert.strictEqual(h1['X-Dumate-Session-Id'], h2['X-Dumate-Session-Id']);
  } finally { delete process.env.DUMATE_CLIENT_SHAPE; }
});

test('official 形状：流式路径（streamOnce）同样使用单一构造点', async () => {
  reset();
  process.env.DUMATE_CLIENT_SHAPE = 'official';
  try {
    const acc = newAccount();
    const sid = 'm:streamsid1234567890';
    script.push(
      TOKEN_OK('tk-off-3'),
      () => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n' }),
    );
    const chunks = [];
    const r = await webPool.callModelStream(acc, '/chat/completions', 'POST',
      { model: 'model-text', messages: [], stream: true }, (c) => chunks.push(c), { sessionKey: sid });
    assert.strictEqual(r.ok, true);
    assert.ok(chunks.join('').includes('"content":"ok"'));
    const h = gwCalls()[0].headers;
    assert.strictEqual(h['User-Agent'], cs.OFFICIAL_CHAT_UA);
    assert.strictEqual(h['X-Dumate-Session-Id'], sid);
    assert.ok(cs.DEVICE_ID_RE.test(h[cs.DEVICE_HEADER]));
  } finally { delete process.env.DUMATE_CLIENT_SHAPE; }
});
