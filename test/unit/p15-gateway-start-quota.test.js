'use strict';
// test/unit/p15-gateway-start-quota.test.js - 9084 每日额度隔离 + 测试端端口竞争回归（P15-2）
//
// 查证结论：key-quota.json 实际落在 DUMATE_ADMIN_DATA 下（src/key-quota.js 的 FILE =
// path.join(DATA_DIR,'key-quota.json')），每个网关进程独立计数器、5s 防抖锁内增量合并落盘——
// 不存在「额度文件不在 DUMATE_ADMIN_DATA 下」的问题。P14 看到的 9084 三协议 quota-exceeded-429
// 变 400「今日请求数 2/1」是测试端端口竞争：并行矩阵进程 freePort() 撞到同一端口，后起网关
// EADDRINUSE 退出，旧 waitUp 只看 /health 200 命中了先起进程 → B 的请求共用 A 的配额桶。
// 本文件锁两件事：
//   1. 定向模拟端口被同 role 进程占据：startGateway 必须发现子进程提前退出并换端口重试；
//   2. 两个并行 9084 各自 DUMATE_ADMIN_DATA：每日额度各算各的（都是 1/1，绝不出现 2/1），
//      且 key-quota.FILE 确实在各自 DUMATE_ADMIN_DATA 下。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { tmpDir } = require('../helpers/tmpdir');
const { startGateway, freePort } = require('../helpers/start-gateway');

const TOKEN = 'p15-quota-0001';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WG = path.resolve(__dirname, '../../src/web-gateway.js');
const KEY_QUOTA = path.resolve(__dirname, '../../src/key-quota.js');

function makeData(tag) {
  const base = tmpDir('p15-quota-' + tag);
  const dir = path.join(base, 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    keys: [{
      id: 107, name: TOKEN, prefix: TOKEN.slice(0, 8), hash: sha(TOKEN), created_at: Date.now(),
      enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
      region: '', daily_limit: { requests: 1 }, parent_id: null, note: '',
    }],
  }, null, 2));
  return dir;
}

function makeEnv(data) {
  return (port) => Object.assign({}, process.env, {
    DUMATE2API_KEY: TOKEN,
    DUMATE_MAX_BODY_MB: '1',
    DUMATE_ADMIN_DATA: data,
    DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
    DUMATE_KEY_QUOTA: '1',
    DUMATE_WEB_GATEWAY_PORT: String(port),
    DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
  });
}

function req(port, method, p, headers, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data != null) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, json, text: t });
      });
    });
    r.on('error', (e) => resolve({ status: 0, json: null, text: e.message }));
    if (data != null) r.write(data);
    r.end();
  });
}

test('P15-2 key-quota 落盘位置：FILE 指向当前 DUMATE_ADMIN_DATA/key-quota.json', () => {
  const dir = makeData('file');
  const out = spawnSync(process.execPath, ['-e', 'console.log(require(process.argv[1]).FILE)', KEY_QUOTA], {
    env: Object.assign({}, process.env, { DUMATE_ADMIN_DATA: dir }),
    encoding: 'utf8',
  });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.strictEqual(out.stdout.trim(), path.join(dir, 'key-quota.json'));
});

test('P15-2 端口被同 role 网关占据：startGateway 发现子进程 EADDRINUSE 退出后换端口重试成功', async () => {
  const decoyPort = await freePort();
  // 诱饵：对 /health 回一个完全合法的 web-gateway 身份（模拟并行矩阵里先起的那个 9084）
  const decoy = http.createServer((rq, rs) => {
    if (rq.url === '/health') {
      const body = JSON.stringify({ status: 'ok', service: 'dumate2api', role: 'web-gateway' });
      rs.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      rs.end(body);
      return;
    }
    rs.writeHead(404); rs.end('decoy');
  });
  await new Promise((resolve) => decoy.listen(decoyPort, '127.0.0.1', resolve));
  const dir = makeData('retry');
  const realPort = await freePort();
  const seq = [decoyPort, realPort];
  let child = null;
  try {
    const res = await startGateway({
      script: WG,
      role: 'web-gateway',
      makeEnv: makeEnv(dir),
      freePort: async () => (seq.length ? seq.shift() : freePort()),
      attempts: 3,
    });
    child = res.child;
    assert.strictEqual(res.up, true, '换端口重试后应就绪（reason=' + res.reason + '）');
    assert.ok(res.attempts >= 2, '必须识别出第一次端口被占并重试，实际 attempts=' + res.attempts);
    assert.notStrictEqual(res.port, decoyPort, '最终端口不能是诱饵端口');
    // 真实网关带鉴权：无 key 打 /v1/models 必须 401（诱饵是 404）——确认应答的是自己的子进程
    const r = await req(res.port, 'GET', '/v1/models');
    assert.strictEqual(r.status, 401, '新端口上应是真实网关（无 key 401），实际 ' + r.status + ' ' + r.text.slice(0, 80));
  } finally {
    if (child) { try { child.kill(); } catch (e) { /* 已退出 */ } }
    await new Promise((resolve) => decoy.close(resolve));
  }
});

test('P15-2 并发双 9084 各自 DUMATE_ADMIN_DATA：每日额度各算各的（1/1，绝不出现 2/1）', async () => {
  const dirA = makeData('A');
  const dirB = makeData('B');
  const [a, b] = await Promise.all([
    startGateway({ script: WG, role: 'web-gateway', makeEnv: makeEnv(dirA) }),
    startGateway({ script: WG, role: 'web-gateway', makeEnv: makeEnv(dirB) }),
  ]);
  try {
    assert.ok(a.up && b.up, '两个 9084 应都就绪（A=' + a.up + ' B=' + b.up + '）');
    assert.notStrictEqual(a.port, b.port, '两个实例端口不能相同');
    const auth = { Authorization: 'Bearer ' + TOKEN };
    const body = { model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
    async function cell(port) {
      const first = await req(port, 'POST', '/v1/chat/completions', auth, '{bad');
      assert.strictEqual(first.status, 400, '第一发坏 JSON 应为 400：' + first.status + ' ' + first.text.slice(0, 120));
      const second = await req(port, 'POST', '/v1/chat/completions', auth, body);
      assert.strictEqual(second.status, 429, '第二发应 429：' + second.status + ' ' + second.text.slice(0, 120));
      return second.json.error.message;
    }
    const [msgA, msgB] = await Promise.all([cell(a.port), cell(b.port)]);
    assert.strictEqual(msgA, 'Daily quota exceeded: 今日请求数 1/1 已达上限');
    assert.strictEqual(msgB, 'Daily quota exceeded: 今日请求数 1/1 已达上限');
    assert.ok(!/2\/1/.test(msgA + msgB), '不得出现跨进程串台的 2/1：' + msgA + ' | ' + msgB);
    // 各自落盘位置仍指向自己的 DUMATE_ADMIN_DATA
    for (const dir of [dirA, dirB]) {
      const out = spawnSync(process.execPath, ['-e', 'console.log(require(process.argv[1]).FILE)', KEY_QUOTA], {
        env: Object.assign({}, process.env, { DUMATE_ADMIN_DATA: dir }),
        encoding: 'utf8',
      });
      assert.strictEqual(out.stdout.trim(), path.join(dir, 'key-quota.json'));
    }
  } finally {
    for (const s of [a, b]) { if (s && s.child) { try { s.child.kill(); } catch (e) { /* 已退出 */ } } }
  }
});
