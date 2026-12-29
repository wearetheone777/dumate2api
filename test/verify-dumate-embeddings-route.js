// test/verify-dumate-embeddings-route.js - /v1/embeddings 的搭子/WorkBuddy 分流（P50-G8）
//
// 真机依据：2026-12-29 探针 POST /gateway/apis/v1/embeddings
// （model=qwen3-embedding-4b）HTTP 200（probe-dumate-embed.js）。
// 本脚本离线验证**路由分流**，零真实上游：
//   - model=qwen3-embedding-4b / dumate/qwen3-embedding-4b → 搭子模块；
//   - model=bge-m3 / 缺省 → WorkBuddy 模块（现网行为不变）；
//   - 两个模块的 sendEmbeddings 都打桩，断言路径/body/响应形状由 server 透传。
//
// 运行：node test/verify-dumate-embeddings-route.js
'use strict';
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19820 + (process.pid % 40);
const KEY = 'verify-dumate-embeddings-key';

process.env.DUMATE2API_PORT = String(PORT);
process.env.DUMATE2API_HOST = '127.0.0.1';
process.env.DUMATE_AUTOSTART = 'off';
process.env.DUMATE_DUMATE_SOURCE = 'web';
process.env.DUMATE2API_KEY = KEY;

const { tmpDir } = require('./helpers/tmpdir');
const DATA = tmpDir('dumate-embeddings-route');
process.env.DUMATE_ADMIN_DATA = DATA;
process.env.DUMATE_POOL_STATE = path.join(DATA, 'pool-state.json');

// ---------- 桩：两个嵌入实现都记下调用，不碰网络 ----------
const dumateCalls = [];
const workbuddyCalls = [];

const dumateEmb = require(path.join(ROOT, 'src/dumate-embeddings'));
dumateEmb.sendEmbeddings = async (p, opts) => {
  dumateCalls.push({ p, opts });
  return {
    object: 'list',
    data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
    model: 'qwen3-embedding-4b',
    usage: { prompt_tokens: 2, total_tokens: 2 },
  };
};

const wbEmb = require(path.join(ROOT, 'src/workbuddy/embeddings'));
wbEmb.sendEmbeddings = async (p) => {
  workbuddyCalls.push({ p });
  return {
    object: 'list',
    data: [{ object: 'embedding', index: 0, embedding: [0.3, 0.4] }],
    model: 'bge-m3',
    usage: { prompt_tokens: 3, total_tokens: 3 },
  };
};

const livecfg = require(path.join(ROOT, 'src/livecfg'));
livecfg._resetForTest();
require(path.join(ROOT, 'src/server.js'));

// ---------- 请求工具 ----------
function req(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: pathname, method,
      headers: Object.assign({
        Authorization: `Bearer ${KEY}`,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      }),
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✔' : '✘'} ${name}${cond ? '' : `  → ${detail || ''}`}`);
}

(async () => {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await req('GET', '/ping').catch(() => ({ status: 0 }))).status === 200;
  }
  check('临时网关已就绪', up);
  if (!up) return finish();

  // 1) 裸搭子模型名
  let r = await req('POST', '/v1/embeddings', { model: 'qwen3-embedding-4b', input: 'hi' });
  check('qwen3-embedding-4b → 200', r.status === 200, `HTTP ${r.status} ${r.text.slice(0, 120)}`);
  check('响应形状 object=list / data[0].embedding', r.json && r.json.object === 'list' && Array.isArray(r.json.data) && Array.isArray(r.json.data[0].embedding));
  check('搭子模块收到 {model,input}', dumateCalls.length === 1 && dumateCalls[0].p.model === 'qwen3-embedding-4b' && dumateCalls[0].p.input === 'hi');
  check('WorkBuddy 未被调用', workbuddyCalls.length === 0);

  // 2) dumate/ 前缀也归搭子（模块内部负责剥前缀）
  dumateCalls.length = 0;
  r = await req('POST', '/v1/embeddings', { model: 'dumate/qwen3-embedding-4b', input: ['a', 'b'] });
  check('dumate/qwen3-embedding-4b → 搭子', r.status === 200 && dumateCalls.length === 1 && dumateCalls[0].p.model === 'dumate/qwen3-embedding-4b', `HTTP ${r.status}`);
  check('数组 input 原样透传', dumateCalls.length === 1 && JSON.stringify(dumateCalls[0].p.input) === '["a","b"]');

  // 3) bge-m3 仍走 WorkBuddy（不被搭子吞掉）
  workbuddyCalls.length = 0;
  dumateCalls.length = 0;
  r = await req('POST', '/v1/embeddings', { model: 'bge-m3', input: 'hi' });
  check('bge-m3 → WorkBuddy 200', r.status === 200 && workbuddyCalls.length === 1, `HTTP ${r.status} ${r.text.slice(0, 120)}`);
  check('bge-m3 未落搭子', dumateCalls.length === 0);

  // 4) 缺省模型名保持 WorkBuddy（现网行为）
  workbuddyCalls.length = 0;
  r = await req('POST', '/v1/embeddings', { input: 'hi' });
  check('缺省 model → WorkBuddy', r.status === 200 && workbuddyCalls.length === 1);

  finish();
})().catch((e) => {
  console.error('脚本异常：', e && e.stack || e);
  process.exitCode = 1;
});

function finish() {
  const bad = results.filter((x) => !x.ok);
  console.log(`\n${results.length - bad.length}/${results.length} 通过`);
  if (bad.length) process.exitCode = 1;
  // server.js 在进程内监听，主动退出
  setTimeout(() => process.exit(process.exitCode || 0), 50);
}
