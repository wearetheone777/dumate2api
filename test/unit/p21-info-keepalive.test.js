'use strict';
// test/unit/p21-info-keepalive.test.js - 首帧前 1xx 保活推广（P21 条目①+③）
//
// 背景（P20 判据推广）：P20 只给「直连 Google」补了 102 Processing 保活。同一判据
// （首帧前零字节 + 客户端会超时 + 头未发仍可回 4xx/5xx）在另外两条通路上同样成立：
//   - 9080 forwardWithFallback 的等待期（桌面探测 → 网页回流 → 上游首字节，回调要等
//     ready 才被调用，期间一个字节都不写）；
//   - 9084 三个入口（callWithFailover 是**整包缓冲**式上游，头在上游返回后才发，
//     首帧前静默 = 整个上游时长，timeout 300s/600s）。
// 本文件覆盖：helper 行为、9084 流式长等待真的发 102、非流式刻意不发、以及
// 条目③（池层 status 0 的埋点归一）与 9080 侧改动的静态守卫。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('dumate-p21-keepalive');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.DUMATE_ADMIN_DATA = DATA;
process.env.DUMATE_POOL_STATE = path.join(DATA, 'pool-state.json');
process.env.DUMATE_INFO_KEEPALIVE_MS = '25';
delete process.env.DUMATE_REQUIRE_KEY;
delete process.env.DUMATE2API_KEY;

const ROOT = path.resolve(__dirname, '../..');
const sse = require('../../src/sse-write');

// ---------- helper 单测 ----------
function mockRes(opts = {}) {
  const out = { status: null, infos: [], body: '', headersSent: false, writableEnded: false, destroyed: false };
  const res = {
    out,
    _cors: {},
    req: opts.req || { httpVersionMajor: 1, httpVersionMinor: 1 },
    get headersSent() { return out.headersSent; },
    get writableEnded() { return out.writableEnded; },
    get destroyed() { return out.destroyed; },
    writeHead(code, h) { out.status = code; out.headers = h; out.headersSent = true; },
    writeProcessing() { out.infos.push(102); },
    write(c) { out.body += String(c); out.headersSent = true; return true; },
    end(c) { if (c !== undefined) out.body += String(c); out.writableEnded = true; },
    once() {},
  };
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('P21-1a helper：首帧前周期发 102 且**不提交**最终状态码', async () => {
  const res = mockRes();
  const ka = sse.startInfoKeepalive(res, { ms: 20 });
  await sleep(110);
  ka.stop();
  assert.ok(res.out.infos.length >= 3, '应周期性发 102，实际 ' + res.out.infos.length);
  assert.deepStrictEqual(res.out.infos, res.out.infos.map(() => 102), '必须是 102 Processing');
  assert.strictEqual(res.out.status, null, '1xx 不得提交最终状态码（否则零字节收尾只能回 200 空体）');
  assert.strictEqual(res.out.headersSent, false);
});

test('P21-1b helper：最终头发出后自停，不再发 1xx', async () => {
  const res = mockRes();
  const ka = sse.startInfoKeepalive(res, { ms: 20 });
  await sleep(50);
  res.writeHead(200, {});
  const before = res.out.infos.length;
  await sleep(80);
  assert.strictEqual(res.out.infos.length, before, '头已发出后不许再发 1xx（协议违规）');
  ka.stop();
});

test('P21-1c helper：HTTP/1.0 不发 1xx，也不抛错', async () => {
  const res = mockRes({ req: { httpVersionMajor: 1, httpVersionMinor: 0 } });
  const ka = sse.startInfoKeepalive(res, { ms: 20 });
  await sleep(70);
  ka.stop();
  assert.strictEqual(res.out.infos.length, 0, 'HTTP/1.0 不许 1xx');
  assert.strictEqual(res.out.headersSent, false, '也不能因此发出最终头');
});

// ---------- 9084 集成（进程内 listen(0) + 池接缝桩） ----------
const pool = require('../../src/web-pool');
const ACCOUNT = { id: 1, name: 'p21-stub', uid: 'p21-stub' };
const MODE = { kind: 'ok', delayMs: 250 };
pool.callWithFailover = async () => {
  await sleep(MODE.delayMs);
  if (MODE.kind === 'status0') {
    // 真实池确实会回这个形状：账号在途已满 / 出站代理配置错误（web-pool.callModelStream）
    return { ok: false, status: 0, error: '账号在途请求已达上限', busy: true };
  }
  return {
    ok: true, status: 200, account: ACCOUNT,
    json: {
      id: 'chatcmpl-p21', object: 'chat.completion', created: 1, model: 'model-text',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    },
  };
};

const wg = require('../../src/web-gateway');
const reqlog = require('../../src/reqlog');

function startServer() {
  return new Promise((resolve) => {
    wg.server.listen(0, '127.0.0.1', () => resolve(wg.server.address().port));
  });
}

function post(port, pathname, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const infos = [];
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: t, infos }));
    });
    r.on('information', (info) => infos.push(info.statusCode));
    r.on('error', (e) => resolve({ status: -1, text: e.message, infos }));
    r.write(data);
    r.end();
  });
}

const CHAT = (stream) => ({ model: 'model-text', stream, messages: [{ role: 'user', content: 'hi' }] });

test('P21-1d 9084 流式长等待：客户端在最终响应之前收到 102（头仍未发）', async () => {
  MODE.kind = 'ok'; MODE.delayMs = 250;
  const port = await startServer();
  try {
    const r = await post(port, '/v1/chat/completions', CHAT(true));
    assert.strictEqual(r.status, 200, '正常收尾仍是 200：' + r.text.slice(0, 200));
    assert.ok(r.infos.includes(102),
      '流式请求在整包缓冲式上游的等待期必须有 1xx，实际 ' + JSON.stringify(r.infos));
    assert.deepStrictEqual(r.infos, r.infos.map(() => 102));
    assert.match(r.text, /data: /, 'SSE 帧照常发出');
  } finally {
    wg.server.close();
  }
});

test('P21-1e 9084 **非流式**不快：刻意不发 1xx（范围收缩，兼容性）', async () => {
  MODE.kind = 'ok'; MODE.delayMs = 120;
  const port = await startServer();
  try {
    const r = await post(port, '/v1/chat/completions', CHAT(false));
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.infos, [], '非流式 Client 不解 1xx，别赌兼容性');
  } finally {
    wg.server.close();
  }
});

test('P21-3 池层 status 0：响应 502 且埋点也记 502（不再记成 0=客户端中断）', async () => {
  MODE.kind = 'status0'; MODE.delayMs = 10;
  const port = await startServer();
  try {
    const r = await post(port, '/v1/chat/completions', CHAT(false));
    assert.strictEqual(r.status, 502, '池层非法状态必须 502，实际 ' + r.status + '：' + r.text.slice(0, 200));
    const { rows } = reqlog.read({ limit: 1 });
    const row = rows[0];
    assert.ok(row, '必须有请求日志行');
    assert.strictEqual(row.status, 502,
      '埋点必须与响应同一判据（0 在管理端语义是「客户端中断」），实际 ' + row.status);
  } finally {
    wg.server.close();
  }
});

// ---------- 9080 侧改动的静态守卫 ----------
// server.js 是入口脚本（无 module.exports），起真网关要假上游 + 子进程，覆盖成本高；
// 这里只守「改动还在」：中断钩子、499 归一、等待期保活三处都不许被顺手删掉。
test('P21 静态守卫：9080 的中断钩子 / 499 归一 / 等待期保活都在', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  assert.match(src, /res\.once\('close', \(\) => \{ if \(!res\.writableEnded\) req\._clientGone = true; \}\)/,
    '9080 入口必须置 req._clientGone（客户端中断判据）');
  assert.match(src, /if \(req\._clientGone && !\(Number\(status\) >= 400\)\) \{\s*status = 499;/,
    '9080 logRequest 必须把中断归一到 499');
  assert.match(src, /if \(wantsStream\) startInfoKeepalive\(clientReq\._res\);/,
    '9080 forwardWithFallback 等待期必须起 1xx 保活（仅流式）');
});
