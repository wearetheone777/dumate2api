'use strict';
// test/body-limit-413.test.js - 413 必须在「请求体还没推完」的客户端上也能送达（P14-2）
//
// 复现口径（P13 记录、P14 定位）：并发负载下契约矩阵的
// [9080 × openai × body-too-large-413] 偶发 ECONNRESET。根因是 sendBodyTooLarge
// 只等固定 100ms 就回 413 + Connection: close；客户端被 CPU 饥饿时，超出上限后
// 那截尾巴还没推完，服务端关连接时入站缓冲仍有未读字节 → 内核发 RST → 客户端
// 在读到响应前就 ECONNRESET（body-limit.js 头部引的 hub #799 同源）。
//
// 本文件把「慢尾巴」做成确定性的：首片一次性推过 1MB 上限，余下 0.9MB 分 8 片、
// 每片间隔 40ms 慢慢送。旧实现（100ms 固定窗口）必红；新实现按剩余量给预算（≤8MB
// 等到请求体走完）必绿。真起 9084 子进程，全程离线、不打上游。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { tmpDir } = require('./helpers/tmpdir');

const TOKEN = 'p14-body-0001';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function makeData() {
  const base = tmpDir('p14-body-413');
  const dir = path.join(base, 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    keys: [{
      id: 1, name: TOKEN, prefix: TOKEN.slice(0, 8), hash: sha(TOKEN), created_at: Date.now(),
      enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
      region: '', daily_limit: null, parent_id: null, note: '',
    }],
  }, null, 2));
  return dir;
}

function post(port, pathname, payload, opts = {}) {
  return new Promise((resolve) => {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + TOKEN,
      'Content-Length': Buffer.byteLength(payload),
    };
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: t });
      });
    });
    // 服务端提前关连接时这里会拿到 ECONNRESET / EPIPE —— 正是要复现的症状
    req.on('error', (e) => resolve({ status: 0, headers: {}, json: null, text: e.message }));

    const buf = Buffer.from(payload);
    const slices = Number(opts.slices) || 0;
    if (!slices) { req.end(buf); return; }

    const firstLen = Math.min(buf.length, Number(opts.firstLen) || buf.length);
    const step = Math.ceil((buf.length - firstLen) / slices) || 1;
    const write = (chunk) => { try { req.write(chunk); } catch (e) { /* 已断开 */ } };
    write(buf.subarray(0, firstLen));
    let off = firstLen;
    const tick = () => {
      if (off >= buf.length) { try { req.end(); } catch (e) { /* 已断开 */ } return; }
      write(buf.subarray(off, Math.min(buf.length, off + step)));
      off += step;
      setTimeout(tick, Number(opts.gapMs) || 40);
    };
    if (off < buf.length) setTimeout(tick, Number(opts.gapMs) || 40);
    else req.end();
  });
}

async function waitUp(port) {
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const ok = await new Promise((resolve) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      r.on('error', () => resolve(false));
      r.end();
    });
    if (ok) return true;
  }
  return false;
}

let child = null;
let port = 0;

test.before(async () => {
  port = await freePort();
  const data = makeData();
  child = spawn(process.execPath, [path.resolve(__dirname, '../src/web-gateway.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_MAX_BODY_MB: '1',
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE_WEB_GATEWAY_PORT: String(port),
      DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
    }),
    stdio: 'ignore',
  });
  const up = await waitUp(port);
  assert.ok(up, '网关未在预期时间内起来（端口 ' + port + '）');
});

test.after(() => { if (child) { try { child.kill(); } catch (e) { /* 已退出 */ } } });

test('快发 1.1MB：413 + Connection: close（不许回归）', async () => {
  const payload = JSON.stringify({ model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(1.1 * 1024 * 1024) }] });
  const r = await post(port, '/v1/chat/completions', payload);
  assert.strictEqual(r.status, 413, 'body=' + r.text.slice(0, 200));
  assert.strictEqual(r.headers.connection, 'close', '413 必须带 Connection: close');
  assert.strictEqual(r.json.error.message, 'Request body too large');
});

test('慢尾巴 2MB（首片越过上限，余下 8 片 ×40ms）：413 必须送达，不许 ECONNRESET', async () => {
  const payload = JSON.stringify({ model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }] });
  const r = await post(port, '/v1/chat/completions', payload, {
    slices: 8, gapMs: 40, firstLen: 1100 * 1024,
  });
  assert.notStrictEqual(r.status, 0,
    '客户端在收到响应前被重置（' + r.text + '）——413 被 RST 吞掉');
  assert.strictEqual(r.status, 413, 'body=' + r.text.slice(0, 200));
  assert.strictEqual(r.headers.connection, 'close');
  assert.strictEqual(r.json.error.message, 'Request body too large');
});
