'use strict';
// test/p20-google-keepalive.test.js - 直连 Google 首帧前的保活（P20 条目②）
//
// 背景（P18 的取舍）：为了不再回「200 + 0 字节」，translateStreamToGoogle 把响应头
// 推迟到第一帧。代价是首帧前一条 `: ping` 都发不出去——上游长思考（实测 40~70s）
// 期间客户端或中间代理可能认为连接僵死。
//
// 本批结论：`: ping` 是 SSE 注释，属于**响应体**，必须先发 200 头才能写；一旦发了 200，
// 上游随后给不出任何东西就只能「200 空体」——正是 P18 要消灭的那一格。两者在
// 「推迟发头」这一条上互斥。协议层唯一合法的「最终状态码之前往连接上喂字节」手段是
// **1xx 过渡响应**（102 Processing）。所以：
//   - 头发出前：每 N 毫秒发 102（不提交最终状态码；零字节收尾仍能回 502 封套）；
//   - 头发出后：按空闲节奏发 `: ping`（此时 200 已定，注释帧安全）；
//   - 上游首个字节到达即发头（P18 注释里就写明的判据：上游已给过字节，200 是安全承诺）。
//
// 四条覆盖：首帧前有 1xx 且不提交状态码 / 首字节即发头 / 零字节仍 502 / 发头后长沉默有 : ping。
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

const NL = String.fromCharCode(10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 保活间隔调到 40ms，测试不必真等 5 秒。每个 .test.js 是独立子进程，env 不串味。
process.env.DUMATE_GOOGLE_KEEPALIVE_MS = '40';

// 必须在设过 env 之后再 require（模块若在加载期读 env 也不会读到旧值）
const google = require('../src/google');

function mockRes() {
  const out = { status: null, headers: {}, body: '', infos: [] };
  return {
    out,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    _cors: {},
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; this.headersSent = true; },
    // Node 的 ServerResponse.writeProcessing() 等价物
    writeProcessing() { out.infos.push(102); },
    write(chunk) { out.body += String(chunk); this.headersSent = true; return true; },
    end(chunk) { if (chunk !== undefined) out.body += String(chunk); this.writableEnded = true; },
  };
}

test('P20-2a 首帧前：发 1xx 保活但**不提交**最终状态码', async () => {
  const res = mockRes();
  const up = new EventEmitter();
  google.translateStreamToGoogle(up, res, 'model-text', () => {});
  await sleep(130);
  assert.ok(res.out.infos.length >= 1,
    '首帧前必须发出至少一个 1xx 过渡响应（否则长思考期间连接上没有任何字节）');
  assert.deepStrictEqual(res.out.infos, res.out.infos.map(() => 102), '必须是 102 Processing');
  assert.strictEqual(res.out.status, null,
    '1xx 不得提交最终状态码：提交了零字节收尾就只能回 200 空体（P18 回归）');
  assert.strictEqual(res.headersSent, false, '1xx 之后 headersSent 必须仍是 false');
  up.emit('end');
});

test('P20-2b 上游首个字节到达即发头，之后不再发 1xx', async () => {
  const res = mockRes();
  const up = new EventEmitter();
  google.translateStreamToGoogle(up, res, 'model-text', () => {});
  await sleep(60);
  const infosBefore = res.out.infos.length;
  // 一个**不完整**的 SSE 行：不含换行，翻译器此时一帧都发不出
  up.emit('data', Buffer.from('data: {"choices":[{"delta"'));
  assert.strictEqual(res.headersSent, true,
    '上游已给过字节就该发头——P18 注释里的判据：有字节说明上游 2xx 已成立，200 是安全承诺');
  assert.strictEqual(res.out.status, 200);
  await sleep(120);
  assert.strictEqual(res.out.infos.length, infosBefore,
    '发头后不许再发 1xx（那是最终状态码之前才合法的东西）');
  up.emit('end');
});

test('P20-2c 零字节收尾仍是 502 Google 封套（1xx 不得把这条吃掉）', async () => {
  const res = mockRes();
  const up = new EventEmitter();
  let doneStatus = null;
  google.translateStreamToGoogle(up, res, 'model-text', (usage, status) => { doneStatus = status; });
  await sleep(90);
  assert.ok(res.out.infos.length >= 1, '这是「长等待后失败」的路径，等待期必须有 1xx');
  up.emit('end');
  assert.strictEqual(res.out.status, 502, '零字节必须 502，实际 ' + res.out.status);
  assert.strictEqual(doneStatus, 502, '埋点状态也必须是 502');
  const body = JSON.parse(res.out.body);
  assert.strictEqual(body.error.code, 502);
  assert.strictEqual(body.error.status, 'UNAVAILABLE');
});

test('P20-2d 发头后长沉默：按空闲节奏发 : ping 注释帧', async () => {
  const res = mockRes();
  const up = new EventEmitter();
  google.translateStreamToGoogle(up, res, 'model-text', () => {});
  up.emit('data', Buffer.from('data: {"choices":[{"delta":{"content":"hi"}}]}' + NL + NL));
  assert.strictEqual(res.out.status, 200);
  await sleep(140);
  assert.ok(res.out.body.includes(': ping'), '头已发出且上游沉默时必须有 : ping 保活，实际：'
    + JSON.stringify(res.out.body.slice(0, 200)));
  up.emit('end');
  assert.strictEqual(res.out.status, 200, '正常收尾仍应是 200');
});

test('P20-2e 真套接字：102 不抢最终状态码，Node 客户端按 information 事件收下', async () => {
  const httpMod = require('http');
  const srv = httpMod.createServer((req, res) => {
    // 模拟长思考：先连发两个 102，再给最终 502（= 零字节收尾那条路径）
    res.writeProcessing();
    res.writeProcessing();
    assert.strictEqual(res.headersSent, false, 'writeProcessing 之后 headersSent 必须仍是 false');
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 502, message: 'zero frame', status: 'UNAVAILABLE' } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const seen = { infos: [], status: 0, body: '' };
  await new Promise((resolve) => {
    const c = httpMod.request({ host: '127.0.0.1', port, path: '/v1beta/models/model-text:streamGenerateContent', method: 'POST', agent: false }, (res) => {
      seen.status = res.statusCode;
      res.setEncoding('utf8');
      res.on('data', (d) => { seen.body += d; });
      res.on('end', resolve);
    });
    c.on('information', (info) => seen.infos.push(info.statusCode));
    c.end('{}');
  });
  srv.close();
  assert.deepStrictEqual(seen.infos, [102, 102], '客户端应把 102 当过渡响应，不进最终响应');
  assert.strictEqual(seen.status, 502, '1xx 不得抢掉最终状态码');
  assert.strictEqual(JSON.parse(seen.body).error.code, 502);
});
