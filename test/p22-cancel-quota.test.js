'use strict';
// test/p22-cancel-quota.test.js - 客户端中断后的额度桶归属（P22 条目②）
//
// 口径（P21 定）：中断记 499 client_cancelled，**计费按上游真实 usage**。
// 那一面是「请求日志」。另一面是额度桶：src/key-quota.js 的 token 桶只由
// reqlog.record → key-quota.addTokens(entry.key_id, entry.total_tokens) 累加，
// 所以「这条请求到底有没有落埋点」直接决定桶扣不扣。
//
// 本文件实测两条链路：
//   A. 9080 真流式（pipe）：客户端中途断开 → 旧实现只 unpipe + pause，上游既不结束
//      也不报错，'end' 永远不到 → 一行都不落、token 桶漏扣（而上游已按真实 usage
//      扣过费）。修法是继续把上游读干净（只丢写入），usage 照常解析后入桶。
//   B. 9080 非流式：整包收完才写头，中断不影响解析 → 桶应照常扣真实 usage。
// 两条都断言：requests.jsonl 恰好一行、status=499、error=client_cancelled、
// total_tokens=上游真实用量；key-quota.json 的 token 桶等于同一个数（多扣/漏扣都为 0）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p18-emptybody-0001';
const NL = String.fromCharCode(10);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeData(tag) {
  const dir = path.join(tmpDir(tag), 'data');
  fs.mkdirSync(dir, { recursive: true });
  // 登记 key id=1：额度桶要求 key_id != 0（env 兜底 key 没有额度维度）
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    keys: [{
      id: 1, name: TOKEN, prefix: TOKEN.slice(0, 8), hash: sha(TOKEN), created_at: Date.now(),
      enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
      // 必须带 daily_limit：keys.validate 只在「这条 key 有额度维度」时才调
      // key-quota.check()，没有限额的 key 连请求数都不计（check 是额度闸门，
      // 不是通用计数器）。本测试要断言「请求数 1 / token 数 5」两面都对得上。
      region: '', daily_limit: { requests: 100, tokens: 100000 }, parent_id: null, note: '',
    }],
  }, null, 2));
  return dir;
}

const USAGE = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };

// 慢速流式上游：先吐一个正文帧，再在 usageDelay 后吐 usage 帧（真实上游也是如此，
// usage 在最后）。finished/aborted 记录上游这一发是被写完还是被掐断。
function startStreamUpstream(usageDelay) {
  const state = { aborted: 0, finished: 0 };
  const server = http.createServer((rq, rs) => {
    rq.on('data', () => {});
    rq.on('end', () => {
      rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
      rs.write('data: ' + JSON.stringify({
        id: 'chatcmpl-p22c', object: 'chat.completion.chunk', created: 1, model: 'model-text',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' } }],
      }) + NL + NL);
      setTimeout(() => {
        rs.write('data: ' + JSON.stringify({
          id: 'chatcmpl-p22c', object: 'chat.completion.chunk', created: 1, model: 'model-text',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: USAGE,
        }) + NL + NL);
        rs.end('data: [DONE]' + NL + NL);
      }, usageDelay);
    });
    rs.on('finish', () => { state.finished += 1; });
    rs.on('close', () => { if (!state.finished) state.aborted += 1; });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

function startJsonUpstream(delayMs) {
  const server = http.createServer((rq, rs) => {
    rq.on('data', () => {});
    rq.on('end', () => {
      setTimeout(() => {
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        rs.end(JSON.stringify({
          id: 'chatcmpl-p22j', object: 'chat.completion', created: 1, model: 'model-text',
          choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: USAGE,
        }));
      }, delayMs);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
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
      DUMATE_KEY_QUOTA: '1',
    }),
  });
}

// 发出请求后固定 abortAfterMs 主动断开（与 P21 测试同款：不依赖首帧到达时刻）
function postAndAbort(port, body, abortAfterMs) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    let gotData = 0;
    const r = http.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + TOKEN },
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', () => { gotData += 1; });
      res.on('end', () => resolve({ ended: true, gotData }));
    });
    r.on('error', () => resolve({ errored: true, gotData }));
    r.write(data);
    r.end();
    setTimeout(() => {
      try { r.destroy(); } catch (e) { /* 已断 */ }
      resolve({ destroyed: true, gotData });
    }, abortAfterMs);
  });
}

function readRows(dataDir) {
  const file = path.join(dataDir, 'requests.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(NL).filter(Boolean).map((l) => JSON.parse(l));
}

async function waitBucket(dataDir, wantTokens, timeoutMs) {
  const file = path.join(dataDir, 'key-quota.json');
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const b = j && j.buckets && j.buckets['1'];
      last = b || null;
      if (b && Number(b.tokens) === wantTokens && Number(b.requests) === 1) return b;
    } catch (e) { /* 还没写过盘 */ }
    await sleep(200);
  }
  return last;
}

test('P22-2a 9080 流式中断：中断后继续读干净上游，499 落一行且 token 桶照扣真实 usage', async () => {
  const up = await startStreamUpstream(700);
  const data = makeData('p22-cancel-stream');
  const gw = await start9080(up.port, data);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r0 = await postAndAbort(gw.port, { model: 'model-text', stream: true, messages: [{ role: 'user', content: 'hi' }] }, 150);
    assert.ok(r0.destroyed, '客户端必须是自己断开的：' + JSON.stringify(r0));
    // 上游 700ms 后吐 usage，网关再落埋点 + 桶 5s 防抖落盘 → 轮询等桶
    const bucket = await waitBucket(data, USAGE.total_tokens, 14000);
    assert.ok(bucket, 'key-quota.json 必须出现（桶没落盘 = 计数丢失）');
    assert.strictEqual(Number(bucket.tokens), USAGE.total_tokens,
      '中断后 token 桶必须照上游真实 usage 扣，实际 ' + JSON.stringify(bucket));
    assert.strictEqual(Number(bucket.requests), 1, '请求数在请求前计 1，中断不回滚');
    assert.strictEqual(up.state.aborted, 0,
      '网关不许把上游掐断（掐断就拿不到 usage → 桶漏扣），实际 aborted=' + up.state.aborted);

    const rows = readRows(data);
    assert.strictEqual(rows.length, 1, '恰好一行（多行 = 重复计费），实际 ' + rows.length);
    const row = rows[0];
    assert.strictEqual(row.status, 499, '中断口径 499，实际 ' + row.status);
    assert.strictEqual(row.error, 'client_cancelled');
    assert.strictEqual(row.total_tokens, USAGE.total_tokens, '埋点必须带上游真实 usage');
    assert.strictEqual(row.key_id, 1);
  } finally {
    gw.child.kill();
    up.server.close();
  }
});

test('P22-2b 9080 非流式中断：头还没发就断开，桶同样只扣一次真实 usage', async () => {
  const up = await startJsonUpstream(700);
  const data = makeData('p22-cancel-json');
  const gw = await start9080(up.port, data);
  assert.ok(gw.up, '9080 应就绪：' + (gw.reason || ''));
  try {
    const r0 = await postAndAbort(gw.port, { model: 'model-text', stream: false, messages: [{ role: 'user', content: 'hi' }] }, 150);
    assert.ok(r0.destroyed, '客户端必须是自己断开的：' + JSON.stringify(r0));
    const bucket = await waitBucket(data, USAGE.total_tokens, 14000);
    assert.ok(bucket, 'key-quota.json 必须出现');
    assert.strictEqual(Number(bucket.tokens), USAGE.total_tokens, '非流式中断照真实 usage 扣且只扣一次');
    const rows = readRows(data);
    assert.strictEqual(rows.length, 1, '恰好一行');
    assert.strictEqual(rows[0].status, 499);
    assert.strictEqual(rows[0].total_tokens, USAGE.total_tokens);
  } finally {
    gw.child.kill();
    up.server.close();
  }
});
