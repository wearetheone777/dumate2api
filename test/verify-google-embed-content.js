// test/verify-google-embed-content.js - Google `:embedContent` / `:batchEmbedContents`
// 走通上游链路（P5 批 B 项；打桩 WorkBuddy 的 search.postTool，零真实上游、零计费）
//
// 单元测试（test/unit/google-embed-content.test.js）覆盖纯函数与「调上游前」的校验错误；
// 本脚本补齐**成功路径**与**上游错误映射**：真起进程内网关 + 真打 HTTP，只把
// `src/workbuddy/search.js` 的 `postTool` 换成立即返回假向量的桩。
//
// 锁的不变量：
//   1. 单条 / 批量响应形状是 Gemini 官方形状（single `{embedding:{values}}`；
//      batch `{embeddings:[{values}]}`），输入顺序与请求一致；
//   2. 上游入参模型名已归一化（`models/`、`workbuddy/` 前缀剥掉；空 → bge-m3）；
//   3. `outputDimensionality` 与实际维度不符 → 400（不静默给错维度）；
//   4. 上游错误分诊沿用 embeddings.js：11351→400、input_too_large→400、
//      条数不符→502、413 预检→413，全部是 Google 错误封套（code/message/status）；
//   5. 埋点写入 requests.jsonl：path=/v1beta:embedContent|batchEmbedContents、
//      channel=workbuddy、media=embeddings、items=条数。
//
// 运行：node test/verify-google-embed-content.js
'use strict';
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19811 + (process.pid % 50);
const KEY = 'verify-google-embed-key';

process.env.DUMATE2API_PORT = String(PORT);
process.env.DUMATE2API_HOST = '127.0.0.1';
process.env.DUMATE_AUTOSTART = 'off';
process.env.DUMATE2API_KEY = KEY;

const { tmpDir } = require('./helpers/tmpdir');
const DATA = tmpDir('google-embed-verify');
process.env.DUMATE_ADMIN_DATA = DATA;
process.env.DUMATE_POOL_STATE = path.join(DATA, 'pool-state.json');
// 本脚本靠打桩 postTool 跑通，不依赖任何账号 / 通道可用性
for (const k of ['DUMATE_QWENWORK_AUTOSTART', 'DUMATE_TRAEWORK_AUTOSTART', 'DUMATE_QODER_AUTOSTART', 'DUMATE_DUMATE_AUTOSTART']) {
  delete process.env[k];
}

// ---------- 打桩：workbuddy/search.postTool ----------
const search = require(path.join(ROOT, 'src/workbuddy/search.js'));
const calls = [];
let stub = null; // async (region, p, body, opts) => { status, json, raw }
search.postTool = async (region, p, body, opts) => {
  calls.push({ region, p, body });
  return stub(region, p, body, opts);
};

// 默认桩：按输入条数返回确定向量（v[i] = 0.01 * i），1024 维不方便断言，用 4 维
function defaultStub(other) {
  return async (region, p, body) => {
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return {
      status: 200,
      json: {
        object: 'list',
        model: body.model || 'bge-m3',
        data: inputs.map((_, i) => ({ object: 'embedding', embedding: [i + 0.1, i + 0.2, i + 0.3, i + 0.4] })),
        usage: { prompt_tokens: inputs.length * 3, total_tokens: inputs.length * 3 },
      },
      raw: '{}',
    };
  };
}

const livecfg = require('../src/livecfg');
livecfg._resetForTest();
require(path.join(ROOT, 'src/server.js'));

// ---------- 请求工具 ----------
function req(method, pathname, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: pathname, method,
      headers: Object.assign({
        Authorization: `Bearer ${KEY}`,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      }, headers || {}),
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t, json: safeJson(t) }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function safeJson(t) { try { return JSON.parse(t); } catch (e) { return null; } }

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
  if (!up) { console.log('\n网关未启动，后续断言无意义'); process.exit(1); }

  // ---------- 1. embedContent 成功路径 ----------
  stub = defaultStub();
  calls.length = 0;
  const single = await req('POST', '/v1beta/models/bge-m3:embedContent', {
    content: { parts: [{ text: '你好' }] },
    taskType: 'RETRIEVAL_DOCUMENT', // 忽略但不得报错
  });
  check('embedContent 200', single.status === 200, `${single.status} ${single.text}`);
  check('响应是 Gemini 形状 { embedding: { values } }',
    single.json && single.json.embedding && Array.isArray(single.json.embedding.values)
      && single.json.embedding.values.length === 4,
    single.text);
  check('无多余顶层字段（只有 embedding）',
    single.json && Object.keys(single.json).length === 1, JSON.stringify(single.json));
  check('上游入参：模型 bge-m3、输入是单条文本数组',
    calls.length === 1 && calls[0].p === '/v2/embeddings'
      && calls[0].body.model === 'bge-m3' && JSON.stringify(calls[0].body.input) === JSON.stringify(['你好']),
    JSON.stringify(calls[0] && calls[0].body));
  check('上游区域默认 cn', calls[0] && calls[0].region === 'cn', String(calls[0] && calls[0].region));

  // ---------- 2. 模型名归一化 + 多 part ----------
  calls.length = 0;
  const multi = await req('POST', '/v1beta/models/models%2Fbge-m3:embedContent', {
    model: 'models/workbuddy/bge-m3',
    content: { parts: [{ text: '甲' }, { text: '乙' }] },
  });
  check('多 part 用换行连接；model 前缀被剥掉', multi.status === 200
    && calls.length === 1 && calls[0].body.model === 'bge-m3'
    && JSON.stringify(calls[0].body.input) === JSON.stringify(['甲\n乙']),
    `${multi.status} ${JSON.stringify(calls[0] && calls[0].body)}`);

  // ---------- 3. batchEmbedContents ----------
  calls.length = 0;
  const batch = await req('POST', '/v1beta/models/bge-m3:batchEmbedContents', {
    requests: [
      { model: 'models/bge-m3', content: { parts: [{ text: 'a' }] } },
      { model: 'models/bge-m3', content: { parts: [{ text: 'b' }] } },
    ],
  });
  check('batchEmbedContents 200', batch.status === 200, `${batch.status} ${batch.text}`);
  check('批量响应 { embeddings: [{values},{values}] }（顺序对应输入）',
    batch.json && Array.isArray(batch.json.embeddings) && batch.json.embeddings.length === 2
      && batch.json.embeddings[0].values[0] === 0.1 && batch.json.embeddings[1].values[0] === 1.1,
    batch.text);
  check('批量只调一次上游（input 为两条数组）',
    calls.length === 1 && JSON.stringify(calls[0].body.input) === JSON.stringify(['a', 'b']),
    JSON.stringify(calls[0] && calls[0].body));

  // ---------- 4. outputDimensionality ----------
  calls.length = 0;
  const dimOk = await req('POST', '/v1beta/models/bge-m3:embedContent', {
    content: { parts: [{ text: 'x' }] }, outputDimensionality: 4,
  });
  check('outputDimensionality == 实际维度 → 200', dimOk.status === 200, `${dimOk.status} ${dimOk.text}`);

  stub = defaultStub();
  const dimBad = await req('POST', '/v1beta/models/bge-m3:embedContent', {
    content: { parts: [{ text: 'x' }] }, outputDimensionality: 1024,
  });
  check('outputDimensionality ≠ 实际维度 → 400（不静默忽略）',
    dimBad.status === 400 && dimBad.json && dimBad.json.error
      && dimBad.json.error.code === 400 && dimBad.json.error.status === 'INVALID_ARGUMENT'
      && /outputDimensionality=1024/.test(dimBad.json.error.message),
    `${dimBad.status} ${dimBad.text}`);

  // ---------- 5. 上游错误映射（沿用 embeddings.js 分诊） ----------
  const errCases = [
    ['11351 未知模型 → 400 INVALID_ARGUMENT + 实测可用 bge-m3', async () => {
      const e = new Error('workbuddy 11351: embedding model [x] not found');
      e.upstreamCode = 11351; e.statusCode = 502; throw e;
    }, 400, 'INVALID_ARGUMENT', /两套注册表/],
    ['input_too_large → 400 INVALID_ARGUMENT', async () => {
      const e = new Error('嵌入输入过长：单条 8192 token 上限（input_too_large）');
      e.statusCode = 400; e.code = 'input_too_large'; throw e;
    }, 400, 'INVALID_ARGUMENT', /input_too_large/],
    ['条数不符 → 502 UNAVAILABLE（不静默错位）', async () => ({
      status: 200, json: { object: 'list', model: 'bge-m3', data: [{ embedding: [0.1] }] }, raw: '{}',
    }), 502, 'UNAVAILABLE', /条数不符/],
    ['其余上游 5xx → 502 UNAVAILABLE', async () => {
      const e = new Error('workbuddy HTTP 500: boom');
      e.statusCode = 502; throw e;
    }, 502, 'UNAVAILABLE', /boom/],
  ];
  for (const [name, impl, status, gstatus, re] of errCases) {
    stub = impl;
    const body = name.includes('条数不符')
      ? { requests: [
        { content: { parts: [{ text: 'a' }] } },
        { content: { parts: [{ text: 'b' }] } },
      ] }
      : { content: { parts: [{ text: 'x' }] }, model: 'text-embedding-004' };
    const pathname = name.includes('条数不符')
      ? '/v1beta/models/bge-m3:batchEmbedContents'
      : '/v1beta/models/bge-m3:embedContent';
    const r = await req('POST', pathname, body);
    check(name, r.status === status && r.json && r.json.error
      && r.json.error.code === status && r.json.error.status === gstatus
      && re.test(r.json.error.message), `${r.status} ${r.text}`);
  }

  // ---------- 6. 埋点落盘 ----------
  const fs = require('fs');
  let lines = [];
  try {
    lines = fs.readFileSync(path.join(DATA, 'requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  } catch (e) { /* 空 */ }
  const row1 = lines.find((l) => l.path === '/v1beta:embedContent' && l.status === 200);
  const row2 = lines.find((l) => l.path === '/v1beta:batchEmbedContents' && l.status === 200);
  check('埋点：path=/v1beta:embedContent、channel=workbuddy、media=embeddings、items=1',
    !!row1 && row1.channel === 'workbuddy' && row1.media === 'embeddings' && row1.items === 1,
    JSON.stringify(row1 || null));
  check('埋点：批量 items=2、model=workbuddy/bge-m3',
    !!row2 && row2.channel === 'workbuddy' && row2.items === 2 && row2.model === 'workbuddy/bge-m3',
    JSON.stringify(row2 || null));

  const pass = results.filter((x) => x.ok).length;
  console.log(`\n${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
