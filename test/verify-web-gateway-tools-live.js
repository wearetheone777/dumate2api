// test/verify-web-gateway-tools-live.js - 9084 遗留多网关的「真实工具调用往返」（P39）
//
// 为什么单开一条脚本：9084 的 Anthropic 工具链有两处曾经断过——2026-11-04 补了
// 响应侧 `translateStreamToAnthropic` 的 `tool_use` 块，但请求侧
// `anthropicToOpenAI(...)` 一直漏 `{ nativeTools: true }`，tools 被静默降级成
// `[Tool Use: …]` 文本（2026-12-17 才修）。离线单测
// （`test/unit/web-gateway-anthropic-tools.test.js`）只锁到「翻译器怎么翻」，
// **上游真的回不回 tool_calls、整条链路对不对**只有真机发一条带 tools 的请求才知道。
//
// 这条脚本发**恰好 2 次**真实请求（预算登记在 helpers/live-gate.js 的
// REAL_REQUEST_BUDGET，总数封在 5）：**非流式**一条 + **流式**一条，两者同判据，
// 失败如实红：
//   - 上游回了 tool_call → 网关必须给出 `tool_use` 块 + `stop_reason='tool_use'`；
//   - 上游只回了文本 → 判「工具往返未通」，并说明是上游没给 tool_calls（不是放宽判据）。
// 流式那条为什么值得单独发：Claude Code 默认 `stream: true`，而 9084 的流式路径
// 是「整包上游结果 → 翻译成 SSE」，`tool_use` 块与 `input_json_delta` 的拼装
// 与非流式不是同一段代码；只验非流式锁不到这条。
//
// 默认不发：要 `DUMATE_LIVE=1`（run-all --live 自动带）+ 9084 在监听。
// 9084 的鉴权是**可选**的：没开鉴权时不带 Key 也能跑；开了又没给 Key 则 skip
// （不是失败——那是环境没配好，不是链路错）。
//
// 模型：默认 `qwen38-flash`（实测单价最低的一档）。P41（2026-12-29）用恰好 1 次
// 真机请求探过它的工具能力：200 + `tool_calls: get_weather {"city":"北京"}` +
// `finish_reason='tool_calls'`（360 in / 50 out tokens），**支持 tools**。
// 想换回 `model-text`（Claude Code 实际入口名，工具能力有更长的真机历史）或别的
// 模型，用 `DUMATE_LIVE_MODEL` 覆盖即可。
//
// 用法：
//   DUMATE_LIVE=1 node test/verify-web-gateway-tools-live.js
//   DUMATE_LIVE=1 DUMATE_LIVE_KEY=<key> node test/verify-web-gateway-tools-live.js
//   node test/verify-web-gateway-tools-live.js --port=19084
// 端口：--port > DUMATE_WEB_GATEWAY_PORT > 9084；主机：DUMATE_WEB_GATEWAY_HOST > 127.0.0.1。
'use strict';
const http = require('http');
const path = require('path');
const { isPortOpen, liveOptIn, REAL_REQUEST_BUDGET } = require('./helpers/live-gate');

const SCRIPT = path.basename(__filename);
const BUDGET = REAL_REQUEST_BUDGET[SCRIPT] || 0;
// 输出上限 32（会经网关的预算下限抬高，见 verify-ccswitch.js 文件头同一说明）：
// 一个 tool_use 的名字 + 参数 JSON 远在这个数量级内。
const MAX_TOKENS = 32;
const EXPECTED_SERVICE = require('../src/service-identity').identity('web-gateway').service;

function argValue(name) {
  const pre = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : '';
}

const PORT = Number(argValue('port') || process.env.DUMATE_WEB_GATEWAY_PORT || 9084);
const HOST = process.env.DUMATE_WEB_GATEWAY_HOST || '127.0.0.1';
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
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON 留 text */ }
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

/** 解析 SSE 文本 → [{event, data}]（与 verify-ccswitch.js 同款最小解析） */
function parseSSE(text) {
  const out = [];
  for (const chunk of String(text || '').split('\n\n')) {
    const ev = { event: '', data: null };
    let hasData = false;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) ev.event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const raw = line.slice(5).trim();
        try { ev.data = JSON.parse(raw); hasData = true; } catch (e) { /* 非 JSON 行留空 */ }
      }
    }
    if (ev.event || hasData) out.push(ev);
  }
  return out;
}

// 工具定义：只有一个城市参数，参数 JSON 小、判定简单
const TOOLS = [{
  name: 'get_weather',
  description: '查询指定城市的当前天气（温度与天气现象）。任何天气问题都必须用它。',
  input_schema: {
    type: 'object',
    properties: { city: { type: 'string', description: '城市名，例如 北京' } },
    required: ['city'],
  },
}];

let realRequests = 0;

function summary() {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} 项通过${skips ? `，${skips} 项跳过` : ''}，${failed} 项失败`
    + `｜真实请求 ${realRequests} 次（预算 ${BUDGET}）`);
  process.exit(failed ? 1 : 0);
}

(async () => {
  // 0. 端口闸门
  if (!(await isPortOpen(PORT, HOST, 800))) {
    console.log(`SKIP verify-web-gateway-tools-live: 9084 网关 ${HOST}:${PORT} 未监听（起 9084 后再跑，或 --port= 指定端口）`);
    process.exit(0);
  }

  // 1. 零计费：身份（确认对端是 9084 而不是 9080）
  const health = await req('GET', '/health', undefined, undefined, 10000);
  const hj = health.json || {};
  check('GET /health 200 且 identity=web-gateway',
    health.status === 200 && hj.service === EXPECTED_SERVICE && hj.role === 'web-gateway',
    `status=${health.status} service=${hj.service} role=${hj.role}`);

  // 2. 显式打开（run-all --live 自动带 DUMATE_LIVE=1）
  if (!liveOptIn()) {
    skip('真实工具调用往返', '未设 DUMATE_LIVE=1（单独跑要显式开；run-all --live 会自动带上）');
    return summary();
  }
  if (BUDGET < 2) {
    check('预算登记允许 2 次真实请求', false, `REAL_REQUEST_BUDGET['${SCRIPT}']=${BUDGET}`);
    return summary();
  }

  // 3. 第 1 次真实请求：非流式
  realRequests++;
  const body = {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    stream: false,
    system: '你是天气助手。回答天气问题必须调用 get_weather 工具，不要凭记忆回答。',
    messages: [{ role: 'user', content: '北京现在天气怎么样？请调用 get_weather 查询。' }],
    tools: TOOLS,
    tool_choice: { type: 'auto' },
  };
  const headers = KEY ? { Authorization: `Bearer ${KEY}`, 'anthropic-version': '2023-06-01' } : { 'anthropic-version': '2023-06-01' };
  const r = await req('POST', '/v1/messages', body, headers);

  if (r.status === 401 && !KEY) {
    skip('真实工具调用往返',
      '9084 启用了 Key 鉴权但未提供 DUMATE_LIVE_KEY/DUMATE2API_KEY');
    return summary();
  }

  const j = r.json || {};
  const blocks = Array.isArray(j.content) ? j.content : [];
  const toolUses = blocks.filter((b) => b && b.type === 'tool_use');
  const texts = blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || ''));
  const downgraded = texts.some((t) => t.includes('[Tool Use:'));
  const usage = j.usage || {};

  check('POST /v1/messages 200 + Anthropic message 形状',
    r.status === 200 && j.type === 'message',
    `status=${r.status} body=${r.text.slice(0, 240)}`);
  check('上游回了 tool_call → 网关翻成 tool_use 块（不是文本降级）',
    toolUses.length > 0 && !downgraded,
    toolUses.length
      ? `downgraded=${downgraded}`
      : `上游没有返回 tool_calls（回了文本）→ 工具往返未通；blocks=${JSON.stringify(blocks).slice(0, 240)}`);
  if (toolUses.length) {
    const tu = toolUses[0];
    check('tool_use 形状：name=get_weather 且 input 是对象',
      tu.name === 'get_weather' && !!tu.input && typeof tu.input === 'object' && !Array.isArray(tu.input),
      `name=${tu.name} input=${JSON.stringify(tu.input).slice(0, 120)}`);
    check('tool_use.id 非空（客户端要靠它回传 tool_result）',
      typeof tu.id === 'string' && tu.id.length > 0, `id=${JSON.stringify(tu.id)}`);
  } else {
    check('tool_use 形状：name=get_weather 且 input 是对象', false, '没有 tool_use 块可断言');
    check('tool_use.id 非空（客户端要靠它回传 tool_result）', false, '没有 tool_use 块可断言');
  }
  check("stop_reason='tool_use'（Claude Code 靠它决定去执行工具）",
    j.stop_reason === 'tool_use',
    `stop_reason=${JSON.stringify(j.stop_reason)}`);
  check('usage.input_tokens > 0', Number(usage.input_tokens) > 0,
    `usage=${JSON.stringify(usage)}`);

  // 4. 第 2 次真实请求：流式（Claude Code 实际发法），与非流式同判据。
  // 9084 的 stream 路径是「整包上游结果 → 翻译成 SSE」，tool_use 块与
  // input_json_delta 由另一段代码拼装——非流式通了不代表这里也通。
  realRequests++;
  const sres = await req('POST', '/v1/messages', Object.assign({}, body, { stream: true }), headers);
  const sevents = parseSSE(sres.text);
  const snames = sevents.map((e) => e.event);
  const serr = sevents.find((e) => e.event === 'error');
  const sstart = sevents.find((e) => e.event === 'message_start');
  const sdelta = [...sevents].reverse().find((e) => e.event === 'message_delta');
  const sUsage = (sdelta && sdelta.data && sdelta.data.usage) || {};
  const textDeltas = sevents
    .filter((e) => e.event === 'content_block_delta' && e.data && e.data.delta
      && e.data.delta.type === 'text_delta')
    .map((e) => String(e.data.delta.text || ''));
  const streamDowngraded = textDeltas.some((t) => t.includes('[Tool Use:'));
  // tool_use 块 = content_block_start(type=tool_use) + 同 index 的 input_json_delta
  const toolStarts = sevents.filter((e) => e.event === 'content_block_start'
    && e.data && e.data.content_block && e.data.content_block.type === 'tool_use');
  const inputJson = sevents.filter((e) => e.event === 'content_block_delta'
    && e.data && e.data.delta && e.data.delta.type === 'input_json_delta'
    && toolStarts.some((s) => s.data.index === e.data.index))
    .map((e) => String(e.data.delta.partial_json || ''))
    .join('');
  let streamInput = null;
  try { streamInput = JSON.parse(inputJson || '{}'); } catch (e) { streamInput = null; }
  const streamTool = toolStarts[0] ? toolStarts[0].data.content_block : null;

  check('POST /v1/messages 200（流式 + tools）', sres.status === 200,
    `status=${sres.status} body=${sres.text.slice(0, 240)}`);
  check('流式 Anthropic SSE：message_start 开头、message_stop 收尾',
    snames[0] === 'message_start' && snames[snames.length - 1] === 'message_stop',
    `events=${snames.slice(0, 6).join(',')}…${snames.slice(-3).join(',') || '(空)'}`);
  check('流式 Anthropic SSE：没有 event: error', !serr,
    serr ? JSON.stringify(serr.data).slice(0, 200) : '');
  check('流式 Anthropic SSE：message_start 里的 model 是请求的名字',
    !!(sstart && sstart.data && sstart.data.message) && sstart.data.message.model === MODEL,
    `model=${sstart && sstart.data ? (sstart.data.message || {}).model : '(无 message_start)'}`);
  check('流式：上游回了 tool_call → 网关给出 tool_use 块（不是文本降级）',
    !!streamTool && !streamDowngraded,
    streamTool
      ? `downgraded=${streamDowngraded}`
      : `上游没有返回 tool_calls（回了文本）→ 流式工具往返未通；events=${snames.join(',')}`);
  check('流式 tool_use 形状：name=get_weather、id 非空、input 是对象',
    !!streamTool && streamTool.name === 'get_weather'
      && typeof streamTool.id === 'string' && streamTool.id.length > 0
      && !!streamInput && typeof streamInput === 'object' && !Array.isArray(streamInput),
    `block=${JSON.stringify(streamTool).slice(0, 160)} input=${JSON.stringify(streamInput).slice(0, 120)}`);
  check("流式 stop_reason='tool_use'（在 message_delta 里）",
    !!(sdelta && sdelta.data && sdelta.data.delta && sdelta.data.delta.stop_reason === 'tool_use'),
    `message_delta=${String(JSON.stringify(sdelta && sdelta.data)).slice(0, 200)}`);
  check('流式 usage.input_tokens > 0（取 message_delta）', Number(sUsage.input_tokens) > 0,
    `usage=${JSON.stringify(sUsage)}`);

  console.log(`\n实际消耗：非流式 in/out = ${Number(usage.input_tokens) || 0}/${Number(usage.output_tokens) || 0} tokens；`
    + `流式 in/out = ${Number(sUsage.input_tokens) || 0}/${Number(sUsage.output_tokens) || 0} tokens`
    + `（模型 ${MODEL}，tool_use 非流式 ${toolUses.length} 个 / 流式 ${toolStarts.length} 个）`);
  return summary();
})().catch((e) => {
  console.error('verify-web-gateway-tools-live 异常：', (e && e.stack) || e);
  process.exit(1);
});
