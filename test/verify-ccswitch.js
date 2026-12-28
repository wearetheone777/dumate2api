// test/verify-ccswitch.js - 9080 真机链路冒烟（P39：会真调模型，严格限量）
//
// 定位：离线全绿 ≠ 链路真通。这条脚本用**最少的真实请求**证明
// 「Codex（OpenAI chat + Responses 两个 wire_api）与 Claude Code
// （Anthropic /messages）三条客户端路径真的能拿到回答」，其余检查全部零计费。
//
// 四条约束（P39 定的，P41 只把次数从 2 加到 3，其余不放宽）：
//   1. **真实请求只有 3 次**：OpenAI chat 一次 + Anthropic 流式一次 +
//      Responses（非流式）一次。预算登记在 `test/helpers/live-gate.js` 的
//      REAL_REQUEST_BUDGET（离线单测锁住总数 ≤ 5）。
//      `max_tokens` 给 16——注意网关的预算下限（DUMATE_MIN_MAX_TOKENS，默认 65536）
//      会把它抬上去，那只是上限，短回答不会真花掉 65536；**成本按实际生成计**。
//   2. **默认不发**：真调模型要 `DUMATE_LIVE=1`（`run-all --live` 会自动带）。
//      没带就只跑零计费检查并明确 skip，单跑脚本不会误花积分。
//   3. **有网关才跑**：端口未监听 → 打印 SKIP 并 exit 0（不是失败）。
//   4. **失败如实红**：上游回空回答、Anthropic 流里出现 `event: error`、没拿到
//      `message_stop`，都算失败——不为了让断言变绿去放宽判据。
//
// 模型：默认 `qwen38-flash`——`data/dumate-rate-cache.json` 里实测单价最低的一档
// （0.106 积分/千输出 token，2026-12-23 前后的实测），且它就在云端目录快照里
// （`data/dumate-catalog.json`，可在 `/v1/models` 发现）。想换模型用
// `DUMATE_LIVE_MODEL=<name>`（例如 `model-text`——它的工具能力有真机历史）。
//
// 用法：
//   DUMATE_LIVE=1 DUMATE_LIVE_KEY=<api key> node test/verify-ccswitch.js
//   DUMATE_LIVE=1 DUMATE_LIVE_KEY=<key> DUMATE_LIVE_MODEL=model-text node test/verify-ccswitch.js
//   node test/verify-ccswitch.js --port=19080
// 端口：--port > DUMATE2API_PORT > 9080；主机：DUMATE2API_HOST > 127.0.0.1。
// 键：DUMATE_LIVE_KEY > DUMATE2API_KEY（鉴权恒开，没有 Key 只能查 /health）。
'use strict';
const http = require('http');
const path = require('path');
const { isPortOpen, liveOptIn, REAL_REQUEST_BUDGET } = require('./helpers/live-gate');

const SCRIPT = path.basename(__filename);
const BUDGET = REAL_REQUEST_BUDGET[SCRIPT] || 0;
// 单次真实请求的输出上限（会经 budget.resolveMaxTokens 抬到网关下限，见文件头）
const MAX_TOKENS = 16;

function argValue(name) {
  const pre = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : '';
}

const PORT = Number(argValue('port') || process.env.DUMATE2API_PORT || 9080);
const HOST = process.env.DUMATE2API_HOST || '127.0.0.1';
const KEY = process.env.DUMATE_LIVE_KEY || process.env.DUMATE2API_KEY || '';
const MODEL = process.env.DUMATE_LIVE_MODEL || 'qwen38-flash';

function req(method, pathname, body, headers, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({}, headers || {});
    if (data !== null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host: HOST, port: PORT, path: pathname, method, headers: h, timeout: timeoutMs }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* SSE / 非 JSON 留 text */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('timeout', () => { r.destroy(new Error(`timeout ${timeoutMs}ms`)); });
    r.on('error', (e) => resolve({ status: 0, text: String((e && e.message) || e), json: null }));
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

const auth = () => ({ Authorization: `Bearer ${KEY}` });

/** 解析 SSE 文本 → [{event, data}]（只认 `event:`/`data:` 两字段，够用且不猜别家格式） */
function parseSSE(text) {
  const out = [];
  for (const chunk of String(text || '').split('\n\n')) {
    const ev = { event: '', data: null };
    let hasData = false;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) ev.event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const raw = line.slice(5).trim();
        try { ev.data = JSON.parse(raw); hasData = true; } catch (e) { hasData = hasData || false; }
      }
    }
    if (ev.event || hasData) out.push(ev);
  }
  return out;
}

// 真实请求计数：只用一次，发完立即累加，末尾打印「实际发了几个」供报告核对
let realRequests = 0;

function summary() {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} 项通过${skips ? `，${skips} 项跳过` : ''}，${failed} 项失败`
    + `｜真实请求 ${realRequests} 次（预算 ${BUDGET}）`);
  process.exit(failed ? 1 : 0);
}

(async () => {
  // 0. 端口闸门：没起网关就明确 SKIP（与其它 live 脚本同口径）
  if (!(await isPortOpen(PORT, HOST, 800))) {
    console.log(`SKIP verify-ccswitch: 网关 ${HOST}:${PORT} 未监听（起网关后再跑，或 --port= 指定端口）`);
    process.exit(0);
  }

  // 1. 零计费：/health（不鉴权）
  const health = await req('GET', '/health', undefined, undefined, 10000);
  check('GET /health 200 且 status=ok',
    health.status === 200 && !!(health.json && health.json.status === 'ok'),
    `status=${health.status} body=${health.text.slice(0, 120)}`);

  if (!KEY) {
    skip('模型清单与两条真调模型用例', '未提供 DUMATE_LIVE_KEY/DUMATE2API_KEY（鉴权恒开，没 Key 只能查 /health）');
    return summary();
  }

  // 2. 零计费：模型清单（本地构建，不打上游）
  const models = await req('GET', '/v1/models', undefined, auth(), 10000);
  const ids = (models.json && Array.isArray(models.json.data) ? models.json.data : [])
    .map((m) => String((m && m.id) || ''))
    .filter(Boolean);
  check('GET /v1/models 200 且非空', models.status === 200 && ids.length > 0,
    `status=${models.status} count=${ids.length} body=${models.text.slice(0, 160)}`);
  check(`冒烟用的模型 ${MODEL} 在清单里（客户端可发现）`, ids.includes(MODEL),
    `ids=${ids.slice(0, 12).join(',') || '(空)'}`);

  // 3. 真调模型：必须显式打开（run-all --live 会带 DUMATE_LIVE=1）
  if (!liveOptIn()) {
    skip(`真调模型 ${BUDGET} 项`, '未设 DUMATE_LIVE=1（单独跑要显式开；run-all --live 会自动带上）');
    return summary();
  }
  if (BUDGET < 3) {
    check('预算登记允许 3 次真实请求', false, `REAL_REQUEST_BUDGET['${SCRIPT}']=${BUDGET}`);
    return summary();
  }

  // 4a. Codex 路径：OpenAI chat/completions（非流式，形状最好断言）
  realRequests++;
  const chat = await req('POST', '/v1/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: '只回复两个字：收到' }],
    max_tokens: MAX_TOKENS,
    temperature: 0,
  }, auth());
  const chatJson = chat.json || {};
  const choice = (chatJson.choices || [])[0] || {};
  const msg = choice.message || {};
  const content = typeof msg.content === 'string' ? msg.content.trim() : '';
  const usage = chatJson.usage || {};
  check('POST /v1/chat/completions 200', chat.status === 200,
    `status=${chat.status} body=${chat.text.slice(0, 200)}`);
  check('OpenAI 形状：choices[0].message 有内容', !!content,
    `content=${JSON.stringify(content)} finish=${choice.finish_reason} body=${chat.text.slice(0, 200)}`);
  check('OpenAI 形状：usage.prompt_tokens > 0',
    Number(usage.prompt_tokens) > 0,
    `usage=${JSON.stringify(usage)}`);
  const tokensOut = Number(usage.completion_tokens) || 0;
  const tokensIn = Number(usage.prompt_tokens) || 0;

  // 4b. Claude Code 路径：Anthropic /v1/messages，流式（Claude Code 实际就是这么发的）
  realRequests++;
  const anth = await req('POST', '/v1/messages', {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    stream: true,
    messages: [{ role: 'user', content: '只回复一个字：好' }],
  }, Object.assign(auth(), { 'anthropic-version': '2023-06-01', Accept: 'text/event-stream' }));
  const events = parseSSE(anth.text);
  const names = events.map((e) => e.event);
  const errEvent = events.find((e) => e.event === 'error');
  const startEv = events.find((e) => e.event === 'message_start');
  const deltaEv = [...events].reverse().find((e) => e.event === 'message_delta');
  // message_start 里的 usage 是 0 占位；真实 usage 在 message_delta（CLAUDE.md 记过这个坑）
  const anthUsage = (deltaEv && deltaEv.data && deltaEv.data.usage) || {};
  const textOut = events
    .filter((e) => e.event === 'content_block_delta' && e.data && e.data.delta)
    .map((e) => e.data.delta.text || '')
    .join('');
  check('POST /v1/messages 200（流式）', anth.status === 200,
    `status=${anth.status} body=${anth.text.slice(0, 200)}`);
  check('Anthropic SSE：message_start 开头、message_stop 收尾',
    names[0] === 'message_start' && names[names.length - 1] === 'message_stop',
    `events=${names.slice(0, 6).join(',')}…${names.slice(-3).join(',') || '(空)'}`);
  check('Anthropic SSE：没有 event: error', !errEvent,
    errEvent ? JSON.stringify(errEvent.data).slice(0, 200) : '');
  check('Anthropic SSE：回包 model 是请求的名字', !!(startEv && startEv.data)
    && (startEv.data.message || {}).model === MODEL,
    `model=${startEv && startEv.data ? (startEv.data.message || {}).model : '(无 message_start)'}`);
  check('Anthropic SSE：usage.input_tokens > 0（取 message_delta，不取 message_start 的 0 占位）',
    Number(anthUsage.input_tokens) > 0,
    `usage=${JSON.stringify(anthUsage)}`);

  // 4c. Codex 的真实 wire_api：Responses（非流式）。
  // 注意 `stream` 的缺省值是 **true**（Codex 默认流式，见 handleOpenAIResponses 的
  // `reqBody.stream !== false`）——非流式断言必须显式发 `stream:false`，否则拿回的
  // 是 SSE，下面按 JSON 取的字段会全空。
  realRequests++;
  const resp = await req('POST', '/v1/responses', {
    model: MODEL,
    input: [{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '只回复两个字：收到' }],
    }],
    max_output_tokens: MAX_TOKENS,
    temperature: 0,
    stream: false,
  }, auth());
  const rj = resp.json || {};
  const outItems = Array.isArray(rj.output) ? rj.output : [];
  const msgItem = outItems.find((it) => it && it.type === 'message');
  const outText = (msgItem && Array.isArray(msgItem.content) ? msgItem.content : [])
    .filter((p) => p && p.type === 'output_text')
    .map((p) => String(p.text || ''))
    .join('');
  const rUsage = rj.usage || {};
  check('POST /v1/responses 200（非流式）', resp.status === 200,
    `status=${resp.status} body=${resp.text.slice(0, 240)}`);
  check("Responses 形状：object='response' 且 status='completed'",
    rj.object === 'response' && rj.status === 'completed',
    `object=${JSON.stringify(rj.object)} status=${JSON.stringify(rj.status)}`);
  check('Responses 形状：output 里有 assistant message 且 output_text 非空',
    !!msgItem && msgItem.role === 'assistant' && outText.trim().length > 0
      && typeof rj.output_text === 'string' && rj.output_text.trim().length > 0,
    `msgItem=${String(JSON.stringify(msgItem)).slice(0, 160)} output_text=${String(JSON.stringify(rj.output_text)).slice(0, 80)}`);
  check('Responses 形状：回包 model 是请求的名字', rj.model === MODEL,
    `model=${JSON.stringify(rj.model)}`);
  check('Responses 形状：usage.input_tokens > 0', Number(rUsage.input_tokens) > 0,
    `usage=${JSON.stringify(rUsage)}`);

  console.log(`\n实际消耗：OpenAI chat in/out = ${tokensIn}/${tokensOut} tokens；`
    + `Anthropic 流 in/out = ${Number(anthUsage.input_tokens) || 0}/${Number(anthUsage.output_tokens) || 0} tokens`
    + `；Responses in/out = ${Number(rUsage.input_tokens) || 0}/${Number(rUsage.output_tokens) || 0} tokens`
    + `（正文 ${JSON.stringify(textOut).slice(0, 60)}）`);
  return summary();
})().catch((e) => {
  console.error('verify-ccswitch 异常：', (e && e.stack) || e);
  process.exit(1);
});
