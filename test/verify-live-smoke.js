// test/verify-live-smoke.js - 真机冒烟（P2-5，零计费）
//
// 解决的问题：离线全绿 ≠ 链路真通，而 live 集此前只有 verify-ccswitch.js
// （打真实模型 = 消耗积分、且未起网关时直接 fail）。本脚本补一条**零计费**
// 的真机冒烟，并遵守「有网关才跑、无网关明确 skip」：
//
//   端口未监听         → 打印 SKIP 并 exit 0（不是失败）
//   未提供 DUMATE_LIVE_KEY → 仍验 /health 与鉴权闸门（未鉴权必须 401；覆盖四协议
//                            入口 + Google :countTokens + 单模型 GET + 带
//                            anthropic-version 的 /v1/models），**逐协议断言错误
//                            封套形状、error.type 与 error.code**，其余记 skip
//   提供 DUMATE_LIVE_KEY   → 加验 /v1/models、/v1beta/models 同源、count_tokens、
//                            GET /v1/models/{id}、Google :countTokens、
//                            重复 /v1 前缀 404 提示（全部本地计算，零上游调用）
//
// 9084 遗留多网关的冒烟已独立成 test/verify-web-gateway-live.js（2026-12-28，P36）：
// 它有自己的端口闸门，9084 单独在跑时也能测，不被 9080 的 SKIP 拖累。
//
// 用法：
//   node test/verify-live-smoke.js
//   DUMATE_LIVE_KEY=<api key> node test/verify-live-smoke.js
//   node test/verify-live-smoke.js --port=19999
// 端口：--port > DUMATE2API_PORT > 9080；主机：DUMATE2API_HOST > 127.0.0.1。
//
// 为什么叫「零计费」：不调用任何会转发上游的端点（chat/messages/responses/
// media）。/v1/models 与 /v1beta/models 只读本地清单与探针缓存；count_tokens
// 是字符数/4 估算；/health 不鉴权。真调模型的冒烟仍是 verify-ccswitch.js（live 集）。
'use strict';
const http = require('http');
const { isPortOpen } = require('./helpers/live-gate');

function argValue(name) {
  const pre = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : '';
}

const PORT = Number(argValue('port') || process.env.DUMATE2API_PORT || 9080);
const HOST = process.env.DUMATE2API_HOST || '127.0.0.1';
const LIVE_KEY = process.env.DUMATE_LIVE_KEY || process.env.DUMATE2API_KEY || '';

function req(method, pathname, body, headers, port = PORT, host = HOST) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({}, headers || {});
    if (data !== null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host, port, path: pathname, method, headers: h, timeout: 10000 }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON 留 text */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('timeout', () => { r.destroy(new Error('timeout')); });
    r.on('error', (e) => resolve({ status: 0, text: String(e && e.message || e), json: null }));
    if (data !== null) r.write(data);
    r.end();
  });
}

const results = [];
let skips = 0;
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✔' : '✘'} ${name}${cond ? '' : `  → ${detail || ''}`}`);
}
function skip(name, reason) {
  skips++;
  console.log(`- skip ${name}${reason ? `（${reason}）` : ''}`);
}

const auth = (key) => ({ Authorization: `Bearer ${key}` });

// 错误封套契约（src/protocol-error.js 的 gatewayErrorBody，P4/P5/P7 三批锁定）：
//   - OpenAI 路径（chat / responses / Google 的 401-403-429）→
//     { error: { message, type:'authentication_error', code:'unknown_key' } }
//   - Anthropic 路径（/messages* 与带 anthropic-version 的 /v1/models*）→
//     { type:'error', error:{ type:'authentication_error', code:'unknown_key' } }
//   - `source` 只在 429 出现（issue #35：Google 形状的 error 键集合被契约矩阵锁死，
//     非 429 引入新键就是违约）——401 必须没有它。
function oaiAuthEnvelope(j) {
  const e = j && j.error;
  return !!e
    && e.type === 'authentication_error'
    && e.code === 'unknown_key'
    && typeof e.message === 'string' && e.message.length > 0
    && !('source' in e);
}

function anthAuthEnvelope(j) {
  const e = j && j.type === 'error' && j.error;
  return !!e
    && e.type === 'authentication_error'
    && e.code === 'unknown_key'
    && typeof e.message === 'string' && e.message.length > 0
    && !('source' in e);
}

function envelopeSummary(j) {
  const e = (j && (j.error || (j.type === 'error' && j.error))) || null;
  if (!e) return '无 error 字段';
  return JSON.stringify({
    top: j.type || '', type: e.type || '', code: e.code || '', source: 'source' in e ? e.source : '(无)',
  });
}

(async () => {
  // 0. 网关在不在跑——不在跑就明确 SKIP，exit 0
  const open = await isPortOpen(PORT, HOST, 800);
  if (!open) {
    console.log(`SKIP verify-live-smoke: 网关 ${HOST}:${PORT} 未监听（起网关后再跑，或 --port= 指定端口）`);
    process.exit(0);
  }

  // 1. /health：无鉴权、带进程身份（service 品牌级 + role 区分入口）
  const health = await req('GET', '/health');
  const hj = health.json || {};
  check('GET /health 200', health.status === 200, `status=${health.status} body=${health.text.slice(0, 120)}`);
  check('/health 身份为 dumate2api/gateway',
    hj.service === 'dumate2api' && hj.role === 'gateway' && hj.status === 'ok',
    JSON.stringify({ service: hj.service, role: hj.role, status: hj.status }));

  // 2. 鉴权闸门：无 key 的数据面必须 401（「不鉴权形态」已删除）
  const noKeyModels = await req('GET', '/v1/models');
  check('GET /v1/models 未带 Key → 401（openai 封套 + unknown_key）',
    noKeyModels.status === 401 && oaiAuthEnvelope(noKeyModels.json),
    `status=${noKeyModels.status} ${envelopeSummary(noKeyModels.json)} body=${noKeyModels.text.slice(0, 120)}`);
  const noKeyCount = await req('POST', '/v1/messages/count_tokens',
    { messages: [{ role: 'user', content: 'hi' }] });
  check('POST /v1/messages/count_tokens 未带 Key → 401（anthropic 封套 + unknown_key）',
    noKeyCount.status === 401 && anthAuthEnvelope(noKeyCount.json),
    `status=${noKeyCount.status} ${envelopeSummary(noKeyCount.json)} body=${noKeyCount.text.slice(0, 120)}`);

  // 四协议入口 + 新端点未带 Key 必须 401（P3 批 C 项：P2-5 收尾；P36 补封套契约）。
  // 全是鉴权段就拒绝的请求——**零计费**，不会触达任何上游。
  // 最后一列是期望封套：openai / anthropic（判据见 src/protocol-error.js）。
  const unauthHits = [
    ['POST /v1/chat/completions', 'POST', '/v1/chat/completions',
      { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] }, 'openai'],
    ['POST /v1/responses', 'POST', '/v1/responses', { model: 'model-text', input: 'hi' }, 'openai'],
    ['POST /v1/messages', 'POST', '/v1/messages',
      { model: 'model-text', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }, 'anthropic'],
    ['POST /messages（Anthropic 裸路径）', 'POST', '/messages',
      { model: 'model-text', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }, 'anthropic'],
    ['POST /v1beta/models/*:generateContent', 'POST', '/v1beta/models/model-text:generateContent',
      { contents: [{ parts: [{ text: 'hi' }] }] }, 'openai'],
    ['POST /v1beta/models/*:countTokens', 'POST', '/v1beta/models/model-text:countTokens',
      { contents: [{ parts: [{ text: 'hi' }] }] }, 'openai'],
    ['GET /v1/models/{id}', 'GET', '/v1/models/model-text', undefined, 'openai'],
    ['GET /v1/models（anthropic-version）', 'GET', '/v1/models/model-text', undefined, 'anthropic',
      { 'anthropic-version': '2023-06-01' }],
  ];
  for (const [label, method, pathname, body, shape, extraHeaders] of unauthHits) {
    const r = await req(method, pathname, body, extraHeaders);
    const ok = r.status === 401
      && (shape === 'anthropic' ? anthAuthEnvelope(r.json) : oaiAuthEnvelope(r.json));
    check(`${label} 未带 Key → 401（${shape} 封套 + unknown_key）`, ok,
      `status=${r.status} ${envelopeSummary(r.json)} body=${r.text.slice(0, 120)}`);
  }

  // 3. 带 Key 的只读验证（全部零计费）
  if (!LIVE_KEY) {
    skip('/v1/models · /v1beta/models 同源 · count_tokens · 重复 /v1 提示', '未提供 DUMATE_LIVE_KEY');
  } else {
    const oai = await req('GET', '/v1/models', undefined, auth(LIVE_KEY));
    const oaiData = (oai.json && Array.isArray(oai.json.data)) ? oai.json.data : [];
    const oaiIds = oaiData.map((m) => String(m && m.id || '')).filter(Boolean);
    check('GET /v1/models 200 且非空', oai.status === 200 && oaiIds.length > 0,
      `status=${oai.status} count=${oaiIds.length} body=${oai.text.slice(0, 160)}`);

    const ggl = await req('GET', '/v1beta/models', undefined, auth(LIVE_KEY));
    const gglModels = (ggl.json && Array.isArray(ggl.json.models)) ? ggl.json.models : [];
    const gglNames = gglModels.map((m) => String(m && m.name || ''));
    check('GET /v1beta/models 200 且全部 models/<x> 形状',
      ggl.status === 200 && gglModels.length > 0 && gglNames.every((n) => n.startsWith('models/')),
      `status=${ggl.status} count=${gglModels.length} sample=${gglNames.slice(0, 3).join(',')}`);
    const gglIds = gglNames.filter((n) => n.startsWith('models/')).map((n) => n.slice('models/'.length));
    const expectIds = oaiIds.filter((id) => id !== 'dumate-points').sort();
    const gotIds = [...new Set(gglIds)].sort();
    const missing = expectIds.filter((id) => !gotIds.includes(id));
    const extra = gotIds.filter((id) => !expectIds.includes(id));
    check('两个清单同源（/v1beta/models == /v1/models 去掉 dumate-points）',
      oaiIds.length > 0 && missing.length === 0 && extra.length === 0,
      `missing=${JSON.stringify(missing.slice(0, 5))} extra=${JSON.stringify(extra.slice(0, 5))}`);

    const model = oaiIds.includes('model-text') ? 'model-text' : oaiIds[0];
    const ct = await req('POST', '/v1/messages/count_tokens',
      { model, messages: [{ role: 'user', content: 'hello world' }] }, auth(LIVE_KEY));
    const tokens = ct.json && ct.json.input_tokens;
    check('POST /v1/messages/count_tokens 200 + input_tokens > 0',
      ct.status === 200 && typeof tokens === 'number' && tokens > 0,
      `status=${ct.status} body=${ct.text.slice(0, 120)}`);

    // P3 批：单模型检索与 Google countTokens（都本地计算、零计费）
    const one = await req('GET', `/v1/models/${encodeURIComponent(model)}`, undefined, auth(LIVE_KEY));
    check('GET /v1/models/{id} 200 且 id 一致',
      one.status === 200 && !!(one.json && one.json.id === model),
      `status=${one.status} body=${one.text.slice(0, 120)}`);
    const gct = await req('POST', `/v1beta/models/${encodeURIComponent(model)}:countTokens`,
      { contents: [{ parts: [{ text: 'hello world' }] }] }, auth(LIVE_KEY));
    check('POST /v1beta/models/{model}:countTokens 200 + totalTokens > 0',
      gct.status === 200 && !!(gct.json && typeof gct.json.totalTokens === 'number' && gct.json.totalTokens > 0),
      `status=${gct.status} body=${gct.text.slice(0, 120)}`);

    const dup = await req('GET', '/v1/v1/models', undefined, auth(LIVE_KEY));
    const dupCode = dup.json && dup.json.error && dup.json.error.code;
    check('重复 /v1 前缀 404 且带 duplicated_v1_prefix 提示',
      dup.status === 404 && dupCode === 'duplicated_v1_prefix',
      `status=${dup.status} code=${dupCode}`);
  }

  // 4. 9084 遗留多网关：独立脚本 test/verify-web-gateway-live.js（P36），
  //    端口闸门归 run-all 的 live-gate 与它自己的 SKIP 出口，这里不重复。

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} 项通过${skips ? `，${skips} 项跳过` : ''}，${failed} 项失败`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('verify-live-smoke 异常：', e && e.stack || e);
  process.exit(1);
});
