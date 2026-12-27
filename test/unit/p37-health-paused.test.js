// test/unit/p37-health-paused.test.js - /health 暴露全站暂停状态（P37）
//
// 背景：`/health` 恒 200 且 `status:'ok'`（P7 有意语义，liveness 探针），
// 全站暂停（traework-runtime.json 的 gatewayPaused）只体现在数据面 503，
// 运维拿不到「网关是健康还是被暂停」的判据——P8 探针阶段登记在 BACKLOG。
//
// 口径（本批只做「新增字段」）：
//   - 响应体**只新增** `gatewayPaused: boolean`，status / 状态码 / 既有字段逐字不变；
//     停止服务/暂停都不该让 liveness 探针判死，监控自己决定怎么读新字段；
//   - 暂停是热配置（trae-runtime.Load() 按 mtime 重读），同一进程内切换立即生效；
//   - 9084 遗留网关同源同口径（它也有同一个暂停闸门）。
//
// 运行：node --test test/unit/p37-health-paused.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

// 加字段之前 /health 的字段全集（服务身份 + 上游 + 鉴权 + 通道）。
// 断言「只新增一个字段」时用它做集合对照。
const LEGACY_FIELDS = ['status', 'service', 'role', 'upstream_port', 'upstream_managed', 'require_key', 'channels'];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function request(port, method, pathname) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, text: e.message, json: null }));
    r.end();
  });
}

async function waitUp(port) {
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await request(port, 'GET', '/health')).status === 200;
  }
  return up;
}

function startMain(data, port, key) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port), DUMATE2API_HOST: '127.0.0.1', DUMATE2API_KEY: key,
      DUMATE_ADMIN_DATA: data, DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off', DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off', DUMATE_TRAEWORK_AUTOSTART: 'off', DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
}

function startWeb(data, port, key) {
  return spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE_WEB_GATEWAY_PORT: String(port), DUMATE_WEB_GATEWAY_HOST: '127.0.0.1', DUMATE2API_KEY: key,
      DUMATE_ADMIN_DATA: data, DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
    }),
    stdio: 'ignore',
  });
}

// trae-runtime 按 mtimeMs 失效缓存：同一毫秒内连续写两次会让 mtime 不变，
// 缓存不失效——热切换用例会假红/假绿。显式把 mtime 往前推一格，让用例
// 测的是「读取热配置」而不是操作系统的时钟分辨率。
let mtimeBump = 0;
function setPaused(data, v) {
  const file = path.join(data, 'traework-runtime.json');
  fs.writeFileSync(file, JSON.stringify({ gatewayPaused: v }));
  mtimeBump += 1;
  const t = new Date(Date.now() + mtimeBump * 1000);
  fs.utimesSync(file, t, t);
}

/** 共用断言：200 + status 语义不变 + 既有字段齐全 */
function assertLegacyShape(body) {
  assert.deepStrictEqual(
    Object.keys(body).sort(),
    [...LEGACY_FIELDS, 'gatewayPaused'].sort(),
    `字段集合应只比原来多 gatewayPaused，实际: ${Object.keys(body).join(',')}`,
  );
  assert.strictEqual(body.status, 'ok', 'status 语义必须保持 ok（暂停不改 liveness）');
  assert.strictEqual(body.service, 'dumate2api');
  assert.strictEqual(body.role, 'gateway');
  assert.strictEqual(body.require_key, true);
  assert.strictEqual(typeof body.upstream_managed, 'boolean');
  assert.ok(body.upstream_port === null || typeof body.upstream_port === 'number');
  assert.deepStrictEqual(
    Object.keys(body.channels),
    ['dumate', 'qwenwork', 'traework', 'qoder', 'workbuddy'],
  );
  assert.strictEqual(typeof body.gatewayPaused, 'boolean');
}

test('未暂停：/health 200 + status 仍 ok + gatewayPaused=false，既有字段不变', async () => {
  const data = path.join(tmpDir('p37-health-off'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = 'p7d-main-key-0001';
  const port = await freePort();
  const child = startMain(data, port, key);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 16s 内就绪');
    const r = await request(port, 'GET', '/health');
    assert.strictEqual(r.status, 200, r.text);
    assertLegacyShape(r.json);
    assert.strictEqual(r.json.gatewayPaused, false);
    // /ping 与 /health 同一份响应体（历史行为），字段一并出现
    const ping = await request(port, 'GET', '/ping');
    assert.strictEqual(ping.status, 200);
    assert.strictEqual(ping.json.gatewayPaused, false);
  } finally {
    child.kill();
  }
});

test('已暂停：/health 仍 200 + status 仍 ok + gatewayPaused=true', async () => {
  const data = path.join(tmpDir('p37-health-on'), 'data');
  fs.mkdirSync(data, { recursive: true });
  setPaused(data, true);
  const key = 'p7d-web-key-0001';
  const port = await freePort();
  const child = startMain(data, port, key);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 16s 内就绪');
    const r = await request(port, 'GET', '/health');
    assert.strictEqual(r.status, 200, r.text);
    assertLegacyShape(r.json);
    assert.strictEqual(r.json.gatewayPaused, true);
    // 暂停的可见性 = 字段 true，而不是 503——数据面才 503
    assert.strictEqual(r.json.status, 'ok');
  } finally {
    child.kill();
  }
});

test('热切换：同一进程内写配置后立即被读到（不重启）', async () => {
  const data = path.join(tmpDir('p37-health-hot'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const key = '{{SECRET_9y6u4i2o}}';
  const port = await freePort();
  const child = startMain(data, port, key);
  try {
    assert.ok(await waitUp(port), '9080 临时网关应在 16s 内就绪');
    assert.strictEqual((await request(port, 'GET', '/health')).json.gatewayPaused, false);

    setPaused(data, true);
    assert.strictEqual((await request(port, 'GET', '/health')).json.gatewayPaused, true,
      '暂停后不重启网关，/health 必须读到 true');

    setPaused(data, false);
    assert.strictEqual((await request(port, 'GET', '/health')).json.gatewayPaused, false,
      '解除暂停后不重启网关，/health 必须读到 false');
  } finally {
    child.kill();
  }
});

test('9084 遗留网关：/health 同口径暴露 gatewayPaused', async () => {
  const data = path.join(tmpDir('p37-health-9084'), 'data');
  fs.mkdirSync(data, { recursive: true });
  setPaused(data, true);
  const key = '{{SECRET_5k7k3m9q}}';
  const port = await freePort();
  const child = startWeb(data, port, key);
  try {
    assert.ok(await waitUp(port), '9084 临时网关应在 16s 内就绪');
    const r = await request(port, 'GET', '/health');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.status, 'ok');
    assert.strictEqual(r.json.gatewayPaused, true);
    assert.strictEqual(r.json.role, 'web-gateway');
  } finally {
    child.kill();
  }
});
