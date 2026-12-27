// test/verify-web-gateway-live.js - 9084 遗留多账号网关真机冒烟（P36，零计费）
//
// 背景：`node test/run-all.js` 默认全离线，真机链路此前没有任何自动化。
// P2-5 的 verify-live-smoke.js 只覆盖 9080 四协议入口 + 9084 的 /health 一条；
// 9084 自己的鉴权闸门、模型清单与错误封套没有自动化守着。本脚本补这一块。
//
// 三条不可违反的约束：
//   1. **零计费**：不调任何会转发上游的端点。9084 的鉴权是**可选**的
//      （`DUMATE_REQUIRE_KEY=1` 或设置 `DUMATE2API_KEY` 才开），没开鉴权时
//      POST 模型端点会真的打上游、消耗积分——所以先用**无鉴权的 GET /v1/models**
//      探测是否启用鉴权：只有确认 401 之后才会发 POST 探针；200 时只校验清单形状，
//      POST 一律不发。
//   2. **有服务才跑**：端口未监听 → 打印 SKIP 并 exit 0（不是失败）。run-all --live
//      也会先经 helpers/live-gate.js 探端口，两边口径一致。
//   3. **独立端口**：9084 单独在跑时也能测，不依赖 9080。
//
// 用法：
//   node test/verify-web-gateway-live.js
//   DUMATE_LIVE_KEY=<api key> node test/verify-web-gateway-live.js
//   node test/verify-web-gateway-live.js --port=19999
// 端口：--port > DUMATE_WEB_GATEWAY_PORT > 9084；主机：DUMATE_WEB_GATEWAY_HOST > 127.0.0.1。
//
// 鉴权封套判据与 9080 同源（src/protocol-error.js 的 gatewayErrorBody）：
//   - OpenAI / Google 路径的 401（含 Google——P5 批次刻意保持 OpenAI 形状）
//     → { error:{ message, type:'authentication_error', code:'unknown_key' } }
//   - Anthropic 路径（/messages*）→ { type:'error', error:{ type:'authentication_error', code:'unknown_key' } }
//   - `source` 只在 429 出现（issue #35）；401 带 source 就是违约。
'use strict';
const http = require('http');
const { isPortOpen } = require('./helpers/live-gate');

function argValue(name) {
  const pre = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : '';
}

const PORT = Number(argValue('port') || process.env.DUMATE_WEB_GATEWAY_PORT || 9084);
const HOST = process.env.DUMATE_WEB_GATEWAY_HOST || '127.0.0.1';
const LIVE_KEY = process.env.DUMATE_LIVE_KEY || process.env.DUMATE2API_KEY || '';
// service 判据只从代码取一份，不在脚本里抄字符串（同一事实写两份迟早不一致）。
const EXPECTED_SERVICE = require('../src/service-identity').identity('web-gateway').service;

function req(method, pathname, body, headers) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({}, headers || {});
    if (data !== null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host: HOST, port: PORT, path: pathname, method, headers: h, timeout: 10000 }, (res) => {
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
  const e = (j && j.error) || null;
  if (!e) return '无 error 字段';
  return JSON.stringify({
    top: (j && j.type) || '', type: e.type || '', code: e.code || '', source: 'source' in e ? e.source : '(无)',
  });
}

function idsOf(models) {
  return (Array.isArray(models) ? models : [])
    .map((m) => String((m && (m.id || m.name)) || ''))
    .filter(Boolean);
}

(async () => {
  // 0. 端口闸门：没起服务就明确 SKIP（与 verify-live-smoke 同口径）
  if (!(await isPortOpen(PORT, HOST, 800))) {
    console.log(`SKIP verify-web-gateway-live: 9084 网关 ${HOST}:${PORT} 未监听（起 9084 后再跑，或 --port= 指定端口）`);
    process.exit(0);
  }

  // 1. /health：无鉴权、带进程身份
  const health = await req('GET', '/health');
  const hj = health.json || {};
  check('GET /health 200', health.status === 200,
    `status=${health.status} body=${health.text.slice(0, 120)}`);
  check('/health 身份为 本服务/web-gateway',
    hj.service === EXPECTED_SERVICE && hj.role === 'web-gateway' && hj.status === 'ok',
    JSON.stringify({ service: hj.service, role: hj.role, status: hj.status }));

  // 2. 先探鉴权是否启用。GET /v1/models 只读本地清单，未鉴权也零计费；
  //    它是唯一能安全区分「401 闸门」与「鉴权未开」的探针。
  const modelProbe = await req('GET', '/v1/models');
  let authEnforced = false;
  if (modelProbe.status === 401) {
    authEnforced = true;
    check('GET /v1/models 未带 Key → 401（openai 封套 + unknown_key）',
      oaiAuthEnvelope(modelProbe.json),
      `status=${modelProbe.status} ${envelopeSummary(modelProbe.json)} body=${modelProbe.text.slice(0, 120)}`);
  } else if (modelProbe.status === 200) {
    // 9084 遗留入口默认不强制鉴权（REQUIRE_KEY 未设）。这时任何 POST 都会
    // 真打上游——所以只验清单形状，鉴权闸门的检查整体 skip。
    check('GET /v1/models 200（该实例未启用 Key 鉴权）',
      !!(modelProbe.json && Array.isArray(modelProbe.json.data)),
      `status=${modelProbe.status} body=${modelProbe.text.slice(0, 120)}`);
    skip('未鉴权 401 闸门（chat/messages/google）',
      '9084 未启用 Key 鉴权（DUMATE_REQUIRE_KEY/DUMATE2API_KEY 未设）；为避免真打上游不发 POST 探针');
  } else {
    check('GET /v1/models 探针返回 200/401', false,
      `status=${modelProbe.status} body=${modelProbe.text.slice(0, 120)}`);
  }

  // 3. 鉴权闸门：确认启用后才发 POST——全部在鉴权段被拒，零上游调用。
  if (authEnforced) {
    const unauthHits = [
      ['POST /v1/chat/completions', 'POST', '/v1/chat/completions',
        { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] }, 'openai'],
      ['POST /v1/messages', 'POST', '/v1/messages',
        { model: 'model-text', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }, 'anthropic'],
      ['POST /v1beta/models/*:generateContent', 'POST', '/v1beta/models/model-text:generateContent',
        { contents: [{ parts: [{ text: 'hi' }] }] }, 'openai'],
      ['GET /v1beta/models', 'GET', '/v1beta/models', undefined, 'openai'],
    ];
    for (const [label, method, pathname, body, shape] of unauthHits) {
      const r = await req(method, pathname, body);
      const ok = r.status === 401
        && (shape === 'anthropic' ? anthAuthEnvelope(r.json) : oaiAuthEnvelope(r.json));
      check(`${label} 未带 Key → 401（${shape} 封套 + unknown_key）`, ok,
        `status=${r.status} ${envelopeSummary(r.json)} body=${r.text.slice(0, 120)}`);
    }
  }

  // 4. 带 Key 的只读验证（模型清单全部本地计算，零计费）
  if (!LIVE_KEY) {
    skip('/v1/models 明细 · /v1beta/models 同源 · Anthropic Models 形状', '未提供 DUMATE_LIVE_KEY');
  } else {
    const oai = await req('GET', '/v1/models', undefined, auth(LIVE_KEY));
    const rows = (oai.json && Array.isArray(oai.json.data)) ? oai.json.data : [];
    const oaiIds = idsOf(rows);
    const oaiOk = oai.status === 200 && Array.isArray(oai.json && oai.json.data);
    const rowsOk = oaiOk && rows.every((m) => m && typeof m.id === 'string' && m.object === 'model');
    // Key 的通道/区域约束可能把清单过滤空（intl key / 绑 qwenwork 的 key 对 9084 恒空）。
    // 那是约束生效、不是故障——如实 skip，不把「看不见」当「坏了」。
    const listEmpty = oaiOk && oaiIds.length === 0;
    if (listEmpty) {
      skip('GET /v1/models 200 且非空',
        'Key 的通道/区域约束把 9084 清单过滤为空（9084 只服务搭子通道，intl key 恒空）');
    } else {
      check('GET /v1/models 200 且非空 + 每行 id/object 形状', rowsOk && oaiIds.length > 0,
        `status=${oai.status} count=${oaiIds.length} body=${oai.text.slice(0, 160)}`);
    }

    const ggl = await req('GET', '/v1beta/models', undefined, auth(LIVE_KEY));
    const gglModels = (ggl.json && Array.isArray(ggl.json.models)) ? ggl.json.models : [];
    const gglNames = gglModels.map((m) => String((m && m.name) || ''));
    if (listEmpty) {
      skip('GET /v1beta/models 200 且全部 models/<x> 形状', '同上：清单被 Key 约束过滤为空');
    } else {
      check('GET /v1beta/models 200 且全部 models/<x> 形状',
        ggl.status === 200 && gglModels.length > 0 && gglNames.every((n) => n.startsWith('models/')),
        `status=${ggl.status} count=${gglModels.length} sample=${gglNames.slice(0, 3).join(',')}`);
    }

    if (!listEmpty && oaiIds.length && gglNames.length) {
      const gglIds = [...new Set(gglNames.filter((n) => n.startsWith('models/')).map((n) => n.slice('models/'.length)))].sort();
      const expectIds = [...new Set(oaiIds)].sort();
      const missing = expectIds.filter((id) => !gglIds.includes(id));
      const extra = gglIds.filter((id) => !expectIds.includes(id));
      check('两个清单同源（9084：/v1beta/models == /v1/models）',
        missing.length === 0 && extra.length === 0,
        `missing=${JSON.stringify(missing.slice(0, 5))} extra=${JSON.stringify(extra.slice(0, 5))}`);
    } else {
      skip('两个清单同源', '清单为空（Key 约束过滤），无对象可比较');
    }

    // Anthropic Models 形状（P6-A）：带 anthropic-version 时 9084 回分页信封。
    const anth = await req('GET', '/v1/models', undefined,
      Object.assign(auth(LIVE_KEY), { 'anthropic-version': '2023-06-01' }));
    const aj = anth.json || {};
    check('GET /v1/models + anthropic-version → Anthropic Models 分页形状',
      anth.status === 200 && Array.isArray(aj.data) && typeof aj.has_more === 'boolean'
        && 'first_id' in aj && 'last_id' in aj,
      `status=${anth.status} keys=${Object.keys(aj).join(',')} body=${anth.text.slice(0, 120)}`);
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} 项通过${skips ? `，${skips} 项跳过` : ''}，${failed} 项失败`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('verify-web-gateway-live 异常：', e && e.stack || e);
  process.exit(1);
});
