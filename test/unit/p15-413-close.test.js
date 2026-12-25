'use strict';
// test/unit/p15-413-close.test.js - 9080 所有 413 出口都要等请求体排空再关连接（P15-1）
//
// 复现口径（P14 残留 / 本批定位）：src/server.js 的 sendBodyTooLarge(res, req, path)
// 在 P14-2 只改了函数体，但 9080 多个调用点（含 handleOpenAIChat / handleOpenAIResponses /
// 媒体与搜索端点）仍写成 sendBodyTooLarge(res)——req 为 undefined 时
// waitForTooLargeDrain(undefined) 立刻 resolve，等于不等排空就回 413 + Connection: close；
// 客户端还在推送剩余 body，内核 RST 把 413 吞掉 → read ECONNRESET。
// 另外 handleGoogleEmbedContent 的 413 分支直接 sendGoogleError，既不等排空也不带
// Connection: close。
//
// 锁三件事：
//   1. 源码里不许出现裸的 sendBodyTooLarge(res) 调用（必须传 req）；
//   2. 9080 OpenAI chat 慢尾巴：服务端必须等请求体走完（响应时间 ≥ 客户端发完时间）再回 413；
//   3. 24 路并发 1.1MB 快发：全部 413 + Connection: close，0 个 ECONNRESET。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { tmpDir } = require('../helpers/tmpdir');
const { freePort } = require('../helpers/start-gateway');

const TOKEN = 'p15-413-0001';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeData() {
  const base = tmpDir('p15-413-close');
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
    const buf = Buffer.from(payload);
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + TOKEN,
      'Content-Length': buf.length,
    };
    let done = false;
    let sentDoneAt = 0;
    const finish = (r) => { if (!done) { done = true; resolve(Object.assign({ sentDoneAt }, r)); } };
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        finish({ status: res.statusCode, headers: res.headers, json, text: t, respAt: Date.now() });
      });
    });
    req.on('error', (e) => finish({ status: 0, headers: {}, json: null, text: e.message, respAt: Date.now() }));
    const slices = Number(opts.slices) || 0;
    if (!slices) { req.end(buf); sentDoneAt = Date.now(); return; }
    const firstLen = Math.min(buf.length, Number(opts.firstLen) || buf.length);
    const step = Math.ceil((buf.length - firstLen) / slices) || 1;
    const write = (chunk) => { if (done) return; try { req.write(chunk); } catch (e) { /* 已断开 */ } };
    write(buf.subarray(0, firstLen));
    let off = firstLen;
    const tick = () => {
      if (done) return;
      if (off >= buf.length) { try { req.end(); } catch (e) { /* 已断开 */ } sentDoneAt = Date.now(); return; }
      write(buf.subarray(off, Math.min(buf.length, off + step)));
      off += step;
      setTimeout(tick, Number(opts.gapMs) || 40);
    };
    setTimeout(tick, Number(opts.gapMs) || 40);
  });
}

async function waitUp(port) {
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    const ok = await new Promise((resolve) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', agent: false }, (res) => {
        let t = ''; res.setEncoding('utf8'); res.on('data', (c) => { t += c; });
        res.on('end', () => { try { resolve(res.statusCode === 200 && JSON.parse(t).role === 'gateway'); } catch (e) { resolve(false); } });
      });
      r.on('error', () => resolve(false));
      r.end();
    });
    if (ok) return true;
  }
  return false;
}

test('P15-1 源码守卫：9080/9084 的 sendBodyTooLarge 调用不得漏传 req', () => {
  for (const rel of ['../../src/server.js', '../../src/web-gateway.js']) {
    const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
    // 只看代码行（注释里提到旧写法不算）
    const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    const calls = code.match(/sendBodyTooLarge\([^\n]*\)/g) || [];
    const bare = calls.filter((c) => /^sendBodyTooLarge\(\s*res\s*\)$/.test(c));
    assert.deepStrictEqual(bare, [], rel + ' 仍有裸 sendBodyTooLarge(res) 调用（漏传 req 会跳过排空等待）');
    assert.ok(calls.length >= 3, rel + ' 应存在 sendBodyTooLarge 调用');
  }
});

let child = null;
let port = 0;

test.before(async () => {
  port = await freePort();
  const data = makeData();
  child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_MAX_BODY_MB: '1',
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
  assert.ok(await waitUp(port), '9080 网关未在预期时间内起来（端口 ' + port + '）');
});

test.after(() => { if (child) { try { child.kill(); } catch (e) { /* 已退出 */ } } });

test('P15-1 慢尾巴 2MB（首片越过上限，余下 8 片 ×40ms）：9080 OpenAI chat 必须等请求体走完再回 413', async () => {
  const payload = JSON.stringify({ model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }] });
  const r = await post(port, '/v1/chat/completions', payload, { slices: 8, gapMs: 40, firstLen: 1100 * 1024 });
  assert.notStrictEqual(r.status, 0, '客户端在收到响应前被重置（' + r.text + '）——413 被 RST 吞掉');
  assert.strictEqual(r.status, 413, 'body=' + r.text.slice(0, 200));
  assert.strictEqual(r.headers.connection, 'close');
  assert.strictEqual(r.json.error.message, 'Request body too large');
  assert.ok(r.respAt >= r.sentDoneAt - 5,
    '服务端没有等请求体走完就回 413（sentDoneAt=' + r.sentDoneAt + ' respAt=' + r.respAt + '）');
});

test('P15-1 并发压测：24 路 1.1MB 快发全部拿到 413 + Connection: close', async () => {
  const payload = JSON.stringify({ model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(1.1 * 1024 * 1024) }] });
  const rs = await Promise.all(Array.from({ length: 24 }, () => post(port, '/v1/chat/completions', payload)));
  const bad = rs.filter((r) => r.status !== 413);
  assert.strictEqual(bad.length, 0, '非 413 响应 ' + bad.length + ' 个：' + bad.slice(0, 5).map((r) => r.status + ':' + r.text.slice(0, 60)).join(' | '));
  assert.ok(rs.every((r) => r.headers.connection === 'close'), '每个 413 都要带 Connection: close');
});
