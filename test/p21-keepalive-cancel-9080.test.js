'use strict';
// test/p21-keepalive-cancel-9080.test.js - 9080 两条落地行为（P21 条目①/②）
//
// 条目①：forwardWithFallback 的**整段等待期**（桌面探测 → 网页回落 → 上游首字节）
//   首帧前一个字节都不写。流式请求现在用 102 Processing 填住；非流式刻意不发。
// 条目②：客户端主动中断后，请求不再以 200 记成成功，而是 499 + client_cancelled。
//
// 全程离线：上游是本进程内的桩（只监听 127.0.0.1），网关是子进程（start-gateway）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p18-emptybody-0001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 桩上游：延迟 firstDelayMs 才回，形状与搭子后端一致 */
function startUpstream() {
  const state = { delayMs: 400, stream: false };
  const server = http.createServer((rq, rs) => {
    let body = '';
    rq.on('data', (c) => { body += c; });
    rq.on('end', () => {
      let wantsStream = false;
      try { wantsStream = !!JSON.parse(body).stream; } catch (e) { wantsStream = false; }
      setTimeout(() => {
        if (wantsStream) {
          rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
          rs.write('data: ' + JSON.stringify({ id: 'chatcmpl-p21', object: 'chat.completion.chunk', created: 1, model: 'model-text', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' } }] }) + String.fromCharCode(10, 10));
          rs.write('data: ' + JSON.stringify({ id: 'chatcmpl-p21', object: 'chat.completion.chunk', created: 1, model: 'model-text', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }) + String.fromCharCode(10, 10));
          rs.end('data: [DONE]' + String.fromCharCode(10, 10));
          return;
        }
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        rs.end(JSON.stringify({
          id: 'chatcmpl-p21', object: 'chat.completion', created: 1, model: 'model-text',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }));
      }, state.delayMs);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

async function start9080(upstreamPort, dataDir) {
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
    }),
  });
}

function post(port, pathname, body, opts = {}) {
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
      res.on('error', () => resolve({ status: -2, text: 'client_aborted', infos }));
    });
    r.on('information', (info) => infos.push(info.statusCode));
    r.on('error', (e) => resolve({ status: -1, text: e.message, infos }));
    r.write(data);
    r.end();
    if (opts.abortAfterMs) {
      setTimeout(() => { try { r.destroy(); } catch (e) { /* 已断 */ } }, opts.abortAfterMs);
    }
  });
}

const CHAT = (stream) => ({ model: 'model-text', stream, messages: [{ role: 'user', content: 'hi' }] });
const CHAT_PATH = '/v1/chat/completions';

test('P21-1f 9080 流式：上游 400ms 才回首字节，客户端先收到 102 再收到 200', async () => {
  const up = await startUpstream();
  const data = path.join(tmpDir('p21-cancel-9080'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const gw = await start9080(up.port, data);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await post(gw.port, CHAT_PATH, CHAT(true));
    assert.strictEqual(r.status, 200, '正常收尾必须 200：' + r.text.slice(0, 200));
    assert.ok(r.infos.includes(102),
      '等待期必须有 1xx（102），实际 ' + JSON.stringify(r.infos));
    assert.deepStrictEqual(r.infos, r.infos.map(() => 102), '只许 102');
    assert.match(r.text, /data: /, 'SSE 帧要照常发：' + r.text.slice(0, 200));
  } finally {
    gw.child.kill();
    up.server.close();
  }
});

test('P21-1g 9080 非流式：同一等待期**不发** 1xx（刻意收缩范围）', async () => {
  const up = await startUpstream();
  const data = path.join(tmpDir('p21-cancel-9080b'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const gw = await start9080(up.port, data);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r = await post(gw.port, CHAT_PATH, CHAT(false));
    assert.strictEqual(r.status, 200, r.text.slice(0, 200));
    assert.deepStrictEqual(r.infos, [], '非流式不发 1xx');
  } finally {
    gw.child.kill();
    up.server.close();
  }
});

test('P21-2 客户端中断：请求不再被记成 200（单列 499 + client_cancelled）', async () => {
  const up = await startUpstream();
  up.state.delayMs = 600;
  const data = path.join(tmpDir('p21-cancel-9080c'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const gw = await start9080(up.port, data);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    await post(gw.port, CHAT_PATH, CHAT(false), { abortAfterMs: 120 });
    // 等上游返回 + 网关收尾埋点
    await sleep(1600);
    const file = path.join(data, 'requests.jsonl');
    assert.ok(fs.existsSync(file), '必须有请求日志：' + file);
    const rows = fs.readFileSync(file, 'utf8').split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l));
    const row = rows[rows.length - 1];
    assert.ok(row, '至少一行');
    assert.notStrictEqual(row.status, 200, '中断后不许再记 200：' + JSON.stringify(row));
    assert.strictEqual(row.status, 499, '口径 = 客户端取消单列 499，实际 ' + row.status);
    assert.strictEqual(row.error, 'client_cancelled', '必须带稳定原因');
  } finally {
    gw.child.kill();
    up.server.close();
  }
});
