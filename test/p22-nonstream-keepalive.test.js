'use strict';
// test/p22-nonstream-keepalive.test.js - 非流式长等待的 1xx 保活（P22 条目①）
//
// 背景：P21 只给流式补了 1xx，非流式刻意不发（「客户端兼容性不值得赌」）。
// 本项先查实测：历史账本 data/requests.jsonl 里非流式等待 p50 1.4s / p90 3.7s，
// 但有真实样本 ms=50641 / first_token_ms=50640（50.6 秒零字节）——远超常见的
// 30-60s 头超时。结论是补，但不裸补：非流式走**延迟启动**窗口（默认 3s），
// 快请求一个 1xx 都不发，只有本来就要被超时掐断的那一小截才吃到保活。
//
// 本文件三段：
//   A. 单元：grace 语义（窗口内不发 / 窗口后发 / stop 有效 / headersSent 自停）
//   B. 9080 端到端：非流式上游慢 700ms + grace 100ms → 客户端先收 102 再收 200
//   C. 9080 端到端：同一个慢上游 + 默认 grace 3000ms → 一个 1xx 都没有（快请求不受影响）
//   D. 源码判据：两个入口的非流式分支都接到 startDeferredInfoKeepalive
// 全程离线：上游是本进程内的桩，网关是子进程（start-gateway）。
//
// P38（2026-12-28）把 DUMATE_INFO_KEEPALIVE_NONSTREAM 的默认值翻成**关**；本文件
// 测的是「开关开着时的 grace 语义」，所以涉及真实发 1xx 的用例都**显式打开**它。
// 「未设置=关」与「非法值=关」由 test/p38-nonstream-keepalive-default.test.js 锁。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');
const sse = require('../src/sse-write');

const TOKEN = 'p18-emptybody-0001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stubRes() {
  const calls = [];
  const res = {
    headersSent: false,
    writeProcessing() { calls.push(102); },
    once() { /* close 监听：本单元用例不用 */ },
  };
  res.req = { httpVersionMajor: 1, httpVersionMinor: 1 };
  return { res, calls };
}

test('P22-1a 单元：grace 窗口内不发 1xx，窗口后才发；stop 之后不再发', async () => {
  const { res, calls } = stubRes();
  const ka = sse.startInfoKeepalive(res, { ms: 10, graceMs: 60 });
  assert.strictEqual(ka.graceMs, 60);
  await sleep(30);
  assert.strictEqual(calls.length, 0, '窗口内不许发 1xx（快请求看不到任何东西）');
  await sleep(100);
  assert.ok(calls.length >= 1, '过了窗口必须开始保活，实际 ' + calls.length);
  ka.stop();
  const n = calls.length;
  await sleep(40);
  assert.strictEqual(calls.length, n, 'stop 之后不许再发');
});

test('P22-1b 单元：grace=0 立刻起（流式口径逐字不变）', async () => {
  const { res, calls } = stubRes();
  const ka = sse.startInfoKeepalive(res, { ms: 10, graceMs: 0 });
  await sleep(45);
  ka.stop();
  assert.ok(calls.length >= 2, 'grace=0 应与 P21 行为一致，实际 ' + calls.length);
});

test('P22-1c 单元：窗口内 headersSent 已置位 → 到点自停，一个 1xx 都不发', async () => {
  const { res, calls } = stubRes();
  res.headersSent = true;
  const ka = sse.startInfoKeepalive(res, { ms: 10, graceMs: 30 });
  await sleep(80);
  ka.stop();
  assert.strictEqual(calls.length, 0, '最终头已发时禁止再发 1xx');
});

test('P22-1d 单元：延迟窗口由 DUMATE_INFO_KEEPALIVE_GRACE_MS 控制，缺省 3000', () => {
  const old = process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS;
  const oldSwitch = process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
  try {
    // P38：默认关，本用例要验窗口本身，显式打开开关。
    process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = '1';
    delete process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS;
    assert.strictEqual(sse.infoKeepaliveGraceMs(), 3000, '缺省窗口 = 3s');
    process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS = '1';
    assert.strictEqual(sse.infoKeepaliveGraceMs(), 1);
    process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS = '0';
    assert.strictEqual(sse.infoKeepaliveGraceMs(), 0, '0 = 不延迟');
    process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS = 'abc';
    assert.strictEqual(sse.infoKeepaliveGraceMs(), 3000, '坏值回落缺省');
    const { res } = stubRes();
    const ka = sse.startDeferredInfoKeepalive(res, { ms: 10 });
    assert.strictEqual(ka.graceMs, 3000);
    ka.stop();
  } finally {
    if (old === undefined) delete process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS;
    else process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS = old;
    if (oldSwitch === undefined) delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
    else process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = oldSwitch;
  }
});

test('P22-1e 源码判据：9080/9084 的非流式分支都接 startDeferredInfoKeepalive', () => {
  const srv = fs.readFileSync(path.resolve(__dirname, '../src/server.js'), 'utf8');
  const gw = fs.readFileSync(path.resolve(__dirname, '../src/web-gateway.js'), 'utf8');
  assert.match(srv, /if \(wantsStream\) startInfoKeepalive\(clientReq\._res\);\s*\n\s*else startDeferredInfoKeepalive\(clientReq\._res\);/,
    '9080 forwardWithFallback 非流式必须接延迟保活');
  const gwHits = gw.split('else startDeferredInfoKeepalive(res);').length - 1;
  assert.strictEqual(gwHits, 3, '9084 三个入口（OpenAI/Anthropic/Google）都要接，实际 ' + gwHits);
});

function startUpstream(delayMs) {
  const server = http.createServer((rq, rs) => {
    rq.on('data', () => {});
    rq.on('end', () => {
      setTimeout(() => {
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        rs.end(JSON.stringify({
          id: 'chatcmpl-p22', object: 'chat.completion', created: 1, model: 'model-text',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }));
      }, delayMs);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function post(port, pathname, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const infos = [];
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + TOKEN },
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t, infos }));
      res.on('error', () => resolve({ status: -2, text: 'aborted', infos }));
    });
    r.on('information', (info) => infos.push(info.statusCode));
    r.on('error', (e) => resolve({ status: -1, text: e.message, infos }));
    r.write(data);
    r.end();
  });
}

async function start9080(upstreamPort, dataDir, extraEnv) {
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 15000,
    makeEnv: (port) => Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_ADMIN_DATA: dataDir,
      DUMATE_POOL_STATE: path.join(dataDir, 'pool-state.json'),
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
      DUMATE_WORKBUDDY_AUTOSTART: 'off',
      DUMATE_DUMATE_SOURCE: 'auto',
      DUMATE_UPSTREAM_PORT: String(upstreamPort),
      DUMATE_DIRECT_FAIL_INJECT: '',
      DUMATE_INFO_KEEPALIVE_MS: '40',
    }, extraEnv || {}),
  });
}

const CHAT = { model: 'model-text', stream: false, messages: [{ role: 'user', content: 'hi' }] };

test('P22-1f 9080 非流式：上游 700ms 才回 + grace 100ms → 先 102 再 200，正文完好', async () => {
  const up = await startUpstream(700);
  const data = path.join(tmpDir('p22-nonstream-a'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const gw = await start9080(up.port, data, {
    DUMATE_INFO_KEEPALIVE_GRACE_MS: '100',
    DUMATE_INFO_KEEPALIVE_NONSTREAM: '1', // P38：默认关，本用例验「开着 + 窗口后保活」
  });
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await post(gw.port, '/v1/chat/completions', CHAT);
    assert.strictEqual(r.status, 200, r.text.slice(0, 200));
    assert.ok(r.infos.includes(102), '等待期必须有 1xx，实际 ' + JSON.stringify(r.infos));
    assert.deepStrictEqual(r.infos, r.infos.map(() => 102), '只许 102');
    const j = JSON.parse(r.text);
    assert.strictEqual(j.choices[0].message.content, 'hi', '非流式正文必须完好');
    assert.strictEqual(j.usage.total_tokens, 5);
  } finally {
    gw.child.kill();
    up.server.close();
  }
});

test('P22-1g 9080 非流式：默认 grace 3000ms 时 300ms 的快请求一个 1xx 都不发', async () => {
  const up = await startUpstream(300);
  const data = path.join(tmpDir('p22-nonstream-b'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const gw = await start9080(up.port, data, { DUMATE_INFO_KEEPALIVE_NONSTREAM: '1' });
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await post(gw.port, '/v1/chat/completions', CHAT);
    assert.strictEqual(r.status, 200, r.text.slice(0, 200));
    assert.deepStrictEqual(r.infos, [], '窗口内返回的请求不许看到 1xx');
  } finally {
    gw.child.kill();
    up.server.close();
  }
});
