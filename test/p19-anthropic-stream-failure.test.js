'use strict';
// test/p19-anthropic-stream-failure.test.js - 流式 /v1/messages 不许把「上游报错」与
// 「零帧」收成合法空回合（P19 条目③）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p19-anth-shapes-' + 'stream';

function startUpstream() {
  const state = { mode: 'ok' };
  const server = http.createServer((rq, rs) => {
    rq.resume();
    rq.on('end', () => {
      if (state.mode === 'errorframe') {
        rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
        rs.write('data: {"error":{"code":429,"message":"quota exceeded"}}\n\n');
        rs.write('data: [DONE]\n\n');
        return rs.end();
      }
      if (state.mode === 'empty') {
        rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return rs.end();
      }
      if (state.mode === 'emptydelta') {
        rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
        rs.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        rs.write('data: [DONE]\n\n');
        return rs.end();
      }
      rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
      rs.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] }) + '\n\n');
      rs.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      rs.write('data: [DONE]\n\n');
      rs.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

function request(port, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + TOKEN },
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    r.setTimeout(15000, () => { r.destroy(); resolve({ status: -1, text: 'client_timeout' }); });
    r.on('error', (e) => resolve({ status: -2, text: e.message }));
    r.write(data);
    r.end();
  });
}

function events(text) {
  return String(text || '').split('\n').filter((l) => l.startsWith('event: ')).map((l) => l.slice(7).trim());
}

function eventData(text, name) {
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== 'event: ' + name) continue;
    const d = lines[i + 1] || '';
    if (!d.startsWith('data: ')) return null;
    try { return JSON.parse(d.slice(6)); } catch (e) { return null; }
  }
  return null;
}

async function start9080(data, upstreamPort) {
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 15000,
    makeEnv: (port) => Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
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
    }),
  });
}

const BODY = { model: 'model-text', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] };

test('P19-3 流式 /v1/messages：上游错误帧与零帧不再收成合法空回合', async (t) => {
  const data = path.join(tmpDir('p19-anth-stream'), 'data');
  fs.mkdirSync(data, { recursive: true });
  const up = await startUpstream();
  const gw = await start9080(data, up.port);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    await t.test('上游 SSE 带 error 帧 → Anthropic error 事件，不发 message_stop', async () => {
      up.state.mode = 'errorframe';
      const r = await request(gw.port, BODY);
      const ev = events(r.text);
      assert.ok(ev.includes('error'), '必须有 error 事件，实际 ' + JSON.stringify(ev) + '：' + r.text.slice(0, 300));
      assert.ok(!ev.includes('message_stop'), '错误收尾不许再发 message_stop：' + JSON.stringify(ev));
      const d = eventData(r.text, 'error');
      assert.ok(d && d.type === 'error', 'error 事件体必须是 {type:"error"}：' + JSON.stringify(d));
      assert.strictEqual(typeof d.error.type, 'string', 'error.type 必须是字符串：' + JSON.stringify(d));
      assert.match(String(d.error.message), /quota exceeded|429/, '要带上游原因：' + JSON.stringify(d));
    });

    await t.test('上游零字节收尾（一帧都没有）→ error 事件，不合成空 text 块', async () => {
      up.state.mode = 'empty';
      const r = await request(gw.port, BODY);
      const ev = events(r.text);
      assert.ok(ev.includes('error'), '零帧必须报错，实际 ' + JSON.stringify(ev) + '：' + r.text.slice(0, 300));
      assert.ok(!ev.includes('message_stop'), '零帧不许收成正常结束：' + JSON.stringify(ev));
      assert.ok(!ev.includes('content_block_start'), '不许再合成空 text 块：' + JSON.stringify(ev));
    });

    await t.test('不误伤：上游只给一帧空 delta + finish_reason 仍正常收尾', async () => {
      up.state.mode = 'emptydelta';
      const r = await request(gw.port, BODY);
      const ev = events(r.text);
      assert.ok(ev.includes('message_stop'), '见过 choices 就是上游明确的回答：' + JSON.stringify(ev));
      assert.ok(!ev.includes('error'), '不许误判成失败：' + JSON.stringify(ev));
    });

    await t.test('不误伤：正常流式仍有完整事件序列与正文', async () => {
      up.state.mode = 'ok';
      const r = await request(gw.port, BODY);
      const ev = events(r.text);
      assert.deepStrictEqual(ev, ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'],
        '正常流事件序列：' + JSON.stringify(ev));
      assert.match(r.text, /Hello/, '正文必须透出');
    });
  } finally {
    gw.child.kill();
    up.server.close();
  }
});
