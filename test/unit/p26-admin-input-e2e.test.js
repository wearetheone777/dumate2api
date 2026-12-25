'use strict';
// test/unit/p26-admin-input-e2e.test.js - 管理端输入面的端到端锁（P26 条目①②）
//
// 起**真管理端子进程**（随机端口 + 临时 data 目录 + 独立口令），用 HTTP 断言：
//   - 改前会变成 500 internal_error 的三类输入（路径参数坏编码、查询串坏编码、
//     请求体超限）现在分别是 400 / 200 / 413，且封套仍是 { error: <string> }；
//   - 其它入口逐字不变：未认证 401 unauthorized、未知路径 404 not_found、
//     坏 JSON 400 invalid_json、列表信封仍是 { rows, total, ... }。
//
// 端口纪律（P15-2 同源教训）：不用裸 freePort(listen(0))——Linux 临时端口会立刻复用，
// 并发下两个进程拿到同一端口时，健康检查命中的是**别人**的管理端。这里随机试绑
// 20000-59999，并要求 /api/admin/healthz 的 role 就是 admin。
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const PWD = 'p26-admin-pass';

function tryBind(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function freePort() {
  for (let i = 0; i < 60; i++) {
    const p = 20000 + Math.floor(Math.random() * 40000);
    if (await tryBind(p)) return p;
  }
  throw new Error('no free port');
}

function req(port, method, p, { body, cookie, rawBody } = {}) {
  return new Promise((resolve) => {
    const data = rawBody !== undefined ? rawBody : (body ? JSON.stringify(body) : null);
    const headers = {};
    if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
    if (cookie) headers.cookie = cookie;
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false, timeout: 20000 }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { /* 非 JSON 保留 null */ }
        resolve({ status: res.statusCode, json, raw, headers: res.headers });
      });
    });
    r.on('error', (e) => resolve({ status: 0, json: null, raw: String(e), headers: {} }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, json: null, raw: 'timeout', headers: {} }); });
    if (data) r.write(data);
    r.end();
  });
}

// 子进程剥掉代理变量：本机 127.0.0.1:7897 的代理会干扰回环测试
function childEnv(port, dataDir) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|npm_config_proxy|npm_config_https_proxy)$/i.test(k)) delete env[k];
  }
  env.NO_PROXY = '127.0.0.1,localhost';
  env.no_proxy = '127.0.0.1,localhost';
  env.DUMATE_ADMIN_PORT = String(port);
  env.DUMATE_ADMIN_HOST = '127.0.0.1';
  env.DUMATE_ADMIN_DATA = dataDir;
  // 指向未监听端口：管理端的 key 探测快速失败，绝不碰真实网关
  env.DUMATE_ADMIN_GATEWAY_PORT = String(port + 1);
  env.DUMATE_KEY_QUOTA = '0';
  return env;
}

async function waitHealth(port, tries = 80) {
  for (let i = 0; i < tries; i++) {
    const r = await req(port, 'GET', '/api/admin/healthz');
    if (r.status === 200 && r.json && r.json.role === 'admin') return true;
    await new Promise((res) => setTimeout(res, 200));
  }
  return false;
}

test('管理端输入面：非法输入不再 500，其它入口逐字不变', async (t) => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p26-admin-e2e-'));
  const child = spawn(process.execPath, ['src/admin/server.js', '--reset-admin', '--password=' + PWD], {
    cwd: ROOT, env: childEnv(port, dataDir), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => { log += c; });
  child.stderr.on('data', (c) => { log += c; });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch (e) { /* 已退出 */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* 下次再清 */ }
  });
  assert.ok(await waitHealth(port), '临时管理端 30s 内未就绪：\n' + log.slice(-2000));

  // 1) 未认证仍是 401 {error:'unauthorized'}（形状不变）
  const unauth = await req(port, 'GET', '/api/admin/keys');
  assert.strictEqual(unauth.status, 401);
  assert.deepStrictEqual(unauth.json, { error: 'unauthorized' });

  // 2) 未知路径仍 404 not_found
  const nf = await req(port, 'GET', '/api/admin/no-such-route');
  assert.strictEqual(nf.status, 404);
  assert.strictEqual(nf.json && nf.json.error, 'not_found');

  // 3) 坏 JSON 仍 400 invalid_json
  const badJson = await req(port, 'POST', '/api/admin/auth/login', { rawBody: '{"username":' });
  assert.strictEqual(badJson.status, 400);
  assert.deepStrictEqual(badJson.json, { error: 'invalid_json' });

  // 4) 请求体超限：413 body_too_large（改前 500 internal_error）
  const big = await req(port, 'POST', '/api/admin/auth/login', { rawBody: 'x'.repeat(2 * 1024 * 1024) });
  assert.strictEqual(big.status, 413, '请求体超限是客户端错，改前这里 500：' + String(big.raw).slice(0, 200));
  assert.deepStrictEqual(big.json, { error: 'body_too_large' });

  // 登录（后面要带会话）
  const lg = await req(port, 'POST', '/api/admin/auth/login', { body: { username: 'admin', password: PWD } });
  assert.strictEqual(lg.status, 200, '临时管理端登录失败：' + String(lg.raw).slice(0, 200));
  const cookie = (lg.headers['set-cookie'] || [])[0];
  assert.ok(cookie, '登录必须发会话 cookie');

  // 5) 路径参数非法百分号编码：400（改前 500）
  const tsBad = await req(port, 'GET', '/api/admin/reqlogs/%zz', { cookie });
  assert.strictEqual(tsBad.status, 400, '改前是 500：' + String(tsBad.raw).slice(0, 200));
  assert.ok(tsBad.json && typeof tsBad.json.error === 'string', '仍是 {error:...} 形状');

  // 6) 查询串非法编码：照常渲染（改前 500）
  const logsBad = await req(port, 'GET', '/api/admin/logs?level=%zz&keyword=%E0%A4%A&channel=%', { cookie });
  assert.strictEqual(logsBad.status, 200, '改前是 500：' + String(logsBad.raw).slice(0, 200));
  assert.ok(logsBad.json && Array.isArray(logsBad.json.rows), '仍是日志信封 {rows,total,...}');

  // 7) reqlogs 列表（P25 口径）：坏值视同未给，回落缺省
  const rl = await req(port, 'GET', '/api/admin/reqlogs?limit=%zz&status=%zz', { cookie });
  assert.strictEqual(rl.status, 200);
  assert.strictEqual(rl.json.limit, 50);
});
