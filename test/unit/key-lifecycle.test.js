// test/unit/key-lifecycle.test.js - Key 过期时间归一与配额 429 Retry-After（P8-D）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p8-life-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_KEY_QUOTA = '1';
const keys = require('../../src/keys');

test('过期时间归一：ISO 日期串 / 数字串 → 毫秒时间戳，非法值拒绝', () => {
  assert.strictEqual(typeof keys.isExpired, 'function', '需要共享 isExpired');
  const futureIso = '2999-01-01T00:00:00Z';
  const c1 = keys.create({ name: 'p8-iso-future', expires_at: futureIso });
  assert.strictEqual(c1.key.expires_at, Date.parse(futureIso), 'ISO 应归一为毫秒时间戳');
  assert.strictEqual(keys.validate(c1.key, '127.0.0.1', 'glm-5', 'dumate').ok, true);

  const pastIso = '2020-01-01T00:00:00Z';
  const c2 = keys.create({ name: 'p8-iso-past', expires_at: pastIso });
  assert.strictEqual(c2.key.expires_at, Date.parse(pastIso));
  const v2 = keys.validate(c2.key, '127.0.0.1', 'glm-5', 'dumate');
  assert.strictEqual(v2.ok, false);
  assert.strictEqual(v2.reason, 'expired');

  const c3 = keys.create({ name: 'p8-numstr', expires_at: '4102444800000' });
  assert.strictEqual(c3.key.expires_at, 4102444800000);
  assert.strictEqual(keys.validate(c3.key, '127.0.0.1', 'glm-5', 'dumate').ok, true);

  assert.throws(() => keys.create({ name: 'p8-bad-exp', expires_at: 'not-a-date' }), /expires_at/);
  assert.throws(() => keys.update(c3.key.id, { expires_at: 'not-a-date' }), /expires_at/);
});

test('isExpired：存量非法值 fail-closed；正常数字按时间判；无过期不判', () => {
  assert.strictEqual(keys.isExpired({ expires_at: '2020-01-01T00:00:00Z' }), true, 'ISO 旧值也算过期');
  assert.strictEqual(keys.isExpired({ expires_at: 'not-a-date' }), true, '非法存量按已过期处理');
  assert.strictEqual(keys.isExpired({ expires_at: Date.now() - 1000 }), true);
  assert.strictEqual(keys.isExpired({ expires_at: Date.now() + 60000 }), false);
  assert.strictEqual(keys.isExpired({}), false);
});

test('子 Key 级联：父 Key 用 ISO 串设过期后子 Key 立刻 parent_revoked', () => {
  const parent = keys.create({ name: 'p8-parent', expires_at: '2999-01-01T00:00:00Z' });
  const child = keys.create({ name: 'p8-child', parent_id: parent.key.id });
  assert.strictEqual(keys.validate(child.key, '127.0.0.1', 'glm-5', 'dumate').ok, true);
  keys.update(parent.key.id, { expires_at: '2020-01-01T00:00:00Z' });
  const v = keys.validate(child.key, '127.0.0.1', 'glm-5', 'dumate');
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.reason, 'parent_revoked');
});

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: Object.assign({}, headers || {}, body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, headers: res.headers, text: t, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, headers: {}, text: e.message, json: null }));
    if (body) r.write(body);
    r.end();
  });
}

async function waitUp(port) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const r = await request(port, 'GET', '/health');
    if (r.status === 200) return true;
  }
  return false;
}

function prepareData(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  const token = 'dmk_p8_lifecycle_' + name;
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ keys: [{
    id: 90, name: token, prefix: token.slice(0, 12), hash: hash(token),
    created_at: Date.now(), enabled: true, ip_allowlist: [], model_allowlist: [],
    channel: '', account_allowlist: [], region: '', daily_limit: { requests: 1 },
    parent_id: null, note: '',
  }] }, null, 2));
  return { dir, token };
}

test('HTTP 9080/9084：配额超限 429 带 Retry-After 头且保留 reset_at', async () => {
  const d80 = prepareData('d80');
  const d84 = prepareData('d84');
  const port80 = await freePort();
  const port84 = await freePort();
  const c80 = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port80), DUMATE2API_HOST: '127.0.0.1',
      DUMATE_ADMIN_DATA: d80.dir, DUMATE_POOL_STATE: path.join(d80.dir, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off', DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off', DUMATE_TRAEWORK_AUTOSTART: 'off', DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
  const c84 = spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port84), DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
      DUMATE_REQUIRE_KEY: '1', DUMATE_ADMIN_DATA: d84.dir,
      DUMATE_POOL_STATE: path.join(d84.dir, 'pool-state.json'),
    }),
    stdio: 'ignore',
  });
  try {
    assert.ok(await waitUp(port80), '9080 应就绪');
    assert.ok(await waitUp(port84), '9084 应就绪');
    for (const [label, port, token, model] of [
      ['9080', port80, d80.token, 'glm-5'],
      ['9084', port84, d84.token, 'model-text'],
    ]) {
      const body = JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] });
      const first = await request(port, 'POST', '/v1/chat/completions', { Authorization: 'Bearer ' + token }, body);
      assert.notStrictEqual(first.status, 429, label + ' 首发不该超限：' + first.text.slice(0, 120));
      const second = await request(port, 'POST', '/v1/chat/completions', { Authorization: 'Bearer ' + token }, body);
      assert.strictEqual(second.status, 429, label + ' 第二发应 429：' + second.text.slice(0, 200));
      assert.strictEqual(second.json.error.code, 'quota_exceeded');
      assert.ok(second.json.error.reset_at > Date.now(), label + ' 保留 reset_at');
      const ra = Number(second.headers['retry-after']);
      assert.ok(Number.isFinite(ra) && ra > 0, label + ' 429 必须带 Retry-After 头，实际 ' + second.headers['retry-after']);
    }
  } finally {
    try { c80.kill(); } catch (e) { /* 已退出 */ }
    try { c84.kill(); } catch (e) { /* 已退出 */ }
  }
});
